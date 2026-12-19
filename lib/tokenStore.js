// Download token store (MongoDB, configurable TTL).
//
// Tokens are stored in MongoDB so download links survive a server restart.
// A TTL index on expiresAt deletes each token once its lifetime is up
// (TOKEN_TTL_MINUTES env var, default 15); after that the link is rejected
// as expired.
// Connection: MONGODB_URI env var (local MongoDB or a cloud URI such as
// MongoDB Atlas). Default: mongodb://127.0.0.1:27017/yt-dl
// If MongoDB is unreachable, tokens fall back to an in-memory Map (lost on
// restart) and a warning is logged, so the API still works.

const { errDetail } = require('./helpers');

function createTokenStore() {
  // Token lifetime: TOKEN_TTL_MINUTES env var, default 15, accepted range
  // 1-1440 (24h). Invalid values log a warning and fall back to 15. Note
  // the underlying Google stream URLs expire in ~1 hour, so TTLs beyond
  // that rely on the server re-resolving the video when a link is opened.
  const TOKEN_TTL_MS = (() => {
    const raw = process.env.TOKEN_TTL_MINUTES;
    if (raw === undefined || raw === '') return 15 * 60 * 1000;
    const minutes = Number(raw);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
      console.log(`WARNING: TOKEN_TTL_MINUTES="${raw}" is not a number between 1 and 1440; falling back to 15`);
      return 15 * 60 * 1000;
    }
    return Math.round(minutes * 60 * 1000);
  })();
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

  return {
    ready: tokenStoreReady,
    saveToken,
    loadToken,
    updateToken,
    ttlMs: TOKEN_TTL_MS,
    get kind() { return tokenStoreKind; },
  };
}

module.exports = { createTokenStore };
