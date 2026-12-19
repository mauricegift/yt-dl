// Express routes for yt-dl.
//
// JSON response shape: every JSON response carries "creator": "Gifted Tech".
// Successful responses put their data under "results":
//   { "creator": "Gifted Tech", "results": { ... } }
// Error responses keep a top-level "error" field:
//   { "creator": "Gifted Tech", "error": "..." }

const crypto = require('node:crypto');
const os = require('node:os');
const pathMod = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileP = promisify(execFile);

const {
  parseMedia, pickFormats, extractVideoId, downloadToFile,
  downloadHlsPlaylist, errDetail, POT_PROVIDER_URL,
} = require('./engine');

const CREATOR = 'Gifted Tech';

function ok(res, results) {
  return res.json({ creator: CREATOR, results });
}

function fail(res, status, error, extra = {}) {
  return res.status(status).json({ creator: CREATOR, error, ...extra });
}


// Built-file cache: preview playback makes Range requests and users often
// preview then download, so a token's file is built once and reused until
// the token expires instead of re-downloading/muxing on every request.
const CACHE_DIR = pathMod.join(os.tmpdir(), 'yt-dl-cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });
const inFlight = new Map(); // "token:kind" -> Promise<{file, filename}>

function sweepCache() {
  fs.readdir(CACHE_DIR, (err, names) => {
    if (err) return;
    const cutoff = Date.now() - 20 * 60 * 1000;
    for (const name of names) {
      const file = pathMod.join(CACHE_DIR, name);
      fs.stat(file, (e, st) => {
        if (!e && st.mtimeMs < cutoff) fs.rm(file, { force: true }, () => {});
      });
    }
  });
}
setInterval(sweepCache, 5 * 60 * 1000).unref();

function registerRoutes(app, tokenStore) {
  app.get('/health', async (req, res) => {
    await tokenStore.ready;
    let potProvider = 'unreachable';
    try {
      const r = await fetch(POT_PROVIDER_URL + '/ping', { signal: AbortSignal.timeout(2000) });
      if (r.ok) potProvider = await r.json();
    } catch { /* provider optional */ }
    ok(res, { ok: true, potProvider, tokenStore: tokenStore.kind, tokenTtlMinutes: tokenStore.ttlMs / 60000 });
  });

  app.get('/api/dl', async (req, res) => {
    const url = req.query.url;
    const quality = parseInt(req.query.quality, 10) || 720;
    // Optional audio bitrate: 128, 192 or 320 (kbps). Default: best source.
    let audioQuality = null;
    if (req.query.audioQuality !== undefined && req.query.audioQuality !== '') {
      audioQuality = parseInt(req.query.audioQuality, 10);
      if (![128, 192, 320].includes(audioQuality)) {
        return fail(res, 400, 'audioQuality must be 128, 192 or 320');
      }
    }
    console.log('/api/dl url=' + url + ' quality=' + quality + ' audioQuality=' + (audioQuality || 'best'));
    if (!url) return fail(res, 400, 'url query param required');
    try {
      const parsed = await parseMedia(url, { quality });
      const { video, audio } = pickFormats(parsed, quality);
      if (!parsed.hls && (!video || !audio)) {
        return fail(res, 502, 'No direct video/audio formats', { clientUsed: parsed.clientUsed });
      }
      const token = crypto.randomBytes(16).toString('hex');
      const now = new Date();
      const entry = {
        videoId: parsed.videoId || extractVideoId(url),
        sourceUrl: url,
        quality,
        audioQuality,
        video, audio,
        hls: parsed.hls || null,
        title: parsed.title,
        author: parsed.author,
        duration: parsed.duration,
        clientUsed: parsed.clientUsed,
        createdAt: now,
        expiresAt: new Date(now.getTime() + tokenStore.ttlMs),
      };
      await tokenStore.saveToken(token, entry);
      const base = `${req.protocol}://${req.get('host')}`;
      ok(res, {
        title: parsed.title,
        author: parsed.author,
        duration: parsed.duration,
        clientUsed: parsed.clientUsed,
        usedCookies: parsed.usedCookies,
        probe: parsed.probe || null,
        hls: parsed.hls ? { height: parsed.hls.height, codecs: parsed.hls.codecs, segments: parsed.hls.segments } : null,
        // When the HLS route is used, report the actual HLS height (the
        // direct-format pick can overstate it, e.g. 2160p requested but the
        // HLS manifest tops out at 1080p). Exact size is only known after
        // muxing (HLS bandwidth is a peak figure, not an average), so
        // sizeBytes is null on this route rather than a wrong estimate.
        video: parsed.hls
          ? { quality: `${parsed.hls.height}p`, format: 'mp4', sizeBytes: null,
              itag: video ? video.itag : null }
          : video ? { quality: video.quality, format: video.format, sizeBytes: video.sizeBytes, itag: video.itag } : null,
        // With audioQuality set, the file is re-encoded to AAC at that
        // bitrate; report that as the quality (sourceQuality is what
        // YouTube actually provides, typically ~128-160 kbps).
        audio: audioQuality
          ? { quality: `${audioQuality}kbps`, format: 'm4a',
              sizeBytes: parsed.duration ? Math.round(audioQuality * 1000 * parsed.duration / 8) : null,
              sourceQuality: audio ? audio.quality : null }
          : audio ? { quality: audio.quality, format: audio.format, sizeBytes: audio.sizeBytes, itag: audio.itag } : null,
        // streaming links play inline in the browser; download links are
        // the same URLs with ?download=true appended, so opening one starts
        // the file download immediately. The video is the complete MP4
        // WITH sound (muxed) — there is no muted video-only download.
        streaming: {
          videoUrl: `${base}/api/file/${token}/video`,
          audioUrl: `${base}/api/file/${token}/audio`,
        },
        download: {
          videoUrl: `${base}/api/file/${token}/video?download=true`,
          audioUrl: `${base}/api/file/${token}/audio?download=true`,
        },
        tokenExpiresAt: entry.expiresAt.toISOString(),
        tokenExpiresInSeconds: tokenStore.ttlMs / 1000,
      });
    } catch (e) {
      console.log('/api/dl FAILED: ' + errDetail(e));
      fail(res, 500, errDetail(e));
    }
  });

  // Build the file for a token. kind: 'video' and 'mux' both produce the
  // muxed MP4 (video + sound); 'audio' produces audio-only M4A.
  async function buildDownload(entry, kind, tmp) {
    const safe = (entry.title || 'video').replace(/[^\w\- ]+/g, '').trim() || 'video';
    if (kind === 'audio') {
      if (entry.hls) {
        const playlistUrl = entry.hls.audioVariantUrl || entry.hls.variantUrl;
        console.log(`audio: route=visionos-hls height=${entry.hls.height} playlist=${entry.hls.audioVariantUrl ? 'audio-rendition' : 'video-variant'}`);
        const ts = pathMod.join(tmp, 'audio.ts');
        await downloadHlsPlaylist(playlistUrl, ts, 'audio/hls');
        const out = pathMod.join(tmp, 'audio.m4a');
        if (entry.audioQuality) {
          console.log(`audio: re-encoding to AAC ${entry.audioQuality}kbps`);
          await execFileP('ffmpeg', ['-y', '-i', ts, '-map', '0:a:0', '-c:a', 'aac', '-b:a', `${entry.audioQuality}k`, '-movflags', '+faststart', out], { timeout: 900000, maxBuffer: 16 * 1024 * 1024 });
        } else {
          console.log('audio: running ffmpeg remux to m4a');
          await execFileP('ffmpeg', ['-y', '-i', ts, '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', out], { timeout: 900000, maxBuffer: 16 * 1024 * 1024 });
        }
        console.log('audio: done (visionos-hls)');
        return { file: out, filename: `${safe}.m4a` };
      }
      const fmt = entry.audio;
      if (!fmt) throw new Error('No audio format stored for this token');
      console.log(`audio: route=direct-fallback client=${entry.clientUsed || 'unknown'} itag=${fmt.itag}`);
      const dest = pathMod.join(tmp, `audio.${fmt.format}`);
      await downloadToFile(fmt, dest, 'audio');
      if (entry.audioQuality) {
        const out = pathMod.join(tmp, 'audio.m4a');
        console.log(`audio: re-encoding to AAC ${entry.audioQuality}kbps`);
        await execFileP('ffmpeg', ['-y', '-i', dest, '-map', '0:a:0', '-c:a', 'aac', '-b:a', `${entry.audioQuality}k`, '-movflags', '+faststart', out], { timeout: 900000, maxBuffer: 16 * 1024 * 1024 });
        return { file: out, filename: `${safe}.m4a` };
      }
      return { file: dest, filename: `${safe}.${fmt.format}` };
    }

    // kind 'video' or 'mux': complete MP4 with sound.
    console.log(`${kind}: route=${entry.hls ? 'visionos-hls' : 'direct-fallback'} client=${entry.clientUsed || 'unknown'} (muxed video+audio)`);
    const out = pathMod.join(tmp, 'out.mp4');
    if (entry.hls) {
      console.log(`${kind}: downloading HLS ${entry.hls.height}p (${entry.hls.segments} segments)`);
      const vTs = pathMod.join(tmp, 'video.ts');
      await downloadHlsPlaylist(entry.hls.variantUrl, vTs, `${kind}/hls-video`);
      const ffArgs = ['-y', '-i', vTs];
      if (entry.hls.audioVariantUrl) {
        const aTs = pathMod.join(tmp, 'audio.ts');
        await downloadHlsPlaylist(entry.hls.audioVariantUrl, aTs, `${kind}/hls-audio`);
        ffArgs.push('-i', aTs, '-map', '0:v:0', '-map', '1:a:0');
      }
      ffArgs.push('-c', 'copy', '-movflags', '+faststart', out);
      console.log(`${kind}: running ffmpeg mux`);
      await execFileP('ffmpeg', ffArgs, { timeout: 900000, maxBuffer: 16 * 1024 * 1024 });
    } else {
      if (!entry.video || !entry.audio) throw new Error('No video/audio formats stored for this token');
      const vDest = pathMod.join(tmp, `video.${entry.video.format}`);
      const aDest = pathMod.join(tmp, `audio.${entry.audio.format}`);
      await downloadToFile(entry.video, vDest, `${kind}/video`);
      await downloadToFile(entry.audio, aDest, `${kind}/audio`);
      console.log(`${kind}: running ffmpeg mux`);
      await execFileP('ffmpeg', ['-y', '-i', vDest, '-i', aDest, '-c', 'copy', '-movflags', '+faststart', out], { timeout: 600000 });
    }
    console.log(`${kind}: done`);
    return { file: out, filename: `${safe}.mp4` };
  }

  // Build (or reuse) the cached file for a token+kind.
  async function getBuiltFile(token, entry, kind) {
    const key = `${token}:${kind}`;
    if (inFlight.has(key)) return inFlight.get(key);
    const promise = (async () => {
      const metaFile = pathMod.join(CACHE_DIR, `${token}-${kind}.json`);
      try {
        const meta = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
        await fsp.access(meta.file);
        console.log(`/api/file/${kind}: serving cached build`);
        return meta;
      } catch { /* not built yet */ }

      const tmpDirs = [];
      try {
        let tmp = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'yt-'));
        tmpDirs.push(tmp);
        let built;
        try {
          built = await buildDownload(entry, kind, tmp);
        } catch (firstErr) {
          // Stored Google/HLS URLs may have expired before the token did.
          // Re-resolve once from the stored video ID (token expiry unchanged).
          if (!entry.videoId) throw firstErr;
          console.log(`/api/file/${kind}: stored URLs failed (${errDetail(firstErr)}); re-resolving video ${entry.videoId}`);
          const parsed = await parseMedia(entry.sourceUrl || entry.videoId, { quality: entry.quality || 720 });
          const { video, audio } = pickFormats(parsed, entry.quality || 720);
          if (!parsed.hls && (!video || !audio)) throw firstErr;
          entry.video = video;
          entry.audio = audio;
          entry.hls = parsed.hls || null;
          entry.clientUsed = parsed.clientUsed;
          await tokenStore.updateToken(token, {
            video, audio, hls: entry.hls, clientUsed: entry.clientUsed,
          });
          tmp = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'yt-'));
          tmpDirs.push(tmp);
          built = await buildDownload(entry, kind, tmp);
        }
        const ext = pathMod.extname(built.file) || (kind === 'audio' ? '.m4a' : '.mp4');
        const cached = pathMod.join(CACHE_DIR, `${token}-${kind}${ext}`);
        await fsp.copyFile(built.file, cached);
        const meta = { file: cached, filename: built.filename };
        await fsp.writeFile(metaFile, JSON.stringify(meta));
        return meta;
      } finally {
        for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true });
      }
    })();
    inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      inFlight.delete(key);
    }
  }

  app.get('/api/file/:token/:kind', async (req, res) => {
    const kind = req.params.kind;
    if (!['video', 'audio', 'mux'].includes(kind)) {
      return fail(res, 400, 'kind must be video, audio or mux');
    }
    const entry = await tokenStore.loadToken(req.params.token);
    if (!entry) {
      return fail(res, 404, 'Token not found');
    }
    if (new Date(entry.expiresAt).getTime() <= Date.now()) {
      return fail(res, 410, 'token expired');
    }
    try {
      const built = await getBuiltFile(req.params.token, entry, kind);
      // Default: inline, so browsers can preview/play the file (sendFile
      // also answers Range requests for seeking). ?download=true (or the
      // older ?download=1) forces a file download with the video title as
      // the filename.
      const dl = req.query.download;
      const disposition = (dl === 'true' || dl === '1') ? 'attachment' : 'inline';
      res.setHeader('Content-Disposition',
        `${disposition}; filename="${built.filename.replace(/"/g, '')}"`);
      return res.sendFile(built.file, (err) => {
        if (err && !res.headersSent) fail(res, 500, errDetail(err));
      });
    } catch (e) {
      let msg = errDetail(e);
      if (!entry.hls && /HTTP 403/.test(msg)) {
        msg += ' (direct stream URL refused — quota-capped or expired, and no HLS route was available for this video)';
      }
      console.log(`/api/file/${kind} FAILED route=${entry.hls ? 'visionos-hls' : 'direct-fallback'}: ` + msg);
      if (!res.headersSent) fail(res, 500, msg);
    }
  });
}

module.exports = { registerRoutes, CREATOR };
