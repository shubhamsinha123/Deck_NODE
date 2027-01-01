/* eslint-disable class-methods-use-this */
const crypto = require('crypto');
const BusTrip = require('../models/BusTrip');
const SeatHold = require('../models/SeatHold');
const SeatAllocation = require('../models/SeatAllocation');
const AppError = require('../exceptions/AppError');
const { redisClient, getRedisClient } = require('../config/redis');
const { emitBusSeatsUpdate } = require('../config/socket');
const {
  getLegIndices,
  segmentsOverlap,
  resolveSeatBaseFare,
  computeSeatSegmentFare,
} = require('../utils/busLayout');

const LOCK_TTL_SECONDS = 420; // 7 minutes
const MAX_ACTIVE_HOLDS_PER_USER = 2;

class BusLockService {
  constructor() {
    // In-process serialization queue per trip when Redis is offline
    this._inFlightMutex = new Map();
  }

  async _withTripMutex(tripId, fn) {
    const key = String(tripId);
    const prev = this._inFlightMutex.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this._inFlightMutex.set(key, chained);

    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this._inFlightMutex.get(key) === chained) {
        this._inFlightMutex.delete(key);
      }
    }
  }

  async _getRedisIfReady() {
    if (redisClient?.isOpen) return redisClient;
    if (!process.env.REDIS_ENV_URL && !process.env.REDIS_URL) return null;

    try {
      const client = await Promise.race([
        getRedisClient(),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('Redis timeout')), 1500);
        }),
      ]);
      return client?.isOpen ? client : null;
    } catch {
      return null;
    }
  }

  _buildLockKey(tripId, seatNumber, legIndex) {
    return `bus:lock:${tripId}:${seatNumber}:${legIndex}`;
  }

  /**
   * Acquires an atomic multi-seat, segment-aware temporary lock (7-min TTL).
   * Uses Redis SET NX EX + MongoDB SeatHold + compound allocation check.
   */
  async lockSeats({
    tripId,
    userId,
    seats,
    fromStopIdx,
    toStopIdx,
  }) {
    if (!tripId || !userId) {
      throw new AppError('tripId and userId are required', 400);
    }
    if (!Array.isArray(seats) || seats.length === 0) {
      throw new AppError('At least one seat must be selected', 400);
    }
    if (seats.length > 6) {
      throw new AppError('Maximum 6 seats can be booked per transaction', 400);
    }

    const fromIdx = Number(fromStopIdx);
    const toIdx = Number(toStopIdx);
    if (Number.isNaN(fromIdx) || Number.isNaN(toIdx) || fromIdx < 0 || toIdx <= fromIdx) {
      throw new AppError('Invalid route segment indices (fromStopIdx < toStopIdx required)', 400);
    }

    const normalizedSeats = [...new Set(seats.map((s) => String(s).trim().toUpperCase()))];

    // Prevent single-account seat inventory hoarding across trips
    const activeHoldCount = Number(
      await SeatHold.countDocuments({
        userId: String(userId),
        status: { $in: ['ACTIVE', 'PAYMENT_PENDING'] },
        expiresAt: { $gt: new Date() },
      }),
    ) || 0;
    if (activeHoldCount >= MAX_ACTIVE_HOLDS_PER_USER) {
      throw new AppError(
        `Maximum ${MAX_ACTIVE_HOLDS_PER_USER} active seat holds allowed per user. `
          + 'Release or complete an existing hold first.',
        429,
      );
    }

    return this._withTripMutex(tripId, async () => {
      const trip = await BusTrip.findById(tripId)
        .populate('busId')
        .populate('routeId')
        .populate('operatorId');

      if (!trip) {
        throw new AppError('Bus trip not found', 404);
      }
      if (!['SCHEDULED', 'BOARDING'].includes(trip.status)) {
        throw new AppError(`Trip is not open for booking (status: ${trip.status})`, 400);
      }

      const stops = trip.routeId?.stops || [];
      if (toIdx >= stops.length) {
        throw new AppError('Selected stop index exceeds route stops', 400);
      }

      const layoutList = trip.busId?.seatLayout || [];
      const seatMap = new Map(layoutList.map((s) => [s.seatNumber.toUpperCase(), s]));
      normalizedSeats.forEach((seatNo) => {
        if (!seatMap.has(seatNo)) {
          throw new AppError(`Seat '${seatNo}' does not exist on this bus`, 400);
        }
      });

      const legs = getLegIndices(fromIdx, toIdx);

      // 1. Check permanent MongoDB SeatAllocation ledger first
      const bookedAllocations = await SeatAllocation.find({
        tripId: trip._id,
        seatNumber: { $in: normalizedSeats },
        legIndex: { $in: legs },
      });

      if (bookedAllocations.length > 0) {
        const taken = [...new Set(bookedAllocations.map((a) => a.seatNumber))].join(', ');
        throw new AppError(`Seat(s) ${taken} already booked for this route segment`, 409);
      }

      // 2. Check active MongoDB SeatHolds for overlapping segments held by other users
      const now = new Date();
      const activeHolds = await SeatHold.find({
        tripId: trip._id,
        status: { $in: ['ACTIVE', 'PAYMENT_PENDING'] },
        expiresAt: { $gt: now },
        seats: { $in: normalizedSeats },
      });

      activeHolds.forEach((existingHold) => {
        if (existingHold.userId !== String(userId)
          && segmentsOverlap(fromIdx, toIdx, existingHold.fromStopIdx, existingHold.toStopIdx)) {
          const conflicting = normalizedSeats.filter((s) => existingHold.seats.includes(s));
          if (conflicting.length > 0) {
            throw new AppError(
              `Seat(s) ${conflicting.join(', ')} temporarily held by another passenger`,
              409,
            );
          }
        }
      });

      // 3. Acquire atomic Redis SET NX EX locks across every seat x leg
      const randHex = crypto.randomUUID().split('-')[0].toUpperCase();
      const holdId = `HOLD-${randHex}-${Date.now().toString(36).toUpperCase()}`;
      const redis = await this._getRedisIfReady();
      const acquiredKeys = [];

      if (redis) {
        const lockPairs = [];
        normalizedSeats.forEach((seatNo) => {
          legs.forEach((leg) => {
            lockPairs.push({ seatNo, lockKey: this._buildLockKey(trip._id, seatNo, leg) });
          });
        });

        try {
          const lockResults = await Promise.all(
            lockPairs.map(({ lockKey }) => redis.set(lockKey, holdId, {
              NX: true,
              EX: LOCK_TTL_SECONDS,
            })),
          );

          lockResults.forEach((res, idx) => {
            if (res === 'OK') {
              acquiredKeys.push(lockPairs[idx].lockKey);
            }
          });

          const failedIdx = lockResults.findIndex((res) => res !== 'OK');
          if (failedIdx !== -1) {
            if (acquiredKeys.length > 0) {
              await redis.del(acquiredKeys);
            }
            const failedSeat = lockPairs[failedIdx].seatNo;
            throw new AppError(`Seat '${failedSeat}' is currently locked by another passenger`, 409);
          }
        } catch (err) {
          if (err instanceof AppError) throw err;
          if (acquiredKeys.length > 0) {
            await redis.del(acquiredKeys).catch(() => {});
          }
        }
      }

      const expiresAt = new Date(Date.now() + LOCK_TTL_SECONDS * 1000);

      // 4. Persist SeatHold in MongoDB
      const holdDoc = await SeatHold.create({
        holdId,
        tripId: trip._id,
        userId: String(userId),
        seats: normalizedSeats,
        fromStopIdx: fromIdx,
        toStopIdx: toIdx,
        status: 'ACTIVE',
        expiresAt,
      });

      // 5. Calculate fare breakdown for selected seats & segment
      const seatFares = normalizedSeats.map((seatNo) => {
        const template = seatMap.get(seatNo);
        const explicitBaseFare = resolveSeatBaseFare(trip, template);
        const baseFare = explicitBaseFare !== null
          ? explicitBaseFare
          : Math.round(trip.baseFare * (template?.basePriceMultiplier || 1.0));
        return {
          seatNumber: seatNo,
          baseFare,
          fare: computeSeatSegmentFare({
            trip,
            seatTemplate: template,
            route: trip.routeId,
            fromStopIdx: fromIdx,
            toStopIdx: toIdx,
          }),
        };
      });

      const baseFareTotal = seatFares.reduce((sum, item) => sum + item.fare, 0);
      const taxAmount = Math.round((baseFareTotal * (trip.taxPercent || 0)) / 100);
      const convenienceFee = trip.convenienceFee || 0;
      const totalAmount = baseFareTotal + taxAmount + convenienceFee;

      // 6. Broadcast real-time seat lock via Socket.IO
      emitBusSeatsUpdate(trip._id, {
        seats: normalizedSeats,
        status: 'LOCKED',
        fromStopIdx: fromIdx,
        toStopIdx: toIdx,
        expiresAt,
      });

      return {
        holdId: holdDoc.holdId,
        tripId: trip._id,
        seats: normalizedSeats,
        seatFares,
        fromStopIdx: fromIdx,
        toStopIdx: toIdx,
        expiresAt,
        ttlSeconds: LOCK_TTL_SECONDS,
        fareBreakdown: {
          baseFareTotal,
          taxAmount,
          convenienceFee,
          discount: 0,
          totalAmount,
          currency: 'INR',
        },
      };
    });
  }

  /**
   * Releases an active SeatHold and frees Redis + Socket.IO state immediately.
   */
  async releaseHold(holdId, userId, isAdmin = false) {
    const hold = await SeatHold.findOne({ holdId });
    if (!hold) {
      throw new AppError(`Seat hold '${holdId}' not found`, 404);
    }
    if (!isAdmin && hold.userId !== String(userId)) {
      throw new AppError('You are not authorized to release this seat hold', 403);
    }
    if (!['ACTIVE', 'PAYMENT_PENDING'].includes(hold.status)) {
      return hold;
    }

    hold.status = 'RELEASED';
    await hold.save();

    await this.clearRedisLocksForHold(hold);

    emitBusSeatsUpdate(hold.tripId, {
      seats: hold.seats,
      status: 'AVAILABLE',
      fromStopIdx: hold.fromStopIdx,
      toStopIdx: hold.toStopIdx,
    });

    return hold;
  }

  /**
   * Clears Redis lock keys belonging to a SeatHold.
   */
  async clearRedisLocksForHold(hold) {
    const redis = await this._getRedisIfReady();
    if (!redis || !hold) return;

    const legs = getLegIndices(hold.fromStopIdx, hold.toStopIdx);
    const keys = [];
    hold.seats.forEach((seatNo) => {
      legs.forEach((leg) => {
        keys.push(this._buildLockKey(hold.tripId, seatNo, leg));
      });
    });
    if (keys.length > 0) {
      await redis.del(keys).catch(() => {});
    }
  }
}

module.exports = new BusLockService();
