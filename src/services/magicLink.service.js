/* eslint-disable class-methods-use-this, no-underscore-dangle */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const MagicLinkToken = require('../models/MagicLinkToken');
const AccessRequest = require('../models/AccessRequest');
const emailService = require('./email.service');
const AppError = require('../exceptions/AppError');

const { escapeHtml, parseSenderAddress } = emailService;
const DEFAULT_EXPIRY_MINUTES = 15;
const DEFAULT_ONBOARD_EXPIRY_MINUTES = 60;
const MIN_EXPIRY_MINUTES = 1;
const MAX_EXPIRY_MINUTES = 60;
const MAX_ONBOARD_EXPIRY_MINUTES = 1440;
const APPROVAL_EXPIRY_DAYS = 7;
const USER_ID_REGEX = /^[a-zA-Z0-9+_.-]+$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ALLOWED_REDIRECT_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://deck-ui.onrender.com',
];

function hashToken(rawToken) {
  return crypto
    .createHash('sha256')
    .update(String(rawToken))
    .digest('hex');
}

function clampMinutes(value, fallback, maxLimit) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(maxLimit, Math.max(MIN_EXPIRY_MINUTES, Math.round(num)));
}

function resolveExpiryMinutes(requestedMinutes, { isOnboarding = false } = {}) {
  const envRaw = isOnboarding
    ? (process.env.MAGIC_LINK_ONBOARD_EXPIRES_MINUTES || process.env.MAGIC_LINK_EXPIRES_MINUTES)
    : process.env.MAGIC_LINK_EXPIRES_MINUTES;
  const maxLimit = isOnboarding ? MAX_ONBOARD_EXPIRY_MINUTES : MAX_EXPIRY_MINUTES;
  const defaultVal = isOnboarding ? DEFAULT_ONBOARD_EXPIRY_MINUTES : DEFAULT_EXPIRY_MINUTES;
  const envMinutes = parseInt(envRaw, 10);
  const base = Number.isFinite(envMinutes)
    ? clampMinutes(envMinutes, defaultVal, maxLimit)
    : defaultVal;

  if (requestedMinutes === undefined || requestedMinutes === null || requestedMinutes === '') {
    return base;
  }
  return clampMinutes(requestedMinutes, base, maxLimit);
}

function resolveMagicLinkBaseUrl(requestedUrl) {
  const envOrigin = process.env.FRONTEND_URL || process.env.MAGIC_LINK_BASE_URL;
  const fallback = (envOrigin || 'https://deck-ui.onrender.com').replace(/\/+$/, '');
  if (!requestedUrl) return fallback;

  try {
    const parsed = new URL(String(requestedUrl).trim());
    const allowedSet = new Set(ALLOWED_REDIRECT_ORIGINS);
    if (envOrigin) {
      allowedSet.add(new URL(envOrigin).origin);
    }
    if (allowedSet.has(parsed.origin)) {
      return parsed.origin;
    }
  } catch {
    // Fallback to safe configured origin
  }
  return fallback;
}

function sanitizeSafePath(path, defaultPath = '/set-password') {
  const raw = String(path || defaultPath).trim();
  return raw.startsWith('/') ? raw : defaultPath;
}

function resolveItTeamEmail() {
  const configured = process.env.IT_TEAM_EMAIL
    || process.env.BREVO_IT_EMAIL
    || process.env.BREVO_SENDER_EMAIL;
  const parsed = parseSenderAddress(configured, 'Deck Digital IT');
  return parsed.email ? parsed.email.toLowerCase() : null;
}

function formatUserResponse(userDoc) {
  return {
    id: userDoc.id,
    name: userDoc.name,
    email: userDoc.email,
    location: userDoc.location,
    country: userDoc.country,
    mobileNumber: userDoc.mobileNumber || undefined,
    visaStatus: userDoc.visaStatus || undefined,
    hasPassword: true,
    role: userDoc.role || 'user',
  };
}

class MagicLinkService {
  buildMagicLinkEmailHtml({
    name,
    userId,
    magicLinkUrl,
    expiresInMinutes,
    isOnboarding = false,
  }) {
    const heading = isOnboarding
      ? 'Welcome to Deck Digital — Complete Your Signup'
      : 'Set Your Account Password';
    const intro = isOnboarding
      ? 'The Deck Digital IT team has approved your access request. Click below to '
        + 'fill in your profile details, choose your User ID, and create your password.'
      : 'Use the secure magic link below to create your password for account ID '
        + `<strong>${escapeHtml(userId)}</strong>.`;
    const buttonLabel = isOnboarding ? 'Complete My Signup' : 'Create My Password';

    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; max-width: 600px;">
        <h2 style="color: #1e40af; margin-bottom: 10px;">${escapeHtml(heading)}</h2>
        <p>Hi ${escapeHtml(name || userId || 'there')},</p>
        <p>${intro}</p>
        <p style="margin: 22px 0;">
          <a href="${escapeHtml(magicLinkUrl)}" style="background: #1e40af; color: #ffffff; padding: 12px 22px; text-decoration: none; border-radius: 6px; font-weight: 600; display: inline-block;">
            ${escapeHtml(buttonLabel)}
          </a>
        </p>
        <p style="font-size: 13px; color: #475569;">
          Or copy and paste this link into your browser:<br />
          <a href="${escapeHtml(magicLinkUrl)}" style="color: #2563eb; word-break: break-all;">${escapeHtml(magicLinkUrl)}</a>
        </p>
        <hr style="border: none; border-top: 1px dashed #cbd5e1; margin: 18px 0;" />
        <p style="font-size: 12px; color: #64748b;">
          This link expires in <strong>${escapeHtml(expiresInMinutes)} minutes</strong> and can only be used once. If you did not request this, you can safely ignore this email.
        </p>
      </div>
    `;
  }

  buildItAccessRequestEmailHtml({
    requestId,
    name,
    email,
    message,
    approveUrl,
    rejectUrl,
  }) {
    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; max-width: 640px;">
        <h2 style="color: #1e3a8a; margin-bottom: 8px;">New User Access Request — Deck Digital</h2>
        <p style="color: #475569; margin-top: 0;">A visitor submitted an onboarding request and needs IT approval to receive a signup Magic Link.</p>
        <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px;">
          <tr>
            <td style="padding: 8px 10px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: 600; width: 140px;">Request ID</td>
            <td style="padding: 8px 10px; border: 1px solid #e2e8f0;">${escapeHtml(requestId)}</td>
          </tr>
          <tr>
            <td style="padding: 8px 10px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: 600;">Name</td>
            <td style="padding: 8px 10px; border: 1px solid #e2e8f0;">${escapeHtml(name)}</td>
          </tr>
          <tr>
            <td style="padding: 8px 10px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: 600;">Email ID</td>
            <td style="padding: 8px 10px; border: 1px solid #e2e8f0;">${escapeHtml(email)}</td>
          </tr>
          <tr>
            <td style="padding: 8px 10px; border: 1px solid #e2e8f0; background: #f8fafc; font-weight: 600; vertical-align: top;">Message</td>
            <td style="padding: 8px 10px; border: 1px solid #e2e8f0; white-space: pre-wrap;">${escapeHtml(message)}</td>
          </tr>
        </table>
        <p style="margin: 22px 0;">
          <a href="${escapeHtml(approveUrl)}" style="background: #15803d; color: #ffffff; padding: 12px 20px; text-decoration: none; border-radius: 6px; font-weight: 600; display: inline-block; margin-right: 10px;">
            Approve &amp; Send Signup Magic Link
          </a>
          <a href="${escapeHtml(rejectUrl)}" style="background: #b91c1c; color: #ffffff; padding: 12px 20px; text-decoration: none; border-radius: 6px; font-weight: 600; display: inline-block;">
            Reject
          </a>
        </p>
        <p style="font-size: 12px; color: #64748b;">
          When approved, the user will receive an expiring one-time Magic Link to enter all required account fields (User ID, location, country, password) on their own.
        </p>
      </div>
    `;
  }

  async submitAccessRequest({
    name,
    email,
    message,
    redirectUrl,
    path = '/set-password',
    backendBaseUrl,
  }) {
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanMessage = String(message || '').trim();

    if (!cleanName) {
      throw new AppError('Name is required', 400);
    }
    if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
      throw new AppError('Valid email is required', 400);
    }
    if (!cleanMessage) {
      throw new AppError('Message is required', 400);
    }

    const existingUser = await User.findOne({ email: cleanEmail });
    if (existingUser) {
      const hasPass = Boolean(
        existingUser.hasPassword || (existingUser.password && existingUser.password.length > 0),
      );
      if (hasPass) {
        throw new AppError(
          'An account with this email already exists. Please sign in instead.',
          400,
        );
      }
    }

    const itTeamEmail = resolveItTeamEmail();
    if (!itTeamEmail) {
      throw new AppError(
        'IT team notification email is not configured (set IT_TEAM_EMAIL or BREVO_SENDER_EMAIL)',
        503,
      );
    }

    await AccessRequest.updateMany(
      { email: cleanEmail, status: 'PENDING' },
      {
        status: 'REJECTED',
        rejectionReason: 'Superseded by a newer access request',
        reviewedAt: new Date(),
      },
    );

    const rawApprovalToken = crypto.randomBytes(32).toString('hex');
    const approvalTokenHash = hashToken(rawApprovalToken);
    const approvalExpiresAt = new Date(
      Date.now() + APPROVAL_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
    );
    const safeRedirect = resolveMagicLinkBaseUrl(redirectUrl);
    const safePath = sanitizeSafePath(path, '/set-password');

    const requestDoc = await AccessRequest.create({
      name: cleanName,
      email: cleanEmail,
      message: cleanMessage.slice(0, 2000),
      status: 'PENDING',
      approvalTokenHash,
      approvalExpiresAt,
      preferredRedirectUrl: safeRedirect,
      preferredPath: safePath,
    });

    const cleanBackend = String(backendBaseUrl || 'http://localhost:5000').replace(/\/+$/, '');
    const encodedToken = encodeURIComponent(rawApprovalToken);
    const approveUrl = `${cleanBackend}/api/v1/auth/access-requests/approve?token=${encodedToken}`;
    const rejectUrl = `${cleanBackend}/api/v1/auth/access-requests/reject?token=${encodedToken}`;

    const emailResult = await emailService.sendViaBrevo({
      to: itTeamEmail,
      subject: `New Access Request from ${cleanName} (${cleanEmail})`,
      html: this.buildItAccessRequestEmailHtml({
        requestId: String(requestDoc._id),
        name: cleanName,
        email: cleanEmail,
        message: cleanMessage,
        approveUrl,
        rejectUrl,
      }),
      defaultSenderName: 'Deck Digital Access Portal',
      replyTo: {
        email: cleanEmail,
        name: cleanName,
      },
    });

    if (!emailResult.sent) {
      await AccessRequest.deleteOne({ _id: requestDoc._id }).catch(() => {});
      throw new AppError(
        emailResult.error || 'Failed to notify IT team about access request',
        process.env.BREVO_API_KEY ? 502 : 503,
      );
    }

    return {
      requestId: requestDoc._id,
      name: cleanName,
      email: cleanEmail,
      status: 'PENDING',
      notifiedTo: itTeamEmail,
      sent: true,
      provider: emailResult.provider,
      messageId: emailResult.messageId,
    };
  }

  async getAccessRequestForReview(rawApprovalToken) {
    const trimmed = String(rawApprovalToken || '').trim();
    if (!trimmed) {
      throw new AppError('Approval token is required', 400);
    }

    const requestDoc = await AccessRequest.findOne({
      approvalTokenHash: hashToken(trimmed),
    });
    if (!requestDoc) {
      throw new AppError('Access request link is invalid or has already been processed', 404);
    }
    if (requestDoc.status !== 'PENDING') {
      throw new AppError(
        `Access request has already been ${requestDoc.status.toLowerCase()}`,
        400,
      );
    }
    if (requestDoc.approvalExpiresAt && new Date(requestDoc.approvalExpiresAt) <= new Date()) {
      throw new AppError('Approval link has expired', 400);
    }

    return {
      requestId: requestDoc._id,
      name: requestDoc.name,
      email: requestDoc.email,
      message: requestDoc.message,
      status: requestDoc.status,
      createdAt: requestDoc.createdAt,
    };
  }

  async approveAccessRequest({
    token,
    requestId,
    reviewedBy = 'IT_TEAM',
    expiresInMinutes,
    redirectUrl,
    path,
  }) {
    let requestDoc = null;
    if (token) {
      const trimmedToken = String(token).trim();
      requestDoc = await AccessRequest.findOne({
        approvalTokenHash: hashToken(trimmedToken),
      });
      if (!requestDoc) {
        throw new AppError('Invalid or already processed approval token', 404);
      }
      if (requestDoc.status !== 'PENDING') {
        throw new AppError(
          `Access request has already been ${requestDoc.status.toLowerCase()}`,
          400,
        );
      }
      if (requestDoc.approvalExpiresAt && new Date(requestDoc.approvalExpiresAt) <= new Date()) {
        throw new AppError('Approval link has expired', 400);
      }
    } else if (requestId) {
      requestDoc = await AccessRequest.findById(requestId);
      if (!requestDoc) {
        throw new AppError(`Access request '${requestId}' not found`, 404);
      }
      if (requestDoc.status === 'COMPLETED') {
        throw new AppError('User has already completed signup for this request', 400);
      }
      if (requestDoc.status === 'REJECTED') {
        throw new AppError('Rejected access requests cannot be approved', 400);
      }
    } else {
      throw new AppError('Either approval token or requestId is required', 400);
    }

    const ttlMinutes = resolveExpiryMinutes(expiresInMinutes, { isOnboarding: true });
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(rawToken);

    await MagicLinkToken.updateMany(
      { email: requestDoc.email, purpose: 'ONBOARD_SIGNUP', used: false },
      { used: true, usedAt: new Date() },
    );

    const tokenDoc = await MagicLinkToken.create({
      name: requestDoc.name,
      email: requestDoc.email,
      accessRequestId: requestDoc._id,
      tokenHash,
      purpose: 'ONBOARD_SIGNUP',
      expiresAt,
      used: false,
    });

    const baseUrl = resolveMagicLinkBaseUrl(redirectUrl || requestDoc.preferredRedirectUrl);
    const safePath = sanitizeSafePath(path || requestDoc.preferredPath, '/set-password');
    const magicLinkUrl = `${baseUrl}${safePath}?token=${rawToken}&mode=signup`;

    const emailResult = await emailService.sendViaBrevo({
      to: requestDoc.email,
      subject: `Welcome to Deck Digital — Complete Your Signup (expires in ${ttlMinutes} mins)`,
      html: this.buildMagicLinkEmailHtml({
        name: requestDoc.name,
        magicLinkUrl,
        expiresInMinutes: ttlMinutes,
        isOnboarding: true,
      }),
      defaultSenderName: 'Deck Digital',
    });

    if (!emailResult.sent) {
      await MagicLinkToken.deleteOne({ _id: tokenDoc._id }).catch(() => {});
      throw new AppError(
        emailResult.error || 'Failed to send onboarding magic link email',
        process.env.BREVO_API_KEY ? 502 : 503,
      );
    }

    requestDoc.status = 'APPROVED';
    requestDoc.reviewedAt = new Date();
    requestDoc.reviewedBy = reviewedBy;
    requestDoc.approvedMagicLinkExpiresAt = expiresAt;
    requestDoc.approvalTokenHash = undefined;
    await requestDoc.save();

    return {
      requestId: requestDoc._id,
      name: requestDoc.name,
      email: requestDoc.email,
      status: 'APPROVED',
      expiresAt,
      expiresInMinutes: ttlMinutes,
      sent: true,
      provider: emailResult.provider,
      messageId: emailResult.messageId,
    };
  }

  async rejectAccessRequest({
    token,
    requestId,
    reviewedBy = 'IT_TEAM',
    reason = 'Declined by Deck Digital IT team',
  }) {
    let requestDoc = null;
    if (token) {
      requestDoc = await AccessRequest.findOne({
        approvalTokenHash: hashToken(String(token).trim()),
      });
    } else if (requestId) {
      requestDoc = await AccessRequest.findById(requestId);
    } else {
      throw new AppError('Either approval token or requestId is required', 400);
    }

    if (!requestDoc) {
      throw new AppError('Access request not found or already processed', 404);
    }
    if (requestDoc.status !== 'PENDING') {
      throw new AppError(
        `Access request has already been ${requestDoc.status.toLowerCase()}`,
        400,
      );
    }

    requestDoc.status = 'REJECTED';
    requestDoc.reviewedAt = new Date();
    requestDoc.reviewedBy = reviewedBy;
    requestDoc.rejectionReason = String(reason || '').trim().slice(0, 500);
    requestDoc.approvalTokenHash = undefined;
    await requestDoc.save();

    return {
      requestId: requestDoc._id,
      name: requestDoc.name,
      email: requestDoc.email,
      status: 'REJECTED',
    };
  }

  async listAccessRequests({ status } = {}) {
    const filter = {};
    if (status) {
      filter.status = String(status).trim().toUpperCase();
    }
    return AccessRequest.find(filter)
      .select('-approvalTokenHash')
      .sort({ createdAt: -1 })
      .limit(100);
  }

  async requestCreatePasswordLink({
    userId,
    email,
    expiresInMinutes,
    redirectUrl,
    path = '/set-password',
  }) {
    const cleanUserId = String(userId || '').trim();
    if (!cleanUserId) {
      throw new AppError('userId is required', 400);
    }

    const user = await User.findOne({ id: cleanUserId });
    if (!user) {
      throw new AppError(`User with ID '${cleanUserId}' not found`, 404);
    }

    const alreadyHasPassword = Boolean(
      user.hasPassword || (user.password && user.password.length > 0),
    );
    if (alreadyHasPassword) {
      throw new AppError('Password is already set for this user. Please sign in instead.', 400);
    }

    const inputEmail = email ? String(email).trim().toLowerCase() : '';
    const storedEmail = user.email ? String(user.email).trim().toLowerCase() : '';
    if (storedEmail && inputEmail && storedEmail !== inputEmail) {
      throw new AppError('Provided email does not match the registered email for this user', 400);
    }

    const targetEmail = storedEmail || inputEmail;
    if (!targetEmail || !EMAIL_REGEX.test(targetEmail)) {
      throw new AppError('Valid recipient email is required', 400);
    }

    const ttlMinutes = resolveExpiryMinutes(expiresInMinutes);
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(rawToken);

    await MagicLinkToken.updateMany(
      { userId: user.id, purpose: 'CREATE_PASSWORD', used: false },
      { used: true, usedAt: new Date() },
    );

    const tokenDoc = await MagicLinkToken.create({
      userId: user.id,
      email: targetEmail,
      tokenHash,
      purpose: 'CREATE_PASSWORD',
      expiresAt,
      used: false,
    });

    const baseUrl = resolveMagicLinkBaseUrl(redirectUrl);
    const safePath = sanitizeSafePath(path, '/set-password');
    const encodedId = encodeURIComponent(user.id);
    const magicLinkUrl = `${baseUrl}${safePath}?token=${rawToken}&userId=${encodedId}`;

    const emailResult = await emailService.sendViaBrevo({
      to: targetEmail,
      subject: `Create your Deck Digital password (expires in ${ttlMinutes} mins)`,
      html: this.buildMagicLinkEmailHtml({
        name: user.name,
        userId: user.id,
        magicLinkUrl,
        expiresInMinutes: ttlMinutes,
      }),
      defaultSenderName: 'Deck Digital',
    });

    if (!emailResult.sent) {
      await MagicLinkToken.deleteOne({ _id: tokenDoc._id }).catch(() => {});
      throw new AppError(
        emailResult.error || 'Failed to send magic link email',
        process.env.BREVO_API_KEY ? 502 : 503,
      );
    }

    return {
      userId: user.id,
      to: targetEmail,
      expiresAt,
      expiresInMinutes: ttlMinutes,
      sent: true,
      provider: emailResult.provider,
      messageId: emailResult.messageId,
    };
  }

  async verifyMagicLinkToken(rawToken) {
    const trimmed = String(rawToken || '').trim();
    if (!trimmed) {
      throw new AppError('Magic link token is required', 400);
    }

    const tokenDoc = await MagicLinkToken.findOne({
      tokenHash: hashToken(trimmed),
    });

    if (!tokenDoc || tokenDoc.used || new Date(tokenDoc.expiresAt) <= new Date()) {
      throw new AppError('Magic link is invalid or has expired', 400);
    }

    if (tokenDoc.purpose === 'ONBOARD_SIGNUP') {
      return {
        valid: true,
        mode: 'ONBOARD_SIGNUP',
        name: tokenDoc.name,
        email: tokenDoc.email,
        expiresAt: tokenDoc.expiresAt,
        requiredFields: ['id', 'name', 'location', 'country', 'password'],
      };
    }

    const user = await User.findOne({ id: tokenDoc.userId });
    if (!user) {
      throw new AppError(`User with ID '${tokenDoc.userId}' not found`, 404);
    }

    const alreadyHasPassword = Boolean(
      user.hasPassword || (user.password && user.password.length > 0),
    );
    if (alreadyHasPassword) {
      throw new AppError('Password is already set for this user', 400);
    }

    return {
      valid: true,
      userId: user.id,
      name: user.name,
      email: tokenDoc.email,
      expiresAt: tokenDoc.expiresAt,
    };
  }

  async _completeOnboardingSignup(tokenDoc, payload) {
    const cleanId = String(payload.id || payload.userId || '').trim();
    const cleanName = String(payload.name || tokenDoc.name || '').trim();
    const cleanLocation = String(payload.location || '').trim();
    const cleanCountry = String(payload.country || '').trim();

    if (!cleanId || !USER_ID_REGEX.test(cleanId)) {
      throw new AppError('Valid alphanumeric User ID (id) is required', 400);
    }
    if (!cleanName) {
      throw new AppError('Name is required', 400);
    }
    if (!cleanLocation) {
      throw new AppError('Location is required', 400);
    }
    if (!cleanCountry) {
      throw new AppError('Country is required', 400);
    }

    const existingById = await User.findOne({ id: cleanId });
    if (existingById) {
      throw new AppError(`User with ID '${cleanId}' already exists`, 400);
    }

    const cleanMobile = payload.mobileNumber ? String(payload.mobileNumber).trim() : '';
    if (cleanMobile) {
      const existingMobile = await User.findOne({ mobileNumber: cleanMobile });
      if (existingMobile) {
        throw new AppError('A user with this mobile number already exists', 400);
      }
    }

    const consumed = await MagicLinkToken.findOneAndUpdate(
      {
        tokenHash: tokenDoc.tokenHash,
        purpose: 'ONBOARD_SIGNUP',
        used: false,
        expiresAt: { $gt: new Date() },
      },
      {
        used: true,
        usedAt: new Date(),
      },
      { new: true },
    );

    if (!consumed) {
      throw new AppError('Magic link is invalid, already used, or expired', 400);
    }

    const hashedPassword = await bcrypt.hash(payload.password, 10);
    const newUserPayload = {
      id: cleanId,
      name: cleanName,
      email: tokenDoc.email,
      location: cleanLocation,
      country: cleanCountry,
      password: hashedPassword,
      hasPassword: true,
      role: 'user',
    };

    if (cleanMobile) newUserPayload.mobileNumber = cleanMobile;
    if (payload.date) newUserPayload.date = payload.date;
    if (payload.visaStatus) newUserPayload.visaStatus = payload.visaStatus;
    if (payload.eDate) newUserPayload.eDate = payload.eDate;
    if (payload.avatar) newUserPayload.avatar = payload.avatar;
    if (payload.avatarSeed) newUserPayload.avatarSeed = payload.avatarSeed;

    const createdUser = await User.create(newUserPayload);

    if (tokenDoc.accessRequestId) {
      await AccessRequest.findByIdAndUpdate(tokenDoc.accessRequestId, {
        status: 'COMPLETED',
        createdUserId: createdUser.id,
        completedAt: new Date(),
      }).catch(() => {});
    }

    return formatUserResponse(createdUser);
  }

  async completePasswordSetup(payload = {}) {
    const trimmedToken = String(payload.token || '').trim();
    const { password } = payload;

    if (!trimmedToken) {
      throw new AppError('Magic link token is required', 400);
    }
    if (typeof password !== 'string' || password.length < 6) {
      throw new AppError('Password must be at least 6 characters long', 400);
    }

    const tokenHash = hashToken(trimmedToken);
    const existingToken = await MagicLinkToken.findOne({ tokenHash });

    if (
      !existingToken
      || existingToken.used
      || new Date(existingToken.expiresAt) <= new Date()
    ) {
      throw new AppError('Magic link is invalid, already used, or expired', 400);
    }

    if (existingToken.purpose === 'ONBOARD_SIGNUP') {
      return this._completeOnboardingSignup(existingToken, payload);
    }

    const consumed = await MagicLinkToken.findOneAndUpdate(
      {
        tokenHash,
        purpose: 'CREATE_PASSWORD',
        used: false,
        expiresAt: { $gt: new Date() },
      },
      {
        used: true,
        usedAt: new Date(),
      },
      { new: true },
    );

    if (!consumed) {
      throw new AppError('Magic link is invalid, already used, or expired', 400);
    }

    const user = await User.findOne({ id: consumed.userId });
    if (!user) {
      throw new AppError(`User with ID '${consumed.userId}' not found`, 404);
    }

    const alreadyHasPassword = Boolean(
      user.hasPassword || (user.password && user.password.length > 0),
    );
    if (alreadyHasPassword) {
      throw new AppError('Password is already set for this user', 400);
    }

    user.password = await bcrypt.hash(password, 10);
    user.hasPassword = true;
    if (!user.email && consumed.email) {
      user.email = consumed.email;
    }
    await user.save();

    return {
      id: user.id,
      name: user.name,
      email: user.email || consumed.email,
      hasPassword: true,
    };
  }
}

module.exports = new MagicLinkService();
