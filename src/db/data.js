/* eslint-disable linebreak-style, no-console */
require('dotenv').config();
const mongoose = require('mongoose');
const adminService = require('../services/admin.service');

const uri = process.env.MONGODB_URI || process.env.PATH_API;

const MONGO_OPTIONS = {
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS: 45000,
  heartbeatFrequencyMS: 10000,
  maxPoolSize: 10,
};

const DEFAULT_RETRY_DELAY_MS = 5000;
let reconnectTimer = null;
let listenersAttached = false;

function scheduleReconnect(delayMs = DEFAULT_RETRY_DELAY_MS) {
  if (reconnectTimer || !uri || process.env.NODE_ENV === 'test') return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    // eslint-disable-next-line no-use-before-define
    connectWithRetry(delayMs);
  }, delayMs);
  if (typeof reconnectTimer.unref === 'function') {
    reconnectTimer.unref();
  }
}

function attachConnectionListeners() {
  if (listenersAttached) return;
  listenersAttached = true;

  mongoose.connection.on('connected', () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    console.log('✅ Connected to DB successfully');

    if (
      process.env.NODE_ENV !== 'test'
      && process.env.MASTER_INIT_MID
      && process.env.MASTER_INIT_MPIN
    ) {
      adminService
        .ensureInitialMaster({
          MID: process.env.MASTER_INIT_MID,
          MPIN: process.env.MASTER_INIT_MPIN,
          name: process.env.MASTER_INIT_NAME || 'Master Admin',
        })
        .then((res) => {
          if (res?.created) {
            console.log(`✅ Initial master admin '${res.admin.MID}' bootstrapped`);
          }
        })
        .catch((err) => {
          console.error('[Bootstrap] Master seed skipped:', err.message);
        });
    }
  });

  mongoose.connection.on('disconnected', () => {
    console.warn('[MongoDB] Connection lost. Scheduling reconnect...');
    scheduleReconnect(DEFAULT_RETRY_DELAY_MS);
  });

  mongoose.connection.on('error', (err) => {
    console.error('[MongoDB] Connection error:', err.message);
  });
}

async function connectWithRetry(retryDelayMs = DEFAULT_RETRY_DELAY_MS) {
  if (!uri) {
    console.error('Error: Neither MONGODB_URI nor PATH_API is defined in environment variables.');
    return false;
  }

  attachConnectionListeners();

  // 1 = connected, 2 = connecting
  if (mongoose.connection.readyState === 1 || mongoose.connection.readyState === 2) {
    return true;
  }

  try {
    await mongoose.connect(uri, MONGO_OPTIONS);
    return true;
  } catch (err) {
    console.error(`failed to connect to DB (${err.message}). Retrying in ${retryDelayMs}ms...`);
    scheduleReconnect(retryDelayMs);
    return false;
  }
}

if (process.env.NODE_ENV !== 'test') {
  connectWithRetry();
}

module.exports = {
  connectWithRetry,
  MONGO_OPTIONS,
};
