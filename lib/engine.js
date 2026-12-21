// YouTube downloader alternative — no yt-dlp, no VidsSave, no dependencies.
// Node 18+ (uses global fetch).
//
// How it works:
// - POSTs to YouTube's internal Innertube player API
//   (https://www.youtube.com/youtubei/v1/player) as an official client
//   (Android VR, iOS, Android, embedded players), trying each in order.
// - Cookie-free by default: public videos need no sign-in.
// - Optional cookie support: place a Netscape-format cookies.txt in this
//   lib/ folder (lib/cookies.txt) and the engine attaches those cookies to
//   Innertube player and stream/download requests, which can unlock
//   age-gated/restricted videos. Without the file, behavior is fully
//   cookie-free. Configure via options or environment:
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
//   mongodb://127.0.0.1:27017/yt-dl) with a short TTL (default 15 min), so links keep
//   working across server restarts. If MongoDB is unreachable the server
//   falls back to in-memory tokens and logs a warning.
// - Some clients return signatureCipher instead of a direct URL; those
//   formats are reported with downloadUrl: null / needsDecipher: true,
//   and the parser prefers clients that return direct URLs.
//
// Usage (CommonJS, works in Termux):
//   const { parseMedia, downloadBest } = require('./lib/engine');
//   const parsed = await parseMedia('https://www.youtube.com/watch?v=...');
//   const best = await downloadBest('https://youtu.be/...');
//
// Termux setup:
//   pkg update && pkg install nodejs
//   node index.js "https://www.youtube.com/watch?v=..."
//
// Optional cookies (throwaway Google account only — see README):
//   Put a Netscape cookies.txt in this lib/ folder (lib/cookies.txt),
//   or set YOUTUBE_COOKIES_FILE=/path/to/cookies.txt.
//   Never commit or share cookies.txt — it is a login session.


const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { extractVideoId, errDetail } = require('./helpers');

// Innertube API key: this is YouTube's public web-client key. It is embedded
// in YouTube's own web pages and shipped to every visitor's browser; it only
// identifies the client making the request. It is NOT tied to any Google
// account and is not a secret or credential, so it is safe to keep in source.
// Set INNERTUBE_API_KEY in the environment to override it if you prefer.
const INNERTUBE_API_KEY =
  process.env.INNERTUBE_API_KEY || 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';

const PLAYER_URL =
  'https://www.youtube.com/youtubei/v1/player' +
  '?key=' + INNERTUBE_API_KEY + '&prettyPrint=false';

// Proxy pool rotation (bot-check escape hatch).
// YouTube bot-checks datacenter IPs; it sees the server's real TCP
// source, and forwarding the visitor's IP in headers does not work.
// So: try direct first, and when bot-checked, rotate outbound requests
// through a free proxy pool (default: the user's own validated list at
// proxies.gifted.co.ke, refreshed every 5 minutes). Each retry uses a
// different proxy. Disable with PROXY_POOL=0; override the list with
// PROXY_POOL_URL (JSON {"proxies":["ip:port",...]} or plain ip:port lines).
const { AsyncLocalStorage } = require('node:async_hooks');
const proxyContext = new AsyncLocalStorage();
let undiciFetch = null;
let ProxyAgentClass = null;
try {
  ({ fetch: undiciFetch, ProxyAgent: ProxyAgentClass } = require('undici'));
} catch { /* undici optional; pool disabled without it */ }

const PROXY_POOL_ENABLED = process.env.PROXY_POOL !== '0' && Boolean(undiciFetch);
const PROXY_POOL_URL = process.env.PROXY_POOL_URL ||
  'https://proxies.gifted.co.ke/files/http.json';
const PROXY_POOL_TTL_MS = 5 * 60 * 1000;
let proxyPool = { list: [], index: 0, fetchedAt: 0 };

async function refreshProxyPool() {
  if (!PROXY_POOL_ENABLED) return [];
  if (proxyPool.list.length && Date.now() - proxyPool.fetchedAt < PROXY_POOL_TTL_MS) {
    return proxyPool.list;
  }
  try {
    const res = await fetch(PROXY_POOL_URL, { signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    let list = [];
    try {
      const json = JSON.parse(text);
      list = Array.isArray(json) ? json : (json.proxies || []);
    } catch {
      list = text.split('\n').map(l => l.trim()).filter(l => /^\d+\.\d+\.\d+\.\d+:\d+$/.test(l));
    }
    list = list.filter(x => typeof x === 'string' && x.includes(':'));
    // Shuffle so rotation does not always start from the same proxies.
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    if (list.length) {
      proxyPool = { list, index: 0, fetchedAt: Date.now() };
      console.log('Proxy pool refreshed: ' + list.length + ' proxies from ' + PROXY_POOL_URL);
    }
  } catch (e) {
    console.log('Proxy pool refresh failed: ' + errDetail(e));
  }
  return proxyPool.list;
}

async function nextPoolProxy() {
  const list = await refreshProxyPool();
  if (!list.length) return null;
  const proxy = list[proxyPool.index % list.length];
  proxyPool.index++;
  return proxy;
}

// All YouTube traffic goes through ytFetch. Inside a proxyContext with a
// proxy set, requests route through that proxy; otherwise direct.
async function ytFetch(url, opts = {}) {
  const proxy = proxyContext.getStore()?.proxy;
  if (proxy && undiciFetch) {
    return undiciFetch(url, { ...opts, dispatcher: new ProxyAgentClass('http://' + proxy) });
  }
  return fetch(url, opts);
}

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
  const candidates = [
    options.cookiesFile,
    process.env.YOUTUBE_COOKIES_FILE,
    path.join(__dirname, 'cookies.txt'),
    path.join(__dirname, '..', 'cookies.txt'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const cookies = parseCookiesTxt(await fs.readFile(file, 'utf8'));
      if (cookies.size) {
        if (!cookiesLogged) {
          cookiesLogged = true;
          console.log(`cookies: loaded ${cookies.size} cookies from ${path.basename(path.dirname(file))}/${path.basename(file)}`);
        }
        return cookies;
      }
    } catch {
      // No cookies file here — try the next location, else cookie-free.
    }
  }
  if (process.env.YOUTUBE_COOKIE_HEADER) {
    return loadCookies({ cookieHeader: process.env.YOUTUBE_COOKIE_HEADER });
  }
  return null;
}

let cookiesLogged = false;
let cookiesCachePromise = null;

// Cached cookie load for stream/download requests (lib/cookies.txt etc.).
function getCookies() {
  if (!cookiesCachePromise) cookiesCachePromise = loadCookies({});
  return cookiesCachePromise;
}

async function cookieHeaders() {
  const cookies = await getCookies().catch(() => null);
  return cookies && cookies.size ? { Cookie: cookieHeaderFromMap(cookies) } : {};
}

// ---- Player request -------------------------------------------------------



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

  const res = await ytFetch(PLAYER_URL, {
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
  const res = await ytFetch(PLAYER_URL + '&prettyPrint=false', {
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

async function fetchVisionosPlayer(videoId, cookies) {
  const visitorData = await getVisitorData(videoId);
  const client = {
    clientName: 'VISIONOS', clientVersion: '1.02', clientScreen: 'WATCH',
    userAgent: VISIONOS_UA, deviceMake: 'Apple', deviceModel: 'RealityDevice17,1',
    osName: 'visionOS', osVersion: '26.5.23O471', hl: 'en', gl: 'US', timeZone: 'UTC',
    ...(visitorData ? { visitorData } : {}),
  };
  const res = await ytFetch(PLAYER_URL + '&prettyPrint=false', {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: {
      'Content-Type': 'application/json', 'User-Agent': VISIONOS_UA,
      'X-YouTube-Client-Name': '101', 'X-YouTube-Client-Version': '1.02',
      ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
      ...(cookies ? { Cookie: cookieHeaderFromMap(cookies) } : {}),
      ...(cookies && sapisidHash(cookies) ? { Authorization: sapisidHash(cookies) } : {}),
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

// The VISIONOS HLS manifest tops out at 1080p (verified on 4K/8K videos),
// so availableQualities never advertises more than that on the HLS route,
// even if a higher variant ever appeared untested.
const HLS_MAX_HEIGHT = 1080;

// Heights -> ascending, de-duplicated quality labels: [720, 144, 720]
// becomes ["144p", "720p"]. Non-positive/missing heights are dropped.
function qualitiesFromHeights(heights, maxHeight = Infinity) {
  return [...new Set((heights || [])
    .map((h) => Math.round(Number(h)))
    .filter((h) => Number.isFinite(h) && h > 0 && h <= maxHeight))]
    .sort((a, b) => a - b)
    .map((h) => `${h}p`);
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
  const mediaRes = await ytFetch(variantUrl, {
    signal: AbortSignal.timeout(20000),
    headers: { 'User-Agent': VISIONOS_UA, ...(await cookieHeaders()) },
  });
  if (!mediaRes.ok) return { ok: false, detail: `hls playlist HTTP ${mediaRes.status}` };
  const media = await mediaRes.text();
  const segs = media.split('\n').filter(l => l.startsWith('http'));
  if (!segs.length) return { ok: false, detail: 'hls playlist has no segments' };
  const last = await ytFetch(segs[segs.length - 1], {
    signal: AbortSignal.timeout(30000),
    headers: { 'User-Agent': VISIONOS_UA, ...(await cookieHeaders()) },
  });
  const buf = Buffer.from(await last.arrayBuffer());
  return {
    ok: last.ok && buf.length > 0,
    segments: segs.length,
    detail: `hls last segment ${segs.length - 1}/${segs.length - 1} HTTP ${last.status} ${buf.length}B`,
  };
}

async function tryVisionosHls(url, videoId, quality, attempts, cookies) {
  const label = cookies ? 'cookies/VISIONOS' : 'cookie-free/VISIONOS';
  console.log('trying ' + label + ' (HLS) ...');
  const result = await fetchVisionosPlayer(videoId, cookies);
  const status = result.json?.playabilityStatus?.status;
  const reason = result.json?.playabilityStatus?.reason || '';
  attempts.push(`${label}: HTTP ${result.httpStatus}${status ? ' ' + status : ''}${reason ? ' (' + reason + ')' : ''}`);
  if (status !== 'OK') return null;
  const manifestUrl = result.json?.streamingData?.hlsManifestUrl;
  if (!manifestUrl) { attempts.push(label + ': no hlsManifestUrl'); return null; }
  const masterRes = await ytFetch(manifestUrl, {
    signal: AbortSignal.timeout(20000),
    headers: { 'User-Agent': VISIONOS_UA, ...(await cookieHeaders()) },
  });
  if (!masterRes.ok) { attempts.push(`${label}: hls master HTTP ${masterRes.status}`); return null; }
  const variants = parseHlsVariants(await masterRes.text());
  const variant = pickHlsVariant(variants, quality);
  if (!variant) { attempts.push('cookie-free/VISIONOS: no hls variant'); return null; }
  const probe = await probeHlsVariant(variant.url);
  console.log(label + ' probe: ' + probe.detail);
  attempts.push(label + ' probe: ' + probe.detail);
  if (!probe.ok) return null;
  const parsed = parsePlayerResponse(result.json, url.trim(), 'VISIONOS', Boolean(cookies));
  parsed.hls = { manifestUrl, variantUrl: variant.url, audioVariantUrl: variant.audioUrl, height: variant.height, codecs: variant.codecs, bandwidth: variant.bandwidth, segments: probe.segments };
  // True servable qualities on this route: the heights actually present in
  // the HLS master playlist (capped at 1080p, see HLS_MAX_HEIGHT). If some
  // variants carry the separate audio rendition, only heights with audio
  // count, since the served video is muxed video+sound.
  const withAudio = variants.filter((v) => v.audioUrl);
  const servable = withAudio.length ? withAudio : variants;
  parsed.availableQualities = qualitiesFromHeights(
    servable.map((v) => v.height), HLS_MAX_HEIGHT);
  parsed.probe = probe;
  return parsed;
}

// ---- Public API -----------------------------------------------------------

async function parseMedia(url, options = {}) {
  const videoId = extractVideoId(url);
  if (!videoId) throw new Error('Valid YouTube URL or video ID is required');

  const attempts = [];
  const cookies = await loadCookies(options);
  if (!options.skipHls) {
    // VISIONOS is the default route. It intermittently fails (bot check /
    // no manifest) and then succeeds on a plain retry, so retry it up to
    // VISIONOS_RETRIES times (default 5) with a fresh visitor session
    // before falling back to the other clients below.
    // With lib/cookies.txt present, try the signed-in HLS route first so
    // age-gated/restricted videos can work; then the cookie-free route.
    const retries = Math.max(1, parseInt(process.env.VISIONOS_RETRIES, 10) || 5);
    const hlsPasses = cookies ? [cookies, null] : [null];
    for (const hlsCookies of hlsPasses) {
      for (let attempt = 1; attempt <= retries; attempt++) {
        try {
          // First try direct; retries rotate through the proxy pool so a
          // bot-checked server IP does not doom every attempt.
          const proxy = attempt > 1 ? await nextPoolProxy() : null;
          if (proxy) {
            attempts.push('rotating via proxy ' + proxy);
            console.log('VISIONOS retry ' + attempt + ' via proxy ' + proxy);
          }
          const run = () => tryVisionosHls(url, videoId, options.quality || 720, attempts, hlsCookies);
          const hlsParsed = proxy ? await proxyContext.run({ proxy }, run) : await run();
          if (hlsParsed) return hlsParsed;
        } catch (e) {
          const msg = (hlsCookies ? 'cookies' : 'cookie-free') + '/VISIONOS error (try ' + attempt + '/' + retries + '): ' + errDetail(e);
          attempts.push(msg);
          console.log(msg);
        }
        if (attempt < retries) {
          // Fresh visitorData next try: a flagged session can be the cause.
          visitorDataCache = { value: null, expires: 0 };
          console.log('VISIONOS attempt ' + attempt + '/' + retries + ' failed, retrying...');
          await new Promise(r => setTimeout(r, 2000 * attempt));
        }
      }
    }
  }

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
      // Each fallback client gets CLIENT_RETRIES full tries (default 3):
      // fetch errors, blocked responses and failed probes all retry,
      // since YouTube's refusals are often intermittent per request.
      const clientRetries = Math.max(1, parseInt(process.env.CLIENT_RETRIES, 10) || 3);
      for (let attempt = 1; attempt <= clientRetries; attempt++) {
        console.log('trying ' + pass.label + '/' + client.name + ' (try ' + attempt + '/' + clientRetries + ') ...');
        let result = null;
        try {
          result = await fetchPlayer(videoId, client, pass.cookies);
        } catch (e) {
          const msg = pass.label + '/' + client.name + ' fetch error (try ' + attempt + '/' + clientRetries + '): ' + errDetail(e);
          attempts.push(msg);
          console.log(msg);
          blocked = true;
          if (attempt < clientRetries) await new Promise(r => setTimeout(r, 1000 * attempt));
          continue;
        }
        const status = result.json?.playabilityStatus?.status;
        const reason = result.json?.playabilityStatus?.reason || '';
        attempts.push(
          `${pass.label}/${client.name} (try ${attempt}/${clientRetries}): HTTP ${result.httpStatus}` +
            (status ? ` ${status}` : '') +
            (reason ? ` (${reason})` : '')
        );

        if (isBlocked(result)) {
          blocked = true;
          if (attempt < clientRetries) await new Promise(r => setTimeout(r, 1000 * attempt));
          continue;
        }
        if (status && status !== 'OK') {
          if (attempt < clientRetries) await new Promise(r => setTimeout(r, 1000 * attempt));
          continue;
        }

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
            if (attempt < clientRetries) await new Promise(r => setTimeout(r, 1000 * attempt));
            continue;
          }
          return parsed;
        }
        if (parsed.videos.length || parsed.audios.length) {
          bestCipherOnly = bestCipherOnly || parsed;
        }
        break;
      }
    }
    // Only fall through to the cookie pass if we were actually blocked.
    if (!blocked && bestCipherOnly) break;
    if (!blocked) break;
  }

  if (bestCipherOnly) return bestCipherOnly;

  const attemptsText = attempts.join(' ');
  const botChecked = /not a bot/i.test(attemptsText);
  const ageRestricted = /age/i.test(attemptsText);
  const hint = botChecked
    ? 'YouTube is bot-checking this server IP right now ("Sign in to confirm you\'re not a bot"). ' +
      'This is usually temporary: wait a few minutes and try again. ' +
      'If it keeps happening, add a lib/cookies.txt from a throwaway Google account (see "Optional: cookies.txt" in the README).'
    : cookies
      ? 'Even with cookies YouTube refused; they may be expired, or this IP is flagged.'
      : ageRestricted
        ? 'This video appears age-restricted / login-required. Add a ' +
          'lib/cookies.txt from a throwaway Google account to fix that ' +
          '(see "Optional: cookies.txt" in the README).'
        : 'If this is a server/datacenter IP, YouTube is likely bot-blocking it. ' +
          'Wait and try again, or configure optional cookies ' +
          'from a throwaway Google account (lib/cookies.txt, see README).';
  const err = new Error(`Could not parse video. ${hint}`);
  err.attempts = attempts;
  err.botChecked = botChecked;
  throw err;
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
    availableQualities: availableQualitiesFor(parsed),
    bestVideo,
    bestAudio,
  };
}

// ---- Format picking + deep probe (patch 3) --------------------------------

// Qualities actually servable for this video via the route that will be
// used, as ascending labels like ["240p", "480p", "720p", "1080p"].
// HLS route: master-playlist variant heights, capped at 1080p (computed in
// tryVisionosHls). Direct-format fallback: heights of the same pool
// pickFormats() chooses from (direct-URL video-only formats, MP4 preferred),
// so every listed quality can really be picked and muxed. May be empty if
// no servable format was found.
function availableQualitiesFor(parsed) {
  if (!parsed) return [];
  if (parsed.hls) {
    if (Array.isArray(parsed.availableQualities) && parsed.availableQualities.length) {
      return parsed.availableQualities;
    }
    return qualitiesFromHeights([parsed.hls.height], HLS_MAX_HEIGHT);
  }
  const videos = (parsed.videos || []).filter((v) => v.downloadUrl && !v.hasAudio);
  const mp4 = videos.filter((v) => v.format === 'mp4');
  const pool = mp4.length ? mp4 : videos;
  return qualitiesFromHeights(pool.map((v) => v.height));
}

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
  const res = await ytFetch(fmt.downloadUrl, {
    signal: AbortSignal.timeout(20000),
    headers: {
      Range: `bytes=${start}-${end}`,
      'User-Agent': 'Mozilla/5.0',
      Referer: 'https://www.youtube.com/',
      Origin: 'https://www.youtube.com',
      ...(await cookieHeaders()),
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
      const res = await ytFetch(url, {
        signal: AbortSignal.timeout(60000),
        headers: {
          Range: `bytes=${start}-${end}`,
          'User-Agent': 'Mozilla/5.0',
          Referer: 'https://www.youtube.com/',
          Origin: 'https://www.youtube.com',
          ...(await cookieHeaders()),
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
      const res = await ytFetch(fmt.downloadUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.youtube.com/', ...(await cookieHeaders()) },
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
  const res = await ytFetch(playlistUrl, {
    signal: AbortSignal.timeout(20000),
    headers: { 'User-Agent': VISIONOS_UA, ...(await cookieHeaders()) },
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
          const r = await ytFetch(segs[i], {
            signal: AbortSignal.timeout(60000),
            headers: { 'User-Agent': VISIONOS_UA, ...(await cookieHeaders()) },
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


// ---- YouTube search (Innertube WEB search endpoint) -----------------------
const SEARCH_URL =
  'https://www.youtube.com/youtubei/v1/search' +
  '?key=' + INNERTUBE_API_KEY + '&prettyPrint=false';

function textOf(node) {
  if (!node) return '';
  if (node.simpleText) return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map(r => r.text || '').join('');
  return '';
}

function collectVideoRenderers(node, out) {
  if (!node || typeof node !== 'object' || out.length >= 40) return;
  if (node.videoRenderer && node.videoRenderer.videoId) out.push(node.videoRenderer);
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) v.forEach(item => collectVideoRenderers(item, out));
    else if (v && typeof v === 'object') collectVideoRenderers(v, out);
  }
}

async function searchYouTube(query, limit = 20) {
  const res = await ytFetch(SEARCH_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', 'User-Agent': VISIONOS_UA },
    body: JSON.stringify({
      query,
      context: { client: { clientName: 'WEB', clientVersion: '2.20250219.01.00', hl: 'en', gl: 'US' } },
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw new Error('search HTTP ' + res.status);
  const renderers = [];
  collectVideoRenderers(json, renderers);
  const seen = new Set();
  const results = [];
  for (const v of renderers) {
    if (seen.has(v.videoId)) continue;
    seen.add(v.videoId);
    const thumbs = v.thumbnail?.thumbnails || [];
    const timestamp = textOf(v.lengthText);
    const parts = timestamp.split(':').map(Number);
    const seconds = parts.length && parts.every(Number.isFinite)
      ? parts.reduce((acc, n) => acc * 60 + n, 0) : 0;
    const channel = textOf(v.ownerText) || textOf(v.longBylineText);
    results.push({
      id: v.videoId,
      videoId: v.videoId,
      title: textOf(v.title),
      url: 'https://www.youtube.com/watch?v=' + v.videoId,
      thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url
        : 'https://i.ytimg.com/vi/' + v.videoId + '/hqdefault.jpg',
      duration: timestamp,
      durationSeconds: seconds,
      timestamp,
      seconds,
      views: textOf(v.viewCountText),
      channel,
      author: { name: channel },
    });
    if (results.length >= limit) break;
  }
  return results;
}


module.exports = {
  parseMedia, downloadBest, extractVideoId, parseCookiesTxt, mapFormat,
  pickFormats, deepProbe, downloadToFile, downloadHlsPlaylist, errDetail,
  availableQualitiesFor, qualitiesFromHeights, parseHlsVariants,
  POT_PROVIDER_URL, loadCookies, cookieHeaderFromMap, searchYouTube,
};
