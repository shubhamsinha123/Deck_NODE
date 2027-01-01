/* eslint-disable class-methods-use-this */
const express = require('express');
const mongoose = require('mongoose');
const BusOperator = require('../models/BusOperator');
const BusVehicle = require('../models/BusVehicle');
const BusRoute = require('../models/BusRoute');
const BusTrip = require('../models/BusTrip');
const BusBooking = require('../models/BusBooking');
const BusCarousel = require('../models/BusCarousel');
const User = require('../models/User');
const busSearchService = require('../services/busSearch.service');
const busLockService = require('../services/busLock.service');
const busBookingService = require('../services/busBooking.service');
const busTicketService = require('../services/busTicket.service');
const busEmailService = require('../services/busEmail.service');
const busSeedService = require('../services/busSeed.service');
const {
  verifyUserToken,
  verifyAdminToken,
  verifyMasterToken,
  requireRole,
  requirePermission,
} = require('../middleware/auth.middleware');
const {
  ROLES,
  PERMISSIONS,
  getRoleName,
  isAdminUser,
} = require('../utils/rbac');
const { extractPaymentInput } = require('../utils/paymentDetails');
const { busSearchRateLimiter, busBookingRateLimiter } = require('../middleware/rateLimiter.middleware');
const STATUS = require('../constants/statusConstants');

const router = express.Router();

function getUserContext(req) {
  const userId = req.user?.sub || req.user?.id || req.user?.MID;
  const role = getRoleName(req) || '';
  const isAdmin = isAdminUser(req);
  return { userId, role, isAdmin };
}

function isValidObjectId(value) {
  if (value instanceof mongoose.Types.ObjectId) return true;
  return typeof value === 'string' && /^[0-9a-fA-F]{24}$/.test(value);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildCarouselPayload(raw = {}) {
  const allowedFields = [
    'id',
    'type',
    'title',
    'region',
    'cityQuery',
    'fromCity',
    'toCity',
    'routeHint',
    'tag',
    'image',
    'gradient',
    'description',
    'displayOrder',
    'isActive',
  ];
  const payload = {};
  allowedFields.forEach((key) => {
    if (raw[key] !== undefined) {
      payload[key] = raw[key];
    }
  });
  if (!payload.type) {
    if (payload.fromCity || payload.toCity) {
      payload.type = 'POPULAR_CORRIDOR_ROUTES';
    } else if (payload.cityQuery) {
      payload.type = 'FAMOUS_TOURIST_PLACES';
    }
  }
  return payload;
}

class BusController {
  // ─── Search & Seat Map ───────────────────────────────────────────────────────

  async listCities(req, res) {
    try {
      const cities = await busSearchService.listServicedCities(req.query.q);
      return res.status(200).json({
        data: cities,
        count: cities.length,
        message: 'Serviced bus cities fetched successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Error fetching serviced cities',
        status: STATUS.FAILURE,
      });
    }
  }

  async searchTrips(req, res) {
    try {
      const trips = await busSearchService.searchTrips(req.query);
      return res.status(200).json({
        data: trips,
        count: trips.length,
        message: `${trips.length} bus trip(s) found`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Error searching bus trips',
        status: STATUS.FAILURE,
      });
    }
  }

  async getSeatMap(req, res) {
    try {
      const { tripId } = req.params;
      const { fromStop, toStop } = req.query;
      const seatMap = await busSearchService.getLiveSeatMap(tripId, fromStop, toStop);
      return res.status(200).json({
        data: seatMap,
        message: 'Live seat map retrieved successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Error fetching seat map',
        status: STATUS.FAILURE,
      });
    }
  }

  // ─── Concurrent Seat Lock & Release ──────────────────────────────────────────

  async lockSeats(req, res) {
    try {
      const { userId } = getUserContext(req);
      const { tripId } = req.params;
      const { seats, fromStopIdx, toStopIdx } = req.body;

      const lockResult = await busLockService.lockSeats({
        tripId,
        userId,
        seats,
        fromStopIdx,
        toStopIdx,
      });

      return res.status(200).json({
        data: lockResult,
        message: 'Seats temporarily locked for 7 minutes',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Failed to lock seats',
        status: STATUS.FAILURE,
      });
    }
  }

  async releaseHold(req, res) {
    try {
      const { userId, isAdmin } = getUserContext(req);
      const released = await busLockService.releaseHold(req.params.holdId, userId, isAdmin);
      return res.status(200).json({
        data: released,
        message: 'Seat hold released successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Failed to release seat hold',
        status: STATUS.FAILURE,
      });
    }
  }

  // ─── Checkout & Payment ──────────────────────────────────────────────────────

  async checkout(req, res) {
    try {
      const { userId } = getUserContext(req);
      const idempotencyKey = req.headers['idempotency-key'] || req.body?.idempotencyKey;
      const { paymentMethod, paymentDetails } = extractPaymentInput(req.body);

      const result = await busBookingService.checkout({
        userId,
        idempotencyKey,
        holdId: req.body.holdId,
        passengers: req.body.passengers,
        contactEmail: req.body.contactEmail,
        contactPhone: req.body.contactPhone,
        boardingPointId: req.body.boardingPointId,
        droppingPointId: req.body.droppingPointId,
        gateway: req.body.gateway || 'MOCK_SANDBOX',
        paymentMethod,
        paymentDetails,
      });

      return res.status(result.idempotentReplay ? 200 : 201).json({
        data: result,
        message: result.idempotentReplay
          ? 'Existing checkout order returned (idempotent replay)'
          : 'Booking checkout created. Complete payment before hold expires.',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Checkout failed',
        status: STATUS.FAILURE,
      });
    }
  }

  async paymentWebhook(req, res) {
    try {
      const signature = req.headers['x-bus-signature'] || req.body?.signature;
      const { paymentMethod, paymentDetails } = extractPaymentInput(req.body);
      const result = await busBookingService.confirmPayment({
        orderId: req.body.orderId,
        paymentId: req.body.paymentId,
        signature,
        paymentMethod,
        paymentDetails,
      });

      return res.status(200).json({
        data: result,
        message: result.alreadyConfirmed
          ? 'Payment already confirmed'
          : 'Payment verified and bus ticket issued',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Payment webhook processing failed',
        status: STATUS.FAILURE,
      });
    }
  }

  async verifyPayment(req, res) {
    try {
      const { userId, isAdmin } = getUserContext(req);
      const isProd = process.env.NODE_ENV === 'production';
      const { paymentMethod, paymentDetails } = extractPaymentInput(req.body);
      const result = await busBookingService.confirmPayment({
        orderId: req.body.orderId,
        paymentId: req.body.paymentId,
        signature: req.body.signature,
        paymentMethod,
        paymentDetails,
        skipSignatureInMock: !isProd && Boolean(req.body.skipSignatureInMock),
        userId,
        isAdmin,
        enforceOwnership: true,
      });

      let emailNotification = {
        sent: false,
        to: result?.booking?.contactEmail || null,
        skipped: true,
      };
      if (result?.ticket && !result.alreadyConfirmed) {
        const recipientEmail = req.body?.email || req.body?.to || result.booking?.contactEmail;
        emailNotification = await busEmailService.sendBusTicketEmail({
          to: recipientEmail,
          ticket: result.ticket,
          booking: result.booking,
          payment: result.ticket?.payment || result.booking?.payment,
        });
      }

      return res.status(200).json({
        data: {
          ...result,
          emailNotification,
        },
        emailNotification,
        message: 'Payment verified and ticket confirmed',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Payment verification failed',
        status: STATUS.FAILURE,
      });
    }
  }

  // ─── Bookings, Ticket Printing & Cancellation ────────────────────────────────

  async getMyBookings(req, res) {
    try {
      const { userId } = getUserContext(req);
      const bookings = await busBookingService.getUserBookings(userId);
      return res.status(200).json({
        data: bookings,
        count: bookings.length,
        message: 'User bus bookings retrieved successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(500).json({
        data: null,
        message: error.message || 'Error fetching bookings',
        status: STATUS.FAILURE,
      });
    }
  }

  async getBookingByPnr(req, res) {
    try {
      const { userId, isAdmin } = getUserContext(req);
      const booking = await busBookingService.getBookingByPnr(req.params.pnr, userId, isAdmin);
      return res.status(200).json({
        data: booking,
        message: 'Booking fetched successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Error fetching booking',
        status: STATUS.FAILURE,
      });
    }
  }

  async cancelBooking(req, res) {
    try {
      const { userId, isAdmin } = getUserContext(req);
      const result = await busBookingService.cancelBooking({
        pnr: req.params.pnr,
        userId,
        reason: req.body?.reason,
        isAdmin,
      });

      let recipientEmail = String(
        req.body?.email || req.body?.to || result?.contactEmail || '',
      ).trim();

      if (!recipientEmail) {
        try {
          const lookupKey = result?.userId || userId;
          const userQueries = [{ id: String(lookupKey) }];
          if (mongoose.Types.ObjectId.isValid(String(lookupKey))) {
            userQueries.push({ _id: String(lookupKey) });
          }
          const registeredUser = await User.findOne({ $or: userQueries });
          recipientEmail = String(registeredUser?.email || '').trim();
        } catch {
          recipientEmail = '';
        }
      }

      let emailNotification = {
        sent: false,
        to: recipientEmail || null,
        skipped: true,
      };
      if (recipientEmail) {
        try {
          emailNotification = await busEmailService.sendCancellationEmail({
            to: recipientEmail,
            cancellation: result,
          });
        } catch (emailErr) {
          emailNotification = {
            sent: false,
            to: recipientEmail,
            error: emailErr.message || 'Failed to send cancellation email',
          };
        }
      }

      return res.status(200).json({
        data: {
          ...result,
          emailNotification,
        },
        emailNotification,
        message: `Booking '${req.params.pnr}' cancelled successfully`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Cancellation failed',
        status: STATUS.FAILURE,
      });
    }
  }

  async getTicket(req, res) {
    try {
      const { userId, isAdmin } = getUserContext(req);
      const ticket = await busTicketService.getTicketByPnr(req.params.pnr, userId, isAdmin);
      return res.status(200).json({
        data: ticket,
        message: 'Bus ticket retrieved successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Error fetching ticket',
        status: STATUS.FAILURE,
      });
    }
  }

  async deleteTicket(req, res) {
    try {
      const { userId, isAdmin } = getUserContext(req);
      const result = await busTicketService.deleteTicketByPnr(req.params.pnr, userId, isAdmin);
      return res.status(200).json({
        data: result,
        message: `Ticket '${result.pnr}' deleted successfully`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Error deleting ticket',
        status: STATUS.FAILURE,
      });
    }
  }

  async printTicket(req, res) {
    try {
      const { userId, isAdmin } = getUserContext(req);
      const ticket = await busTicketService.getTicketByPnr(req.params.pnr, userId, isAdmin);
      const html = busTicketService.renderPrintableTicketHtml(ticket);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(html);
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Error generating printable ticket',
        status: STATUS.FAILURE,
      });
    }
  }

  async emailTicket(req, res) {
    try {
      const { userId, isAdmin } = getUserContext(req);
      const ticket = await busTicketService.getTicketByPnr(req.params.pnr, userId, isAdmin);
      const booking = ticket.bookingId ? await BusBooking.findById(ticket.bookingId) : null;
      const recipientEmail = String(
        req.body?.to || req.body?.email || booking?.contactEmail || '',
      ).trim();

      if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
        return res.status(400).json({
          data: null,
          message: 'Valid recipient email is required',
          status: STATUS.FAILURE,
        });
      }

      const emailResult = await busEmailService.sendBusTicketEmail({
        to: recipientEmail,
        ticket,
        booking,
        payment: ticket.payment || booking?.payment,
      });

      if (!emailResult.sent) {
        const errStatus = process.env.BREVO_API_KEY ? 502 : 503;
        return res.status(errStatus).json({
          data: emailResult,
          message: emailResult.error || 'Failed to send ticket email',
          status: STATUS.FAILURE,
        });
      }

      return res.status(200).json({
        data: emailResult,
        message: `Ticket '${ticket.pnr}' emailed to ${recipientEmail}`,
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Error sending ticket email',
        status: STATUS.FAILURE,
      });
    }
  }

  // ─── Admin & Conductor Operations ────────────────────────────────────────────

  async seedSampleData(req, res) {
    try {
      const summary = await busSeedService.seedSampleBusData();
      return res.status(200).json({
        data: summary,
        message: 'Sample bus operators, vehicles, routes, and trips seeded successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(500).json({
        data: null,
        message: error.message || 'Failed to seed bus data',
        status: STATUS.FAILURE,
      });
    }
  }

  async listOperators(req, res) {
    try {
      const filter = {};
      if (req.query?.isActive !== undefined) {
        filter.isActive = req.query.isActive === 'true' || req.query.isActive === '1';
      }
      if (req.query?.search) {
        const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
        filter.$or = [{ name: rx }, { code: rx }];
      }

      const operators = await BusOperator.find(filter).sort({ createdAt: -1 });
      return res.status(200).json({
        data: operators,
        count: operators.length,
        message: 'Bus operators fetched',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(500).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async getOperatorByIdentifier(req, res) {
    try {
      const { identifier } = req.params;
      const query = isValidObjectId(identifier)
        ? { _id: identifier }
        : { code: String(identifier).toUpperCase().trim() };
      const operator = await BusOperator.findOne(query);
      if (!operator) {
        return res.status(404).json({
          data: null,
          message: `Operator '${identifier}' not found`,
          status: STATUS.NOT_FOUND,
        });
      }
      return res.status(200).json({
        data: operator,
        message: 'Bus operator fetched',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async createOperator(req, res) {
    try {
      const operator = await BusOperator.create(req.body);
      return res.status(201).json({ data: operator, message: 'Operator created', status: STATUS.SUCCESS });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async deleteOperator(req, res) {
    try {
      const { identifier } = req.params;
      const query = isValidObjectId(identifier)
        ? { _id: identifier }
        : { code: String(identifier).toUpperCase().trim() };
      const operator = await BusOperator.findOneAndDelete(query);
      if (!operator) {
        return res.status(404).json({
          data: null,
          message: `Operator '${identifier}' not found`,
          status: STATUS.NOT_FOUND,
        });
      }
      return res.status(200).json({
        data: operator,
        message: 'Bus operator deleted',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async listBuses(req, res) {
    try {
      const filter = {};
      if (req.query?.operatorId) {
        if (!isValidObjectId(req.query.operatorId)) {
          return res.status(400).json({
            data: null,
            message: `Invalid operatorId '${req.query.operatorId}'`,
            status: STATUS.FAILURE,
          });
        }
        filter.operatorId = req.query.operatorId;
      }
      if (req.query?.busType) {
        filter.busType = String(req.query.busType).toUpperCase().trim();
      }
      if (req.query?.isActive !== undefined) {
        filter.isActive = req.query.isActive === 'true' || req.query.isActive === '1';
      }
      if (req.query?.search) {
        const rx = new RegExp(escapeRegex(String(req.query.search).trim()), 'i');
        filter.$or = [{ busName: rx }, { registrationNo: rx }];
      }

      const buses = await BusVehicle.find(filter)
        .populate('operatorId', 'name code rating')
        .sort({ createdAt: -1 });
      return res.status(200).json({
        data: buses,
        count: buses.length,
        message: 'Bus vehicles fetched',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(500).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async getBusByIdentifier(req, res) {
    try {
      const { identifier } = req.params;
      const query = isValidObjectId(identifier)
        ? { _id: identifier }
        : { registrationNo: String(identifier).toUpperCase().trim() };
      const bus = await BusVehicle.findOne(query).populate('operatorId', 'name code rating');
      if (!bus) {
        return res.status(404).json({
          data: null,
          message: `Bus '${identifier}' not found`,
          status: STATUS.NOT_FOUND,
        });
      }
      return res.status(200).json({
        data: bus,
        message: 'Bus vehicle fetched',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async createBus(req, res) {
    try {
      const upsert = req.query.upsert === 'true' || req.query.upsert === '1';
      if (upsert && req.body?.registrationNo) {
        const reg = String(req.body.registrationNo).toUpperCase().trim();
        const bus = await BusVehicle.findOneAndUpdate(
          { registrationNo: reg },
          req.body,
          { upsert: true, new: true, runValidators: true },
        );
        return res.status(200).json({ data: bus, message: 'Bus vehicle upserted', status: STATUS.SUCCESS });
      }
      const bus = await BusVehicle.create(req.body);
      return res.status(201).json({ data: bus, message: 'Bus vehicle registered', status: STATUS.SUCCESS });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async updateBus(req, res) {
    try {
      const { identifier } = req.params;
      const query = mongoose.Types.ObjectId.isValid(identifier)
        ? { _id: identifier }
        : { registrationNo: String(identifier).toUpperCase().trim() };
      const bus = await BusVehicle.findOneAndUpdate(
        query,
        req.body,
        { new: true, runValidators: true },
      );
      if (!bus) {
        return res.status(404).json({ data: null, message: `Bus '${identifier}' not found`, status: STATUS.NOT_FOUND });
      }
      return res.status(200).json({ data: bus, message: 'Bus vehicle updated', status: STATUS.SUCCESS });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async deleteBus(req, res) {
    try {
      const { identifier } = req.params;
      const query = isValidObjectId(identifier)
        ? { _id: identifier }
        : { registrationNo: String(identifier).toUpperCase().trim() };
      const bus = await BusVehicle.findOneAndDelete(query);
      if (!bus) {
        return res.status(404).json({ data: null, message: `Bus '${identifier}' not found`, status: STATUS.NOT_FOUND });
      }
      return res.status(200).json({ data: bus, message: 'Bus vehicle deleted', status: STATUS.SUCCESS });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async listRoutes(req, res) {
    try {
      const routes = await BusRoute.find({}).sort({ createdAt: -1 });
      return res.status(200).json({
        data: routes,
        count: routes.length,
        message: 'Bus routes fetched',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(500).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async createRoute(req, res) {
    try {
      const upsert = req.query.upsert === 'true' || req.query.upsert === '1';
      if (upsert && req.body?.routeCode) {
        const code = String(req.body.routeCode).toUpperCase().trim();
        const route = await BusRoute.findOneAndUpdate(
          { routeCode: code },
          req.body,
          { upsert: true, new: true, runValidators: true },
        );
        return res.status(200).json({ data: route, message: 'Bus route upserted', status: STATUS.SUCCESS });
      }
      const route = await BusRoute.create(req.body);
      return res.status(201).json({ data: route, message: 'Bus route created', status: STATUS.SUCCESS });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async updateRoute(req, res) {
    try {
      const { identifier } = req.params;
      const query = mongoose.Types.ObjectId.isValid(identifier)
        ? { _id: identifier }
        : { routeCode: String(identifier).toUpperCase().trim() };
      const route = await BusRoute.findOneAndUpdate(
        query,
        req.body,
        { new: true, runValidators: true },
      );
      if (!route) {
        return res.status(404).json({ data: null, message: `Route '${identifier}' not found`, status: STATUS.NOT_FOUND });
      }
      return res.status(200).json({ data: route, message: 'Bus route updated', status: STATUS.SUCCESS });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async deleteRoute(req, res) {
    try {
      const { identifier } = req.params;
      const query = mongoose.Types.ObjectId.isValid(identifier)
        ? { _id: identifier }
        : { routeCode: String(identifier).toUpperCase().trim() };
      const route = await BusRoute.findOneAndDelete(query);
      if (!route) {
        return res.status(404).json({ data: null, message: `Route '${identifier}' not found`, status: STATUS.NOT_FOUND });
      }
      return res.status(200).json({ data: route, message: 'Bus route deleted', status: STATUS.SUCCESS });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async createTrip(req, res) {
    try {
      const {
        operatorId,
        busId,
        routeId,
        departureTime,
        arrivalTime,
      } = req.body || {};

      if (!isValidObjectId(operatorId)) {
        return res.status(400).json({ data: null, message: `Invalid operatorId '${operatorId}'`, status: STATUS.FAILURE });
      }
      if (!isValidObjectId(busId)) {
        return res.status(400).json({ data: null, message: `Invalid busId '${busId}'`, status: STATUS.FAILURE });
      }
      if (!isValidObjectId(routeId)) {
        return res.status(400).json({ data: null, message: `Invalid routeId '${routeId}'`, status: STATUS.FAILURE });
      }

      const [operator, bus, route] = await Promise.all([
        BusOperator.findById(operatorId),
        BusVehicle.findById(busId),
        BusRoute.findById(routeId),
      ]);

      if (!operator) {
        return res.status(404).json({ data: null, message: `BusOperator '${operatorId}' not found`, status: STATUS.NOT_FOUND });
      }
      if (!bus) {
        return res.status(404).json({ data: null, message: `BusVehicle '${busId}' not found`, status: STATUS.NOT_FOUND });
      }
      if (!route) {
        return res.status(404).json({ data: null, message: `BusRoute '${routeId}' not found`, status: STATUS.NOT_FOUND });
      }
      if (String(bus.operatorId) !== String(operator._id)) {
        return res.status(400).json({
          data: null,
          message: `Bus '${bus.busName}' belongs to a different operator than '${operator.name}'`,
          status: STATUS.FAILURE,
        });
      }
      if (departureTime && arrivalTime && new Date(arrivalTime) <= new Date(departureTime)) {
        return res.status(400).json({
          data: null,
          message: 'arrivalTime must be after departureTime',
          status: STATUS.FAILURE,
        });
      }

      const upsert = req.query.upsert === 'true' || req.query.upsert === '1';
      if (upsert && req.body?.tripCode) {
        const code = String(req.body.tripCode).toUpperCase().trim();
        const trip = await BusTrip.findOneAndUpdate(
          { tripCode: code },
          req.body,
          { upsert: true, new: true, runValidators: true },
        );
        return res.status(200).json({ data: trip, message: 'Bus trip upserted', status: STATUS.SUCCESS });
      }
      const trip = await BusTrip.create(req.body);
      return res.status(201).json({ data: trip, message: 'Bus trip scheduled', status: STATUS.SUCCESS });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async getTripManifest(req, res) {
    try {
      const bookings = await BusBooking.find({
        tripId: req.params.tripId,
        status: 'CONFIRMED',
      }).sort({ createdAt: 1 });

      return res.status(200).json({
        data: bookings,
        count: bookings.length,
        message: 'Trip passenger manifest retrieved',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async verifyTicketQr(req, res) {
    try {
      const verification = await busTicketService.verifyAndBoardTicket(req.body);
      return res.status(200).json({
        data: verification,
        message: verification.alreadyBoarded
          ? 'Ticket already verified & boarded'
          : 'Ticket verified — passenger boarded successfully',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        data: null,
        message: error.message || 'Ticket verification failed',
        status: STATUS.FAILURE,
      });
    }
  }
  // ─── Bus Page Carousel Discovery & Admin CRUD ────────────────────────────────

  async listCarousels(req, res) {
    try {
      const filter = {};
      const includeInactive = req.query?.includeInactive === 'true' || req.query?.includeInactive === '1';
      if (!includeInactive) {
        filter.isActive = true;
      }

      if (req.query?.type) {
        const normalizedType = String(req.query.type).toUpperCase().trim();
        if (!BusCarousel.CAROUSEL_TYPES.includes(normalizedType)) {
          return res.status(400).json({
            data: null,
            message: `Invalid carousel type '${req.query.type}'. Expected ${BusCarousel.CAROUSEL_TYPES.join(' or ')}`,
            status: STATUS.FAILURE,
          });
        }
        filter.type = normalizedType;
      }

      const items = await BusCarousel.find(filter).sort({ displayOrder: 1, createdAt: 1 });
      const grouped = req.query?.grouped === 'true' || req.query?.grouped === '1';

      if (grouped) {
        const data = {
          famousTouristPlaces: items.filter((item) => item.type === 'FAMOUS_TOURIST_PLACES'),
          popularCorridorRoutes: items.filter((item) => item.type === 'POPULAR_CORRIDOR_ROUTES'),
        };
        return res.status(200).json({
          data,
          count: items.length,
          message: 'Bus carousel items fetched',
          status: STATUS.SUCCESS,
        });
      }

      return res.status(200).json({
        data: items,
        count: items.length,
        message: 'Bus carousel items fetched',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(500).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async getCarouselByIdentifier(req, res) {
    try {
      const { identifier } = req.params;
      const query = isValidObjectId(identifier)
        ? { _id: identifier }
        : { id: String(identifier).toLowerCase().trim() };
      const item = await BusCarousel.findOne(query);
      if (!item) {
        return res.status(404).json({
          data: null,
          message: `Carousel item '${identifier}' not found`,
          status: STATUS.NOT_FOUND,
        });
      }
      return res.status(200).json({
        data: item,
        message: 'Bus carousel item fetched',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async createCarousel(req, res) {
    try {
      const upsert = req.query?.upsert === 'true' || req.query?.upsert === '1';
      if (Array.isArray(req.body)) {
        const payloads = req.body.map(buildCarouselPayload);
        if (upsert) {
          const items = await Promise.all(
            payloads.map((doc) => BusCarousel.findOneAndUpdate(
              { id: String(doc.id || '').toLowerCase().trim() },
              doc,
              { upsert: true, new: true, runValidators: true },
            )),
          );
          return res.status(200).json({
            data: items,
            count: items.length,
            message: 'Bus carousel items upserted',
            status: STATUS.SUCCESS,
          });
        }
        const items = await BusCarousel.insertMany(payloads);
        return res.status(201).json({
          data: items,
          count: items.length,
          message: 'Bus carousel items created',
          status: STATUS.SUCCESS,
        });
      }

      const payload = buildCarouselPayload(req.body || {});
      if (upsert && payload.id) {
        const item = await BusCarousel.findOneAndUpdate(
          { id: String(payload.id).toLowerCase().trim() },
          payload,
          { upsert: true, new: true, runValidators: true },
        );
        return res.status(200).json({
          data: item,
          message: 'Bus carousel item upserted',
          status: STATUS.SUCCESS,
        });
      }

      const item = await BusCarousel.create(payload);
      return res.status(201).json({
        data: item,
        message: 'Bus carousel item created',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async updateCarousel(req, res) {
    try {
      const { identifier } = req.params;
      const query = isValidObjectId(identifier)
        ? { _id: identifier }
        : { id: String(identifier).toLowerCase().trim() };
      const payload = buildCarouselPayload(req.body || {});
      const item = await BusCarousel.findOneAndUpdate(
        query,
        payload,
        { new: true, runValidators: true },
      );
      if (!item) {
        return res.status(404).json({
          data: null,
          message: `Carousel item '${identifier}' not found`,
          status: STATUS.NOT_FOUND,
        });
      }
      return res.status(200).json({
        data: item,
        message: 'Bus carousel item updated',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }

  async deleteCarousel(req, res) {
    try {
      const { identifier } = req.params;
      const query = isValidObjectId(identifier)
        ? { _id: identifier }
        : { id: String(identifier).toLowerCase().trim() };
      const item = await BusCarousel.findOneAndDelete(query);
      if (!item) {
        return res.status(404).json({
          data: null,
          message: `Carousel item '${identifier}' not found`,
          status: STATUS.NOT_FOUND,
        });
      }
      return res.status(200).json({
        data: item,
        message: 'Bus carousel item deleted',
        status: STATUS.SUCCESS,
      });
    } catch (error) {
      return res.status(400).json({ data: null, message: error.message, status: STATUS.FAILURE });
    }
  }
}

const busController = new BusController();

const allowUserAndAdmin = [
  verifyUserToken,
  requireRole(ROLES.USER, ROLES.SUPERUSER, ROLES.ADMIN, ROLES.MASTER, ROLES.SUPERADMIN),
  busBookingRateLimiter,
];
const allowUserRead = [...allowUserAndAdmin, requirePermission(PERMISSIONS.READ)];
const allowUserSearch = [
  verifyUserToken,
  requireRole(ROLES.USER, ROLES.SUPERUSER, ROLES.ADMIN, ROLES.MASTER, ROLES.SUPERADMIN),
  requirePermission(PERMISSIONS.READ),
  busSearchRateLimiter,
];
const allowUserWrite = [...allowUserAndAdmin, requirePermission(PERMISSIONS.WRITE)];
const allowUserDelete = [...allowUserAndAdmin, requirePermission(PERMISSIONS.DELETE)];
const allowAdminOnly = [
  verifyAdminToken,
  requireRole(ROLES.ADMIN, ROLES.MASTER, ROLES.SUPERADMIN),
  busBookingRateLimiter,
];
const allowMasterOnly = [
  verifyMasterToken,
  requireRole(ROLES.MASTER),
  requirePermission(PERMISSIONS.MANAGE),
  busBookingRateLimiter,
];

// Public Search & Live Seat Discovery
router.get('/api/v1/bus/cities', busSearchRateLimiter, busController.listCities.bind(busController));
router.get('/api/v1/bus/carousels', ...allowUserSearch, busController.listCarousels.bind(busController));
router.get(
  '/api/v1/bus/carousels/:identifier',
  ...allowUserSearch,
  busController.getCarouselByIdentifier.bind(busController),
);
router.get('/api/v1/bus/trips/search', busSearchRateLimiter, busController.searchTrips.bind(busController));
router.get('/api/v1/bus/trips/:tripId/seats', busSearchRateLimiter, busController.getSeatMap.bind(busController));

// Authenticated Passenger Reservation & Payment Flow
router.post('/api/v1/bus/trips/:tripId/seats/lock', ...allowUserWrite, busController.lockSeats.bind(busController));
router.delete('/api/v1/bus/holds/:holdId', ...allowUserWrite, busController.releaseHold.bind(busController));
router.post('/api/v1/bus/bookings/checkout', ...allowUserWrite, busController.checkout.bind(busController));
router.post('/api/v1/bus/payments/verify', ...allowUserWrite, busController.verifyPayment.bind(busController));
router.get('/api/v1/bus/bookings/my', ...allowUserRead, busController.getMyBookings.bind(busController));
router.get('/api/v1/bus/bookings/:pnr', ...allowUserRead, busController.getBookingByPnr.bind(busController));
router.post('/api/v1/bus/bookings/:pnr/cancel', ...allowUserWrite, busController.cancelBooking.bind(busController));
router.get('/api/v1/bus/tickets/:pnr', ...allowUserRead, busController.getTicket.bind(busController));
router.delete('/api/v1/bus/tickets/:pnr', ...allowUserDelete, busController.deleteTicket.bind(busController));
router.get('/api/v1/bus/tickets/:pnr/print', ...allowUserRead, busController.printTicket.bind(busController));
router.post('/api/v1/bus/tickets/:pnr/email', ...allowUserWrite, busController.emailTicket.bind(busController));

// Payment Gateway Webhook (HMAC Verified)
router.post('/api/v1/bus/payments/webhook', busBookingRateLimiter, busController.paymentWebhook.bind(busController));

// Admin / Operator & Conductor Management
router.post('/api/v1/bus/admin/seed', ...allowAdminOnly, busController.seedSampleData.bind(busController));
router.get('/api/v1/bus/admin/operators', ...allowAdminOnly, busController.listOperators.bind(busController));
router.get(
  '/api/v1/bus/admin/operators/:identifier',
  ...allowAdminOnly,
  busController.getOperatorByIdentifier.bind(busController),
);
router.post('/api/v1/bus/admin/operators', ...allowAdminOnly, busController.createOperator.bind(busController));
router.delete(
  '/api/v1/bus/admin/operators/:identifier',
  ...allowMasterOnly,
  busController.deleteOperator.bind(busController),
);
router.get('/api/v1/bus/admin/buses', ...allowAdminOnly, busController.listBuses.bind(busController));
router.get(
  '/api/v1/bus/admin/buses/:identifier',
  ...allowAdminOnly,
  busController.getBusByIdentifier.bind(busController),
);
router.post('/api/v1/bus/admin/buses', ...allowAdminOnly, busController.createBus.bind(busController));
router.patch('/api/v1/bus/admin/buses/:identifier', ...allowAdminOnly, busController.updateBus.bind(busController));
router.put('/api/v1/bus/admin/buses/:identifier', ...allowAdminOnly, busController.updateBus.bind(busController));
router.delete(
  '/api/v1/bus/admin/buses/:identifier',
  ...allowMasterOnly,
  busController.deleteBus.bind(busController),
);
router.get('/api/v1/bus/admin/routes', ...allowAdminOnly, busController.listRoutes.bind(busController));
router.post('/api/v1/bus/admin/routes', ...allowAdminOnly, busController.createRoute.bind(busController));
router.patch('/api/v1/bus/admin/routes/:identifier', ...allowAdminOnly, busController.updateRoute.bind(busController));
router.put('/api/v1/bus/admin/routes/:identifier', ...allowAdminOnly, busController.updateRoute.bind(busController));
router.delete('/api/v1/bus/admin/routes/:identifier', ...allowMasterOnly, busController.deleteRoute.bind(busController));
router.post('/api/v1/bus/admin/trips', ...allowAdminOnly, busController.createTrip.bind(busController));
router.get('/api/v1/bus/admin/trips/:tripId/manifest', ...allowAdminOnly, busController.getTripManifest.bind(busController));
router.post('/api/v1/bus/tickets/verify', ...allowAdminOnly, busController.verifyTicketQr.bind(busController));
router.post('/api/v1/bus/admin/carousels', ...allowAdminOnly, busController.createCarousel.bind(busController));
router.patch(
  '/api/v1/bus/admin/carousels/:identifier',
  ...allowAdminOnly,
  busController.updateCarousel.bind(busController),
);
router.put(
  '/api/v1/bus/admin/carousels/:identifier',
  ...allowAdminOnly,
  busController.updateCarousel.bind(busController),
);
router.delete(
  '/api/v1/bus/admin/carousels/:identifier',
  ...allowAdminOnly,
  busController.deleteCarousel.bind(busController),
);

busController.router = router;

module.exports = busController;
