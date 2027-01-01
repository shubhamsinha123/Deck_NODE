/* eslint-disable class-methods-use-this */
const express = require('express');
const userService = require('../services/user.service');
const magicLinkService = require('../services/magicLink.service');
const emailService = require('../services/email.service');
const {
  verifyToken,
  requireRole,
  requirePermission,
} = require('../middleware/auth.middleware');
const { magicLinkRateLimiter } = require('../middleware/rateLimiter.middleware');
const { isAdminUser, isOwnerOrAdmin } = require('../utils/rbac');
const {
  resolveDeviceBinding,
  setAuthCookies,
  clearAuthCookies,
  extractRefreshToken,
  extractBearerToken,
} = require('../utils/tokenSecurity');
const { JWT_REFRESH_EXPIRES_IN } = require('../config/environment');
const STATUS = require('../constants/statusConstants');

const { escapeHtml } = emailService;
const router = express.Router();

function resolveBackendBaseUrl(req) {
  const configured = process.env.BACKEND_URL || process.env.API_BASE_URL;
  if (configured) return configured.replace(/\/+$/, '');
  const forwardedProto = req.headers?.['x-forwarded-proto'];
  const proto = forwardedProto
    ? String(forwardedProto).split(',')[0].trim()
    : (req.protocol || 'http');
  const host = typeof req.get === 'function' ? req.get('host') : req.headers?.host;
  return host ? `${proto}://${host}` : 'http://localhost:5000';
}

function prefersHtmlResponse(req) {
  const accept = String(req.headers?.accept || '');
  return accept.includes('text/html') && !accept.includes('application/json');
}

function buildReviewPageHtml({
  title,
  bodyHtml,
  actionUrl = '',
  submitLabel = '',
  buttonColor = '#15803d',
  token = '',
}) {
  const formBlock = actionUrl
    ? `<form method="POST" action="${escapeHtml(actionUrl)}" style="margin-top:20px;">
        <input type="hidden" name="token" value="${escapeHtml(token)}" />
        <button type="submit" style="background:${escapeHtml(buttonColor)};color:#fff;border:none;padding:12px 22px;border-radius:6px;font-size:15px;font-weight:600;cursor:pointer;">
          ${escapeHtml(submitLabel)}
        </button>
      </form>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>${escapeHtml(title)}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;color:#0f172a;padding:40px 16px;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:28px;">
    <h2 style="margin-top:0;color:#1e3a8a;">${escapeHtml(title)}</h2>
    ${bodyHtml}
    ${formBlock}
  </div>
</body>
</html>`;
}

class UserController {
  // ─── OAuth 2.0 Auth Endpoints ─────────────────────────────────────────────────

  /**
   * POST /api/v1/auth/user-sessions
   * Login with id + password → returns access_token + refresh_token
   */
  async loginUser(req, res) {
    try {
      const { id, password } = req.body;
      if (!id || !password) {
        return res.status(400).json({
          data: null,
          message: 'id and password are required',
          status: STATUS.FAILURE,
        });
      }
      const binding = resolveDeviceBinding(req);
      const result = await userService.loginUser(id, password, {
        fingerprintHash: binding.fingerprintHash,
      });
      if (!result) {
        return res.status(401).json({
          data: null,
          message: 'Invalid credentials',
          status: STATUS.UNAUTHORIZED,
        });
      }
      setAuthCookies(req, res, {
        refreshToken: result.refresh_token,
        deviceFp: binding.deviceFp,
        refreshTtlSeconds: JWT_REFRESH_EXPIRES_IN,
      });
      return res.status(200).json({
        data: result,
        message: 'Login successful',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).send({
        data: null,
        message: error.message || 'Login failed',
        status: STATUS.FAILURE,
      });
    }
  }

  /**
   * POST /api/v1/auth/user-sessions/login
   * Login and return user details alongside tokens
   */
  async loginUserWithDetails(req, res) {
    try {
      const { id, password } = req.body;
      if (!id || !password) {
        return res.status(400).json({
          data: null,
          message: 'id and password are required',
          status: STATUS.FAILURE,
        });
      }
      const binding = resolveDeviceBinding(req);
      const result = await userService.loginUserWithDetails(id, password, {
        fingerprintHash: binding.fingerprintHash,
      });
      if (!result) {
        return res.status(401).json({
          data: null,
          message: 'Invalid credentials',
          status: STATUS.UNAUTHORIZED,
        });
      }
      setAuthCookies(req, res, {
        refreshToken: result.refresh_token,
        deviceFp: binding.deviceFp,
        refreshTtlSeconds: JWT_REFRESH_EXPIRES_IN,
      });
      return res.status(200).json({
        data: result,
        message: 'Login successful',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).send({
        data: null,
        message: error.message || 'Login failed',
        status: STATUS.FAILURE,
      });
    }
  }

  /**
   * POST /api/v1/auth/user-sessions/refresh
   * Body: { refresh_token }
   * Returns a new access_token (+ rotated refresh_token)
   */
  async refreshToken(req, res) {
    try {
      const refreshToken = extractRefreshToken(req);
      if (!refreshToken) {
        return res.status(400).json({
          data: null,
          message: 'refresh_token is required',
          status: STATUS.FAILURE,
        });
      }
      const binding = resolveDeviceBinding(req);
      const result = await userService.refreshAccessToken(refreshToken, {
        fingerprintHash: binding.fingerprintHash,
      });
      setAuthCookies(req, res, {
        refreshToken: result.refresh_token,
        deviceFp: binding.deviceFp,
        refreshTtlSeconds: JWT_REFRESH_EXPIRES_IN,
      });
      return res.status(200).json({
        data: result,
        message: 'Token refreshed successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      const status = error.statusCode || 401;
      return res.status(status).json({
        data: null,
        message: error.message,
        status: STATUS.FAILURE,
      });
    }
  }

  /**
   * POST /api/v1/auth/user-sessions/revoke
   * Body: { refresh_token } or HttpOnly refresh_token cookie (+ optional Bearer token)
   * Invalidates both the refresh token and active access token (logout)
   */
  async revokeToken(req, res) {
    try {
      const refreshToken = extractRefreshToken(req);
      const accessToken = extractBearerToken(req);
      if (!refreshToken && !accessToken) {
        return res.status(400).json({
          data: null,
          message: 'refresh_token is required',
          status: STATUS.FAILURE,
        });
      }
      await userService.revokeToken(refreshToken, accessToken);
      clearAuthCookies(req, res);
      return res.status(200).json({
        data: null,
        message: 'Token revoked successfully. You are logged out.',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      const status = error.statusCode || 400;
      return res.status(status).json({
        data: null,
        message: error.message,
        status: STATUS.FAILURE,
      });
    }
  }

  // ─── User CRUD ────────────────────────────────────────────────────────────────

  async createUsers(req, res) {
    try {
      const response = await userService.createUsers(req.body);
      return res.status(201).send({
        data: response,
        message: "User's data created successfully",
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).send({
        data: null,
        message: error.message || 'Error creating users',
        status: STATUS.FAILURE,
      });
    }
  }

  async getUserById(req, res) {
    try {
      const { userId } = req.params;
      if (!isOwnerOrAdmin(req, userId)) {
        return res.status(403).send({
          data: null,
          message: 'You are not authorized to access this user profile',
          status: STATUS.FORBIDDEN || 'FORBIDDEN',
        });
      }
      const userData = await userService.getUserById(userId);
      if (!userData?.length) {
        return res.status(404).send({
          data: null,
          message: `User with ID '${userId}' not found`,
          status: STATUS.NOT_FOUND,
        });
      }
      return res.status(200).send({
        data: userData,
        message: 'User fetched successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).send({
        data: null,
        message: error.message || 'Error fetching user',
        status: STATUS.FAILURE,
      });
    }
  }

  async updateUserById(req, res) {
    try {
      const { userId } = req.params;
      if (!isOwnerOrAdmin(req, userId)) {
        return res.status(403).send({
          data: null,
          message: 'You are not authorized to modify this user profile',
          status: STATUS.FORBIDDEN || 'FORBIDDEN',
        });
      }
      const updatedUser = await userService.updateUserById(userId, req.body, {
        isAdmin: isAdminUser(req),
      });
      if (!updatedUser) {
        return res.status(404).send({
          data: null,
          message: `User with ID '${userId}' not found`,
          status: STATUS.NOT_FOUND,
        });
      }
      return res.status(200).send({
        data: updatedUser,
        message: `User '${userId}' updated successfully`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).send({
        data: null,
        message: error.message || 'Error updating user',
        status: STATUS.FAILURE,
      });
    }
  }

  async deleteUserById(req, res) {
    try {
      const { userId } = req.params;
      const deletedUser = await userService.deleteUserById(userId);
      if (!deletedUser) {
        return res.status(404).send({
          data: null,
          message: `User with ID '${userId}' not found`,
          status: STATUS.NOT_FOUND,
        });
      }
      return res.status(200).send({
        data: deletedUser,
        message: `User '${userId}' deleted successfully`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).send({
        data: null,
        message: error.message || 'Error deleting user',
        status: STATUS.FAILURE,
      });
    }
  }

  async checkUserExists(req, res) {
    try {
      const { userId } = req.params;
      if (!userId) {
        return res.status(400).json({
          exists: false,
          hasPassword: false,
          message: 'userId parameter is required',
          status: STATUS.FAILURE,
        });
      }
      const result = await userService.checkUserExists(userId);
      return res.status(200).json({
        exists: result.exists,
        hasPassword: result.hasPassword,
        message: 'User status checked successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).send({
        exists: false,
        hasPassword: false,
        data: null,
        message: error.message || 'Error checking user status',
        status: STATUS.FAILURE,
      });
    }
  }

  // ─── Password Setup & IT-Approved Onboarding via Magic Link ──────────────────

  async submitAccessRequest(req, res) {
    try {
      const result = await magicLinkService.submitAccessRequest({
        name: req.body?.name,
        email: req.body?.email,
        message: req.body?.message,
        redirectUrl: req.body?.redirectUrl,
        path: req.body?.path,
        backendBaseUrl: resolveBackendBaseUrl(req),
      });

      return res.status(200).json({
        data: result,
        message: `Access request sent to Deck Digital IT team (${result.notifiedTo})`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Failed to submit access request',
        status: STATUS.FAILURE,
      });
    }
  }

  async listAccessRequests(req, res) {
    try {
      const requests = await magicLinkService.listAccessRequests({
        status: req.query?.status,
      });
      return res.status(200).json({
        data: requests,
        message: 'Access requests retrieved successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        data: null,
        message: error.message || 'Failed to retrieve access requests',
        status: STATUS.FAILURE,
      });
    }
  }

  async reviewAccessRequestApprovePage(req, res) {
    try {
      const token = req.query?.token || '';
      const info = await magicLinkService.getAccessRequestForReview(token);
      const actionUrl = `/api/v1/auth/access-requests/approve?token=${encodeURIComponent(token)}`;
      const html = buildReviewPageHtml({
        title: 'Approve Access Request — Deck Digital IT',
        bodyHtml: `<p><strong>Name:</strong> ${escapeHtml(info.name)}</p>
          <p><strong>Email:</strong> ${escapeHtml(info.email)}</p>
          <p><strong>Message:</strong><br/>${escapeHtml(info.message)}</p>
          <p style="font-size:13px;color:#475569;">Confirming will email a one-time expiring signup Magic Link to ${escapeHtml(info.email)}.</p>`,
        actionUrl,
        submitLabel: 'Confirm Approve & Send Magic Link',
        buttonColor: '#15803d',
        token,
      });
      return res.status(200).type('html').send(html);
    } catch (error) {
      const status = error.statusCode || 400;
      return res.status(status).type('html').send(buildReviewPageHtml({
        title: 'Access Request Review',
        bodyHtml: `<p style="color:#b91c1c;">${escapeHtml(error.message || 'Invalid link')}</p>`,
      }));
    }
  }

  async reviewAccessRequestRejectPage(req, res) {
    try {
      const token = req.query?.token || '';
      const info = await magicLinkService.getAccessRequestForReview(token);
      const actionUrl = `/api/v1/auth/access-requests/reject?token=${encodeURIComponent(token)}`;
      const html = buildReviewPageHtml({
        title: 'Reject Access Request — Deck Digital IT',
        bodyHtml: `<p><strong>Name:</strong> ${escapeHtml(info.name)}</p>
          <p><strong>Email:</strong> ${escapeHtml(info.email)}</p>
          <p><strong>Message:</strong><br/>${escapeHtml(info.message)}</p>`,
        actionUrl,
        submitLabel: 'Confirm Reject Request',
        buttonColor: '#b91c1c',
        token,
      });
      return res.status(200).type('html').send(html);
    } catch (error) {
      const status = error.statusCode || 400;
      return res.status(status).type('html').send(buildReviewPageHtml({
        title: 'Access Request Review',
        bodyHtml: `<p style="color:#b91c1c;">${escapeHtml(error.message || 'Invalid link')}</p>`,
      }));
    }
  }

  async approveAccessRequest(req, res) {
    try {
      const result = await magicLinkService.approveAccessRequest({
        token: req.body?.token || req.query?.token,
        requestId: req.params?.requestId || req.body?.requestId,
        reviewedBy: req.user?.id || 'IT_EMAIL_LINK',
        expiresInMinutes: req.body?.expiresInMinutes,
        redirectUrl: req.body?.redirectUrl,
        path: req.body?.path,
      });

      if (prefersHtmlResponse(req) && !req.params?.requestId) {
        return res.status(200).type('html').send(buildReviewPageHtml({
          title: 'Signup Magic Link Sent',
          bodyHtml: `<p>Approved request for <strong>${escapeHtml(result.name)}</strong> (${escapeHtml(result.email)}).</p>
            <p>An expiring Magic Link (${escapeHtml(result.expiresInMinutes)} mins) has been emailed via Brevo.</p>`,
        }));
      }

      return res.status(200).json({
        data: result,
        message: `Access request approved and signup magic link sent to ${result.email}`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      if (prefersHtmlResponse(req) && !req.params?.requestId) {
        return res.status(error.statusCode || 400).type('html').send(buildReviewPageHtml({
          title: 'Approval Failed',
          bodyHtml: `<p style="color:#b91c1c;">${escapeHtml(error.message)}</p>`,
        }));
      }
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Failed to approve access request',
        status: STATUS.FAILURE,
      });
    }
  }

  async rejectAccessRequest(req, res) {
    try {
      const result = await magicLinkService.rejectAccessRequest({
        token: req.body?.token || req.query?.token,
        requestId: req.params?.requestId || req.body?.requestId,
        reviewedBy: req.user?.id || 'IT_EMAIL_LINK',
        reason: req.body?.reason,
      });

      if (prefersHtmlResponse(req) && !req.params?.requestId) {
        return res.status(200).type('html').send(buildReviewPageHtml({
          title: 'Access Request Rejected',
          bodyHtml: `<p>Rejected access request for <strong>${escapeHtml(result.name)}</strong> (${escapeHtml(result.email)}).</p>`,
        }));
      }

      return res.status(200).json({
        data: result,
        message: `Access request for ${result.email} rejected`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      if (prefersHtmlResponse(req) && !req.params?.requestId) {
        return res.status(error.statusCode || 400).type('html').send(buildReviewPageHtml({
          title: 'Rejection Failed',
          bodyHtml: `<p style="color:#b91c1c;">${escapeHtml(error.message)}</p>`,
        }));
      }
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Failed to reject access request',
        status: STATUS.FAILURE,
      });
    }
  }

  async requestPasswordMagicLink(req, res) {
    try {
      const hasUserId = Boolean(req.body?.userId || req.body?.id);
      if (!hasUserId && (req.body?.name || req.body?.message)) {
        return this.submitAccessRequest(req, res);
      }

      const result = await magicLinkService.requestCreatePasswordLink({
        userId: req.body?.userId || req.body?.id,
        email: req.body?.email,
        expiresInMinutes: req.body?.expiresInMinutes,
        redirectUrl: req.body?.redirectUrl,
        path: req.body?.path,
      });

      return res.status(200).json({
        data: result,
        message: `Password setup magic link sent to ${result.to}`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Failed to send password setup magic link',
        status: STATUS.FAILURE,
      });
    }
  }

  async verifyPasswordMagicLink(req, res) {
    try {
      const token = req.query?.token || req.params?.token;
      const result = await magicLinkService.verifyMagicLinkToken(token);
      return res.status(200).json({
        data: result,
        message: 'Magic link is valid',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Invalid or expired magic link',
        status: STATUS.FAILURE,
      });
    }
  }

  async completePasswordMagicLink(req, res) {
    try {
      const result = await magicLinkService.completePasswordSetup({
        token: req.body?.token || req.query?.token,
        password: req.body?.password || req.body?.newPassword,
        id: req.body?.id || req.body?.userId,
        name: req.body?.name,
        location: req.body?.location,
        country: req.body?.country,
        mobileNumber: req.body?.mobileNumber,
        date: req.body?.date,
        visaStatus: req.body?.visaStatus,
        eDate: req.body?.eDate,
        avatar: req.body?.avatar,
        avatarSeed: req.body?.avatarSeed,
      });

      const isSignup = Boolean(result.location && result.country);
      return res.status(200).json({
        data: result,
        message: isSignup
          ? 'Account created successfully via magic link. You can now log in.'
          : 'Password created successfully. You can now log in.',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Failed to create password',
        status: STATUS.FAILURE,
      });
    }
  }
}

const userController = new UserController();

// ─── Public Routes (no auth) ─────────────────────────────────────────────────
router.get('/v1/auth/check-user/:userId', userController.checkUserExists.bind(userController));
router.get('/api/v1/auth/check-user/:userId', userController.checkUserExists.bind(userController));
router.post('/api/v1/auth/user-sessions', userController.loginUser.bind(userController));
router.post('/api/v1/auth/user-sessions/login', userController.loginUserWithDetails.bind(userController));
router.post('/api/v1/auth/user-sessions/refresh', userController.refreshToken.bind(userController));
router.post('/api/v1/auth/user-sessions/revoke', userController.revokeToken.bind(userController));
router.post(
  '/api/v1/auth/magic-link/request',
  magicLinkRateLimiter,
  userController.requestPasswordMagicLink.bind(userController),
);
router.get(
  '/api/v1/auth/magic-link/verify',
  magicLinkRateLimiter,
  userController.verifyPasswordMagicLink.bind(userController),
);
router.post(
  '/api/v1/auth/magic-link/complete',
  magicLinkRateLimiter,
  userController.completePasswordMagicLink.bind(userController),
);
router.post(
  '/api/v1/auth/access-requests',
  magicLinkRateLimiter,
  userController.submitAccessRequest.bind(userController),
);
router.get(
  '/api/v1/auth/access-requests/approve',
  magicLinkRateLimiter,
  userController.reviewAccessRequestApprovePage.bind(userController),
);
router.post(
  '/api/v1/auth/access-requests/approve',
  magicLinkRateLimiter,
  userController.approveAccessRequest.bind(userController),
);
router.get(
  '/api/v1/auth/access-requests/reject',
  magicLinkRateLimiter,
  userController.reviewAccessRequestRejectPage.bind(userController),
);
router.post(
  '/api/v1/auth/access-requests/reject',
  magicLinkRateLimiter,
  userController.rejectAccessRequest.bind(userController),
);
router.get(
  '/api/v1/auth/access-requests',
  verifyToken,
  requireRole('admin', 'superadmin'),
  requirePermission('read'),
  userController.listAccessRequests.bind(userController),
);
router.post(
  '/api/v1/auth/access-requests/:requestId/approve',
  verifyToken,
  requireRole('admin', 'superadmin'),
  requirePermission('write'),
  userController.approveAccessRequest.bind(userController),
);
router.post(
  '/api/v1/auth/access-requests/:requestId/reject',
  verifyToken,
  requireRole('admin', 'superadmin'),
  requirePermission('write'),
  userController.rejectAccessRequest.bind(userController),
);

router.post(
  '/api/v1/users',
  verifyToken,
  requireRole('admin', 'superadmin'),
  requirePermission('write'),
  userController.createUsers.bind(userController),
);
router.patch(
  '/api/v1/users/:userId',
  verifyToken,
  requireRole('user', 'superuser', 'admin', 'superadmin'),
  requirePermission('write'),
  userController.updateUserById.bind(userController),
);

// ─── User Routes ─────────────────────────────────────────────────────────────
router.get(
  '/api/v1/users/:userId',
  verifyToken,
  requireRole('user', 'superuser', 'admin', 'superadmin'),
  requirePermission('read'),
  userController.getUserById.bind(userController),
);
router.delete(
  '/api/v1/users/:userId',
  verifyToken,
  requireRole('superadmin'),
  requirePermission('delete'),
  userController.deleteUserById.bind(userController),
);

userController.router = router;

module.exports = userController;
