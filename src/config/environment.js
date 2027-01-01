const crypto = require('crypto');

const DEFAULT_ACCESS_SECRET = 'default_jwt_access_secret';
const DEFAULT_REFRESH_SECRET = 'default_jwt_refresh_secret';

function deriveRoleSecret(baseSecret, roleScope, tokenKind) {
  return crypto
    .createHmac('sha256', baseSecret)
    .update(`deck:${roleScope}:${tokenKind}`)
    .digest('hex');
}

function validateProductionSecrets(envObj = process.env) {
  if ((envObj.NODE_ENV || 'development') !== 'production') {
    return true;
  }

  const missingOrWeak = [];
  if (!envObj.JWT_ACCESS_SECRET || envObj.JWT_ACCESS_SECRET === DEFAULT_ACCESS_SECRET) {
    missingOrWeak.push('JWT_ACCESS_SECRET');
  }
  if (!envObj.JWT_REFRESH_SECRET || envObj.JWT_REFRESH_SECRET === DEFAULT_REFRESH_SECRET) {
    missingOrWeak.push('JWT_REFRESH_SECRET');
  }

  if (missingOrWeak.length > 0) {
    throw new Error(
      `Missing or insecure production secret(s): ${missingOrWeak.join(', ')}. `
        + 'Refusing to run with fallback JWT secrets.',
    );
  }
  return true;
}

validateProductionSecrets();

const JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || DEFAULT_ACCESS_SECRET;
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || DEFAULT_REFRESH_SECRET;

const JWT_USER_ACCESS_SECRET = process.env.JWT_USER_ACCESS_SECRET
  || deriveRoleSecret(JWT_ACCESS_SECRET, 'user', 'access');
const JWT_USER_REFRESH_SECRET = process.env.JWT_USER_REFRESH_SECRET
  || deriveRoleSecret(JWT_REFRESH_SECRET, 'user', 'refresh');

const JWT_ADMIN_ACCESS_SECRET = process.env.JWT_ADMIN_ACCESS_SECRET
  || deriveRoleSecret(JWT_ACCESS_SECRET, 'admin', 'access');
const JWT_ADMIN_REFRESH_SECRET = process.env.JWT_ADMIN_REFRESH_SECRET
  || deriveRoleSecret(JWT_REFRESH_SECRET, 'admin', 'refresh');

const JWT_MASTER_ACCESS_SECRET = process.env.JWT_MASTER_ACCESS_SECRET
  || deriveRoleSecret(JWT_ACCESS_SECRET, 'master', 'access');
const JWT_MASTER_REFRESH_SECRET = process.env.JWT_MASTER_REFRESH_SECRET
  || deriveRoleSecret(JWT_REFRESH_SECRET, 'master', 'refresh');

function getJwtSecretsForScope(scope = 'user') {
  if (scope === 'master') {
    return {
      scope: 'master',
      accessSecret: JWT_MASTER_ACCESS_SECRET,
      refreshSecret: JWT_MASTER_REFRESH_SECRET,
    };
  }
  if (scope === 'admin') {
    return {
      scope: 'admin',
      accessSecret: JWT_ADMIN_ACCESS_SECRET,
      refreshSecret: JWT_ADMIN_REFRESH_SECRET,
    };
  }
  return {
    scope: 'user',
    accessSecret: JWT_USER_ACCESS_SECRET,
    refreshSecret: JWT_USER_REFRESH_SECRET,
  };
}

module.exports = {
  PORT: process.env.PORT || 5000,
  ENV: process.env.NODE_ENV || 'development',
  MONGODB_URI: process.env.MONGODB_URI,
  JWT_SECRET: process.env.JWT_SECRET || 'default_jwt_secret',
  JWT_EXPIRE: process.env.JWT_EXPIRE || '7d',
  JWT_ACCESS_SECRET,
  JWT_REFRESH_SECRET,
  JWT_USER_ACCESS_SECRET,
  JWT_USER_REFRESH_SECRET,
  JWT_ADMIN_ACCESS_SECRET,
  JWT_ADMIN_REFRESH_SECRET,
  JWT_MASTER_ACCESS_SECRET,
  JWT_MASTER_REFRESH_SECRET,
  JWT_ACCESS_EXPIRES_IN: parseInt(process.env.JWT_ACCESS_EXPIRES_IN, 10) || 300,
  JWT_REFRESH_EXPIRES_IN: parseInt(process.env.JWT_REFRESH_EXPIRES_IN, 10) || 604800,
  REDIS_ENV_URL: process.env.REDIS_ENV_URL || process.env.REDIS_URL,
  validateProductionSecrets,
  getJwtSecretsForScope,
};
