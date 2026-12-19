// Express server setup for yt-dl.

const path = require('node:path');
const express = require('express');
const { createTokenStore } = require('./tokenStore');
const { registerRoutes } = require('./routes');

function startServer(port = 3000) {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.set('json spaces', 2); // pretty-print JSON responses
  const tokenStore = createTokenStore();
  registerRoutes(app, tokenStore);
  // Frontend + API documentation at GET / (public/index.html).
  // Registered after the API routes so /health and /api/* always win.
  app.use(express.static(path.join(__dirname, '..', 'public')));
  const host = process.env.HOST || '0.0.0.0';
  return app.listen(port, host, () => {
    console.log(`yt-dl listening on http://${host}:${port}`);
  });
}

module.exports = { startServer };
