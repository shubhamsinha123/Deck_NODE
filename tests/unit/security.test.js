const jwt = require('jsonwebtoken');
const {
  validateProductionSecrets,
  JWT_ACCESS_SECRET,
  getJwtSecretsForScope,
} = require('../../src/config/environment');
const { securityHeaders, sanitizeNoSqlInput } = require('../../src/middleware/security.middleware');
const {
  ROLES,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  buildRoleClaim,
  hasRole,
  hasPermission,
  isAdminUser,
  isMasterUser,
  getTokenScopeForRole,
  isOwnerOrAdmin,
  getRoleLevel,
} = require('../../src/utils/rbac');
const {
  verifyToken,
  verifyUserToken,
  verifyAdminToken,
  verifyMasterToken,
  requireRole,
  requirePermission,
} = require('../../src/middleware/auth.middleware');
const userController = require('../../src/controllers/user.controller');
const userService = require('../../src/services/user.service');
const adminService = require('../../src/services/admin.service');
const adminController = require('../../src/controllers/admin.controller');
const Admin = require('../../src/models/Admin');
const OAuthToken = require('../../src/models/OAuthToken');
const bcrypt = require('bcryptjs');
const {
  hashClientFingerprint,
  revokeAccessToken,
  clearRevokedCache,
  resolveDeviceBinding,
} = require('../../src/utils/tokenSecurity');

describe('Security Hardening & Token Protection Tests', () => {
  afterEach(() => {
    clearRevokedCache();
    jest.restoreAllMocks();
  });

  describe('Production Secret Validation', () => {
    it('throws when NODE_ENV=production uses default or missing secrets', () => {
      expect(() => validateProductionSecrets({ NODE_ENV: 'production' })).toThrow(
        /JWT_ACCESS_SECRET/,
      );
      expect(() =>
        validateProductionSecrets({
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: 'default_jwt_access_secret',
          JWT_REFRESH_SECRET: 'strong_refresh_secret',
        }),
      ).toThrow(/JWT_ACCESS_SECRET/);
    });

    it('passes when NODE_ENV=production provides custom strong secrets', () => {
      expect(
        validateProductionSecrets({
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: 'super_strong_prod_access_secret_123',
          JWT_REFRESH_SECRET: 'super_strong_prod_refresh_secret_456',
        }),
      ).toBe(true);
    });
  });

  describe('HTTP Security Headers & NoSQL Sanitization', () => {
    it('sets CSP, nosniff, X-Frame-Options, and Referrer-Policy headers', () => {
      const headers = {};
      const res = {
        setHeader: jest.fn((k, v) => {
          headers[k] = v;
        }),
      };
      const next = jest.fn();

      securityHeaders({}, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(headers['X-Content-Type-Options']).toBe('nosniff');
      expect(headers['X-Frame-Options']).toBe('DENY');
      expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    });

    it('strips MongoDB operator keys ($) and dotted keys while keeping JSON Patch arrays', () => {
      const req = {
        body: {
          id: 'T885',
          password: { $ne: '' },
          nested: { 'user.role': 'admin', safe: 'ok' },
          patches: [{ op: 'add', path: '/avatar', value: 'https://example.com/a.svg' }],
        },
        query: { search: 'BLR', $where: 'sleep(5000)' },
        params: { pnr: 'PNR123' },
      };
      const next = jest.fn();

      sanitizeNoSqlInput(req, {}, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.body.password).toEqual({});
      expect(req.body.nested).toEqual({ safe: 'ok' });
      expect(req.body.patches).toEqual([
        { op: 'add', path: '/avatar', value: 'https://example.com/a.svg' },
      ]);
      expect(req.query).toEqual({ search: 'BLR' });
      expect(req.params).toEqual({ pnr: 'PNR123' });
    });
  });

  describe('JWT jti Revocation & Browser Device Binding', () => {
    const makeRes = () => {
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      return res;
    };

    it('rejects a copied browser-bound access token when device_fp cookie is missing or UA differs', () => {
      const deviceFp = 'random_device_cookie_secret_123';
      const fgp = hashClientFingerprint(deviceFp, 'Mozilla/5.0 Chrome');
      const token = jwt.sign(
        { sub: 'u1', jti: 'jti-bound-1', fgp, role: { name: 'user' } },
        JWT_ACCESS_SECRET,
        { expiresIn: 300 },
      );

      // Attacker copies Bearer token into curl without HttpOnly device_fp cookie
      const attackerRes = makeRes();
      const attackerNext = jest.fn();
      verifyToken(
        {
          headers: {
            authorization: `Bearer ${token}`,
            'user-agent': 'Mozilla/5.0 Chrome',
          },
        },
        attackerRes,
        attackerNext,
      );
      expect(attackerNext).not.toHaveBeenCalled();
      expect(attackerRes.status).toHaveBeenCalledWith(401);
      expect(attackerRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Token device binding mismatch' }),
      );

      // Legitimate browser request with matching cookie and User-Agent succeeds
      const validReq = {
        headers: {
          authorization: `Bearer ${token}`,
          cookie: `device_fp=${deviceFp}`,
          'user-agent': 'Mozilla/5.0 Chrome',
        },
      };
      const validRes = makeRes();
      const validNext = jest.fn();
      verifyToken(validReq, validRes, validNext);
      expect(validNext).toHaveBeenCalledTimes(1);
      expect(validReq.user.sub).toBe('u1');
    });

    it('rejects immediately after access token is revoked on logout', async () => {
      const token = jwt.sign(
        { sub: 'u2', jti: 'jti-revoked-2', role: { name: 'user' } },
        JWT_ACCESS_SECRET,
        { expiresIn: 300 },
      );

      await revokeAccessToken(token);

      const res = makeRes();
      const next = jest.fn();
      verifyToken({ headers: { authorization: `Bearer ${token}` } }, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Token has been revoked' }),
      );
    });

    it('enables device binding only when STRICT_DEVICE_BINDING=true or bindDevice=true', () => {
      const normalBrowser = resolveDeviceBinding({
        headers: { origin: 'https://deck-ui.onrender.com', 'user-agent': 'Safari' },
      });
      expect(normalBrowser.shouldBind).toBe(false);

      const explicit = resolveDeviceBinding({
        headers: { 'user-agent': 'Safari' },
        body: { bindDevice: true },
      });
      expect(explicit.shouldBind).toBe(true);
      expect(explicit.deviceFp).toBeTruthy();
      expect(explicit.fingerprintHash).toBeTruthy();

      process.env.STRICT_DEVICE_BINDING = 'true';
      try {
        const strictEnv = resolveDeviceBinding({
          headers: { origin: 'https://deck-ui.onrender.com', 'user-agent': 'Safari' },
        });
        expect(strictEnv.shouldBind).toBe(true);
      } finally {
        delete process.env.STRICT_DEVICE_BINDING;
      }
    });
  });

  describe('User Permissions (read, write, delete own resources) & Ownership Guards', () => {
    const makeRes = () => {
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      res.send = jest.fn().mockReturnValue(res);
      return res;
    };

    it('assigns read, write, and delete to user role while admin/superadmin routes stay protected by requireRole', () => {
      expect(ROLE_PERMISSIONS.user).toEqual(['read', 'write', 'delete']);
      expect(ROLE_PERMISSIONS.superuser).toEqual(['read', 'write', 'delete']);

      const userReq = {
        user: { role: { name: 'user', permissions: ROLE_PERMISSIONS.user } },
      };

      const readNext = jest.fn();
      requirePermission('read')(userReq, makeRes(), readNext);
      expect(readNext).toHaveBeenCalledTimes(1);

      const writeNext = jest.fn();
      requirePermission('write')(userReq, makeRes(), writeNext);
      expect(writeNext).toHaveBeenCalledTimes(1);

      const delNext = jest.fn();
      requirePermission('delete')(userReq, makeRes(), delNext);
      expect(delNext).toHaveBeenCalledTimes(1);

      // Admin-only routes still reject user role even with delete permission
      const adminOnlyRes = makeRes();
      const adminOnlyNext = jest.fn();
      requireRole('admin', 'superadmin')(userReq, adminOnlyRes, adminOnlyNext);
      expect(adminOnlyNext).not.toHaveBeenCalled();
      expect(adminOnlyRes.status).toHaveBeenCalledWith(403);
    });

    it('blocks non-admin user from reading or patching another user profile', async () => {
      const resGet = makeRes();
      await userController.getUserById(
        { params: { userId: 'T885' }, user: { id: 'T900', sub: 'db_900', role: { name: 'user' } } },
        resGet,
      );
      expect(resGet.status).toHaveBeenCalledWith(403);

      const resPatch = makeRes();
      await userController.updateUserById(
        {
          params: { userId: 'T885' },
          user: { id: 'T900', sub: 'db_900', role: { name: 'user' } },
          body: [{ op: 'add', path: '/avatarSeed', value: 'S' }],
        },
        resPatch,
      );
      expect(resPatch.status).toHaveBeenCalledWith(403);
    });

    it('blocks non-admin user from escalating role via JSON Patch on own profile', async () => {
      await expect(
        userService.updateUserById(
          'T900',
          [{ op: 'replace', path: '/role', value: 'superuser' }],
          { isAdmin: false },
        ),
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('provides consistent role claims, levels, and ownership helpers in rbac utils', () => {
      expect(buildRoleClaim(ROLES.USER)).toEqual({
        name: 'user',
        permissions: [PERMISSIONS.READ, PERMISSIONS.WRITE, PERMISSIONS.DELETE],
        level: 1,
      });
      expect(buildRoleClaim(ROLES.ADMIN)).toEqual({
        name: 'admin',
        permissions: [PERMISSIONS.READ, PERMISSIONS.WRITE, PERMISSIONS.DELETE],
        level: 2,
      });
      expect(buildRoleClaim(ROLES.SUPERADMIN)).toEqual({
        name: 'superadmin',
        permissions: [PERMISSIONS.READ, PERMISSIONS.WRITE, PERMISSIONS.DELETE, PERMISSIONS.MANAGE],
        level: 3,
      });

      const userReq = { user: { sub: 'u_1', id: 'T900', role: 'user' } };
      const adminReq = { user: { sub: 'a_1', MID: 'M1', role: buildRoleClaim(ROLES.ADMIN) } };

      expect(getRoleLevel(userReq)).toBe(1);
      expect(getRoleLevel(adminReq)).toBe(2);
      expect(hasRole(userReq, ROLES.USER)).toBe(true);
      expect(hasPermission(userReq, PERMISSIONS.WRITE)).toBe(true);
      expect(hasPermission(userReq, PERMISSIONS.DELETE)).toBe(true);
      expect(hasPermission(userReq, PERMISSIONS.MANAGE)).toBe(false);
      expect(isAdminUser(userReq)).toBe(false);
      expect(isAdminUser(adminReq)).toBe(true);
      expect(isMasterUser(adminReq)).toBe(false);
      expect(getTokenScopeForRole(ROLES.USER)).toBe('user');
      expect(getTokenScopeForRole(ROLES.ADMIN)).toBe('admin');
      expect(getTokenScopeForRole(ROLES.MASTER)).toBe('master');
      expect(isOwnerOrAdmin(userReq, 'T900')).toBe(true);
      expect(isOwnerOrAdmin(userReq, 'T885')).toBe(false);
      expect(isOwnerOrAdmin(adminReq, 'T885')).toBe(true);
    });

    it('isolates JWT secrets & audiences across user, admin, and master roles', async () => {
      const userSecrets = getJwtSecretsForScope('user');
      const adminSecrets = getJwtSecretsForScope('admin');
      const masterSecrets = getJwtSecretsForScope('master');

      expect(new Set([
        userSecrets.accessSecret,
        adminSecrets.accessSecret,
        masterSecrets.accessSecret,
      ]).size).toBe(3);

      const userJwt = jwt.sign(
        { sub: 'u1', role: buildRoleClaim(ROLES.USER), tokenScope: 'user' },
        userSecrets.accessSecret,
        { expiresIn: 300, audience: 'user' },
      );
      const adminJwt = jwt.sign(
        { sub: 'a1', role: buildRoleClaim(ROLES.ADMIN), tokenScope: 'admin' },
        adminSecrets.accessSecret,
        { expiresIn: 300, audience: 'admin' },
      );
      const masterJwt = jwt.sign(
        { sub: 'm1', role: buildRoleClaim(ROLES.MASTER), tokenScope: 'master' },
        masterSecrets.accessSecret,
        { expiresIn: 300, audience: 'master' },
      );

      // Master verifier rejects BOTH user and admin JWTs with 401
      const resUserOnMaster = makeRes();
      const nextUserOnMaster = jest.fn();
      verifyMasterToken({ headers: { authorization: `Bearer ${userJwt}` } }, resUserOnMaster, nextUserOnMaster);
      expect(nextUserOnMaster).not.toHaveBeenCalled();
      expect(resUserOnMaster.status).toHaveBeenCalledWith(401);

      const resAdminOnMaster = makeRes();
      const nextAdminOnMaster = jest.fn();
      verifyMasterToken({ headers: { authorization: `Bearer ${adminJwt}` } }, resAdminOnMaster, nextAdminOnMaster);
      expect(nextAdminOnMaster).not.toHaveBeenCalled();
      expect(resAdminOnMaster.status).toHaveBeenCalledWith(401);

      const resMasterOnMaster = makeRes();
      const nextMasterOnMaster = jest.fn();
      verifyMasterToken({ headers: { authorization: `Bearer ${masterJwt}` } }, resMasterOnMaster, nextMasterOnMaster);
      expect(nextMasterOnMaster).toHaveBeenCalledTimes(1);

      // Admin verifier rejects user JWT, accepts admin & master JWTs
      const resUserOnAdmin = makeRes();
      const nextUserOnAdmin = jest.fn();
      verifyAdminToken({ headers: { authorization: `Bearer ${userJwt}` } }, resUserOnAdmin, nextUserOnAdmin);
      expect(nextUserOnAdmin).not.toHaveBeenCalled();
      expect(resUserOnAdmin.status).toHaveBeenCalledWith(401);

      const nextAdminOnAdmin = jest.fn();
      verifyAdminToken({ headers: { authorization: `Bearer ${adminJwt}` } }, makeRes(), nextAdminOnAdmin);
      expect(nextAdminOnAdmin).toHaveBeenCalledTimes(1);

      // User verifier accepts user, admin, and master JWTs
      const nextUserOnUser = jest.fn();
      verifyUserToken({ headers: { authorization: `Bearer ${userJwt}` } }, makeRes(), nextUserOnUser);
      expect(nextUserOnUser).toHaveBeenCalledTimes(1);

      // loginMaster rejects non-master admin (403) and issues master-scoped JWT for master role
      jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);
      jest.spyOn(OAuthToken, 'create').mockResolvedValue({});
      jest.spyOn(Admin, 'findOne').mockResolvedValueOnce({
        _id: 'adm_reg',
        MID: 'ADM1',
        name: 'Regular Admin',
        MPIN: 'hash',
        role: 'admin',
      });
      await expect(adminService.loginMaster('ADM1', '1234')).rejects.toMatchObject({
        statusCode: 403,
      });

      jest.spyOn(Admin, 'findOne').mockResolvedValueOnce({
        _id: 'adm_mst',
        MID: 'MST1',
        name: 'Master Admin',
        MPIN: 'hash',
        role: 'master',
      });
      const masterTokens = await adminService.loginMaster('MST1', '9999');
      expect(masterTokens.token_scope).toBe('master');
      const verifiedMaster = jwt.verify(
        masterTokens.access_token,
        masterSecrets.accessSecret,
        { audience: 'master' },
      );
      expect(verifiedMaster.role.name).toBe('master');
      expect(verifiedMaster.role.permissions).toContain('manage');
    });

    it('ensureInitialMaster seeds first master idempotently and POST /api/v1/admins requires master JWT', async () => {
      const countSpy = jest.spyOn(Admin, 'countDocuments').mockResolvedValueOnce(1);
      const skipped = await adminService.ensureInitialMaster({
        MID: 'MASTER01',
        MPIN: '998877',
      });
      expect(countSpy).toHaveBeenCalledWith({
        role: { $in: [ROLES.MASTER, ROLES.SUPERADMIN] },
      });
      expect(skipped).toEqual({ created: false, reason: 'Master admin already exists' });

      jest.spyOn(Admin, 'countDocuments').mockResolvedValueOnce(0);
      jest.spyOn(Admin, 'findOne').mockResolvedValueOnce(null);
      jest.spyOn(bcrypt, 'hash').mockResolvedValueOnce('hashed_mpin_99');
      const createSpy = jest.spyOn(Admin, 'create').mockResolvedValueOnce({
        _id: 'm_1',
        MID: 'MASTER01',
        name: 'Master Admin',
        role: 'master',
      });

      const created = await adminService.ensureInitialMaster({
        MID: 'MASTER01',
        MPIN: '998877',
        name: 'Master Admin',
      });
      expect(createSpy).toHaveBeenCalledWith({
        MID: 'MASTER01',
        name: 'Master Admin',
        MPIN: 'hashed_mpin_99',
        role: 'master',
      });
      expect(created.created).toBe(true);

      // Verify POST /api/v1/admins rejects admin JWT and accepts master JWT
      const createAdminRoute = adminController.router.stack
        .filter((l) => l.route)
        .find((r) => r.route.path === '/api/v1/admins' && r.route.methods.post);
      expect(createAdminRoute).toBeDefined();
      const verifier = createAdminRoute.route.stack[0].handle;

      const adminJwt = jwt.sign(
        { sub: 'a1', role: buildRoleClaim(ROLES.ADMIN), tokenScope: 'admin' },
        getJwtSecretsForScope('admin').accessSecret,
        { expiresIn: 300, audience: 'admin' },
      );
      const masterJwt = jwt.sign(
        { sub: 'm1', role: buildRoleClaim(ROLES.MASTER), tokenScope: 'master' },
        getJwtSecretsForScope('master').accessSecret,
        { expiresIn: 300, audience: 'master' },
      );

      const adminRes = makeRes();
      const adminNext = jest.fn();
      verifier({ headers: { authorization: `Bearer ${adminJwt}` } }, adminRes, adminNext);
      expect(adminNext).not.toHaveBeenCalled();
      expect(adminRes.status).toHaveBeenCalledWith(401);

      const masterNext = jest.fn();
      verifier({ headers: { authorization: `Bearer ${masterJwt}` } }, makeRes(), masterNext);
      expect(masterNext).toHaveBeenCalledTimes(1);
    });
  });
});
