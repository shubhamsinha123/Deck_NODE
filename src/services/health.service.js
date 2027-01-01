/* eslint-disable class-methods-use-this */
const mongoose = require('mongoose');

const DB_STATUS_MAP = {
  0: 'Disconnected',
  1: 'Connected',
  2: 'Connecting',
  3: 'Disconnecting',
};

class HealthService {
  getDatabaseState() {
    return mongoose.connection.readyState;
  }

  getDatabaseStatusLabel(dbStatus = this.getDatabaseState()) {
    return DB_STATUS_MAP[dbStatus] || 'Unknown';
  }

  /**
   * If Mongoose is currently mid-handshake (readyState === 2), waits briefly
   * so cold-start wake probes don't prematurely report Connecting as Down.
   */
  waitForDatabaseIfConnecting(timeoutMs = 2500) {
    const currentState = this.getDatabaseState();
    if (currentState !== 2 || timeoutMs <= 0) {
      return Promise.resolve(currentState);
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (typeof mongoose.connection.off === 'function') {
          mongoose.connection.off('connected', finish);
          mongoose.connection.off('error', finish);
          mongoose.connection.off('disconnected', finish);
        }
        resolve(this.getDatabaseState());
      };

      if (typeof mongoose.connection.once === 'function') {
        mongoose.connection.once('connected', finish);
        mongoose.connection.once('error', finish);
        mongoose.connection.once('disconnected', finish);
      }

      timer = setTimeout(finish, timeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    });
  }

  getDatabaseInfo() {
    const dbStatus = this.getDatabaseState();

    return {
      status: this.getDatabaseStatusLabel(dbStatus),
      readyState: dbStatus,
      host: mongoose.connection.host || 'N/A',
      name: mongoose.connection.name || 'N/A',
    };
  }

  getMemoryInfo() {
    return {
      used: `${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`,
      total: `${Math.round(process.memoryUsage().heapTotal / 1024 / 1024)}MB`,
    };
  }

  getProcessInfo() {
    return {
      pid: process.pid,
      nodeVersion: process.version,
    };
  }
}

module.exports = new HealthService();
