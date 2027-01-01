const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { redisClient } = require('../config/redis');

const ACCESS_BLACKLIST_PREFIX = 'auth:revoked:jti:';
const DEVICE_FP_COOKIE = 'device_fp';
const REFRESH_TOKEN_COOKIE = 'refresh_token';

// In-memory fallback blacklist: jti -> expiresAtMs
const revokedJtis = new Map();

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  Array.from(revokedJtis.entries()).forEach(([jti, expiresAt]) => {
    if (now >= expiresAt) {
      revokedJtis.delete(jti);
    }
  });
}, 60 * 1000);
if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

function parseCookies(cookieHeader) {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return {};
  }
  const parsed = {};
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx <= 0) return;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) return;
    try {
      parsed[key] = decodeURIComponent(rawVal);
    } catch {
      parsed[key] = rawVal;
    }
  });
  return parsed;
}

function hashClientFingerprint(deviceFp, userAgent = '') {
  return crypto
    .createHash('sha256')
    .update(`${deviceFp}|${userAgent}`)
    .digest('hex');
}

function verifyClientFingerprint(expectedHash, cookieHeader, userAgent = '') {
  if (!expectedHash) return true;
  const cookies = parseCookies(cookieHeader);
  const deviceFp = cookies[DEVICE_FP_COOKIE];
  if (!deviceFp) return false;

  const actualHash = hashClientFingerprint(deviceFp, userAgent);
  const expectedBuf = Buffer.from(String(expectedHash), 'utf8');
  const actualBuf = Buffer.from(actualHash, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Enables strict JWT-to-cookie/User-Agent binding only when explicitly requested
 * (via STRICT_DEVICE_BINDING=true env var or req.body.bindDevice === true)
 * so normal SPA navigation, DevTools responsive toggling, and multi-tab sessions
 * do not trigger false 401 loops.
 */
function resolveDeviceBinding(req) {
  const cookies = parseCookies(req?.headers?.cookie);
  const envEnabled = process.env.STRICT_DEVICE_BINDING === 'true';
  const explicitBind = req?.body?.bindDevice === true;

  if (!envEnabled && !explicitBind) {
    return { shouldBind: false, deviceFp: null, fingerprintHash: null };
  }

  const deviceFp = cookies[DEVICE_FP_COOKIE] || crypto.randomBytes(24).toString('hex');
  const userAgent = req?.headers?.['user-agent'] || '';
  return {
    shouldBind: true,
    deviceFp,
    fingerprintHash: hashClientFingerprint(deviceFp, userAgent),
  };
}

function getCookieOptions(req, maxAgeMs, path = '/') {
  const isProd = process.env.NODE_ENV === 'production';
  const isHttps = req?.secure || req?.headers?.['x-forwarded-proto'] === 'https';
  const isCrossOrigin = Boolean(req?.headers?.origin) && isProd;

  return {
    httpOnly: true,
    secure: isProd || isHttps,
    sameSite: isCrossOrigin ? 'none' : 'lax',
    path,
    maxAge: maxAgeMs,
  };
}

function setAuthCookies(req, res, { refreshToken, deviceFp, refreshTtlSeconds = 604800 }) {
  if (!res || typeof res.cookie !== 'function') return;

  if (deviceFp) {
    res.cookie(DEVICE_FP_COOKIE, deviceFp, getCookieOptions(req, refreshTtlSeconds * 1000, '/'));
  }
  if (refreshToken) {
    res.cookie(
      REFRESH_TOKEN_COOKIE,
      refreshToken,
      getCookieOptions(req, refreshTtlSeconds * 1000, '/api/v1/auth'),
    );
  }
}

function clearAuthCookies(req, res) {
  if (!res || typeof res.clearCookie !== 'function') return;
  const fpOpts = getCookieOptions(req, 0, '/');
  const refreshOpts = getCookieOptions(req, 0, '/api/v1/auth');
  delete fpOpts.maxAge;
  delete refreshOpts.maxAge;
  res.clearCookie(DEVICE_FP_COOKIE, fpOpts);
  res.clearCookie(REFRESH_TOKEN_COOKIE, refreshOpts);
}

function extractRefreshToken(req) {
  if (req?.body?.refresh_token) {
    return req.body.refresh_token;
  }
  const cookies = parseCookies(req?.headers?.cookie);
  return cookies[REFRESH_TOKEN_COOKIE] || null;
}

function extractBearerToken(req) {
  const authHeader = req?.headers?.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  return authHeader.split(' ')[1] || null;
}

function revokeJti(jti, expEpochSeconds) {
  if (!jti) return Promise.resolve();

  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSeconds = expEpochSeconds ? Math.max(1, expEpochSeconds - nowSec) : 900;
  revokedJtis.set(jti, Date.now() + ttlSeconds * 1000);

  if (redisClient?.isOpen) {
    return redisClient
      .set(`${ACCESS_BLACKLIST_PREFIX}${jti}`, '1', { EX: ttlSeconds })
      .catch(() => {});
  }
  return Promise.resolve();
}

function revokeAccessToken(token) {
  if (!token) return Promise.resolve();
  const decoded = jwt.decode(token);
  if (!decoded?.jti) return Promise.resolve();
  return revokeJti(decoded.jti, decoded.exp);
}

function isJtiRevokedSync(jti) {
  if (!jti) return false;
  const expiresAt = revokedJtis.get(jti);
  if (!expiresAt) return false;
  if (Date.now() >= expiresAt) {
    revokedJtis.delete(jti);
    return false;
  }
  return true;
}

async function isJtiRevoked(jti) {
  if (!jti) return false;
  if (isJtiRevokedSync(jti)) return true;

  if (redisClient?.isOpen) {
    try {
      const val = await redisClient.get(`${ACCESS_BLACKLIST_PREFIX}${jti}`);
      return val === '1';
    } catch {
      return false;
    }
  }
  return false;
}

function clearRevokedCache() {
  revokedJtis.clear();
}

module.exports = {
  DEVICE_FP_COOKIE,
  REFRESH_TOKEN_COOKIE,
  parseCookies,
  hashClientFingerprint,
  verifyClientFingerprint,
  resolveDeviceBinding,
  setAuthCookies,
  clearAuthCookies,
  extractRefreshToken,
  extractBearerToken,
  revokeJti,
  revokeAccessToken,
  isJtiRevokedSync,
  isJtiRevoked,
  clearRevokedCache,
};
