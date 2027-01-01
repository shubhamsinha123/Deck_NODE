/* eslint-disable class-methods-use-this, no-underscore-dangle */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const OAuthToken = require('../models/OAuthToken');
const AppError = require('../exceptions/AppError');
const { applyJsonPatch } = require('../utils/jsonPatch');
const { revokeAccessToken } = require('../utils/tokenSecurity');
const { ROLES, buildRoleClaim, getTokenScopeForRole } = require('../utils/rbac');
const {
  JWT_REFRESH_SECRET,
  JWT_ACCESS_EXPIRES_IN,
  JWT_REFRESH_EXPIRES_IN,
  getJwtSecretsForScope,
} = require('../config/environment');

// Legacy secret kept for backward compat with old verifyToken
const secretKey = crypto.randomBytes(32).toString('hex');

class UserService {
  constructor() {
    this.secretKey = secretKey;
  }

  // ─── OAuth 2.0 Token Methods ─────────────────────────────────────────────────

  /**
   * Login: validate credentials → issue access_token + refresh_token + user details
   */
  async loginUser(id, password, options = {}) {
    const user = await User.findOne({ id });
    if (!user) return null;

    const passwordMatch = await bcrypt.compare(password, user.password);
    if (!passwordMatch) return null;

    const tokens = await this._issueTokenPair(user, options);
    const userDetail = user.toObject ? user.toObject() : { ...(user._doc || user) };
    delete userDetail.password;

    return {
      ...tokens,
      userData: {
        id: user.id,
        name: user.name,
      },
    };
  }

  /**
   * Login with full user details returned alongside tokens
   */

  async loginUserWithDetails(id, password, options = {}) {
    return this.loginUser(id, password, options);
  }

  /**
   * Refresh: validate refresh token → issue new access_token + rotated refresh_token
   */
  async refreshAccessToken(refreshToken, options = {}) {
    let payload;
    const candidateScopes = ['user', 'admin', 'master'];
    let verified = false;
    for (let i = 0; i < candidateScopes.length; i += 1) {
      const scope = candidateScopes[i];
      const { refreshSecret } = getJwtSecretsForScope(scope);
      try {
        payload = jwt.verify(refreshToken, refreshSecret, { audience: scope });
        verified = true;
        break;
      } catch {
        // continue to next candidate secret
      }
    }

    if (!verified) {
      try {
        payload = jwt.verify(refreshToken, JWT_REFRESH_SECRET);
      } catch {
        throw new AppError('Refresh token is invalid or expired', 401);
      }
    }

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

    const user = await User.findById(payload.sub);
    if (!user) throw new AppError('User not found', 404);

    storedToken.revoked = true;
    await storedToken.save();

    return this._issueTokenPair(user, options);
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
  async _issueTokenPair(user, { fingerprintHash = null } = {}) {
    const roleName = user.role || ROLES.USER;
    const tokenScope = getTokenScopeForRole(roleName);
    const { accessSecret, refreshSecret } = getJwtSecretsForScope(tokenScope);

    const accessClaims = {
      sub: user._id.toString(),
      id: user.id,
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
      { sub: user._id.toString(), jti: crypto.randomUUID(), tokenScope },
      refreshSecret,
      { expiresIn: JWT_REFRESH_EXPIRES_IN, audience: tokenScope },
    );

    await OAuthToken.create({
      ownerId: user._id,
      ownerType: 'user',
      identifier: user.id,
      refreshToken,
      expiresAt: new Date(Date.now() + JWT_REFRESH_EXPIRES_IN * 1000),
    });

    return {
      token_type: 'Bearer',
      token_scope: tokenScope,
      access_token: accessToken,
      expires_in: JWT_ACCESS_EXPIRES_IN,
      refresh_token: refreshToken,
    };
  }

  // ─── User CRUD ────────────────────────────────────────────────────────────────

  async createUsers(usersData) {
    try {
      const items = Array.isArray(usersData) ? usersData : [usersData];
      const idsToCheck = items.map((item) => item?.id).filter(Boolean);

      if (idsToCheck.length > 0) {
        const existingUsers = await User.find({ id: { $in: idsToCheck } });
        if (existingUsers && existingUsers.length > 0) {
          const existingIds = existingUsers.map((u) => u.id).join(', ');
          throw new AppError(`User with ID '${existingIds}' already exists`, 400);
        }
      }

      const hashPassword = async (record) => {
        if (!record.password) return record;
        const hashed = await bcrypt.hash(record.password, 10);
        return { ...record, password: hashed };
      };

      if (Array.isArray(usersData)) {
        const hashed = await Promise.all(usersData.map(hashPassword));
        return await User.insertMany(hashed);
      }
      const hashed = await hashPassword(usersData);
      return await User.create(hashed);
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error.code === 11000) {
        throw new AppError('User with this ID already exists', 400);
      }
      throw new AppError('Failed to create user records', 500);
    }
  }

  async getUserById(id) {
    try {
      return await User.find({ id }).select('-password');
    } catch (error) {
      throw new AppError('Failed to fetch user', 500);
    }
  }

  async updateUserById(id, updateData, { isAdmin = false } = {}) {
    if (!Array.isArray(updateData) || updateData.length === 0) {
      throw new AppError(
        'Invalid JSON patch format. Expected a non-empty array of patch operations: [{ op, path, value }]',
        400,
      );
    }

    if (!isAdmin) {
      const protectedRoots = new Set(['role', '_id', 'id', 'haspassword']);
      const touchesProtected = updateData.some((op) => {
        const root = String(op?.path || '').split('/').filter(Boolean)[0]?.toLowerCase();
        return protectedRoots.has(root);
      });
      if (touchesProtected) {
        throw new AppError('You are not authorized to modify protected account fields', 403);
      }
    }

    try {
      const existingUser = await User.findOne({ id });
      if (!existingUser) return null;

      const userObj = existingUser.toObject ? existingUser.toObject() : { ...existingUser };
      const { target: patchedObj } = applyJsonPatch(userObj, updateData);

      if (patchedObj.playlists && !patchedObj.musicList) {
        patchedObj.musicList = patchedObj.playlists;
      } else if (patchedObj.musicList && !patchedObj.playlists) {
        patchedObj.playlists = patchedObj.musicList;
      }

      if (patchedObj.password && patchedObj.password !== existingUser.password) {
        patchedObj.password = await bcrypt.hash(patchedObj.password, 10);
        patchedObj.hasPassword = true;
      }

      delete patchedObj.__v;
      patchedObj._id = existingUser._id;

      const replaceQuery = User.findOneAndReplace(
        { id },
        patchedObj,
        { new: true, runValidators: true },
      );
      if (replaceQuery && typeof replaceQuery.select === 'function') {
        return await replaceQuery.select('-password');
      }
      return await replaceQuery;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(error.message || 'Failed to update user', 500);
    }
  }

  async checkUserExists(id) {
    try {
      const user = await User.findOne({ id });

      if (!user) {
        return {
          exists: false,
          hasPassword: false,
        };
      }
      const hasPassword = Boolean(user.hasPassword || (user.password && user.password.length > 0));
      return {
        exists: true,
        hasPassword,
      };
    } catch (error) {
      throw new AppError('Failed to check user status', 500);
    }
  }

  async deleteUserById(id) {
    try {
      return await User.findOneAndDelete({ id });
    } catch (error) {
      throw new AppError('Failed to delete user', 500);
    }
  }
}

module.exports = new UserService();
