/* eslint-disable no-console */
const { createClient } = require('redis');
const { REDIS_ENV_URL } = require('./environment');

function sanitizeRedisUrl(rawUrl) {
  if (!rawUrl) return null;
  let url = rawUrl.trim();
  // Remove 'redis-cli -u' or similar prefixes if present
  if (url.startsWith('redis-cli -u')) {
    url = url.replace(/^redis-cli\s+-u\s*/, '').trim();
  }
  // Remove wrapping quotes if present
  url = url.replace(/^['"]|['"]$/g, '');
  return url;
}

const sanitizedUrl = sanitizeRedisUrl(REDIS_ENV_URL);
const CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes before retrying unreachable host

let lastErrorCode = null;
let unavailableUntil = 0;
let loggedFallbackNotice = false;

const redisClient = createClient({
  url: sanitizedUrl || 'redis://localhost:6379',
  socket: {
    connectTimeout: 3000,
    reconnectStrategy: (retries, cause) => {
      const code = cause?.code || lastErrorCode;
      if (code === 'ENOTFOUND' || retries >= 2) {
        unavailableUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
        if (!loggedFallbackNotice) {
          loggedFallbackNotice = true;
          console.warn(
            '[Redis Cloud] Host unreachable; pausing Redis reconnects for 5m and using DB/in-memory fallback.',
          );
        }
        return false; // Stop infinite reconnect loop
      }
      return Math.min(retries * 300, 1500);
    },
  },
});

redisClient.on('error', (err) => {
  lastErrorCode = err?.code || null;
  if (err?.code === 'ENOTFOUND') {
    unavailableUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
  }
  if (!loggedFallbackNotice) {
    console.error('[Redis Cloud Error]', err.message);
  }
});

redisClient.on('connect', () => {
  lastErrorCode = null;
  unavailableUntil = 0;
  loggedFallbackNotice = false;
  console.log('[Redis Cloud] Successfully connected to Redis Cloud');
});

let connectPromise = null;

function isRedisDisabledOrCoolingDown() {
  return Date.now() < unavailableUntil;
}

async function getRedisClient() {
  if (redisClient.isOpen) {
    return redisClient;
  }
  if (isRedisDisabledOrCoolingDown()) {
    throw new Error('Redis temporarily unavailable (cooldown active)');
  }
  if (!connectPromise) {
    connectPromise = redisClient.connect().catch((err) => {
      connectPromise = null;
      unavailableUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
      throw err;
    });
  }
  await connectPromise;
  return redisClient;
}

module.exports = {
  redisClient,
  getRedisClient,
  sanitizeRedisUrl,
  isRedisDisabledOrCoolingDown,
};
