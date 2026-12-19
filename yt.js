// YouTube downloader alternative — no yt-dlp, no VidsSave, no dependencies.
// Node 18+ (uses global fetch).
//
// How it works:
// - POSTs to YouTube's internal Innertube player API
//   (https://www.youtube.com/youtubei/v1/player) as an official client
//   (Android VR, iOS, Android, embedded players), trying each in order.
// - Cookie-free by default: public videos need no sign-in.
// - Optional cookie support: if YouTube blocks the request (bot check /
//   LOGIN_REQUIRED / HTTP 403) and cookies are configured, it retries
//   once with them. Configure via options or environment:
//     YOUTUBE_COOKIES_FILE=/path/to/cookies.txt   (Netscape format)
//     YOUTUBE_COOKIE_HEADER="name=value; name2=value2"
//   Use a spare Google account for cookies, never your main one, and
//   never share the cookie file — it is effectively a login session.
//
// Notes:
// - YouTube does not serve MP3. Audio comes as M4A (AAC) or WebM (Opus);
//   convert with ffmpeg if you truly need .mp3.
// - Combined MP4 (video+audio in one file) usually tops out at 720p.
//   Higher qualities are video-only adaptive streams (hasAudio: false)
//   and must be muxed with an audio stream (e.g. ffmpeg).
// - Download URLs expire (see expiresInSeconds) and are IP-bound.
// - API download tokens are stored in MongoDB (MONGODB_URI env, default
//   mongodb://127.0.0.1:27017/yt-dl) with a 15-minute TTL, so links keep
//   working across server restarts. If MongoDB is unreachable the server
//   falls back to in-memory tokens and logs a warning.
// - Some clients return signatureCipher instead of a direct URL; those
//   formats are reported with downloadUrl: null / needsDecipher: true,
//   and the parser prefers clients that return direct URLs.
//
// Usage (CommonJS, works in Termux):
//   const { parseMedia, downloadBest } = require('./youtube-innertube.js');
//   const parsed = await parseMedia('https://www.youtube.com/watch?v=...');
//   const best = await downloadBest('https://youtu.be/...');
//
// Termux setup:
//   pkg update && pkg install nodejs
//   node youtube-innertube.js "https://www.youtube.com/watch?v=..."
//
// Optional cookies fallback (spare Google account only):
//   Put a Netscape cookies.txt next to this file named cookies.txt,
//   or set YOUTUBE_COOKIES_FILE=/path/to/cookies.txt
//   The code auto-detects ./cookies.txt and only uses it if the
//   cookie-free attempt is blocked.

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const PLAYER_URL =
  'https://www.youtube.com/youtubei/v1/player' +
  '?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8&prettyPrint=false';

const CLIENTS = [
  {
    name: 'ANDROID_VR',
    userAgent:
      'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; en_US; Quest 3; Build/SQ3A.220605.009.A1) gzip',
    context: {
      clientName: 'ANDROID_VR',
      clientVersion: '1.60.19',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      osName: 'Android',
      osVersion: '12L',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'IOS',
    userAgent:
      'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    context: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iOS',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'ANDROID',
    userAgent:
      'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
    context: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      osName: 'Android',
      osVersion: '14',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'WEB_EMBEDDED_PLAYER',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    context: {
      clientName: 'WEB_EMBEDDED_PLAYER',
      clientVersion: '1.20250219.01.00',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    userAgent:
      'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebkit/538.1 ' +
      '(KHTML, like Gecko) SamsungBrowser/3.0 TV Safari/538.1',
    context: {
      clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
      clientVersion: '2.0',
      hl: 'en',
      gl: 'US',
    },
  },
];

const CLIENT_ORDER = ['ANDROID_VR','ANDROID','WEB_EMBEDDED_PLAYER','TVHTML5_SIMPLY_EMBEDDED_PLAYER','IOS'];
CLIENTS.sort((a,b) => CLIENT_ORDER.indexOf(a.name) - CLIENT_ORDER.indexOf(b.name));

function extractVideoId(input) {
  if (!input || typeof input !== 'string') return null;
  const value = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www\.|m\.|music\.)/, '');
  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0];
    return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null;
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const v = url.searchParams.get('v');
    if (/^[A-Za-z0-9_-]{11}$/.test(v || '')) return v;
    const parts = url.pathname.split('/').filter(Boolean);
    if (['shorts', 'live', 'embed', 'v'].includes(parts[0])) {
      return /^[A-Za-z0-9_-]{11}$/.test(parts[1] || '') ? parts[1] : null;
    }
  }
  return null;
}

// ---- Optional cookies -----------------------------------------------------

function parseCookiesTxt(text) {
  const cookies = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) {
      continue;
    }
    const parts = line.replace(/^#HttpOnly_/, '').split('\t');
    if (parts.length < 7) continue;
    const [domain, , , , , name, ...rest] = parts;
    if (!/(^|\.)youtube\.com$|(^|\.)google\.com$/.test(domain)) continue;
    cookies.set(name, rest.join('\t'));
  }
  return cookies;
}

function cookieHeaderFromMap(cookies) {
  return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function sapisidHash(cookies) {
  const sapisid =
    cookies.get('SAPISID') ||
    cookies.get('__Secure-3PAPISID') ||
    cookies.get('__Secure-1PAPISID');
  if (!sapisid) return null;
  const ts = Math.floor(Date.now() / 1000);
  const hash = crypto
    .createHash('sha1')
    .update(`${ts} ${sapisid} https://www.youtube.com`)
    .digest('hex');
  return `SAPISIDHASH ${ts}_${hash}`;
}

async function loadCookies(options = {}) {
  if (options.cookieHeader) {
    const cookies = new Map(
      options.cookieHeader
        .split(';')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const i = p.indexOf('=');
          return [p.slice(0, i), p.slice(i + 1)];
        })
    );
    return cookies.size ? cookies : null;
  }
  const file =
    options.cookiesFile ||
    process.env.YOUTUBE_COOKIES_FILE ||
    path.join(__dirname, 'cookies.txt');
  try {
    const cookies = parseCookiesTxt(await fs.readFile(file, 'utf8'));
    if (cookies.size) return cookies;
  } catch {
    // No cookies file — cookie-free mode, which is the default.
  }
  if (process.env.YOUTUBE_COOKIE_HEADER) {
    return loadCookies({ cookieHeader: process.env.YOUTUBE_COOKIE_HEADER });
  }
  return null;
}

// ---- Player request -------------------------------------------------------

function errDetail(e) {
  const c = e && e.cause;
  return e.message + (c ? ' [' + (c.code || c.message || c) + ']' : '');
}

async function fetchPlayer(videoId, client, cookies) {
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': client.userAgent,
    'X-YouTube-Client-Name': client.context.clientName,
    'X-YouTube-Client-Version': client.context.clientVersion,
    Origin: 'https://www.youtube.com',
    Referer: `https://www.youtube.com/watch?v=${videoId}`,
  };
  if (cookies) {
    headers.Cookie = cookieHeaderFromMap(cookies);
    const auth = sapisidHash(cookies);
    if (auth) headers.Authorization = auth;
  }

  const res = await fetch(PLAYER_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers,
    body: JSON.stringify({
      videoId,
      context: { client: client.context },
      playbackContext: {
        contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' },
      },
      racyCheckOk: true,
      contentCheckOk: true,
    }),
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON (often a bot-check HTML page).
  }
  return { httpStatus: res.status, json, rawText: text };
}

function isBlocked(result) {
  if (result.httpStatus === 401 || result.httpStatus === 403) return true;
  const status = result.json?.playabilityStatus?.status;
  const reason = (
    result.json?.playabilityStatus?.reason || ''
  ).toLowerCase();
  return (
    status === 'LOGIN_REQUIRED' ||
    reason.includes('not a bot') ||
    reason.includes('sign in')
  );
}

// ---- Format mapping -------------------------------------------------------

function formatExtension(mimeType = '') {
  if (mimeType.startsWith('video/mp4')) return 'mp4';
  if (mimeType.startsWith('video/webm')) return 'webm';
  if (mimeType.startsWith('audio/mp4')) return 'm4a';
  if (mimeType.startsWith('audio/webm')) return 'webm';
  if (mimeType.startsWith('audio/')) return mimeType.split('/')[1].split(';')[0];
  return 'mp4';
}

function mapFormat(f, combined) {
  const isAudio = (f.mimeType || '').startsWith('audio/');
  const quality = isAudio
    ? `${Math.round((f.bitrate || 0) / 1000)}kbps`
    : f.qualityLabel || (f.height ? `${f.height}p` : f.quality || 'Default');
  return {
    itag: f.itag,
    quality,
    format: formatExtension(f.mimeType),
    type: isAudio ? 'audio' : 'video',
    mimeType: f.mimeType || null,
    width: f.width || null,
    height: f.height || null,
    fps: f.fps || null,
    bitrate: f.bitrate || 0,
    sizeBytes: f.contentLength ? Number(f.contentLength) : 0,
    hasAudio: combined || isAudio,
    hasVideo: !isAudio,
    downloadUrl: f.url || null,
    needsDecipher: !f.url && Boolean(f.signatureCipher || f.cipher),
  };
}

function parsePlayerResponse(json, sourceUrl, clientName, usedCookies) {
  const details = json.videoDetails || {};
  const streaming = json.streamingData || {};
  const combined = (streaming.formats || []).map((f) => mapFormat(f, true));
  const adaptive = (streaming.adaptiveFormats || []).map((f) =>
    mapFormat(f, false)
  );
  const all = [...combined, ...adaptive];

  const byHeightDesc = (a, b) =>
    (b.height || 0) - (a.height || 0) || b.bitrate - a.bitrate;
  const videos = all.filter((f) => f.type === 'video').sort(byHeightDesc);
  const audios = all
    .filter((f) => f.type === 'audio')
    .sort((a, b) => b.bitrate - a.bitrate);

  const thumbnails = details.thumbnail?.thumbnails || [];
  return {
    sourceUrl,
    videoId: details.videoId || null,
    title: details.title || '',
    author: details.author || '',
    duration: details.lengthSeconds ? Number(details.lengthSeconds) : 0,
    thumbnail: thumbnails.length
      ? thumbnails[thumbnails.length - 1].url
      : null,
    isLive: Boolean(details.isLiveContent),
    clientUsed: clientName,
    usedCookies,
    expiresInSeconds: streaming.expiresInSeconds
      ? Number(streaming.expiresInSeconds)
      : null,
    totalVideos: videos.length,
    totalAudios: audios.length,
    videos,
    audios,
  };
}

// ---- VISIONOS HLS route ----------------------------------------------------
// Verified on high-hawk 2026-12-19: ANDROID/IOS direct URLs are quota-capped
// (~10%) without a platform PO token, and a Web PO token from the bgutil
// provider does not unlock Android/iOS URLs. The VISIONOS client returns an
// HLS manifest whose segments download in full cookie-free, so it is tried
// first. The bgutil PO token provider runs on 127.0.0.1:4416 as a fallback
// for Web-client work.

const VISIONOS_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const POT_PROVIDER_URL = process.env.POT_PROVIDER_URL || 'http://127.0.0.1:4416';
let visitorDataCache = { value: null, expires: 0 };

async function getVisitorData(videoId) {
  if (visitorDataCache.value && visitorDataCache.expires > Date.now()) {
    return visitorDataCache.value;
  }
  const res = await fetch(PLAYER_URL + '&prettyPrint=false', {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', 'User-Agent': VISIONOS_UA },
    body: JSON.stringify({
      videoId,
      context: { client: { clientName: 'WEB', clientVersion: '2.20250219.01.00', hl: 'en', gl: 'US' } },
    }),
  });
  const json = await res.json().catch(() => null);
  let visitorData = json?.responseContext?.visitorData || null;
  if (visitorData) {
    try { visitorData = decodeURIComponent(visitorData); } catch { /* keep raw */ }
    visitorDataCache = { value: visitorData, expires: Date.now() + 3600e3 };
  }
  return visitorData;
}

async function fetchVisionosPlayer(videoId) {
  const visitorData = await getVisitorData(videoId);
  const client = {
    clientName: 'VISIONOS', clientVersion: '1.02', clientScreen: 'WATCH',
    userAgent: VISIONOS_UA, deviceMake: 'Apple', deviceModel: 'RealityDevice17,1',
    osName: 'visionOS', osVersion: '26.5.23O471', hl: 'en', gl: 'US', timeZone: 'UTC',
    ...(visitorData ? { visitorData } : {}),
  };
  const res = await fetch(PLAYER_URL + '&prettyPrint=false', {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: {
      'Content-Type': 'application/json', 'User-Agent': VISIONOS_UA,
      'X-YouTube-Client-Name': '101', 'X-YouTube-Client-Version': '1.02',
      ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
      Origin: 'https://www.youtube.com', Referer: 'https://www.youtube.com/tv',
    },
    body: JSON.stringify({
      videoId, context: { client },
      playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
      racyCheckOk: true, contentCheckOk: true,
    }),
  });
  const json = await res.json().catch(() => null);
  return { httpStatus: res.status, json };
}

function parseHlsVariants(masterText) {
  const lines = masterText.split('\n');
  const audioGroups = {};
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-MEDIA') || !line.includes('TYPE=AUDIO')) continue;
    const group = (line.match(/GROUP-ID="([^"]+)"/) || [])[1];
    const uri = (line.match(/URI="([^"]+)"/) || [])[1];
    if (group && uri) audioGroups[group] = uri;
  }
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const bw = Number((lines[i].match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
    const resMatch = lines[i].match(/RESOLUTION=(\d+)x(\d+)/);
    const audioGroup = (lines[i].match(/AUDIO="([^"]+)"/) || [])[1];
    variants.push({
      bandwidth: bw,
      height: resMatch ? Number(resMatch[2]) : 0,
      codecs: (lines[i].match(/CODECS="([^"]+)"/) || [])[1] || '',
      url: (lines[i + 1] || '').trim(),
      audioUrl: audioGroup ? audioGroups[audioGroup] || null : null,
    });
  }
  return variants.filter(v => v.url.startsWith('http'));
}

function pickHlsVariant(variants, quality) {
  const under = variants.filter(v => v.height && v.height <= quality);
  const pool = under.length ? under : variants;
  // Prefer H.264 (avc1) for MP4 compatibility, then highest bandwidth.
  return pool.slice().sort((a, b) =>
    (b.codecs.includes('avc1') - a.codecs.includes('avc1')) ||
    (b.height - a.height) || (b.bandwidth - a.bandwidth))[0] || null;
}

async function probeHlsVariant(variantUrl) {
  const mediaRes = await fetch(variantUrl, {
    signal: AbortSignal.timeout(20000), headers: { 'User-Agent': VISIONOS_UA },
  });
  if (!mediaRes.ok) return { ok: false, detail: `hls playlist HTTP ${mediaRes.status}` };
  const media = await mediaRes.text();
  const segs = media.split('\n').filter(l => l.startsWith('http'));
  if (!segs.length) return { ok: false, detail: 'hls playlist has no segments' };
  const last = await fetch(segs[segs.length - 1], {
    signal: AbortSignal.timeout(30000), headers: { 'User-Agent': VISIONOS_UA },
  });
  const buf = Buffer.from(await last.arrayBuffer());
  return {
    ok: last.ok && buf.length > 0,
    segments: segs.length,
    detail: `hls last segment ${segs.length - 1}/${segs.length - 1} HTTP ${last.status} ${buf.length}B`,
  };
}

async function tryVisionosHls(url, videoId, quality, attempts) {
  console.log('trying cookie-free/VISIONOS (HLS) ...');
  const result = await fetchVisionosPlayer(videoId);
  const status = result.json?.playabilityStatus?.status;
  const reason = result.json?.playabilityStatus?.reason || '';
  attempts.push(`cookie-free/VISIONOS: HTTP ${result.httpStatus}${status ? ' ' + status : ''}${reason ? ' (' + reason + ')' : ''}`);
  if (status !== 'OK') return null;
  const manifestUrl = result.json?.streamingData?.hlsManifestUrl;
  if (!manifestUrl) { attempts.push('cookie-free/VISIONOS: no hlsManifestUrl'); return null; }
  const masterRes = await fetch(manifestUrl, {
    signal: AbortSignal.timeout(20000), headers: { 'User-Agent': VISIONOS_UA },
  });
  if (!masterRes.ok) { attempts.push(`cookie-free/VISIONOS: hls master HTTP ${masterRes.status}`); return null; }
  const variant = pickHlsVariant(parseHlsVariants(await masterRes.text()), quality);
  if (!variant) { attempts.push('cookie-free/VISIONOS: no hls variant'); return null; }
  const probe = await probeHlsVariant(variant.url);
  console.log('cookie-free/VISIONOS probe: ' + probe.detail);
  attempts.push('cookie-free/VISIONOS probe: ' + probe.detail);
  if (!probe.ok) return null;
  const parsed = parsePlayerResponse(result.json, url.trim(), 'VISIONOS', false);
  parsed.hls = { manifestUrl, variantUrl: variant.url, audioVariantUrl: variant.audioUrl, height: variant.height, codecs: variant.codecs, bandwidth: variant.bandwidth, segments: probe.segments };
  parsed.probe = probe;
  return parsed;
}

// ---- Public API -----------------------------------------------------------

async function parseMedia(url, options = {}) {
  const videoId = extractVideoId(url);
  if (!videoId) throw new Error('Valid YouTube URL or video ID is required');

  const attempts = [];
  if (!options.skipHls) {
    try {
      const hlsParsed = await tryVisionosHls(url, videoId, options.quality || 720, attempts);
      if (hlsParsed) return hlsParsed;
    } catch (e) {
      const msg = 'cookie-free/VISIONOS error: ' + errDetail(e);
      attempts.push(msg);
      console.log(msg);
    }
  }

  const cookies = await loadCookies(options);
  // Cookie-free first; cookies only as a retry if blocked (or forced).
  const passes = options.forceCookies && cookies
    ? [{ cookies, label: 'cookies' }]
    : [
        { cookies: null, label: 'cookie-free' },
        ...(cookies ? [{ cookies, label: 'cookies' }] : []),
      ];

  let bestCipherOnly = null;

  for (const pass of passes) {
    let blocked = false;
    for (const client of CLIENTS) {
      console.log('trying ' + pass.label + '/' + client.name + ' ...');
      let result = null;
      for (let attempt = 1; attempt <= 2 && !result; attempt++) {
        try {
          result = await fetchPlayer(videoId, client, pass.cookies);
        } catch (e) {
          const msg = pass.label + '/' + client.name + ' fetch error (try ' + attempt + '): ' + errDetail(e);
          attempts.push(msg);
          console.log(msg);
          if (attempt < 2) await new Promise(r => setTimeout(r, 1000));
        }
      }
      if (!result) { blocked = true; continue; }
      const status = result.json?.playabilityStatus?.status;
      const reason = result.json?.playabilityStatus?.reason || '';
      attempts.push(
        `${pass.label}/${client.name}: HTTP ${result.httpStatus}` +
          (status ? ` ${status}` : '') +
          (reason ? ` (${reason})` : '')
      );

      if (isBlocked(result)) {
        blocked = true;
        continue;
      }
      if (status && status !== 'OK') continue;

      const parsed = parsePlayerResponse(
        result.json || {},
        url.trim(),
        client.name,
        Boolean(pass.cookies)
      );
      const direct = [...parsed.videos, ...parsed.audios].filter(
        (f) => f.downloadUrl
      );
      if (direct.length) {
        const pick = pickFormats(parsed, 720);
        if (pick.video && pick.audio) {
          const probe = await deepProbe(pick.video, pick.audio);
          console.log(pass.label + '/' + client.name + ' probe: ' + probe.detail);
          attempts.push(pass.label + '/' + client.name + ' probe: ' + probe.detail);
          if (probe.ok) { parsed.probe = probe; return parsed; }
          blocked = true;
          continue;
        }
        return parsed;
      }
      if (parsed.videos.length || parsed.audios.length) {
        bestCipherOnly = bestCipherOnly || parsed;
      }
    }
    // Only fall through to the cookie pass if we were actually blocked.
    if (!blocked && bestCipherOnly) break;
    if (!blocked) break;
  }

  if (bestCipherOnly) return bestCipherOnly;

  const hint = cookies
    ? 'Even with cookies YouTube refused; they may be expired, or this IP is flagged.'
    : 'If this is a server/datacenter IP, YouTube is likely bot-blocking it. ' +
      'Run from a residential connection, or configure optional cookies ' +
      'from a spare Google account (YOUTUBE_COOKIES_FILE).';
  throw new Error(
    `Could not parse video. Attempts: ${attempts.join('; ')}. ${hint}`
  );
}

async function downloadBest(url, options = {}) {
  const parsed = await parseMedia(url, options);
  const directVideos = parsed.videos.filter((v) => v.downloadUrl);
  const directAudios = parsed.audios.filter((a) => a.downloadUrl);

  // Prefer a combined MP4 (plays as-is); fall back to best video-only.
  const bestVideo =
    directVideos.find((v) => v.format === 'mp4' && v.hasAudio) ||
    directVideos.find((v) => v.hasAudio) ||
    directVideos[0] ||
    null;
  // YouTube has no MP3; M4A is the closest native audio.
  const bestAudio =
    directAudios.find((a) => a.format === 'm4a') || directAudios[0] || null;

  return {
    title: parsed.title,
    author: parsed.author,
    duration: parsed.duration,
    thumbnail: parsed.thumbnail,
    clientUsed: parsed.clientUsed,
    usedCookies: parsed.usedCookies,
    expiresInSeconds: parsed.expiresInSeconds,
    bestVideo,
    bestAudio,
  };
}

// ---- Format picking + deep probe (patch 3) --------------------------------

function pickFormats(parsed, quality) {
  const videos = parsed.videos.filter(v => v.downloadUrl && !v.hasAudio);
  const audios = parsed.audios.filter(a => a.downloadUrl);
  const mp4 = videos.filter(v => v.format === 'mp4');
  const pool = mp4.length ? mp4 : videos;
  const under = pool.filter(v => (v.height || 0) <= quality);
  const video = (under.length ? under : pool)
    .slice()
    .sort((a, b) => (b.height || 0) - (a.height || 0) || b.bitrate - a.bitrate)[0] || null;
  const audio = audios.find(a => a.format === 'm4a') || audios[0] || null;
  return { video, audio };
}

async function probeRange(fmt, start, label) {
  const end = start + 1023;
  const res = await fetch(fmt.downloadUrl, {
    signal: AbortSignal.timeout(20000),
    headers: {
      Range: `bytes=${start}-${end}`,
      'User-Agent': 'Mozilla/5.0',
      Referer: 'https://www.youtube.com/',
      Origin: 'https://www.youtube.com',
    },
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const ok = (res.status === 200 || res.status === 206) && buf.length > 0;
  return { ok, detail: `${label} HTTP ${res.status} ${buf.length}B @${start}` };
}

async function deepProbe(video, audio) {
  try {
    const a = await probeRange(audio, 0, 'audio');
    if (!a.ok) return { ok: false, detail: a.detail };
    const size = video.sizeBytes || 0;
    const start = size > 21 * 1024 * 1024 ? 20 * 1024 * 1024 : 0;
    const v = await probeRange(video, start, 'video');
    return { ok: v.ok, detail: a.detail + '; ' + v.detail };
  } catch (e) {
    return { ok: false, detail: 'probe error: ' + errDetail(e) };
  }
}

// ---- Chunked download ------------------------------------------------------

const CHUNK = 4 * 1024 * 1024;

async function fetchChunk(url, start, end) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(60000),
        headers: {
          Range: `bytes=${start}-${end}`,
          'User-Agent': 'Mozilla/5.0',
          Referer: 'https://www.youtube.com/',
          Origin: 'https://www.youtube.com',
        },
      });
      if (res.status !== 200 && res.status !== 206) {
        throw new Error(`HTTP ${res.status} at byte ${start}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      console.log(`chunk @${start} try ${attempt} failed: ${errDetail(e)}`);
      if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
  throw lastErr;
}

async function downloadToFile(fmt, dest, label) {
  const fsp = require('node:fs/promises');
  const size = fmt.sizeBytes || 0;
  console.log(`${label}: downloading ${size} bytes -> ${dest}`);
  const fh = await fsp.open(dest, 'w');
  let written = 0;
  try {
    if (size > 0) {
      for (let start = 0; start < size; start += CHUNK) {
        const end = Math.min(start + CHUNK - 1, size - 1);
        const buf = await fetchChunk(fmt.downloadUrl, start, end);
        await fh.write(buf);
        written += buf.length;
      }
    } else {
      const res = await fetch(fmt.downloadUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.youtube.com/' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      await fh.write(buf);
      written = buf.length;
    }
  } finally {
    await fh.close();
  }
  console.log(`${label}: done ${written} bytes`);
  return written;
}

async function downloadHlsPlaylist(playlistUrl, dest, label) {
  const fsp = require('node:fs/promises');
  const res = await fetch(playlistUrl, {
    signal: AbortSignal.timeout(20000), headers: { 'User-Agent': VISIONOS_UA },
  });
  if (!res.ok) throw new Error(`${label} playlist HTTP ${res.status}`);
  const text = await res.text();
  const segs = text.split('\n').filter(l => l.startsWith('http'));
  if (!segs.length) throw new Error(`${label} playlist has no segments`);
  console.log(`${label}: downloading ${segs.length} HLS segments`);
  const fh = await fsp.open(dest, 'w');
  let written = 0;
  try {
    for (let i = 0; i < segs.length; i++) {
      let buf = null;
      let lastErr;
      for (let attempt = 1; attempt <= 3 && !buf; attempt++) {
        try {
          const r = await fetch(segs[i], {
            signal: AbortSignal.timeout(60000), headers: { 'User-Agent': VISIONOS_UA },
          });
          if (!r.ok) throw new Error(`HTTP ${r.status} segment ${i}`);
          buf = Buffer.from(await r.arrayBuffer());
        } catch (e) {
          lastErr = e;
          console.log(`${label} segment ${i} try ${attempt} failed: ${errDetail(e)}`);
          if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
        }
      }
      if (!buf) throw lastErr;
      await fh.write(buf);
      written += buf.length;
    }
  } finally {
    await fh.close();
  }
  console.log(`${label}: done ${written} bytes from ${segs.length} segments`);
  return written;
}

// ---- Express API -----------------------------------------------------------

function startServer(port = 3000) {
  const express = require('express');
  const os = require('node:os');
  const pathMod = require('node:path');
  const fsp = require('node:fs/promises');
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const execFileP = promisify(execFile);
  const app = express();
  app.set('trust proxy', 'loopback');

  // ---- Download token store (MongoDB, 15-minute TTL) ---------------------
  // Tokens are stored in MongoDB so download links survive a server
  // restart. A TTL index on expiresAt deletes each token 15 minutes after
  // it was created; after that the link is rejected as expired. The
  // underlying Google stream/HLS URLs also expire, so if a stored entry's
  // URLs go stale before the token does, the download handler re-resolves
  // them from the stored video ID once before failing.
  // Connection: MONGODB_URI env var (local MongoDB or a cloud URI such as
  // MongoDB Atlas). Default: mongodb://127.0.0.1:27017/yt-dl
  // If MongoDB is unreachable, tokens fall back to an in-memory Map (lost
  // on restart) and a warning is logged, so the API still works.
  const TOKEN_TTL_MS = 15 * 60 * 1000;
  const memoryTokens = new Map();
  let mongoCollection = null;
  let tokenStoreKind = 'memory';

  function redactMongoUri(uri) {
    try {
      const u = new URL(uri);
      return `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
      return '(unparseable MONGODB_URI)';
    }
  }

  async function initTokenStore() {
    const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/yt-dl';
    try {
      const { MongoClient } = require('mongodb');
      const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
      await client.connect();
      let dbName = 'yt-dl';
      try {
        const fromUri = new URL(uri).pathname.replace(/^\//, '');
        if (fromUri) dbName = decodeURIComponent(fromUri);
      } catch { /* keep default db name */ }
      mongoCollection = client.db(dbName).collection('download_tokens');
      await mongoCollection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
      tokenStoreKind = 'mongodb';
      console.log(`token store: MongoDB connected (${redactMongoUri(uri)}), TTL ${TOKEN_TTL_MS / 60000} minutes`);
    } catch (e) {
      mongoCollection = null;
      tokenStoreKind = 'memory';
      console.log(`WARNING: MongoDB unreachable at ${redactMongoUri(uri)} (${errDetail(e)}); ` +
        'falling back to in-memory tokens (links will not survive a restart)');
    }
  }
  const tokenStoreReady = initTokenStore();

  async function saveToken(token, entry) {
    await tokenStoreReady;
    if (mongoCollection) {
      try {
        await mongoCollection.replaceOne({ _id: token }, { _id: token, ...entry }, { upsert: true });
        return;
      } catch (e) {
        console.log('WARNING: MongoDB token save failed, using memory: ' + errDetail(e));
      }
    }
    memoryTokens.set(token, entry);
  }

  async function loadToken(token) {
    await tokenStoreReady;
    if (mongoCollection) {
      try {
        const doc = await mongoCollection.findOne({ _id: token });
        if (doc) return doc;
      } catch (e) {
        console.log('WARNING: MongoDB token lookup failed, checking memory: ' + errDetail(e));
      }
    }
    return memoryTokens.get(token) || null;
  }

  async function updateToken(token, patch) {
    if (mongoCollection) {
      try {
        await mongoCollection.updateOne({ _id: token }, { $set: patch });
        return;
      } catch (e) {
        console.log('WARNING: MongoDB token update failed: ' + errDetail(e));
      }
    }
    const entry = memoryTokens.get(token);
    if (entry) Object.assign(entry, patch);
  }

  app.get('/health', async (req, res) => {
    await tokenStoreReady;
    let potProvider = 'unreachable';
    try {
      const r = await fetch(POT_PROVIDER_URL + '/ping', { signal: AbortSignal.timeout(2000) });
      if (r.ok) potProvider = await r.json();
    } catch { /* provider optional */ }
    res.json({ ok: true, potProvider, tokenStore: tokenStoreKind, tokenTtlMinutes: TOKEN_TTL_MS / 60000 });
  });

  app.get('/api/dl', async (req, res) => {
    const url = req.query.url;
    const quality = parseInt(req.query.quality, 10) || 720;
    console.log('/api/dl url=' + url + ' quality=' + quality);
    if (!url) return res.status(400).json({ error: 'url query param required' });
    try {
      const parsed = await parseMedia(url, { quality });
      const { video, audio } = pickFormats(parsed, quality);
      if (!parsed.hls && (!video || !audio)) {
        return res.status(502).json({ error: 'No direct video/audio formats', clientUsed: parsed.clientUsed });
      }
      const token = crypto.randomBytes(16).toString('hex');
      const now = new Date();
      const entry = {
        videoId: parsed.videoId || extractVideoId(url),
        sourceUrl: url,
        quality,
        video, audio,
        hls: parsed.hls || null,
        title: parsed.title,
        author: parsed.author,
        duration: parsed.duration,
        clientUsed: parsed.clientUsed,
        createdAt: now,
        expiresAt: new Date(now.getTime() + TOKEN_TTL_MS),
      };
      await saveToken(token, entry);
      const base = `${req.protocol}://${req.get('host')}`;
      res.json({
        title: parsed.title,
        author: parsed.author,
        duration: parsed.duration,
        clientUsed: parsed.clientUsed,
        usedCookies: parsed.usedCookies,
        probe: parsed.probe || null,
        hls: parsed.hls ? { height: parsed.hls.height, codecs: parsed.hls.codecs, segments: parsed.hls.segments } : null,
        video: video ? { quality: video.quality, format: video.format, sizeBytes: video.sizeBytes, itag: video.itag } : null,
        audio: audio ? { quality: audio.quality, format: audio.format, sizeBytes: audio.sizeBytes, itag: audio.itag } : null,
        // videoUrl is the complete video WITH sound (muxed). There is no
        // muted video-only download anymore. downloadUrl is an alias.
        downloadUrl: `${base}/api/file/${token}/mux`,
        videoUrl: `${base}/api/file/${token}/video`,
        audioUrl: `${base}/api/file/${token}/audio`,
        tokenExpiresAt: entry.expiresAt.toISOString(),
        tokenExpiresInSeconds: TOKEN_TTL_MS / 1000,
      });
    } catch (e) {
      console.log('/api/dl FAILED: ' + errDetail(e));
      res.status(500).json({ error: errDetail(e) });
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
        console.log('audio: running ffmpeg remux to m4a');
        await execFileP('ffmpeg', ['-y', '-i', ts, '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', out], { timeout: 900000, maxBuffer: 16 * 1024 * 1024 });
        console.log('audio: done (visionos-hls)');
        return { file: out, filename: `${safe}.m4a` };
      }
      const fmt = entry.audio;
      if (!fmt) throw new Error('No audio format stored for this token');
      console.log(`audio: route=direct-fallback client=${entry.clientUsed || 'unknown'} itag=${fmt.itag}`);
      const dest = pathMod.join(tmp, `audio.${fmt.format}`);
      await downloadToFile(fmt, dest, 'audio');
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

  app.get('/api/file/:token/:kind', async (req, res) => {
    const kind = req.params.kind;
    if (!['video', 'audio', 'mux'].includes(kind)) {
      return res.status(400).json({ error: 'kind must be video, audio or mux' });
    }
    const entry = await loadToken(req.params.token);
    if (!entry) {
      return res.status(404).json({ error: 'Token not found' });
    }
    if (new Date(entry.expiresAt).getTime() <= Date.now()) {
      return res.status(410).json({ error: 'token expired' });
    }
    const tmpDirs = [];
    const cleanup = async () => {
      for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true });
    };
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
        await updateToken(req.params.token, {
          video, audio, hls: entry.hls, clientUsed: entry.clientUsed,
        });
        tmp = await fsp.mkdtemp(pathMod.join(os.tmpdir(), 'yt-'));
        tmpDirs.push(tmp);
        built = await buildDownload(entry, kind, tmp);
      }
      return res.download(built.file, built.filename, cleanup);
    } catch (e) {
      let msg = errDetail(e);
      if (!entry.hls && /HTTP 403/.test(msg)) {
        msg += ' (direct stream URL refused — quota-capped or expired, and no HLS route was available for this video)';
      }
      console.log(`/api/file/${kind} FAILED route=${entry.hls ? 'visionos-hls' : 'direct-fallback'}: ` + msg);
      await cleanup();
      if (!res.headersSent) res.status(500).json({ error: msg });
    }
  });

  const host = process.env.HOST || '0.0.0.0';
  return app.listen(port, host, () => {
    console.log(`yt.js listening on http://${host}:${port}`);
  });
}

module.exports = { parseMedia, downloadBest, extractVideoId, parseCookiesTxt, mapFormat, pickFormats, deepProbe, startServer };

if (require.main === module) {
  const port = parseInt(process.env.PORT, 10) || 3000;
  startServer(port);
}
