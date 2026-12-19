// Express server setup for yt-dl.

const express = require('express');
const { createTokenStore } = require('./tokenStore');
const { registerRoutes } = require('./routes');

function startServer(port = 3000) {
  const app = express();
  app.set('trust proxy', 'loopback');
  const tokenStore = createTokenStore();
  registerRoutes(app, tokenStore);
  const host = process.env.HOST || '0.0.0.0';
  return app.listen(port, host, () => {
    console.log(`yt-dl listening on http://${host}:${port}`);
  });
}

module.exports = { startServer };
