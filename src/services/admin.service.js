/* eslint-disable class-methods-use-this */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Admin = require('../models/Admin');
const User = require('../models/User');
const OAuthToken = require('../models/OAuthToken');
const AppError = require('../exceptions/AppError');
const { revokeAccessToken } = require('../utils/tokenSecurity');
const {
  ROLES,
  buildRoleClaim,
  getTokenScopeForRole,
  isMasterUser,
} = require('../utils/rbac');
const {
  JWT_REFRESH_SECRET,
  JWT_ACCESS_EXPIRES_IN,
  JWT_REFRESH_EXPIRES_IN,
  getJwtSecretsForScope,
} = require('../config/environment');

// Fallback secret for legacy verifyToken (kept for backward compat)
const secretKey = crypto.randomBytes(32).toString('hex');

class AdminService {
  constructor() {
    this.secretKey = secretKey;
  }

  // ─── Admin CRUD ──────────────────────────────────────────────────────────────

  async getAllAdmins() {
    try {
      const getCitizenShip = await Admin.find({});
      getCitizenShip.sort((a, b) => {
        const numA = parseInt(a.MID, 10);
        const numB = parseInt(b.MID, 10);

        if (!Number.isNaN(numA) && !Number.isNaN(numB)) {
          return numA - numB;
        }
        return a.MID.localeCompare(b.MID);
      });
      return getCitizenShip;
    } catch (error) {
      throw new AppError('Failed to fetch admins', 500);
    }
  }

  async getAdminByMID(mid) {
    try {
      const admin = await Admin.findOne({ MID: mid });
      if (!admin) {
        throw new AppError(`Admin with MID '${mid}' not found`, 404);
      }
      return admin;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('Failed to fetch admin by ID', 500);
    }
  }

  async createAdmin(adminData) {
    try {
      const hashMPIN = async (record) => {
        const hashed = await bcrypt.hash(record.MPIN, 10);
        return { ...record, MPIN: hashed };
      };

      if (Array.isArray(adminData)) {
        const hashed = await Promise.all(adminData.map(hashMPIN));
        return await Admin.insertMany(hashed);
      }
      const hashed = await hashMPIN(adminData);
      return await Admin.create(hashed);
    } catch (error) {
      throw new AppError('Failed to create admin record', 500);
    }
  }

  async updateAdminByMID(mid, updateData) {
    try {
      const data = { ...updateData };
      if (data.MPIN) {
        data.MPIN = await bcrypt.hash(data.MPIN, 10);
      }
      return await Admin.findOneAndUpdate({ MID: mid }, data, {
        new: true,
      });
    } catch (error) {
      throw new AppError('Failed to update admin', 500);
    }
  }

  async deleteAdminByMID(mid) {
    try {
      return await Admin.findOneAndDelete({ MID: mid });
    } catch (error) {
      throw new AppError('Failed to delete admin', 500);
    }
  }

  async deleteAdminsBulk(filterArray) {
    try {
      return await Admin.deleteMany(filterArray);
    } catch (error) {
      throw new AppError('Failed to delete admins bulk', 500);
    }
  }

  /**
   * Idempotent bootstrap for the very first master (superadmin) account.
   * Only creates the account if zero master/superadmin accounts exist in DB.
   */
  async ensureInitialMaster({ MID, MPIN, name = 'Master Admin' }) {
    if (!MID || !MPIN) {
      return { created: false, reason: 'MASTER_INIT_MID and MASTER_INIT_MPIN are required' };
    }

    const existingMasterCount = await Admin.countDocuments({
      role: { $in: [ROLES.MASTER, ROLES.SUPERADMIN] },
    });
    if (existingMasterCount > 0) {
      return { created: false, reason: 'Master admin already exists' };
    }

    const cleanMid = String(MID).trim();
    const existingByMid = await Admin.findOne({ MID: cleanMid });
    if (existingByMid) {
      return { created: false, reason: `Admin MID '${cleanMid}' already exists` };
    }

    const hashedMPIN = await bcrypt.hash(String(MPIN), 10);
    const created = await Admin.create({
      MID: cleanMid,
      name: String(name || 'Master Admin').trim(),
      MPIN: hashedMPIN,
      role: ROLES.MASTER,
    });

    return { created: true, admin: created };
  }

  // ─── OAuth 2.0 Token Methods ─────────────────────────────────────────────────

  /**
   * Login: validate credentials → issue access_token + refresh_token
   */
  async loginAdmin(MID, MPIN, options = {}) {
    const admin = await Admin.findOne({ MID });
    if (!admin) return null;

    const mpinMatch = await bcrypt.compare(MPIN, admin.MPIN);
    if (!mpinMatch) return null;

    return this._issueTokenPair(admin, options);
  }

  /**
   * Master Login: validate credentials AND require master/superadmin role → issue master JWT
   */
  async loginMaster(MID, MPIN, options = {}) {
    const admin = await Admin.findOne({ MID });
    if (!admin) return null;

    const mpinMatch = await bcrypt.compare(MPIN, admin.MPIN);
    if (!mpinMatch) return null;

    if (!isMasterUser(admin)) {
      throw new AppError('Access denied. Master (superadmin) role required.', 403);
    }

    return this._issueTokenPair(admin, { ...options, forcedScope: 'master' });
  }

  /**
   * Refresh: validate refresh token → issue new access_token (and rotate refresh_token)
   */
  async refreshAccessToken(refreshToken, options = {}) {
    // 1. Verify JWT signature against allowed scopes
    const candidateScopes = options.requiredScope ? [options.requiredScope] : ['master', 'admin'];
    let payload;
    let verified = false;
    for (let i = 0; i < candidateScopes.length; i += 1) {
      const scope = candidateScopes[i];
      const { refreshSecret } = getJwtSecretsForScope(scope);
      try {
        payload = jwt.verify(refreshToken, refreshSecret, { audience: scope });
        verified = true;
        break;
      } catch {
        // try next scope secret
      }
    }

    if (!verified && !options.requiredScope) {
      try {
        payload = jwt.verify(refreshToken, JWT_REFRESH_SECRET);
        verified = true;
      } catch {
        verified = false;
      }
    }

    if (!verified) {
      throw new AppError('Refresh token is invalid or expired', 401);
    }

    // 2. Check DB — must exist and not revoked
    const storedToken = await OAuthToken.findOne({ refreshToken });
    if (!storedToken) {
      throw new AppError('Refresh token has been revoked', 401);
    }
    if (storedToken.revoked) {
      if (typeof OAuthToken.updateMany === 'function') {
        await OAuthToken.updateMany(
          { ownerId: storedToken.ownerId, revoked: false },
          { revoked: true },
        );
      }
      throw new AppError('Refresh token has been revoked', 401);
    }

    // 3. Load admin
    const admin = await Admin.findById(payload.sub);
    if (!admin) throw new AppError('Admin not found', 404);

    if (options.requiredScope === 'master' && !isMasterUser(admin)) {
      throw new AppError('Access denied. Master (superadmin) role required.', 403);
    }

    // 4. Revoke old token and issue a new pair (rotation)
    storedToken.revoked = true;
    await storedToken.save();

    return this._issueTokenPair(admin, options);
  }

  /**
   * Revoke: mark a refresh token as revoked (logout) and blacklist active access token
   */
  async revokeToken(refreshToken, accessToken = null) {
    if (accessToken) {
      await revokeAccessToken(accessToken);
    }
    if (!refreshToken) {
      return true;
    }
    const storedToken = await OAuthToken.findOne({ refreshToken });
    if (!storedToken) throw new AppError('Token not found', 404);
    storedToken.revoked = true;
    await storedToken.save();
    return true;
  }

  /**
   * Internal helper: sign JWT pair and persist refresh token in DB
   */
  async _issueTokenPair(admin, { fingerprintHash = null, forcedScope = null } = {}) {
    const roleName = admin.role || ROLES.ADMIN;
    const tokenScope = forcedScope || getTokenScopeForRole(roleName);
    const { accessSecret, refreshSecret } = getJwtSecretsForScope(tokenScope);

    const accessClaims = {
      sub: admin._id.toString(),
      MID: admin.MID,
      name: admin.name,
      jti: crypto.randomUUID(),
      role: buildRoleClaim(roleName),
      issuer: 'deck-api',
      tokenType: 'access',
      tokenScope,
    };
    if (fingerprintHash) {
      accessClaims.fgp = fingerprintHash;
    }

    const accessToken = jwt.sign(
      accessClaims,
      accessSecret,
      { expiresIn: JWT_ACCESS_EXPIRES_IN, audience: tokenScope },
    );

    const refreshToken = jwt.sign(
      { sub: admin._id.toString(), jti: crypto.randomUUID(), tokenScope },
      refreshSecret,
      { expiresIn: JWT_REFRESH_EXPIRES_IN, audience: tokenScope },
    );

    // Persist refresh token
    await OAuthToken.create({
      ownerId: admin._id,
      ownerType: 'admin',
      identifier: admin.MID,
      refreshToken,
      expiresAt: new Date(Date.now() + JWT_REFRESH_EXPIRES_IN * 1000),
    });

    return {
      name: admin.name,
      token_type: 'Bearer',
      token_scope: tokenScope,
      access_token: accessToken,
      expires_in: JWT_ACCESS_EXPIRES_IN,
      refresh_token: refreshToken,
    };
  }

  // ─── Users Data ───────────────────────────────────────────────────────────────

  async getUsersData() {
    try {
      const userData = await User.find({});
      userData.sort((a, b) => {
        const numA = parseInt(a.id, 10);
        const numB = parseInt(b.id, 10);

        if (!Number.isNaN(numA) && !Number.isNaN(numB)) {
          return numA - numB;
        }
        return a.id.localeCompare(b.id);
      });
      return userData;
    } catch (error) {
      throw new AppError('Failed to fetch user data', 500);
    }
  }
}

module.exports = new AdminService();
