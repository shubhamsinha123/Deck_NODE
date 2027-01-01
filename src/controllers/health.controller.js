/* eslint-disable class-methods-use-this */
const express = require('express');
const healthService = require('../services/health.service');

const router = express.Router();

class HealthController {
  /**
   * Liveness / wake-up health check for cron monitors.
   * Returns 200 OK while the HTTP service is alive (even during cold-start DB handshake)
   * unless `?strict=true` is passed, in which case it requires DB readyState === 1.
   */
  async getHealth(req, res) {
    const dbState = await healthService.waitForDatabaseIfConnecting();
    const isDbConnected = dbState === 1;
    const strict = req.query?.strict === 'true' || req.query?.strict === '1';

    const healthCheck = {
      status: isDbConnected ? 'UP' : 'DEGRADED',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      service: 'api_connect',
      environment: process.env.NODE_ENV || 'development',
      database: healthService.getDatabaseStatusLabel(dbState),
    };

    const statusCode = strict && !isDbConnected ? 503 : 200;
    return res.status(statusCode).json(healthCheck);
  }

  async getDetailedHealth(req, res) {
    try {
      const dbState = await healthService.waitForDatabaseIfConnecting();
      const healthCheck = {
        status: dbState === 1 ? 'UP' : 'DOWN',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        service: 'api_connect',
        environment: process.env.NODE_ENV || 'development',
        version: process.env.npm_package_version || '1.0.0',
        checks: {
          database: healthService.getDatabaseInfo(),
          memory: healthService.getMemoryInfo(),
          process: healthService.getProcessInfo(),
        },
      };

      const statusCode = dbState === 1 ? 200 : 503;
      return res.status(statusCode).json(healthCheck);
    } catch (error) {
      return res.status(503).json({
        status: 'DOWN',
        timestamp: new Date().toISOString(),
        error: error.message,
      });
    }
  }
}

const healthController = new HealthController();

// Map legacy routes (exactly as in healthAPI.js)
router.get('/api/v1/health', healthController.getHealth.bind(healthController));
router.get(
  '/api/v1/health/details',
  healthController.getDetailedHealth.bind(healthController),
);
router.get(
  '/api/v1/health/ready',
  healthController.getDetailedHealth.bind(healthController),
);

healthController.router = router;

module.exports = healthController;
