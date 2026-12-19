// Per-IP rate limiting for the expensive GET /api/dl endpoint.
//
// Limit: RPM environment variable = requests per minute per client IP
// (default 20). RPM=0 disables rate limiting entirely. Invalid or
// negative values log a warning and fall back to 20.
//
// Scope: only /api/dl is limited. /api/file streaming/download links are
// NOT limited (browser preview/seeking makes many Range requests), and
// neither are /health or the frontend.
//
// Storage is in-memory: a Map of client IP -> request timestamps inside
// a sliding 60-second window. Entries are pruned on access and swept
// periodically, so memory stays bounded by the number of IPs active in
// the last minute. Counts reset when the process restarts; that is fine
// for abuse protection on a single instance.
//
// Client IP comes from req.ip. The app sets `trust proxy: loopback`
// (lib/server.js), so behind the local Nginx reverse proxy req.ip is
// the real client IP from X-Forwarded-For, while direct callers cannot
// spoof it.

const WINDOW_MS = 60 * 1000;
const DEFAULT_RPM = 20;

function parseRpm(raw) {
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_RPM;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0) {
    console.log(`WARNING: RPM="${raw}" is not a non-negative integer; falling back to ${DEFAULT_RPM} (use RPM=0 to disable rate limiting)`);
    return DEFAULT_RPM;
  }
  return n; // 0 = disabled
}

const RPM = parseRpm(process.env.RPM);

const hits = new Map(); // ip -> number[] timestamps (ms), ascending

function prune(list, now) {
  const cutoff = now - WINDOW_MS;
  let i = 0;
  while (i < list.length && list[i] <= cutoff) i++;
  return i ? list.slice(i) : list;
}

// Periodic sweep so IPs that never return don't accumulate.
const sweep = setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) {
    const kept = prune(list, now);
    if (kept.length) hits.set(ip, kept);
    else hits.delete(ip);
  }
}, WINDOW_MS);
if (sweep.unref) sweep.unref();

// Express middleware. `fail` is routes.js's JSON error helper so the 429
// body keeps the { creator, error } shape.
function rateLimit(fail) {
  return (req, res, next) => {
    if (RPM === 0) return next(); // disabled
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const list = prune(hits.get(ip) || [], now);
    const resetAt = list.length ? list[0] + WINDOW_MS : now + WINDOW_MS;
    res.setHeader('X-RateLimit-Limit', String(RPM));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));
    if (list.length >= RPM) {
      hits.set(ip, list);
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - now) / 1000));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(retryAfterSeconds));
      console.log(`rate limit: ${ip} exceeded ${RPM}/min on /api/dl, retry in ${retryAfterSeconds}s`);
      return fail(res, 429,
        `rate limit exceeded: max ${RPM} requests per minute per IP, retry in ${retryAfterSeconds} seconds`,
        { retryAfterSeconds });
    }
    list.push(now);
    hits.set(ip, list);
    res.setHeader('X-RateLimit-Remaining', String(RPM - list.length));
    return next();
  };
}

module.exports = { rateLimit, RPM, parseRpm };
