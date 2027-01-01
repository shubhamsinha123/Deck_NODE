/* eslint-disable class-methods-use-this */
const crypto = require('crypto');
const mongoose = require('mongoose');
const BusTrip = require('../models/BusTrip');
const SeatHold = require('../models/SeatHold');
const SeatAllocation = require('../models/SeatAllocation');
const BusBooking = require('../models/BusBooking');
const PaymentTransaction = require('../models/PaymentTransaction');
const BusTicket = require('../models/BusTicket');
const AppError = require('../exceptions/AppError');
const busLockService = require('./busLock.service');
const busTicketService = require('./busTicket.service');
const { emitBusSeatsUpdate } = require('../config/socket');
const { getLegIndices, computeSeatSegmentFare } = require('../utils/busLayout');
const {
  normalizePaymentMethod,
  sanitizePaymentDetails,
  buildPaymentSnapshot,
} = require('../utils/paymentDetails');

class BusBookingService {
  _normalizePaymentMethod(method) {
    return normalizePaymentMethod(method);
  }

  _sanitizePaymentDetails(details = {}) {
    return sanitizePaymentDetails(details);
  }

  _generatePnr() {
    const rand = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 7);
    return `BUS${rand}`;
  }

  _getWebhookSecret() {
    return process.env.BUS_PAYMENT_WEBHOOK_SECRET || 'dev_bus_payment_secret';
  }

  computeWebhookSignature(orderId, paymentId) {
    return crypto
      .createHmac('sha256', this._getWebhookSecret())
      .update(`${orderId}|${paymentId}`)
      .digest('hex');
  }

  /**
   * Idempotent Checkout:
   * Validates active SeatHold, creates PAYMENT_PENDING booking & PaymentTransaction order.
   */
  async checkout({
    userId,
    holdId,
    idempotencyKey,
    passengers,
    contactEmail,
    contactPhone,
    boardingPointId,
    droppingPointId,
    gateway = 'MOCK_SANDBOX',
    paymentMethod,
    paymentDetails,
  }) {
    if (!userId || !holdId) {
      throw new AppError('userId and holdId are required', 400);
    }
    if (!idempotencyKey) {
      throw new AppError('Idempotency-Key header is required for safe checkout', 400);
    }
    if (!contactEmail || !contactPhone) {
      throw new AppError('contactEmail and contactPhone are required', 400);
    }

    // 1. Idempotency check: if already processed, return the exact same booking & order
    const existingPayment = await PaymentTransaction.findOne({
      idempotencyKey: String(idempotencyKey),
    });
    if (existingPayment) {
      const existingBooking = await BusBooking.findById(existingPayment.bookingId);
      return {
        idempotentReplay: true,
        booking: existingBooking,
        paymentOrder: {
          gateway: existingPayment.gateway,
          orderId: existingPayment.gatewayOrderId,
          amount: existingPayment.amount,
          currency: existingPayment.currency,
          status: existingPayment.status,
        },
      };
    }

    // 2. Validate active SeatHold ownership and TTL
    const hold = await SeatHold.findOne({ holdId });
    if (!hold) {
      throw new AppError(`Seat hold '${holdId}' not found`, 404);
    }
    if (hold.userId !== String(userId)) {
      throw new AppError('You do not own this seat hold', 403);
    }
    if (!['ACTIVE', 'PAYMENT_PENDING'].includes(hold.status)) {
      throw new AppError(`Seat hold is no longer active (status: ${hold.status})`, 409);
    }
    if (new Date(hold.expiresAt) <= new Date()) {
      hold.status = 'EXPIRED';
      await hold.save();
      await busLockService.clearRedisLocksForHold(hold);
      throw new AppError('Your seat hold has expired. Please re-select seats.', 409);
    }

    if (!Array.isArray(passengers) || passengers.length !== hold.seats.length) {
      throw new AppError(`Passenger details required for all ${hold.seats.length} held seat(s)`, 400);
    }

    const trip = await BusTrip.findById(hold.tripId)
      .populate('busId')
      .populate('routeId')
      .populate('operatorId');

    if (!trip) {
      throw new AppError('Bus trip not found', 404);
    }

    // 3. Map & validate passengers against held seats + compute authoritative fare
    const seatLayoutMap = new Map(
      (trip.busId?.seatLayout || []).map((s) => [s.seatNumber.toUpperCase(), s]),
    );

    const heldSeatSet = new Set(hold.seats.map((s) => s.toUpperCase()));
    const mappedPassengers = passengers.map((p) => {
      const seatNo = String(p.seatNumber || '').trim().toUpperCase();
      if (!heldSeatSet.has(seatNo)) {
        throw new AppError(`Seat '${seatNo}' is not part of your active hold '${holdId}'`, 400);
      }
      const seatTemplate = seatLayoutMap.get(seatNo);
      const seatFare = computeSeatSegmentFare({
        trip,
        seatTemplate,
        route: trip.routeId,
        fromStopIdx: hold.fromStopIdx,
        toStopIdx: hold.toStopIdx,
      });
      return {
        name: p.name,
        age: Number(p.age),
        gender: String(p.gender || 'OTHER').toUpperCase(),
        seatNumber: seatNo,
        seatFare,
      };
    });

    const stops = trip.routeId?.stops || [];
    const fromStop = stops.find((s) => s.stopIdx === hold.fromStopIdx);
    const toStop = stops.find((s) => s.stopIdx === hold.toStopIdx);

    const boardingPoint = (fromStop?.boardingPoints || []).find(
      (bp) => bp.pointId === boardingPointId,
    )
      || fromStop?.boardingPoints?.[0]
      || { name: fromStop?.city || 'Origin' };
    const droppingPoint = (toStop?.droppingPoints || []).find(
      (dp) => dp.pointId === droppingPointId,
    )
      || toStop?.droppingPoints?.[0]
      || { name: toStop?.city || 'Destination' };

    const baseFareTotal = mappedPassengers.reduce((sum, p) => sum + p.seatFare, 0);
    const taxAmount = Math.round((baseFareTotal * (trip.taxPercent || 0)) / 100);
    const convenienceFee = trip.convenienceFee || 0;
    const totalAmount = baseFareTotal + taxAmount + convenienceFee;

    // 4. Extend hold lock by +5 minutes for payment completion
    hold.status = 'PAYMENT_PENDING';
    hold.expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await hold.save();

    const pnr = this._generatePnr();
    const normalizedMethod = this._normalizePaymentMethod(paymentMethod);
    const sanitizedDetails = this._sanitizePaymentDetails(paymentDetails);
    const gatewayOrderId = `order_${crypto.randomBytes(6).toString('hex')}`;

    const booking = await BusBooking.create({
      pnr,
      tripId: trip._id,
      userId: String(userId),
      holdId: hold.holdId,
      contactEmail,
      contactPhone,
      fromStopIdx: hold.fromStopIdx,
      toStopIdx: hold.toStopIdx,
      fromCity: fromStop?.city || trip.routeId?.originCity,
      toCity: toStop?.city || trip.routeId?.destinationCity,
      boardingPoint,
      droppingPoint,
      passengers: mappedPassengers,
      fareBreakdown: {
        baseFareTotal,
        taxAmount,
        convenienceFee,
        discount: 0,
        totalAmount,
        currency: 'INR',
      },
      payment: normalizedMethod || sanitizedDetails
        ? {
          orderId: gatewayOrderId,
          gateway,
          method: normalizedMethod || 'OTHER',
          status: 'PENDING',
          amount: totalAmount,
          currency: 'INR',
          ...(sanitizedDetails || {}),
        }
        : null,
      status: 'PAYMENT_PENDING',
    });

    const paymentTx = await PaymentTransaction.create({
      bookingId: booking._id,
      pnr: booking.pnr,
      userId: String(userId),
      idempotencyKey: String(idempotencyKey),
      gateway,
      gatewayOrderId,
      paymentMethod: normalizedMethod,
      paymentDetails: sanitizedDetails,
      amount: totalAmount,
      currency: 'INR',
      status: 'CREATED',
    });

    return {
      idempotentReplay: false,
      booking,
      paymentOrder: {
        gateway: paymentTx.gateway,
        orderId: paymentTx.gatewayOrderId,
        paymentMethod: paymentTx.paymentMethod,
        amount: paymentTx.amount,
        currency: paymentTx.currency,
        status: paymentTx.status,
        mockVerifySignatureHint: gateway === 'MOCK_SANDBOX'
          ? this.computeWebhookSignature(paymentTx.gatewayOrderId, 'pay_test_123')
          : undefined,
      },
    };
  }

  /**
   * Payment Confirmation / Webhook Handler:
   * Verifies signature, atomically writes SeatAllocation ledger (catching E11000 double-book),
   * marks booking CONFIRMED, issues signed BusTicket, and broadcasts Socket.IO BOOKED status.
   */
  async confirmPayment({
    orderId,
    paymentId,
    signature,
    paymentMethod,
    paymentDetails,
    skipSignatureInMock = false,
    userId = null,
    isAdmin = false,
    enforceOwnership = false,
  }) {
    if (!orderId || !paymentId) {
      throw new AppError('orderId and paymentId are required', 400);
    }

    const paymentTx = await PaymentTransaction.findOne({ gatewayOrderId: orderId });
    if (!paymentTx) {
      throw new AppError(`Payment order '${orderId}' not found`, 404);
    }

    // Verify HMAC signature; mock sandbox bypass is strictly forbidden in production
    const allowMockBypass = process.env.NODE_ENV !== 'production'
      && paymentTx.gateway === 'MOCK_SANDBOX'
      && Boolean(skipSignatureInMock);
    if (!allowMockBypass) {
      const expected = this.computeWebhookSignature(orderId, paymentId);
      if (!signature || signature !== expected) {
        throw new AppError('Invalid payment webhook signature', 401);
      }
    }

    const booking = await BusBooking.findById(paymentTx.bookingId);
    if (!booking) {
      throw new AppError('Associated bus booking not found', 404);
    }

    if (enforceOwnership && !isAdmin && booking.userId !== String(userId)) {
      throw new AppError('You are not authorized to verify payment for this booking', 403);
    }

    // Idempotent webhook replay: already confirmed
    if (paymentTx.status === 'CAPTURED' && booking.status === 'CONFIRMED') {
      const existingTicket = await BusTicket.findOne({ pnr: booking.pnr });
      return {
        alreadyConfirmed: true,
        booking,
        ticket: existingTicket,
      };
    }

    const trip = await BusTrip.findById(booking.tripId)
      .populate('operatorId')
      .populate('busId')
      .populate('routeId');

    const legs = getLegIndices(booking.fromStopIdx, booking.toStopIdx);
    const allocationDocs = [];
    booking.passengers.forEach((passenger) => {
      legs.forEach((legIndex) => {
        allocationDocs.push({
          tripId: booking.tripId,
          seatNumber: passenger.seatNumber,
          legIndex,
          bookingId: booking._id,
          pnr: booking.pnr,
          passengerGender: passenger.gender,
        });
      });
    });

    const executeConfirmation = async (session = null) => {
      const opts = session ? { session } : {};
      await SeatAllocation.insertMany(allocationDocs, opts);

      paymentTx.gatewayPaymentId = paymentId;
      paymentTx.gatewaySignature = signature || 'MOCK_VERIFIED';
      const normalizedMethod = this._normalizePaymentMethod(paymentMethod);
      const sanitizedDetails = this._sanitizePaymentDetails(paymentDetails);
      if (normalizedMethod) {
        paymentTx.paymentMethod = normalizedMethod;
      } else if (!paymentTx.paymentMethod) {
        paymentTx.paymentMethod = 'OTHER';
      }
      if (sanitizedDetails) {
        paymentTx.paymentDetails = {
          ...(paymentTx.paymentDetails || {}),
          ...sanitizedDetails,
        };
      }
      paymentTx.paidAt = paymentTx.paidAt || new Date();
      paymentTx.status = 'CAPTURED';
      await paymentTx.save(opts);

      booking.payment = buildPaymentSnapshot(
        paymentTx,
        booking.fareBreakdown?.currency || 'INR',
      );
      booking.status = 'CONFIRMED';
      await booking.save(opts);

      await SeatHold.findOneAndUpdate(
        { holdId: booking.holdId },
        { status: 'CONSUMED' },
        opts,
      );

      const ticket = await busTicketService.issueTicket({
        booking,
        trip,
        paymentTx,
        session,
      });
      return ticket;
    };

    let ticket;
    let session = null;

    try {
      session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          ticket = await executeConfirmation(session);
        });
      } catch (txErr) {
        // Standalone MongoDB without replica set throws code 20 / IllegalOperation on transactions;
        // fallback cleanly (SeatAllocation unique index still enforces zero double-booking)
        const isStandaloneTxErr = txErr.code === 20
          || /Transaction numbers are only allowed on a replica set/i.test(txErr.message);
        if (isStandaloneTxErr) {
          ticket = await executeConfirmation(null);
        } else {
          throw txErr;
        }
      }
    } catch (err) {
      // E11000: Another passenger booked an overlapping seat-leg after this user's hold expired!
      if (err.code === 11000) {
        paymentTx.gatewayPaymentId = paymentId;
        paymentTx.status = 'REFUNDED';
        paymentTx.refundAmount = paymentTx.amount;
        paymentTx.failureReason = 'Seat conflict due to expired hold; automatic refund triggered';
        await paymentTx.save();

        booking.status = 'FAILED';
        await booking.save();

        throw new AppError(
          'Seat hold expired and seat was booked by another passenger. Automatic refund initiated.',
          409,
        );
      }
      throw err;
    } finally {
      if (session) {
        await session.endSession();
      }
    }

    // Clear Redis temporary lock and notify live seat viewers
    const hold = await SeatHold.findOne({ holdId: booking.holdId });
    if (hold) {
      await busLockService.clearRedisLocksForHold(hold);
    }

    emitBusSeatsUpdate(booking.tripId, {
      seats: booking.passengers.map((p) => p.seatNumber),
      status: 'BOOKED',
      fromStopIdx: booking.fromStopIdx,
      toStopIdx: booking.toStopIdx,
    });

    return {
      alreadyConfirmed: false,
      booking,
      ticket,
    };
  }

  async getUserBookings(userId) {
    return BusBooking.find({ userId: String(userId) })
      .populate({
        path: 'tripId',
        populate: ['operatorId', 'busId'],
      })
      .sort({ createdAt: -1 });
  }

  async getBookingByPnr(pnr, userId, isAdmin = false) {
    const booking = await BusBooking.findOne({ pnr: String(pnr).toUpperCase().trim() })
      .populate({
        path: 'tripId',
        populate: ['operatorId', 'busId', 'routeId'],
      });
    if (!booking) {
      throw new AppError(`Booking '${pnr}' not found`, 404);
    }
    if (!isAdmin && booking.userId !== String(userId)) {
      throw new AppError('You are not authorized to view this booking', 403);
    }
    return booking;
  }

  /**
   * Cancels a confirmed booking, calculates slab-based refund, deletes SeatAllocations,
   * and broadcasts released seats over Socket.IO.
   */
  async cancelBooking({
    pnr,
    userId,
    reason = 'Passenger requested cancellation',
    isAdmin = false,
  }) {
    const booking = await BusBooking.findOne({ pnr: String(pnr).toUpperCase().trim() });
    if (!booking) {
      throw new AppError(`Booking '${pnr}' not found`, 404);
    }
    if (!isAdmin && booking.userId !== String(userId)) {
      throw new AppError('You are not authorized to cancel this booking', 403);
    }
    if (booking.status === 'CANCELLED' || booking.status === 'REFUNDED') {
      throw new AppError(`Booking '${pnr}' is already cancelled`, 400);
    }
    if (booking.status !== 'CONFIRMED') {
      throw new AppError(`Only confirmed bookings can be cancelled (current status: ${booking.status})`, 400);
    }

    const trip = await BusTrip.findById(booking.tripId).populate('operatorId');
    const hoursBeforeDeparture = Math.max(
      0,
      (new Date(trip.departureTime).getTime() - Date.now()) / (1000 * 60 * 60),
    );

    const slabs = [...(trip.operatorId?.cancellationPolicy || [
      { minHoursBeforeDeparture: 24, deductionPercent: 10 },
      { minHoursBeforeDeparture: 12, deductionPercent: 25 },
      { minHoursBeforeDeparture: 4, deductionPercent: 50 },
      { minHoursBeforeDeparture: 0, deductionPercent: 100 },
    ])].sort((a, b) => b.minHoursBeforeDeparture - a.minHoursBeforeDeparture);

    const matchedSlab = slabs.find((s) => hoursBeforeDeparture >= s.minHoursBeforeDeparture)
      || { deductionPercent: 100 };

    const baseTotal = booking.fareBreakdown.baseFareTotal;
    const deductionAmount = Math.round((baseTotal * matchedSlab.deductionPercent) / 100);
    const refundAmount = Math.max(0, baseTotal - deductionAmount);

    // 1. Delete permanent SeatAllocations so seats immediately return to inventory
    await SeatAllocation.deleteMany({ bookingId: booking._id });

    // 2. Mark booking & ticket cancelled
    booking.status = refundAmount > 0 ? 'REFUNDED' : 'CANCELLED';
    if (refundAmount > 0 && booking.payment) {
      booking.payment.status = 'REFUNDED';
    }
    booking.cancellation = {
      cancelledAt: new Date(),
      reason,
      deductionPercent: matchedSlab.deductionPercent,
      refundAmount,
    };
    await booking.save();

    await BusTicket.findOneAndUpdate(
      { pnr: booking.pnr },
      {
        status: 'CANCELLED',
        ...(refundAmount > 0 ? { 'payment.status': 'REFUNDED' } : {}),
      },
    );

    await PaymentTransaction.findOneAndUpdate(
      { bookingId: booking._id, status: 'CAPTURED' },
      { status: refundAmount > 0 ? 'REFUNDED' : 'CAPTURED', refundAmount },
    );

    // 3. Broadcast freed seats in real time
    emitBusSeatsUpdate(booking.tripId, {
      seats: booking.passengers.map((p) => p.seatNumber),
      status: 'AVAILABLE',
      fromStopIdx: booking.fromStopIdx,
      toStopIdx: booking.toStopIdx,
    });

    return {
      pnr: booking.pnr,
      status: booking.status,
      hoursBeforeDeparture: Number(hoursBeforeDeparture.toFixed(1)),
      deductionPercent: matchedSlab.deductionPercent,
      deductionAmount,
      originalFare: baseTotal,
      totalPaid: booking.fareBreakdown?.totalAmount ?? baseTotal,
      refundAmount,
      releasedSeats: booking.passengers.map((p) => p.seatNumber),
      fromCity: booking.fromCity || trip?.originCity || null,
      toCity: booking.toCity || trip?.destinationCity || null,
      travelDate: trip?.travelDate || null,
      departureTime: trip?.departureTime || null,
      cancelledAt: booking.cancellation.cancelledAt,
      reason,
      contactEmail: booking.contactEmail || null,
      userId: booking.userId,
      paymentMethod: booking.payment?.method || null,
    };
  }
}

module.exports = new BusBookingService();
