// Small shared helpers for yt-dl.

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

function errDetail(e) {
  const c = e && e.cause;
  return e.message + (c ? ' [' + (c.code || c.message || c) + ']' : '');
}

module.exports = { extractVideoId, errDetail };
