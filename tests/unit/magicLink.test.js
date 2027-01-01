const crypto = require('crypto');
const axios = require('axios');
const bcrypt = require('bcryptjs');

jest.mock('../../src/models/User');
jest.mock('../../src/models/MagicLinkToken');
jest.mock('../../src/models/AccessRequest');
jest.mock('axios');
jest.mock('../../src/config/redis', () => ({
  redisClient: { isOpen: false },
  getRedisClient: jest.fn(),
}));

const User = require('../../src/models/User');
const MagicLinkToken = require('../../src/models/MagicLinkToken');
const AccessRequest = require('../../src/models/AccessRequest');
const emailService = require('../../src/services/email.service');
const magicLinkService = require('../../src/services/magicLink.service');
const userController = require('../../src/controllers/user.controller');

describe('Magic Link Password Setup Unit Tests', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      BREVO_API_KEY: 'xkeysib-test-key',
      BREVO_SENDER_EMAIL: 'no-reply@deckdigital.test',
      FRONTEND_URL: 'http://localhost:3000',
      MAGIC_LINK_EXPIRES_MINUTES: '15',
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('requestCreatePasswordLink', () => {
    it('hashes token, invalidates prior links, and sends Brevo email', async () => {
      const userDoc = {
        id: 'T950',
        name: 'Aarav Rao',
        email: 'aarav@example.com',
        hasPassword: false,
        password: null,
      };
      User.findOne.mockResolvedValue(userDoc);
      MagicLinkToken.updateMany.mockResolvedValue({ modifiedCount: 1 });
      MagicLinkToken.create.mockImplementation(async (doc) => ({ _id: 'tok_1', ...doc }));
      axios.post.mockResolvedValue({ data: { messageId: '<msg-123@brevo>' } });

      const result = await magicLinkService.requestCreatePasswordLink({
        userId: 'T950',
        email: 'aarav@example.com',
      });

      expect(MagicLinkToken.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'T950',
          purpose: 'CREATE_PASSWORD',
          used: false,
        }),
        expect.objectContaining({
          used: true,
          usedAt: expect.any(Date),
        }),
      );

      expect(MagicLinkToken.create).toHaveBeenCalledTimes(1);
      const createdPayload = MagicLinkToken.create.mock.calls[0][0];
      expect(createdPayload.userId).toBe('T950');
      expect(createdPayload.email).toBe('aarav@example.com');
      expect(createdPayload.purpose).toBe('CREATE_PASSWORD');
      expect(createdPayload.tokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(createdPayload.expiresAt).toBeInstanceOf(Date);

      expect(axios.post).toHaveBeenCalledTimes(1);
      const [url, emailBody] = axios.post.mock.calls[0];
      expect(url).toBe('https://api.brevo.com/v3/smtp/email');
      expect(emailBody.to).toEqual([{ email: 'aarav@example.com' }]);
      expect(emailBody.htmlContent).toContain('http://localhost:3000/set-password?token=');

      // Extract raw token from email HTML and verify hash matches stored tokenHash
      const match = emailBody.htmlContent.match(/token=([a-f0-9]+)/i);
      expect(match).not.toBeNull();
      const expectedHash = crypto.createHash('sha256').update(match[1]).digest('hex');
      expect(createdPayload.tokenHash).toBe(expectedHash);

      expect(result).toEqual(expect.objectContaining({
        userId: 'T950',
        to: 'aarav@example.com',
        expiresInMinutes: 15,
        sent: true,
        messageId: '<msg-123@brevo>',
      }));
      expect(result.token).toBeUndefined();
      expect(result.rawToken).toBeUndefined();
    });

    it('cleans up created token and throws when Brevo email delivery fails', async () => {
      User.findOne.mockResolvedValue({
        id: 'T951',
        name: 'Riya Sen',
        email: 'riya@example.com',
        hasPassword: false,
      });
      MagicLinkToken.updateMany.mockResolvedValue({});
      MagicLinkToken.create.mockResolvedValue({ _id: 'tok_fail' });
      MagicLinkToken.deleteOne.mockResolvedValue({ deletedCount: 1 });
      const sendSpy = jest.spyOn(emailService, 'sendViaBrevo').mockResolvedValue({
        sent: false,
        error: 'Brevo SMTP failure',
      });

      await expect(
        magicLinkService.requestCreatePasswordLink({
          userId: 'T951',
          email: 'riya@example.com',
        }),
      ).rejects.toMatchObject({
        statusCode: expect.any(Number),
      });

      expect(MagicLinkToken.deleteOne).toHaveBeenCalled();
      sendSpy.mockRestore();
    });

    it('rejects with 400 if user already has a password', async () => {
      User.findOne.mockResolvedValue({
        id: 'T952',
        email: 'done@example.com',
        hasPassword: true,
        password: '$2b$10$hashedpassword',
      });

      await expect(
        magicLinkService.requestCreatePasswordLink({
          userId: 'T952',
          email: 'done@example.com',
        }),
      ).rejects.toMatchObject({ statusCode: 400 });

      expect(MagicLinkToken.create).not.toHaveBeenCalled();
    });

    it('rejects with 400 if provided email mismatches stored user email', async () => {
      User.findOne.mockResolvedValue({
        id: 'T953',
        email: 'registered@example.com',
        hasPassword: false,
      });

      await expect(
        magicLinkService.requestCreatePasswordLink({
          userId: 'T953',
          email: 'attacker@example.com',
        }),
      ).rejects.toMatchObject({ statusCode: 400 });

      expect(MagicLinkToken.create).not.toHaveBeenCalled();
    });
  });

  describe('verifyMagicLinkToken', () => {
    it('accepts a valid, unused, unexpired token', async () => {
      const rawToken = 'a'.repeat(64);
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const futureDate = new Date(Date.now() + 10 * 60 * 1000);

      MagicLinkToken.findOne.mockResolvedValue({
        userId: 'T954',
        email: 'valid@example.com',
        tokenHash,
        purpose: 'CREATE_PASSWORD',
        used: false,
        expiresAt: futureDate,
      });
      User.findOne.mockResolvedValue({
        id: 'T954',
        name: 'Kabir',
        email: 'valid@example.com',
        hasPassword: false,
      });

      const res = await magicLinkService.verifyMagicLinkToken(rawToken);
      expect(res).toEqual({
        valid: true,
        userId: 'T954',
        name: 'Kabir',
        email: 'valid@example.com',
        expiresAt: futureDate,
      });
    });

    it('rejects used or expired tokens with 400', async () => {
      const rawToken = 'b'.repeat(64);

      MagicLinkToken.findOne.mockResolvedValueOnce({
        userId: 'T954',
        used: true,
        expiresAt: new Date(Date.now() + 60 * 1000),
      });
      await expect(magicLinkService.verifyMagicLinkToken(rawToken)).rejects.toMatchObject({
        statusCode: 400,
      });

      MagicLinkToken.findOne.mockResolvedValueOnce({
        userId: 'T954',
        used: false,
        expiresAt: new Date(Date.now() - 60 * 1000),
      });
      await expect(magicLinkService.verifyMagicLinkToken(rawToken)).rejects.toMatchObject({
        statusCode: 400,
      });
    });
  });

  describe('completePasswordSetup', () => {
    it('atomically consumes token, hashes password, updates user, and blocks reuse', async () => {
      const rawToken = 'c'.repeat(64);
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

      const userDoc = {
        id: 'T955',
        name: 'Meera Nair',
        email: undefined,
        hasPassword: false,
        password: null,
        save: jest.fn().mockResolvedValue(true),
      };

      MagicLinkToken.findOne
        .mockResolvedValueOnce({
          userId: 'T955',
          email: 'meera@example.com',
          tokenHash,
          purpose: 'CREATE_PASSWORD',
          used: false,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        })
        .mockResolvedValueOnce({
          userId: 'T955',
          email: 'meera@example.com',
          tokenHash,
          purpose: 'CREATE_PASSWORD',
          used: true,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        });

      MagicLinkToken.findOneAndUpdate.mockResolvedValueOnce({
        userId: 'T955',
        email: 'meera@example.com',
        tokenHash,
        purpose: 'CREATE_PASSWORD',
        used: true,
      });

      User.findOne.mockResolvedValue(userDoc);

      const res = await magicLinkService.completePasswordSetup({
        token: rawToken,
        password: 'StrongPassword#2027',
      });

      expect(MagicLinkToken.findOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          tokenHash,
          purpose: 'CREATE_PASSWORD',
          used: false,
          expiresAt: { $gt: expect.any(Date) },
        }),
        expect.objectContaining({
          used: true,
          usedAt: expect.any(Date),
        }),
        expect.objectContaining({ new: true }),
      );

      expect(userDoc.hasPassword).toBe(true);
      expect(userDoc.email).toBe('meera@example.com');
      expect(await bcrypt.compare('StrongPassword#2027', userDoc.password)).toBe(true);
      expect(userDoc.save).toHaveBeenCalledTimes(1);
      expect(res).toEqual({
        id: 'T955',
        name: 'Meera Nair',
        email: 'meera@example.com',
        hasPassword: true,
      });

      // Second use of the same token must fail with 400
      await expect(
        magicLinkService.completePasswordSetup({
          token: rawToken,
          password: 'AnotherPassword#2027',
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects passwords shorter than 6 characters with 400', async () => {
      await expect(
        magicLinkService.completePasswordSetup({
          token: 'd'.repeat(64),
          password: '12345',
        }),
      ).rejects.toMatchObject({ statusCode: 400 });

      expect(MagicLinkToken.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('Case B: IT-Approved Onboarding Access Request & Self-Signup', () => {
    it('submits { name, email, message } to Deck Digital IT team with approval link', async () => {
      process.env.IT_TEAM_EMAIL = 'it-team@deckdigital.test';
      User.findOne.mockResolvedValue(null);
      AccessRequest.updateMany.mockResolvedValue({ modifiedCount: 0 });
      AccessRequest.create.mockImplementation(async (doc) => ({ _id: 'req_101', ...doc }));
      axios.post.mockResolvedValue({ data: { messageId: '<it-req-1@brevo>' } });

      const result = await magicLinkService.submitAccessRequest({
        name: 'Vikram Joshi',
        email: 'vikram@example.com',
        message: 'Need access to Deck Bus & Stock dashboards for Q1 ops.',
        backendBaseUrl: 'http://localhost:5000',
      });

      expect(AccessRequest.create).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Vikram Joshi',
        email: 'vikram@example.com',
        status: 'PENDING',
        approvalTokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }));

      expect(axios.post).toHaveBeenCalledTimes(1);
      const [, emailBody] = axios.post.mock.calls[0];
      expect(emailBody.to).toEqual([{ email: 'it-team@deckdigital.test' }]);
      expect(emailBody.replyTo).toEqual({
        email: 'vikram@example.com',
        name: 'Vikram Joshi',
      });
      expect(emailBody.htmlContent).toContain('Vikram Joshi');
      expect(emailBody.htmlContent).toContain('Need access to Deck Bus &amp; Stock dashboards');
      expect(emailBody.htmlContent).toContain(
        'http://localhost:5000/api/v1/auth/access-requests/approve?token=',
      );

      expect(result).toEqual(expect.objectContaining({
        requestId: 'req_101',
        name: 'Vikram Joshi',
        email: 'vikram@example.com',
        status: 'PENDING',
        notifiedTo: 'it-team@deckdigital.test',
        sent: true,
      }));
    });

    it('approves pending request and emails expiring ONBOARD_SIGNUP magic link to user', async () => {
      const approvalToken = 'e'.repeat(64);
      const requestDoc = {
        _id: 'req_102',
        name: 'Sneha Verma',
        email: 'sneha@example.com',
        status: 'PENDING',
        approvalExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        preferredRedirectUrl: 'http://localhost:3000',
        preferredPath: '/set-password',
        save: jest.fn().mockResolvedValue(true),
      };
      AccessRequest.findOne.mockResolvedValue(requestDoc);
      MagicLinkToken.updateMany.mockResolvedValue({});
      MagicLinkToken.create.mockImplementation(async (doc) => ({ _id: 'tok_onb_1', ...doc }));
      axios.post.mockResolvedValue({ data: { messageId: '<onb-1@brevo>' } });

      const result = await magicLinkService.approveAccessRequest({
        token: approvalToken,
        reviewedBy: 'IT_EMAIL_LINK',
      });

      expect(MagicLinkToken.create).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Sneha Verma',
        email: 'sneha@example.com',
        accessRequestId: 'req_102',
        purpose: 'ONBOARD_SIGNUP',
        used: false,
      }));
      expect(axios.post).toHaveBeenCalledTimes(1);
      const [, userEmailBody] = axios.post.mock.calls[0];
      expect(userEmailBody.to).toEqual([{ email: 'sneha@example.com' }]);
      expect(userEmailBody.htmlContent).toContain(
        'http://localhost:3000/set-password?token=',
      );
      expect(userEmailBody.htmlContent).toContain('mode=signup');
      expect(requestDoc.status).toBe('APPROVED');
      expect(requestDoc.approvalTokenHash).toBeUndefined();
      expect(requestDoc.save).toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({
        requestId: 'req_102',
        email: 'sneha@example.com',
        status: 'APPROVED',
        sent: true,
      }));
    });

    it('verifies ONBOARD_SIGNUP magic link and returns required profile fields', async () => {
      const rawToken = 'f'.repeat(64);
      const futureDate = new Date(Date.now() + 30 * 60 * 1000);
      MagicLinkToken.findOne.mockResolvedValue({
        name: 'Sneha Verma',
        email: 'sneha@example.com',
        purpose: 'ONBOARD_SIGNUP',
        used: false,
        expiresAt: futureDate,
      });

      const res = await magicLinkService.verifyMagicLinkToken(rawToken);
      expect(res).toEqual({
        valid: true,
        mode: 'ONBOARD_SIGNUP',
        name: 'Sneha Verma',
        email: 'sneha@example.com',
        expiresAt: futureDate,
        requiredFields: ['id', 'name', 'location', 'country', 'password'],
      });
    });

    it('preserves token if chosen User ID is duplicate, then creates user on valid submit', async () => {
      const rawToken = '1'.repeat(64);
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const tokenRecord = {
        name: 'Sneha Verma',
        email: 'sneha@example.com',
        accessRequestId: 'req_102',
        tokenHash,
        purpose: 'ONBOARD_SIGNUP',
        used: false,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      };

      MagicLinkToken.findOne.mockResolvedValue(tokenRecord);
      User.findOne.mockResolvedValueOnce({ id: 'T900' }); // Already taken

      await expect(
        magicLinkService.completePasswordSetup({
          token: rawToken,
          id: 'T900',
          name: 'Sneha Verma',
          location: 'Bengaluru, IN',
          country: 'India',
          password: 'ValidPass#2027',
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(MagicLinkToken.findOneAndUpdate).not.toHaveBeenCalled();

      // Now submit with an available User ID and attempted role escalation
      User.findOne.mockResolvedValueOnce(null);
      MagicLinkToken.findOneAndUpdate.mockResolvedValueOnce({
        ...tokenRecord,
        used: true,
      });
      User.create.mockImplementation(async (doc) => doc);
      AccessRequest.findByIdAndUpdate.mockResolvedValue({});

      const created = await magicLinkService.completePasswordSetup({
        token: rawToken,
        id: 'T999',
        name: 'Sneha Verma',
        location: 'Bengaluru, IN',
        country: 'India',
        password: 'ValidPass#2027',
        role: 'admin',
      });

      expect(User.create).toHaveBeenCalledWith(expect.objectContaining({
        id: 'T999',
        name: 'Sneha Verma',
        email: 'sneha@example.com',
        location: 'Bengaluru, IN',
        country: 'India',
        hasPassword: true,
        role: 'user',
      }));
      expect(await bcrypt.compare('ValidPass#2027', User.create.mock.calls[0][0].password)).toBe(
        true,
      );
      expect(AccessRequest.findByIdAndUpdate).toHaveBeenCalledWith(
        'req_102',
        expect.objectContaining({
          status: 'COMPLETED',
          createdUserId: 'T999',
        }),
      );
      expect(created).toEqual(expect.objectContaining({
        id: 'T999',
        email: 'sneha@example.com',
        location: 'Bengaluru, IN',
        country: 'India',
        hasPassword: true,
        role: 'user',
      }));
    });
  });

  describe('UserController magic-link & access-request routes', () => {
    it('mounts public and admin access-request and magic-link routes', () => {
      const routePaths = userController.router.stack
        .filter((layer) => layer.route)
        .map((layer) => ({
          path: layer.route.path,
          methods: Object.keys(layer.route.methods),
        }));

      expect(routePaths).toEqual(expect.arrayContaining([
        { path: '/api/v1/auth/magic-link/request', methods: ['post'] },
        { path: '/api/v1/auth/magic-link/verify', methods: ['get'] },
        { path: '/api/v1/auth/magic-link/complete', methods: ['post'] },
        { path: '/api/v1/auth/access-requests', methods: ['post'] },
        { path: '/api/v1/auth/access-requests/approve', methods: ['get'] },
        { path: '/api/v1/auth/access-requests/approve', methods: ['post'] },
        { path: '/api/v1/auth/access-requests/reject', methods: ['get'] },
        { path: '/api/v1/auth/access-requests/reject', methods: ['post'] },
        { path: '/api/v1/auth/access-requests', methods: ['get'] },
        { path: '/api/v1/auth/access-requests/:requestId/approve', methods: ['post'] },
        { path: '/api/v1/auth/access-requests/:requestId/reject', methods: ['post'] },
      ]));
    });
  });
});
