// Express routes for yt-dl.
//
// JSON response shape: every JSON response carries "creator" (CREATOR_NAME
// env var, default "Gifted Tech").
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
  parseMedia, pickFormats, extractVideoId, downloadToFile, availableQualitiesFor,
  downloadHlsPlaylist, errDetail, POT_PROVIDER_URL, searchYouTube,
} = require('./engine');
const { rateLimit, RPM } = require('./rateLimit');

// Creator name stamped on every JSON response. Self-hosters can set their
// own with the CREATOR_NAME environment variable; empty/unset keeps the
// default.

// Seconds -> "m:ss", or "h:mm:ss" past an hour (635 -> "10:35").
function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// Bytes -> human size: 10271496 -> "9.8 MB", 163000000 -> "155.5 MB".
function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return null;
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (i === 0 ? String(Math.round(v)) : v.toFixed(v >= 100 ? 0 : 1)) + ' ' + units[i];
}

// Timezone for human-readable timestamps (tokenExpiresAt). Self-hosters
// set TIMEZONE to any IANA zone; default Africa/Nairobi.
const TIMEZONE = (() => {
  const raw = (process.env.TIMEZONE || 'Africa/Nairobi').trim();
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: raw });
    return raw;
  } catch {
    console.log(`WARNING: TIMEZONE="${raw}" is not a valid IANA timezone; falling back to Africa/Nairobi`);
    return 'Africa/Nairobi';
  }
})();

function formatInTimezone(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    timeZoneName: 'short',
  }).formatToParts(date);
  const get = (t) => parts.find(x => x.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} ${get('timeZoneName')}`;
}

const CREATOR = (process.env.CREATOR_NAME || '').trim() || 'Gifted Tech';

// Default audio format for downloads: M4A (original AAC, stream copy, fast)
// or MP3 (transcoded with libmp3lame, wider player compatibility but the
// conversion takes time, especially on long videos). Self-hosters set it
// with the AUDIO_FORMAT environment variable (M4A or MP3, case-insensitive);
// a per-request ?audioFormat=m4a|mp3 on /api/dl overrides it.
const DEFAULT_AUDIO_FORMAT = (() => {
  const raw = (process.env.AUDIO_FORMAT || 'M4A').trim().toLowerCase();
  if (raw === 'm4a' || raw === 'mp3') return raw;
  console.log(`WARNING: AUDIO_FORMAT="${process.env.AUDIO_FORMAT}" is not M4A or MP3; falling back to M4A`);
  return 'm4a';
})();
// When MP3 is chosen without an explicit audioQuality, encode at the
// source audio bitrate (clamped to 64-128 kbps, rounded to the nearest
// 8 kbps) so the MP3 is about the same size as the M4A instead of
// inflating it. YouTube source audio is only ~128-160 kbps, so a fixed
// 192 kbps default just made bigger files with no better sound. An
// explicit audioQuality (128/192/320) is still honored exactly.
const MP3_FALLBACK_BITRATE = 128;
function mp3BitrateFor(audio, audioQuality) {
  if (audioQuality) return audioQuality;
  const sourceKbps = audio && audio.bitrate ? audio.bitrate / 1000 : 0;
  if (!sourceKbps || !Number.isFinite(sourceKbps)) return MP3_FALLBACK_BITRATE;
  const clamped = Math.min(128, Math.max(64, sourceKbps));
  return Math.round(clamped / 8) * 8;
}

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

// Built files are kept a little past token expiry (grace for in-progress
// downloads), then swept. Both scale with the configured token TTL.
let cacheMaxAgeMs = 20 * 60 * 1000;
function sweepCache() {
  fs.readdir(CACHE_DIR, (err, names) => {
    if (err) return;
    const cutoff = Date.now() - cacheMaxAgeMs;
    for (const name of names) {
      const file = pathMod.join(CACHE_DIR, name);
      fs.stat(file, (e, st) => {
        if (!e && st.mtimeMs < cutoff) fs.rm(file, { force: true }, () => {});
      });
    }
  });
}
function registerRoutes(app, tokenStore) {
  cacheMaxAgeMs = tokenStore.ttlMs + 5 * 60 * 1000;
  const sweepEveryMs = Math.min(5 * 60 * 1000, Math.max(30 * 1000, tokenStore.ttlMs / 2));
  setInterval(sweepCache, sweepEveryMs).unref();
  app.get('/health', async (req, res) => {
    await tokenStore.ready;
    let potProvider = 'unreachable';
    try {
      const r = await fetch(POT_PROVIDER_URL + '/ping', { signal: AbortSignal.timeout(2000) });
      if (r.ok) potProvider = await r.json();
    } catch { /* provider optional */ }
    ok(res, { ok: true, potProvider, tokenStore: tokenStore.kind, tokenTtlMinutes: tokenStore.ttlMs / 60000, audioFormat: DEFAULT_AUDIO_FORMAT, rpmLimit: RPM, timezone: TIMEZONE });
  });

  // YouTube search, like mcow: /api/yts?q= or ?query=, first 20 results,
  // retried up to 4 attempts when a search comes back empty or errors.
  app.get('/api/yts', rateLimit(fail), async (req, res) => {
    const query = String(req.query.q || req.query.query || '').trim();
    if (!query) return fail(res, 400, 'Search query is required: /api/yts?q=your+search');
    if (query.length > 200) return fail(res, 400, 'Search query is too long');
    const maxAttempts = Math.max(1, parseInt(process.env.YTS_RETRIES, 10) || 4);
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const results = await searchYouTube(query, 20);
        if (results.length || attempt === maxAttempts) {
          return ok(res, { query, attempts: attempt, count: results.length, results });
        }
      } catch (e) {
        lastError = e;
        console.log('yts attempt ' + attempt + '/' + maxAttempts + ' failed: ' + errDetail(e));
      }
      if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 400 * attempt));
    }
    return fail(res, 502, 'YouTube search failed' + (lastError ? ': ' + errDetail(lastError) : ''), { attempts: maxAttempts });
  });

  app.get('/api/dl', rateLimit(fail), async (req, res) => {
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
    // Optional audio format override: m4a or mp3 (case-insensitive).
    // Default comes from the AUDIO_FORMAT env var (itself defaulting to M4A).
    let audioFormat = DEFAULT_AUDIO_FORMAT;
    if (req.query.audioFormat !== undefined && req.query.audioFormat !== '') {
      audioFormat = String(req.query.audioFormat).trim().toLowerCase();
      if (!['m4a', 'mp3'].includes(audioFormat)) {
        return fail(res, 400, 'audioFormat must be m4a or mp3');
      }
    }
    console.log('/api/dl url=' + url + ' quality=' + quality + ' audioQuality=' + (audioQuality || 'best') + ' audioFormat=' + audioFormat);
    if (!url) return fail(res, 400, 'url query param required');
    try {
      const parsed = await parseMedia(url, { quality });
      const { video, audio } = pickFormats(parsed, quality);
      // Ascending quality labels actually servable for this video via the
      // route in use (HLS variant heights capped at 1080p, or direct-format
      // heights on the fallback route), e.g. ["240p","480p","720p","1080p"].
      const availableQualities = availableQualitiesFor(parsed);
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
        audioFormat,
        mp3Bitrate: audioFormat === 'mp3' ? mp3BitrateFor(audio, audioQuality) : null,
        video, audio,
        hls: parsed.hls || null,
        title: parsed.title,
        thumbnail: parsed.thumbnail || null,
        author: parsed.author,
        duration: formatDuration(parsed.duration),
        durationSeconds: parsed.duration,
        clientUsed: parsed.clientUsed,
        availableQualities,
        createdAt: now,
        expiresAt: new Date(now.getTime() + tokenStore.ttlMs),
      };
      await tokenStore.saveToken(token, entry);
      const base = `${req.protocol}://${req.get('host')}`;
      ok(res, {
        title: parsed.title,
        thumbnail: parsed.thumbnail || null,
        author: parsed.author,
        duration: formatDuration(parsed.duration),
        durationSeconds: parsed.duration,
        clientUsed: parsed.clientUsed,
        usedCookies: parsed.usedCookies,
        probe: parsed.probe || null,
        hls: parsed.hls ? { height: parsed.hls.height, codecs: parsed.hls.codecs, segments: parsed.hls.segments } : null,
        // Every quality this video can actually be served at (ascending),
        // so clients can build a quality picker without guessing. The HLS
        // route caps at 1080p, so 2160p is never advertised there.
        availableQualities,
        // When the HLS route is used, report the actual HLS height (the
        // direct-format pick can overstate it, e.g. 2160p requested but the
        // HLS manifest tops out at 1080p). Exact size is only known after
        // muxing (HLS bandwidth is a peak figure, not an average), so
        // sizeBytes is null on this route rather than a wrong estimate.
        video: (() => {
          // HLS has no exact size up front (segments are fetched then
          // muxed), so estimate from the variant bandwidth x duration,
          // plus the audio track, instead of returning null.
          const estBytes = parsed.hls && parsed.hls.bandwidth && parsed.duration
            ? Math.round(parsed.hls.bandwidth * parsed.duration / 8) + (audio?.sizeBytes || 0)
            : null;
          const sizeBytes = parsed.hls ? estBytes : (video ? video.sizeBytes : null);
          if (!parsed.hls && !video) return null;
          return {
            quality: parsed.hls ? `${parsed.hls.height}p` : video.quality,
            format: 'mp4',
            size: formatBytes(sizeBytes),
            sizeBytes,
            ...(parsed.hls ? { sizeEstimated: true } : {}),
            itag: video ? video.itag : null,
          };
        })(),
        // With audioQuality set, the file is re-encoded at that bitrate;
        // MP3 is always transcoded (at the source bitrate, clamped to
        // 64-128 kbps, unless audioQuality says otherwise). Report the
        // effective bitrate and format (sourceQuality is what YouTube
        // actually provides, typically ~128-160 kbps). Plain M4A with no
        // audioQuality is the best source audio untouched.
        audio: (() => {
          const sizeBytes = (audioQuality || audioFormat === 'mp3')
            ? (parsed.duration ? Math.round((audioFormat === 'mp3' ? entry.mp3Bitrate : audioQuality) * 1000 * parsed.duration / 8) : null)
            : (audio ? audio.sizeBytes : null);
          if (!audio && !audioQuality && audioFormat !== 'mp3') return null;
          return (audioQuality || audioFormat === 'mp3')
            ? { quality: `${audioFormat === 'mp3' ? entry.mp3Bitrate : audioQuality}kbps`, format: audioFormat,
                size: formatBytes(sizeBytes), sizeBytes,
                sourceQuality: audio ? audio.quality : null }
            : { quality: audio.quality, format: 'm4a', size: formatBytes(sizeBytes), sizeBytes, itag: audio.itag };
        })(),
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
        tokenExpiresAt: formatInTimezone(entry.expiresAt),
        timezone: TIMEZONE,
        tokenExpiresInMinutes: tokenStore.ttlMs / 60000,
      });
    } catch (e) {
      console.log('/api/dl FAILED: ' + errDetail(e));
      fail(res, e.botChecked ? 503 : 500, errDetail(e), {
        ...(e.botChecked ? { botChecked: true, retryAfterSeconds: 120 } : {}),
        ...(Array.isArray(e.attempts) ? { attempts: e.attempts } : {}),
      });
    }
  });

  // Build the file for a token. kind: 'video' and 'mux' both produce the
  // muxed MP4 (video + sound); 'audio' produces audio-only M4A or MP3.
  async function buildDownload(entry, kind, tmp) {
    const safe = (entry.title || 'video').replace(/[^\w\- ]+/g, '').trim() || 'video';
    if (kind === 'audio') {
      // Format chosen at /api/dl time (stored in the token): 'm4a'
      // (default) or 'mp3'. Old tokens without the field are M4A.
      const audioFormat = entry.audioFormat === 'mp3' ? 'mp3' : 'm4a';
      let src;
      if (entry.hls) {
        const playlistUrl = entry.hls.audioVariantUrl || entry.hls.variantUrl;
        console.log(`audio: route=visionos-hls height=${entry.hls.height} playlist=${entry.hls.audioVariantUrl ? 'audio-rendition' : 'video-variant'} format=${audioFormat}`);
        src = pathMod.join(tmp, 'audio.ts');
        await downloadHlsPlaylist(playlistUrl, src, 'audio/hls');
      } else {
        const fmt = entry.audio;
        if (!fmt) throw new Error('No audio format stored for this token');
        console.log(`audio: route=direct-fallback client=${entry.clientUsed || 'unknown'} itag=${fmt.itag} format=${audioFormat}`);
        src = pathMod.join(tmp, `audio-src.${fmt.format}`);
        await downloadToFile(fmt, src, 'audio');
      }
      const out = pathMod.join(tmp, `audio.${audioFormat}`);
      const ff = ['-y', '-i', src, '-map', '0:a:0'];
      if (audioFormat === 'mp3') {
        const bitrate = entry.mp3Bitrate || mp3BitrateFor(entry.audio, entry.audioQuality);
        console.log(`audio: converting to MP3 ${bitrate}kbps`);
        ff.push('-c:a', 'libmp3lame', '-b:a', `${bitrate}k`);
      } else if (entry.audioQuality) {
        console.log(`audio: re-encoding to AAC ${entry.audioQuality}kbps`);
        ff.push('-c:a', 'aac', '-b:a', `${entry.audioQuality}k`, '-movflags', '+faststart');
      } else if (entry.hls || (entry.audio && entry.audio.format === 'm4a')) {
        console.log('audio: running ffmpeg remux to m4a');
        ff.push('-c', 'copy', '-movflags', '+faststart');
      } else {
        // Direct-fallback source is not AAC (e.g. Opus/WebM): encode to
        // AAC so the .m4a file really is M4A.
        console.log('audio: converting to AAC (source is not M4A)');
        ff.push('-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart');
      }
      ff.push(out);
      const t0 = Date.now();
      await execFileP('ffmpeg', ff, { timeout: 900000, maxBuffer: 16 * 1024 * 1024 });
      console.log(`audio: done (${audioFormat}, ffmpeg ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      return { file: out, filename: `${safe}.${audioFormat}` };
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
        const ext = pathMod.extname(built.file) || (kind === 'audio' ? `.${entry.audioFormat === 'mp3' ? 'mp3' : 'm4a'}` : '.mp4');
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
