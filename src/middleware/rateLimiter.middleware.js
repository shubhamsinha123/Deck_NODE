const STATUS = require('../constants/statusConstants');

/**
 * Creates an in-memory sliding-window rate limiter middleware
 * @param {Object} options
 * @param {number} [options.windowMs=60000] - Time window in ms
 * @param {number|Function} [options.max=100] - Max requests in window
 * @param {string} [options.message] - Error message returned on 429
 */
function createRateLimiter(options = {}) {
  const windowMs = options.windowMs || 60 * 1000;
  const message = options.message || 'Too many requests, please try again later.';
  const hits = new Map();

  // Periodic cleanup of expired client records every 60s
  const timer = setInterval(() => {
    const now = Date.now();
    Array.from(hits.entries()).forEach(([key, record]) => {
      if (now > record.resetTime) {
        hits.delete(key);
      }
    });
  }, 60000);
  if (timer.unref) {
    timer.unref();
  }

  const middleware = (req, res, next) => {
    // Key by authenticated user identifier (sub, id, MID), or fallback to client IP
    const clientId = req.user?.sub
      || req.user?.id
      || req.user?.MID
      || req.ip
      || req.headers['x-forwarded-for']
      || 'anonymous';

    const now = Date.now();
    const maxLimit = typeof options.max === 'function' ? options.max(req) : (options.max || 100);

    let record = hits.get(clientId);
    if (!record || now > record.resetTime) {
      record = { count: 0, resetTime: now + windowMs };
      hits.set(clientId, record);
    }

    record.count += 1;

    const remaining = Math.max(0, maxLimit - record.count);
    const resetSeconds = Math.max(1, Math.ceil((record.resetTime - now) / 1000));

    // Standard RFC rate limiting headers
    if (res.setHeader) {
      res.setHeader('X-RateLimit-Limit', maxLimit);
      res.setHeader('X-RateLimit-Remaining', remaining);
      res.setHeader('X-RateLimit-Reset', Math.ceil(record.resetTime / 1000));
    }

    if (record.count > maxLimit) {
      if (res.setHeader) {
        res.setHeader('Retry-After', resetSeconds);
      }
      return res.status(429).json({
        data: null,
        message: `${message} Please retry after ${resetSeconds} seconds.`,
        status: STATUS.TOO_MANY_REQUESTS,
        retry_after: resetSeconds,
      });
    }

    return next();
  };

  middleware.reset = () => {
    hits.clear();
  };

  middleware._hits = hits;
  return middleware;
}

// Tier 1: General Stock Queries (Read analytics) - 120 req/min for User, 300 req/min for Admin
const stockRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: (req) => {
    const role = req.user?.role?.name ?? req.user?.role;
    return (role === 'admin' || role === 'superadmin') ? 300 : 120;
  },
  message: 'Stock API rate limit exceeded.',
});

// Tier 2: Heavy Mutation & Live Sync (6/min User, 30/min Admin)
const stockSyncRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: (req) => {
    const role = req.user?.role?.name ?? req.user?.role;
    return (role === 'admin' || role === 'superadmin') ? 30 : 6;
  },
  message: 'Stock sync rate limit exceeded.',
});

// Bus Booking Platform Limiters
const busSearchRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: (req) => {
    const role = req.user?.role?.name ?? req.user?.role;
    return (role === 'admin' || role === 'superadmin') ? 300 : 120;
  },
  message: 'Bus search API rate limit exceeded.',
});

const busBookingRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: (req) => {
    const role = req.user?.role?.name ?? req.user?.role;
    return (role === 'admin' || role === 'superadmin') ? 60 : 25;
  },
  message: 'Bus booking rate limit exceeded.',
});

const magicLinkRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many magic link requests. Please wait before trying again.',
});

module.exports = {
  createRateLimiter,
  stockRateLimiter,
  stockSyncRateLimiter,
  busSearchRateLimiter,
  busBookingRateLimiter,
  magicLinkRateLimiter,
};
