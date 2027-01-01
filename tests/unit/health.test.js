const mongoose = require('mongoose');
const healthController = require('../../src/controllers/health.controller');
const healthService = require('../../src/services/health.service');
const { connectWithRetry, MONGO_OPTIONS } = require('../../src/db/data');

describe('Health Check & MongoDB Connection Unit Tests', () => {
  const makeRes = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('GET /api/v1/health (Liveness / Cron Wake-up)', () => {
    it('returns 200 with UP and Connected when DB is connected', async () => {
      jest.spyOn(healthService, 'waitForDatabaseIfConnecting').mockResolvedValue(1);
      const res = makeRes();

      await healthController.getHealth({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'UP',
          database: 'Connected',
          service: 'api_connect',
        }),
      );
    });

    it('returns 200 with DEGRADED when DB is disconnected or still connecting', async () => {
      jest.spyOn(healthService, 'waitForDatabaseIfConnecting').mockResolvedValue(2);
      const resConnecting = makeRes();
      await healthController.getHealth({ query: {} }, resConnecting);

      expect(resConnecting.status).toHaveBeenCalledWith(200);
      expect(resConnecting.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'DEGRADED',
          database: 'Connecting',
        }),
      );

      jest.spyOn(healthService, 'waitForDatabaseIfConnecting').mockResolvedValue(0);
      const resDisconnected = makeRes();
      await healthController.getHealth({ query: {} }, resDisconnected);

      expect(resDisconnected.status).toHaveBeenCalledWith(200);
      expect(resDisconnected.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'DEGRADED',
          database: 'Disconnected',
        }),
      );
    });

    it('returns 503 when strict=true and DB is not connected', async () => {
      jest.spyOn(healthService, 'waitForDatabaseIfConnecting').mockResolvedValue(0);
      const res = makeRes();

      await healthController.getHealth({ query: { strict: 'true' } }, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'DEGRADED',
          database: 'Disconnected',
        }),
      );
    });
  });

  describe('GET /api/v1/health/details and /api/v1/health/ready', () => {
    it('returns 200 when DB becomes connected', async () => {
      jest.spyOn(healthService, 'waitForDatabaseIfConnecting').mockResolvedValue(1);
      jest.spyOn(healthService, 'getDatabaseInfo').mockReturnValue({
        status: 'Connected',
        readyState: 1,
        host: 'localhost',
        name: 'api_get',
      });
      const res = makeRes();

      await healthController.getDetailedHealth({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'UP',
          checks: expect.objectContaining({
            database: expect.objectContaining({ status: 'Connected', readyState: 1 }),
          }),
        }),
      );
    });

    it('returns 503 when DB stays disconnected', async () => {
      jest.spyOn(healthService, 'waitForDatabaseIfConnecting').mockResolvedValue(0);
      jest.spyOn(healthService, 'getDatabaseInfo').mockReturnValue({
        status: 'Disconnected',
        readyState: 0,
        host: 'N/A',
        name: 'N/A',
      });
      const res = makeRes();

      await healthController.getDetailedHealth({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'DOWN',
        }),
      );
    });
  });

  describe('healthService.waitForDatabaseIfConnecting', () => {
    it('returns immediately when readyState is not 2 (Connecting)', async () => {
      jest.spyOn(healthService, 'getDatabaseState').mockReturnValue(1);
      const state = await healthService.waitForDatabaseIfConnecting(2000);
      expect(state).toBe(1);
    });

    it('resolves early with updated state when mongoose emits connected during handshake', async () => {
      const stateSpy = jest
        .spyOn(healthService, 'getDatabaseState')
        .mockReturnValueOnce(2)
        .mockReturnValue(1);

      const waitPromise = healthService.waitForDatabaseIfConnecting(2000);
      mongoose.connection.emit('connected');
      const finalState = await waitPromise;

      expect(stateSpy).toHaveBeenCalled();
      expect(finalState).toBe(1);
    });

    it('resolves after timeout if connection stays in Connecting state', async () => {
      jest.spyOn(healthService, 'getDatabaseState').mockReturnValue(2);
      const finalState = await healthService.waitForDatabaseIfConnecting(20);
      expect(finalState).toBe(2);
    });
  });

  describe('db/data connectWithRetry', () => {
    it('configures pool & heartbeat options cleanly for Mongoose 7', () => {
      expect(MONGO_OPTIONS).toEqual(
        expect.objectContaining({
          serverSelectionTimeoutMS: expect.any(Number),
          socketTimeoutMS: expect.any(Number),
          heartbeatFrequencyMS: expect.any(Number),
          maxPoolSize: expect.any(Number),
        }),
      );
      expect(typeof connectWithRetry).toBe('function');
    });
  });
});
