const ROLES = Object.freeze({
  USER: 'user',
  SUPERUSER: 'superuser',
  ADMIN: 'admin',
  MASTER: 'master',
  SUPERADMIN: 'superadmin',
});

const PERMISSIONS = Object.freeze({
  READ: 'read',
  WRITE: 'write',
  DELETE: 'delete',
  MANAGE: 'manage',
});

const ROLE_CONFIG = Object.freeze({
  [ROLES.USER]: {
    permissions: [PERMISSIONS.READ, PERMISSIONS.WRITE, PERMISSIONS.DELETE],
    level: 1,
  },
  [ROLES.SUPERUSER]: {
    permissions: [PERMISSIONS.READ, PERMISSIONS.WRITE, PERMISSIONS.DELETE],
    level: 2,
  },
  [ROLES.ADMIN]: {
    permissions: [PERMISSIONS.READ, PERMISSIONS.WRITE, PERMISSIONS.DELETE],
    level: 2,
  },
  [ROLES.MASTER]: {
    permissions: [PERMISSIONS.READ, PERMISSIONS.WRITE, PERMISSIONS.DELETE, PERMISSIONS.MANAGE],
    level: 3,
  },
  [ROLES.SUPERADMIN]: {
    permissions: [PERMISSIONS.READ, PERMISSIONS.WRITE, PERMISSIONS.DELETE, PERMISSIONS.MANAGE],
    level: 3,
  },
});

const ROLE_PERMISSIONS = Object.freeze(
  Object.keys(ROLE_CONFIG).reduce((acc, role) => {
    acc[role] = ROLE_CONFIG[role].permissions;
    return acc;
  }, {}),
);

const ROLE_LEVELS = Object.freeze(
  Object.keys(ROLE_CONFIG).reduce((acc, role) => {
    acc[role] = ROLE_CONFIG[role].level;
    return acc;
  }, {}),
);

function unwrapUser(userOrReq) {
  if (!userOrReq) return null;
  if (userOrReq.user !== undefined) return userOrReq.user;
  return userOrReq;
}

function getRoleName(userOrReq) {
  if (typeof userOrReq === 'string') return userOrReq;
  const user = unwrapUser(userOrReq);
  if (!user) return null;
  return user.role?.name ?? user.role ?? null;
}

function getRolePermissions(userOrReq) {
  if (typeof userOrReq === 'string') {
    return ROLE_CONFIG[userOrReq]?.permissions || [];
  }
  const user = unwrapUser(userOrReq);
  if (!user) return [];
  if (Array.isArray(user.role?.permissions)) {
    return user.role.permissions;
  }
  const roleName = getRoleName(user);
  return ROLE_CONFIG[roleName]?.permissions || [];
}

function getRoleLevel(userOrReq) {
  if (typeof userOrReq === 'string') {
    return ROLE_CONFIG[userOrReq]?.level || 0;
  }
  const user = unwrapUser(userOrReq);
  if (!user) return 0;
  if (typeof user.role?.level === 'number') {
    return user.role.level;
  }
  const roleName = getRoleName(user);
  return ROLE_CONFIG[roleName]?.level || 0;
}

function buildRoleClaim(roleName = ROLES.USER) {
  const cfg = ROLE_CONFIG[roleName] || ROLE_CONFIG[ROLES.USER];
  return {
    name: roleName,
    permissions: [...cfg.permissions],
    level: cfg.level,
  };
}

function hasRole(userOrReq, ...allowedRoles) {
  const user = unwrapUser(userOrReq);
  if (!user) return false;
  const roleName = getRoleName(user);
  return Boolean(roleName && allowedRoles.includes(roleName));
}

function hasPermission(userOrReq, ...requiredPermissions) {
  const user = unwrapUser(userOrReq);
  if (!user) return false;
  const userPermissions = getRolePermissions(user);
  return requiredPermissions.every((perm) => userPermissions.includes(perm));
}

function isAdminUser(userOrReq) {
  return hasRole(userOrReq, ROLES.ADMIN, ROLES.MASTER, ROLES.SUPERADMIN);
}

function isMasterUser(userOrReq) {
  return hasRole(userOrReq, ROLES.MASTER, ROLES.SUPERADMIN);
}

function getTokenScopeForRole(roleName) {
  if (roleName === ROLES.MASTER || roleName === ROLES.SUPERADMIN) {
    return 'master';
  }
  if (roleName === ROLES.ADMIN) {
    return 'admin';
  }
  return 'user';
}

function isOwnerOrAdmin(userOrReq, resourceOwnerId) {
  const user = unwrapUser(userOrReq);
  if (!user) return false;
  if (isAdminUser(user)) return true;
  if (resourceOwnerId === undefined || resourceOwnerId === null) return false;

  const target = String(resourceOwnerId);
  return [user.sub, user.id, user.MID]
    .filter((candidate) => candidate !== undefined && candidate !== null)
    .some((candidate) => String(candidate) === target);
}

module.exports = {
  ROLES,
  PERMISSIONS,
  ROLE_CONFIG,
  ROLE_PERMISSIONS,
  ROLE_LEVELS,
  getRoleName,
  getRolePermissions,
  getRoleLevel,
  buildRoleClaim,
  hasRole,
  hasPermission,
  isAdminUser,
  isMasterUser,
  getTokenScopeForRole,
  isOwnerOrAdmin,
};
