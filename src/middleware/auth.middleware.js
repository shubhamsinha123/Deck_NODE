const jwt = require('jsonwebtoken');
const {
  JWT_ACCESS_SECRET,
  getJwtSecretsForScope,
} = require('../config/environment');
const { redisClient } = require('../config/redis');
const {
  verifyClientFingerprint,
  isJtiRevokedSync,
  isJtiRevoked,
} = require('../utils/tokenSecurity');
const {
  ROLES,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  getRoleName,
  getTokenScopeForRole,
  hasRole,
  hasPermission,
} = require('../utils/rbac');
const AppError = require('../exceptions/AppError');

function verifyJwtWithAllowedScopes(token, allowedScopes, includeLegacyFallback = false) {
  let lastErr = null;
  for (let i = 0; i < allowedScopes.length; i += 1) {
    const scope = allowedScopes[i];
    const { accessSecret } = getJwtSecretsForScope(scope);
    try {
      const decoded = jwt.verify(token, accessSecret, { audience: scope });
      const roleScope = getTokenScopeForRole(getRoleName(decoded));
      if (roleScope !== scope) {
        throw new AppError(`Token role mismatch for '${scope}' scope`, 401);
      }
      return decoded;
    } catch (err) {
      lastErr = err;
    }
  }

  if (includeLegacyFallback) {
    try {
      return jwt.verify(token, JWT_ACCESS_SECRET);
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new AppError('Token is invalid or expired', 401);
}

/**
 * Creates an authentication middleware restricted to specific role JWT scopes
 * ('user', 'admin', 'master'). Tokens signed with another role's secret are rejected.
 */
function createScopeVerifier(allowedScopes, { includeLegacyFallback = false } = {}) {
  return (req, res, next) => {
    try {
      const authHeader = req.headers?.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        throw new AppError('Authorization header missing or malformed', 401);
      }

      const token = authHeader.split(' ')[1];
      const decoded = verifyJwtWithAllowedScopes(token, allowedScopes, includeLegacyFallback);

      if (decoded.jti && isJtiRevokedSync(decoded.jti)) {
        throw new AppError('Token has been revoked', 401);
      }

      if (decoded.fgp) {
        const userAgent = req.headers?.['user-agent'] || '';
        if (!verifyClientFingerprint(decoded.fgp, req.headers?.cookie, userAgent)) {
          throw new AppError('Token device binding mismatch', 401);
        }
      }

      req.user = decoded;

      // Async Redis denylist check only when Redis is actively connected
      if (decoded.jti && redisClient?.isOpen) {
        return isJtiRevoked(decoded.jti)
          .then((revoked) => {
            if (revoked) {
              return res.status(401).json({
                message: 'Token has been revoked',
                status: 'UNAUTHORIZED',
              });
            }
            return next();
          })
          .catch(() => next());
      }

      return next();
    } catch (error) {
      const status = error instanceof AppError ? error.statusCode : 401;
      return res.status(status).json({
        message: error.message || 'Token is invalid or expired',
        status: 'UNAUTHORIZED',
      });
    }
  };
}

// Generic verifier (accepts master, admin, user, and legacy fallback)
const verifyToken = createScopeVerifier(['master', 'admin', 'user'], {
  includeLegacyFallback: true,
});

// Scoped verifiers: each role tier uses its own JWT secret & audience
const verifyUserToken = createScopeVerifier(['user', 'admin', 'master']);
const verifyAdminToken = createScopeVerifier(['admin', 'master']);
const verifyMasterToken = createScopeVerifier(['master']);

const verifyTokenForScope = (...scopes) => createScopeVerifier(scopes);

/**
 * Role-based guard middleware factory.
 * Usage: requireRole('master') or requireRole('admin', 'master')
 */
const requireRole = (...roles) => (req, res, next) => {
  if (!hasRole(req, ...roles)) {
    return res.status(403).json({
      message: `Access denied. Required role: ${roles.join(' or ')}`,
      status: 'FORBIDDEN',
    });
  }
  return next();
};

/**
 * Permission-based guard middleware factory.
 * Usage: requirePermission('write') or requirePermission('manage')
 */
const requirePermission = (...requiredPermissions) => (req, res, next) => {
  if (!hasPermission(req, ...requiredPermissions)) {
    return res.status(403).json({
      message: `Access denied. Required permission: ${requiredPermissions.join(', ')}`,
      status: 'FORBIDDEN',
    });
  }
  return next();
};

// Keep legacy export for other controllers that import authenticateJWT

const authenticateJWT = verifyToken;

module.exports = {
  verifyToken,
  verifyUserToken,
  verifyAdminToken,
  verifyMasterToken,
  verifyTokenForScope,
  authenticateJWT,
  requireRole,
  requirePermission,
  ROLE_PERMISSIONS,
  ROLES,
  PERMISSIONS,
};
