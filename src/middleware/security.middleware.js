/* eslint-disable no-param-reassign */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const clean = {};
    Object.keys(value).forEach((key) => {
      if (DANGEROUS_KEYS.has(key) || key.startsWith('$') || key.includes('.')) {
        return;
      }
      clean[key] = sanitizeValue(value[key]);
    });
    return clean;
  }
  return value;
}

/**
 * Strips MongoDB operator injection keys ($gt, $ne, $where, etc.), dotted keys,
 * and prototype-pollution keys from req.body, req.query, and req.params.
 */
function sanitizeNoSqlInput(req, res, next) {
  if (req.body && typeof req.body === 'object') {
    req.body = sanitizeValue(req.body);
  }
  if (req.query && typeof req.query === 'object') {
    req.query = sanitizeValue(req.query);
  }
  if (req.params && typeof req.params === 'object') {
    req.params = sanitizeValue(req.params);
  }
  next();
}

/**
 * Applies Helmet-equivalent HTTP security headers (CSP, nosniff, X-Frame-Options, HSTS).
 */
function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
      + "img-src 'self' data:; frame-ancestors 'none'; object-src 'none'",
  );
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

module.exports = {
  sanitizeValue,
  sanitizeNoSqlInput,
  securityHeaders,
};
