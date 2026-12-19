// yt-dl — cookie-free YouTube downloader API.
//
// Entry point. The implementation lives in lib/:
//   lib/engine.js     Innertube/HLS download engine
//   lib/helpers.js    small shared helpers
//   lib/tokenStore.js MongoDB download-token cache (TTL, default 15 min)
//   lib/routes.js     Express routes (/health, /api/dl, /api/file/...)
//   lib/server.js     Express server setup
//   public/index.html frontend + API documentation (GET /)
//
// Run: node index.js   (PORT/HOST/MONGODB_URI via environment)

const { startServer } = require('./lib/server');
const engine = require('./lib/engine');

module.exports = {
  parseMedia: engine.parseMedia,
  downloadBest: engine.downloadBest,
  extractVideoId: engine.extractVideoId,
  parseCookiesTxt: engine.parseCookiesTxt,
  mapFormat: engine.mapFormat,
  pickFormats: engine.pickFormats,
  deepProbe: engine.deepProbe,
  startServer,
};

if (require.main === module) {
  const port = parseInt(process.env.PORT, 10) || 3000;
  startServer(port);
}
