/* eslint-disable linebreak-style, no-console */
const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
require('./db/data');
const cors = require('cors');
const { initSocket } = require('./config/socket');
const { redisClient } = require('./config/redis');
const { securityHeaders, sanitizeNoSqlInput } = require('./middleware/security.middleware');
// API Routes
const userAPI = require('./controllers/user.controller').router;
const jwtapi = require('./controllers/auth.controller').router;
const adminAPI = require('./controllers/admin.controller').router;
const airportAPI = require('./controllers/airport.controller').router;
const priceAPI = require('./controllers/price.controller').router;
const blogAPI = require('./controllers/blog.controller').router;
const countriesAPI = require('./controllers/country.controller').router;
const bookingAPI = require('./controllers/booking.controller').router;
const carAPI = require('./controllers/car.controller').router;
const healthAPI = require('./controllers/health.controller').router;
const stockAPI = require('./controllers/stock.controller').router;
const busAPI = require('./controllers/bus.controller').router;
// const otpAPI = require('./controllers/otp.controller').router;
// const flightStatus = require('./router/flightStatus');
const app = express();
const port = process.env.PORT || 5000;
const allowedOrigins = [
  'http://localhost:3000',
  'https://deck-api-g59h.onrender.com',
  'https://deck-ui.onrender.com',
];

// Apply security & parsing middleware BEFORE routes
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeaders);
app.use(express.json({ limit: '100kb' }));
app.use(sanitizeNoSqlInput);
app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
  }),
);

const routes = [
  userAPI,
  jwtapi,
  adminAPI,
  airportAPI,
  priceAPI,
  blogAPI,
  countriesAPI,
  bookingAPI,
  carAPI,
  healthAPI,
  stockAPI,
  busAPI,
  // otpAPI,
];

routes.forEach((route) => app.use(route));
// app.use(flightStatus);
const server = http.createServer(app);
const io = initSocket(server, allowedOrigins);

server.listen(port, () => {
  console.warn(`✅ we are listening from port ${port}`);
});

let isShuttingDown = false;
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.warn(`[Server] ${signal} received. Closing server cleanly...`);

  const forceTimer = setTimeout(() => {
    process.exit(0);
  }, 2000);
  if (typeof forceTimer.unref === 'function') {
    forceTimer.unref();
  }

  try {
    if (io && typeof io.close === 'function') {
      io.close();
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
    if (mongoose.connection && mongoose.connection.readyState !== 0) {
      await mongoose.connection.close(false);
    }
    if (redisClient?.isOpen) {
      await redisClient.quit();
    }
  } catch (err) {
    console.warn(`[Server] Shutdown warning: ${err.message}`);
  } finally {
    process.exit(0);
  }
}

if (process.env.NODE_ENV !== 'test') {
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
}

module.exports = app;
