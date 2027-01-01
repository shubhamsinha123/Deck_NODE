const mongoose = require('mongoose');
const axios = require('axios');
const {
  buildSleeper2x1Layout,
  buildSeater2x2Layout,
  segmentsOverlap,
  getLegIndices,
  computeSegmentBaseFare,
} = require('../../src/utils/busLayout');

jest.mock('../../src/models/BusTrip');
jest.mock('../../src/models/SeatHold');
jest.mock('../../src/models/SeatAllocation');
jest.mock('../../src/models/BusBooking');
jest.mock('../../src/models/PaymentTransaction');
jest.mock('../../src/models/BusTicket');
jest.mock('../../src/config/socket', () => ({
  emitBusSeatsUpdate: jest.fn(),
  emitBlogChatUpdate: jest.fn(),
}));
jest.mock('../../src/config/redis', () => ({
  redisClient: { isOpen: false },
  getRedisClient: jest.fn(),
}));

const BusOperator = require('../../src/models/BusOperator');
const BusVehicle = require('../../src/models/BusVehicle');
const BusRoute = require('../../src/models/BusRoute');
const BusCarousel = require('../../src/models/BusCarousel');
const BusTrip = require('../../src/models/BusTrip');
const SeatHold = require('../../src/models/SeatHold');
const SeatAllocation = require('../../src/models/SeatAllocation');
const BusBooking = require('../../src/models/BusBooking');
const PaymentTransaction = require('../../src/models/PaymentTransaction');
const BusTicket = require('../../src/models/BusTicket');
const busLockService = require('../../src/services/busLock.service');
const busBookingService = require('../../src/services/busBooking.service');
const busTicketService = require('../../src/services/busTicket.service');
const busEmailService = require('../../src/services/busEmail.service');
const busController = require('../../src/controllers/bus.controller');
const { extractPaymentInput } = require('../../src/utils/paymentDetails');
const { emitBusSeatsUpdate } = require('../../src/config/socket');

describe('Bus Booking Platform Unit & Concurrency Tests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('Seat Layout & Segment Overlap Math', () => {
    it('should build 2x1 Sleeper (30 berths) and 2x2 Seater (40 seats) layouts', () => {
      const sleepers = buildSleeper2x1Layout();
      const seaters = buildSeater2x2Layout();

      expect(sleepers).toHaveLength(30);
      expect(sleepers.some((s) => s.seatNumber === 'L1' && s.deck === 'LOWER')).toBe(true);
      expect(sleepers.some((s) => s.seatNumber === 'U15' && s.deck === 'UPPER')).toBe(true);
      // Center aisle col=2 should be skipped
      expect(sleepers.some((s) => s.col === 2)).toBe(false);

      expect(seaters).toHaveLength(40);
      expect(seaters.some((s) => s.col === 3)).toBe(false);
    });

    it('should correctly detect overlapping vs adjacent multi-stop segments', () => {
      // [0 -> 2] and [2 -> 4] share boundary stop 2 -> NO overlap!
      expect(segmentsOverlap(0, 2, 2, 4)).toBe(false);
      // [0 -> 2] and [1 -> 3] share leg 1 -> OVERLAP!
      expect(segmentsOverlap(0, 2, 1, 3)).toBe(true);
      expect(getLegIndices(1, 4)).toEqual([1, 2, 3]);
    });

    it('should compute proportional segment fares from stop fares', () => {
      const route = {
        stops: [
          { stopIdx: 0, fareFromOrigin: 0 },
          { stopIdx: 1, fareFromOrigin: 400 },
          { stopIdx: 2, fareFromOrigin: 1000 },
        ],
      };
      expect(computeSegmentBaseFare(1000, route, 0, 1)).toBe(400);
      expect(computeSegmentBaseFare(1000, route, 1, 2)).toBe(600);
    });
  });

  describe('Concurrent Seat Locking (20 Parallel Race Test)', () => {
    it('should allow exactly 1 winner and reject 19 concurrent contenders with 409 Conflict', async () => {
      const sleeperLayout = buildSleeper2x1Layout();
      const mockTrip = {
        _id: 'trip_101',
        tripCode: 'BLR-PUN-101',
        status: 'SCHEDULED',
        baseFare: 1600,
        taxPercent: 5,
        convenienceFee: 25,
        busId: { seatLayout: sleeperLayout },
        routeId: {
          stops: [
            { stopIdx: 0, city: 'Bengaluru', fareFromOrigin: 0 },
            { stopIdx: 1, city: 'Tumkur', fareFromOrigin: 300 },
            { stopIdx: 2, city: 'Hubli', fareFromOrigin: 900 },
            { stopIdx: 3, city: 'Belgaum', fareFromOrigin: 1150 },
            { stopIdx: 4, city: 'Pune', fareFromOrigin: 1600 },
          ],
        },
      };

      BusTrip.findById.mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue(mockTrip),
          }),
        }),
      });
      SeatAllocation.find.mockResolvedValue([]);

      // Stateful in-memory SeatHold store backing the concurrency race
      const holdStore = [];
      SeatHold.find.mockImplementation(async (query) => {
        return holdStore.filter((h) => h.tripId === query.tripId && ['ACTIVE', 'PAYMENT_PENDING'].includes(h.status));
      });
      SeatHold.create.mockImplementation(async (doc) => {
        holdStore.push(doc);
        return doc;
      });

      const contenders = Array.from({ length: 20 }, (_, i) =>
        busLockService.lockSeats({
          tripId: 'trip_101',
          userId: `user_${i}`,
          seats: ['L1'],
          fromStopIdx: 0,
          toStopIdx: 4,
        }),
      );

      const outcomes = await Promise.allSettled(contenders);
      const winners = outcomes.filter((o) => o.status === 'fulfilled');
      const rejected = outcomes.filter((o) => o.status === 'rejected');

      expect(winners).toHaveLength(1);
      expect(rejected).toHaveLength(19);
      rejected.forEach((r) => expect(r.reason.statusCode).toBe(409));
      expect(emitBusSeatsUpdate).toHaveBeenCalledTimes(1);
    });

    it('should allow non-overlapping segments [0->2] and [2->4] on the exact same seat L1', async () => {
      const sleeperLayout = buildSleeper2x1Layout();
      const mockTrip = {
        _id: 'trip_102',
        status: 'SCHEDULED',
        baseFare: 1600,
        taxPercent: 5,
        convenienceFee: 25,
        busId: { seatLayout: sleeperLayout },
        routeId: {
          stops: [
            { stopIdx: 0, fareFromOrigin: 0 },
            { stopIdx: 1, fareFromOrigin: 300 },
            { stopIdx: 2, fareFromOrigin: 900 },
            { stopIdx: 3, fareFromOrigin: 1150 },
            { stopIdx: 4, fareFromOrigin: 1600 },
          ],
        },
      };

      BusTrip.findById.mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue(mockTrip),
          }),
        }),
      });
      SeatAllocation.find.mockResolvedValue([]);

      const holdStore = [];
      SeatHold.find.mockImplementation(async () => holdStore);
      SeatHold.create.mockImplementation(async (doc) => {
        holdStore.push(doc);
        return doc;
      });

      const holdA = await busLockService.lockSeats({
        tripId: 'trip_102',
        userId: 'user_A',
        seats: ['L1'],
        fromStopIdx: 0,
        toStopIdx: 2,
      });
      const holdB = await busLockService.lockSeats({
        tripId: 'trip_102',
        userId: 'user_B',
        seats: ['L1'],
        fromStopIdx: 2,
        toStopIdx: 4,
      });

      expect(holdA.holdId).toBeDefined();
      expect(holdB.holdId).toBeDefined();
      await expect(
        busLockService.lockSeats({
          tripId: 'trip_102',
          userId: 'user_C',
          seats: ['L1'],
          fromStopIdx: 1,
          toStopIdx: 3,
        }),
      ).rejects.toMatchObject({ statusCode: 409 });
    });
  });

  describe('Idempotent Checkout, Payment Webhook & Ticket Verification', () => {
    it('should replay existing booking order when Idempotency-Key is repeated', async () => {
      const mockBooking = { _id: 'b_1', pnr: 'BUS12345' };
      PaymentTransaction.findOne.mockResolvedValue({
        bookingId: 'b_1',
        gateway: 'MOCK_SANDBOX',
        gatewayOrderId: 'order_abc',
        amount: 1705,
        currency: 'INR',
        status: 'CREATED',
      });
      BusBooking.findById.mockResolvedValue(mockBooking);

      const res = await busBookingService.checkout({
        userId: 'u_1',
        holdId: 'HOLD-1',
        idempotencyKey: 'idem-key-001',
        passengers: [{ name: 'Subham', age: 27, gender: 'MALE', seatNumber: 'L1' }],
        contactEmail: 'test@example.com',
        contactPhone: '9876543210',
      });

      expect(res.idempotentReplay).toBe(true);
      expect(res.booking).toEqual(mockBooking);
      expect(res.paymentOrder.orderId).toBe('order_abc');
    });

    it('should sign, verify QR payload, and render printable ticket HTML', async () => {
      const qrPayload = JSON.stringify({ pnr: 'BUS99999', seats: ['L1'] });
      const validSig = busTicketService.signQrPayload(qrPayload);

      const mockTicket = {
        pnr: 'BUS99999',
        qrPayload,
        qrSignature: validSig,
        status: 'VALID',
        operatorName: 'VRL Travels',
        busName: 'VRL AC Sleeper',
        busType: 'AC_SLEEPER',
        registrationNo: 'KA01AB4589',
        fromCity: 'Bengaluru',
        toCity: 'Pune',
        departureTime: new Date('2026-12-25T20:30:00+05:30'),
        arrivalTime: new Date('2026-12-26T10:30:00+05:30'),
        boardingPoint: { name: 'Majestic', landmark: 'Metro' },
        droppingPoint: { name: 'Swargate', landmark: 'Platform 5' },
        passengers: [{ name: 'Subham', age: 27, gender: 'MALE', seatNumber: 'L1', seatFare: 1680 }],
        totalAmount: 1789,
        save: jest.fn().mockResolvedValue(true),
      };

      BusTicket.findOne.mockResolvedValue(mockTicket);

      // Invalid signature should be rejected
      await expect(
        busTicketService.verifyAndBoardTicket({ pnr: 'BUS99999', qrSignature: 'tampered_sig' }),
      ).rejects.toMatchObject({ statusCode: 400 });

      // Valid signature should mark BOARDED
      const verified = await busTicketService.verifyAndBoardTicket({ pnr: 'BUS99999', qrSignature: validSig });
      expect(verified.verified).toBe(true);
      expect(mockTicket.status).toBe('BOARDED');

      // Printable HTML output contains PNR, QR SVG, and Print button
      const html = busTicketService.renderPrintableTicketHtml(mockTicket);
      expect(html).toContain('BUS99999');
      expect(html).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
      expect(html).toContain('window.print()');
    });

    it('should verify BusController mounts search, user booking, and admin CRUD routes', () => {
      const routes = busController.router.stack.filter((l) => l.route);
      const paths = routes.map((r) => r.route.path);

      expect(paths).toContain('/api/v1/bus/trips/search');
      expect(paths).toContain('/api/v1/bus/trips/:tripId/seats/lock');
      expect(paths).toContain('/api/v1/bus/bookings/checkout');
      expect(paths).toContain('/api/v1/bus/tickets/:pnr/print');
      expect(paths).toContain('/api/v1/bus/admin/seed');
      expect(paths).toContain('/api/v1/bus/admin/routes');
      expect(paths).toContain('/api/v1/bus/admin/routes/:identifier');
      expect(paths).toContain('/api/v1/bus/admin/buses/:identifier');
      expect(paths).toContain('/api/v1/bus/tickets/verify');
    });

    it('should normalize city aliases (Bangalore <-> Bengaluru, Ananthapur <-> Anantapur)', () => {
      const { normalizeCityToken } = require('../../src/services/busSearch.service');
      expect(normalizeCityToken('Bangalore')).toBe('bengaluru');
      expect(normalizeCityToken('Bengaluru')).toBe('bengaluru');
      expect(normalizeCityToken('Ananthapur')).toBe('anantapur');
      expect(normalizeCityToken('Bombay')).toBe('mumbai');
    });

    it('should include route stops array with segment flags in getLiveSeatMap response', async () => {
      const busSearchService = require('../../src/services/busSearch.service');
      const mockTrip = {
        _id: 'trip_stops_test',
        tripCode: 'BLR-NAG-1',
        travelDate: '2026-12-21',
        departureTime: new Date('2026-12-21T18:00:00+05:30'),
        baseFare: 2200,
        taxPercent: 5,
        convenienceFee: 25,
        operatorId: { name: 'VRL Travels' },
        busId: { busName: 'VRL AC Sleeper', busType: 'AC_SLEEPER', decks: ['LOWER'], seatLayout: buildSleeper2x1Layout().slice(0, 2) },
        routeId: {
          routeCode: 'BLR-NAG-NH44',
          totalDistanceKm: 1090,
          stops: [
            { stopIdx: 0, city: 'Bengaluru', cityCode: 'BLR', distanceKm: 0, arrivalOffsetMinutes: 0, departureOffsetMinutes: 0, fareFromOrigin: 0 },
            { stopIdx: 1, city: 'Kurnool', cityCode: 'KJB', distanceKm: 360, arrivalOffsetMinutes: 430, departureOffsetMinutes: 440, fareFromOrigin: 920 },
            { stopIdx: 2, city: 'Nagpur', cityCode: 'NAG', distanceKm: 1090, arrivalOffsetMinutes: 1270, departureOffsetMinutes: 1270, fareFromOrigin: 2200 },
          ],
        },
      };

      BusTrip.findById.mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue(mockTrip),
          }),
        }),
      });
      SeatAllocation.find.mockResolvedValue([]);
      SeatHold.find.mockResolvedValue([]);

      const result = await busSearchService.getLiveSeatMap('trip_stops_test', 0, 2);
      expect(result.routeCode).toBe('BLR-NAG-NH44');
      expect(result.stops).toHaveLength(3);
      expect(result.stops[1]).toEqual(
        expect.objectContaining({
          stopIdx: 1,
          city: 'Kurnool',
          cityCode: 'KJB',
          inSelectedSegment: true,
        }),
      );
    });
  });

  describe('busController.createTrip Referential Integrity & Schedule Validation', () => {
    const validOperatorId = new mongoose.Types.ObjectId().toString();
    const validBusId = new mongoose.Types.ObjectId().toString();
    const validRouteId = new mongoose.Types.ObjectId().toString();

    const makeRes = () => {
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      return res;
    };

    const baseBody = () => ({
      tripCode: 'TRIP-BLR-NAG-01',
      operatorId: validOperatorId,
      busId: validBusId,
      routeId: validRouteId,
      travelDate: '2026-12-22T00:00:00.000Z',
      departureTime: '2026-12-22T18:00:00.000Z',
      arrivalTime: '2026-12-23T09:00:00.000Z',
      baseFare: 1500,
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns 400 when operatorId, busId, or routeId is not a valid ObjectId', async () => {
      const cases = [
        { field: 'operatorId', value: 'bad-op-id' },
        { field: 'busId', value: 'bad-bus-id' },
        { field: 'routeId', value: 'bad-route-id' },
      ];

      await Promise.all(
        cases.map(async ({ field, value }) => {
          const req = { body: { ...baseBody(), [field]: value }, query: {} };
          const res = makeRes();
          await busController.createTrip(req, res);
          expect(res.status).toHaveBeenCalledWith(400);
          expect(res.json).toHaveBeenCalledWith(
            expect.objectContaining({
              data: null,
              message: `Invalid ${field} '${value}'`,
            }),
          );
        }),
      );
    });

    it('returns 404 when operator, bus, or route does not exist in DB', async () => {
      const resMissingOp = makeRes();
      jest.spyOn(BusOperator, 'findById').mockResolvedValueOnce(null);
      jest.spyOn(BusVehicle, 'findById').mockResolvedValueOnce({
        _id: validBusId,
        operatorId: validOperatorId,
        busName: 'Volvo 9600',
      });
      jest.spyOn(BusRoute, 'findById').mockResolvedValueOnce({ _id: validRouteId });

      await busController.createTrip({ body: baseBody(), query: {} }, resMissingOp);
      expect(resMissingOp.status).toHaveBeenCalledWith(404);
      expect(resMissingOp.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: `BusOperator '${validOperatorId}' not found` }),
      );

      const resMissingBus = makeRes();
      jest.spyOn(BusOperator, 'findById').mockResolvedValueOnce({
        _id: validOperatorId,
        name: 'Orange Tours',
      });
      jest.spyOn(BusVehicle, 'findById').mockResolvedValueOnce(null);
      jest.spyOn(BusRoute, 'findById').mockResolvedValueOnce({ _id: validRouteId });

      await busController.createTrip({ body: baseBody(), query: {} }, resMissingBus);
      expect(resMissingBus.status).toHaveBeenCalledWith(404);
      expect(resMissingBus.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: `BusVehicle '${validBusId}' not found` }),
      );

      const resMissingRoute = makeRes();
      jest.spyOn(BusOperator, 'findById').mockResolvedValueOnce({
        _id: validOperatorId,
        name: 'Orange Tours',
      });
      jest.spyOn(BusVehicle, 'findById').mockResolvedValueOnce({
        _id: validBusId,
        operatorId: validOperatorId,
        busName: 'Volvo 9600',
      });
      jest.spyOn(BusRoute, 'findById').mockResolvedValueOnce(null);

      await busController.createTrip({ body: baseBody(), query: {} }, resMissingRoute);
      expect(resMissingRoute.status).toHaveBeenCalledWith(404);
      expect(resMissingRoute.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: `BusRoute '${validRouteId}' not found` }),
      );
    });

    it('returns 400 when bus belongs to a different operator', async () => {
      const otherOperatorId = new mongoose.Types.ObjectId().toString();
      jest.spyOn(BusOperator, 'findById').mockResolvedValue({
        _id: validOperatorId,
        name: 'Orange Tours',
      });
      jest.spyOn(BusVehicle, 'findById').mockResolvedValue({
        _id: validBusId,
        operatorId: otherOperatorId,
        busName: 'Volvo 9600',
      });
      jest.spyOn(BusRoute, 'findById').mockResolvedValue({ _id: validRouteId });

      const res = makeRes();
      await busController.createTrip({ body: baseBody(), query: {} }, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: null,
          message: "Bus 'Volvo 9600' belongs to a different operator than 'Orange Tours'",
        }),
      );
      expect(BusTrip.create).not.toHaveBeenCalled();
    });

    it('returns 400 when arrivalTime is not after departureTime', async () => {
      jest.spyOn(BusOperator, 'findById').mockResolvedValue({
        _id: validOperatorId,
        name: 'Orange Tours',
      });
      jest.spyOn(BusVehicle, 'findById').mockResolvedValue({
        _id: validBusId,
        operatorId: validOperatorId,
        busName: 'Volvo 9600',
      });
      jest.spyOn(BusRoute, 'findById').mockResolvedValue({ _id: validRouteId });

      const res = makeRes();
      await busController.createTrip(
        {
          body: {
            ...baseBody(),
            departureTime: '2026-12-22T18:00:00.000Z',
            arrivalTime: '2026-12-22T18:00:00.000Z',
          },
          query: {},
        },
        res,
      );
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: null,
          message: 'arrivalTime must be after departureTime',
        }),
      );
      expect(BusTrip.create).not.toHaveBeenCalled();
    });

    it('returns 201 when operator, bus, route, ownership, and times are valid', async () => {
      jest.spyOn(BusOperator, 'findById').mockResolvedValue({
        _id: validOperatorId,
        name: 'Orange Tours',
      });
      jest.spyOn(BusVehicle, 'findById').mockResolvedValue({
        _id: validBusId,
        operatorId: validOperatorId,
        busName: 'Volvo 9600',
      });
      jest.spyOn(BusRoute, 'findById').mockResolvedValue({ _id: validRouteId });

      const createdTrip = { _id: 'trip_created_1', ...baseBody() };
      BusTrip.create.mockResolvedValue(createdTrip);

      const res = makeRes();
      await busController.createTrip({ body: baseBody(), query: {} }, res);

      expect(BusTrip.create).toHaveBeenCalledWith(baseBody());
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: createdTrip,
          message: 'Bus trip scheduled',
        }),
      );
    });
  });

  describe('busController.deleteTicket & busTicketService.deleteTicketByPnr', () => {
    const makeRes = () => {
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      return res;
    };

    it('deletes ticket, linked booking/payment, releases seats and emits AVAILABLE for owner', async () => {
      const mockTicket = {
        _id: 'ticket_1',
        pnr: 'PNR-DEL-01',
        bookingId: 'booking_1',
        tripId: 'trip_1',
        userId: 'user_1',
        passengers: [{ seatNumber: 'L1' }, { seatNumber: 'L2' }],
      };
      BusTicket.findOne.mockResolvedValue(mockTicket);
      BusBooking.findById.mockResolvedValue({ _id: 'booking_1', fromStopIdx: 0, toStopIdx: 3 });
      SeatAllocation.deleteMany.mockResolvedValue({ deletedCount: 2 });
      PaymentTransaction.deleteMany.mockResolvedValue({ deletedCount: 1 });
      BusBooking.deleteOne.mockResolvedValue({ deletedCount: 1 });
      BusTicket.deleteOne.mockResolvedValue({ deletedCount: 1 });

      const req = {
        params: { pnr: 'pnr-del-01' },
        user: { sub: 'user_1', role: { name: 'user' } },
      };
      const res = makeRes();

      await busController.deleteTicket(req, res);

      expect(BusTicket.findOne).toHaveBeenCalledWith({ pnr: 'PNR-DEL-01' });
      expect(SeatAllocation.deleteMany).toHaveBeenCalledWith({ bookingId: 'booking_1' });
      expect(PaymentTransaction.deleteMany).toHaveBeenCalledWith({ bookingId: 'booking_1' });
      expect(BusBooking.deleteOne).toHaveBeenCalledWith({ _id: 'booking_1' });
      expect(BusTicket.deleteOne).toHaveBeenCalledWith({ _id: 'ticket_1' });
      expect(emitBusSeatsUpdate).toHaveBeenCalledWith('trip_1', {
        seats: ['L1', 'L2'],
        status: 'AVAILABLE',
        fromStopIdx: 0,
        toStopIdx: 3,
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Ticket 'PNR-DEL-01' deleted successfully",
          data: expect.objectContaining({
            pnr: 'PNR-DEL-01',
            releasedSeats: ['L1', 'L2'],
            allocationsRemoved: 2,
          }),
        }),
      );
    });

    it('allows admin to delete another user ticket by PNR', async () => {
      const mockTicket = {
        _id: 'ticket_2',
        pnr: 'PNR-ADM-02',
        bookingId: 'booking_2',
        tripId: 'trip_2',
        userId: 'other_user',
        passengers: [{ seatNumber: 'U1' }],
      };
      BusTicket.findOne.mockResolvedValue(mockTicket);
      BusBooking.findById.mockResolvedValue(null);
      SeatAllocation.deleteMany.mockResolvedValue({ deletedCount: 0 });
      PaymentTransaction.deleteMany.mockResolvedValue({ deletedCount: 0 });
      BusBooking.deleteOne.mockResolvedValue({ deletedCount: 0 });
      BusTicket.deleteOne.mockResolvedValue({ deletedCount: 1 });

      const req = {
        params: { pnr: 'PNR-ADM-02' },
        user: { sub: 'admin_1', role: { name: 'admin' } },
      };
      const res = makeRes();

      await busController.deleteTicket(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(emitBusSeatsUpdate).not.toHaveBeenCalled();
    });

    it('returns 403 when non-admin tries to delete another user ticket', async () => {
      BusTicket.findOne.mockResolvedValue({
        _id: 'ticket_3',
        pnr: 'PNR-FORB-03',
        userId: 'owner_user',
      });

      const req = {
        params: { pnr: 'PNR-FORB-03' },
        user: { sub: 'intruder_user', role: { name: 'user' } },
      };
      const res = makeRes();

      await busController.deleteTicket(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(BusTicket.deleteOne).not.toHaveBeenCalled();
    });

    it('returns 404 when ticket PNR does not exist', async () => {
      BusTicket.findOne.mockResolvedValue(null);

      const req = {
        params: { pnr: 'PNR-MISSING' },
        user: { sub: 'user_1', role: { name: 'user' } },
      };
      const res = makeRes();

      await busController.deleteTicket(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: null,
          message: "Ticket 'PNR-MISSING' not found",
        }),
      );
    });
  });

  describe('busController GET Operators & Buses', () => {
    const makeRes = () => {
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      return res;
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('listOperators returns operators filtered by search and isActive', async () => {
      const mockOperators = [{ _id: 'op_1', name: 'Orange Tours', code: 'ORANGE' }];
      const sortMock = jest.fn().mockResolvedValue(mockOperators);
      const findSpy = jest.spyOn(BusOperator, 'find').mockReturnValue({ sort: sortMock });

      const res = makeRes();
      await busController.listOperators({ query: { search: 'orange', isActive: 'true' } }, res);

      expect(findSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          isActive: true,
          $or: [{ name: expect.any(RegExp) }, { code: expect.any(RegExp) }],
        }),
      );
      expect(sortMock).toHaveBeenCalledWith({ createdAt: -1 });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: mockOperators,
          count: 1,
          message: 'Bus operators fetched',
        }),
      );
    });

    it('getOperatorByIdentifier resolves by code or ObjectId and returns 404 when missing', async () => {
      const opId = new mongoose.Types.ObjectId().toString();
      const findOneSpy = jest
        .spyOn(BusOperator, 'findOne')
        .mockResolvedValueOnce({ _id: opId, code: 'VRL', name: 'VRL Travels' })
        .mockResolvedValueOnce(null);

      const resFound = makeRes();
      await busController.getOperatorByIdentifier({ params: { identifier: 'vrl' } }, resFound);
      expect(findOneSpy).toHaveBeenNthCalledWith(1, { code: 'VRL' });
      expect(resFound.status).toHaveBeenCalledWith(200);

      const resMissing = makeRes();
      await busController.getOperatorByIdentifier({ params: { identifier: opId } }, resMissing);
      expect(findOneSpy).toHaveBeenNthCalledWith(2, { _id: opId });
      expect(resMissing.status).toHaveBeenCalledWith(404);
    });

    it('listBuses filters by operatorId/busType/search and rejects invalid operatorId', async () => {
      const resBadOp = makeRes();
      await busController.listBuses({ query: { operatorId: 'bad-id' } }, resBadOp);
      expect(resBadOp.status).toHaveBeenCalledWith(400);

      const opId = new mongoose.Types.ObjectId().toString();
      const mockBuses = [{ _id: 'bus_1', busName: 'Volvo 9600', registrationNo: 'KA01AB1234' }];
      const sortMock = jest.fn().mockResolvedValue(mockBuses);
      const populateMock = jest.fn().mockReturnValue({ sort: sortMock });
      const findSpy = jest.spyOn(BusVehicle, 'find').mockReturnValue({ populate: populateMock });

      const resOk = makeRes();
      await busController.listBuses(
        { query: { operatorId: opId, busType: 'ac_sleeper', search: 'volvo' } },
        resOk,
      );

      expect(findSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          operatorId: opId,
          busType: 'AC_SLEEPER',
          $or: [{ busName: expect.any(RegExp) }, { registrationNo: expect.any(RegExp) }],
        }),
      );
      expect(populateMock).toHaveBeenCalledWith('operatorId', 'name code rating');
      expect(resOk.status).toHaveBeenCalledWith(200);
      expect(resOk.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: mockBuses,
          count: 1,
          message: 'Bus vehicles fetched',
        }),
      );
    });

    it('getBusByIdentifier resolves by registrationNo or ObjectId and returns 404 when missing', async () => {
      const busId = new mongoose.Types.ObjectId().toString();
      const populateMock = jest
        .fn()
        .mockResolvedValueOnce({ _id: busId, registrationNo: 'KA01AB1234' })
        .mockResolvedValueOnce(null);
      const findOneSpy = jest
        .spyOn(BusVehicle, 'findOne')
        .mockReturnValue({ populate: populateMock });

      const resFound = makeRes();
      await busController.getBusByIdentifier({ params: { identifier: 'ka01ab1234' } }, resFound);
      expect(findOneSpy).toHaveBeenNthCalledWith(1, { registrationNo: 'KA01AB1234' });
      expect(resFound.status).toHaveBeenCalledWith(200);

      const resMissing = makeRes();
      await busController.getBusByIdentifier({ params: { identifier: busId } }, resMissing);
      expect(findOneSpy).toHaveBeenNthCalledWith(2, { _id: busId });
      expect(resMissing.status).toHaveBeenCalledWith(404);
    });

    it('deleteBus deletes by registrationNo or ObjectId and returns 404 when missing', async () => {
      const busId = new mongoose.Types.ObjectId().toString();
      const deletedBus = { _id: busId, registrationNo: 'KA01AB1234', busName: 'Volvo 9600' };
      const findOneAndDeleteSpy = jest
        .spyOn(BusVehicle, 'findOneAndDelete')
        .mockResolvedValueOnce(deletedBus)
        .mockResolvedValueOnce(null);

      const resDeleted = makeRes();
      await busController.deleteBus({ params: { identifier: 'ka01ab1234' } }, resDeleted);
      expect(findOneAndDeleteSpy).toHaveBeenNthCalledWith(1, { registrationNo: 'KA01AB1234' });
      expect(resDeleted.status).toHaveBeenCalledWith(200);
      expect(resDeleted.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: deletedBus,
          message: 'Bus vehicle deleted',
        }),
      );

      const resMissing = makeRes();
      await busController.deleteBus({ params: { identifier: busId } }, resMissing);
      expect(findOneAndDeleteSpy).toHaveBeenNthCalledWith(2, { _id: busId });
      expect(resMissing.status).toHaveBeenCalledWith(404);
    });
  });

  describe('Bus Security Controls (Seat Hold Cap & Payment Verification)', () => {
    const makeRes = () => {
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      return res;
    };

    afterEach(() => {
      delete process.env.NODE_ENV;
    });

    it('rejects lockSeats with 429 when user already holds 2 active holds', async () => {
      SeatHold.countDocuments.mockResolvedValueOnce(2);

      await expect(
        busLockService.lockSeats({
          tripId: 'trip_hoard_1',
          userId: 'hoarder_1',
          seats: ['L1'],
          fromStopIdx: 0,
          toStopIdx: 2,
        }),
      ).rejects.toMatchObject({ statusCode: 429 });
    });

    it('blocks skipSignatureInMock in production on verifyPayment', async () => {
      process.env.NODE_ENV = 'production';
      PaymentTransaction.findOne.mockResolvedValueOnce({
        bookingId: 'b_prod_1',
        gateway: 'MOCK_SANDBOX',
        gatewayOrderId: 'order_prod_1',
        status: 'CREATED',
      });

      const req = {
        body: { orderId: 'order_prod_1', paymentId: 'fake_pay', skipSignatureInMock: true },
        user: { sub: 'user_1', role: { name: 'user' } },
      };
      const res = makeRes();

      await busController.verifyPayment(req, res);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: null,
          message: 'Invalid payment webhook signature',
        }),
      );
    });

    it('rejects verifyPayment with 403 when user does not own the booking', async () => {
      PaymentTransaction.findOne.mockResolvedValueOnce({
        bookingId: 'b_other_1',
        gateway: 'MOCK_SANDBOX',
        gatewayOrderId: 'order_other_1',
        status: 'CREATED',
      });
      BusBooking.findById.mockResolvedValueOnce({
        _id: 'b_other_1',
        pnr: 'PNROTHER',
        userId: 'owner_user',
      });

      const req = {
        body: { orderId: 'order_other_1', paymentId: 'pay_1', skipSignatureInMock: true },
        user: { sub: 'intruder_user', role: { name: 'user' } },
      };
      const res = makeRes();

      await busController.verifyPayment(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: null,
          message: 'You are not authorized to verify payment for this booking',
        }),
      );
    });
  });

  describe('BusTicket & PaymentTransaction Payment Method Tracking (UPI / Card)', () => {
    it('stores sanitized UPI and CREDIT_CARD details on issued BusTicket and renders in print HTML', async () => {
      BusTicket.create.mockImplementation(async (docs) => docs);

      const booking = {
        _id: 'b_pay_1',
        pnr: 'BUSPAY01',
        userId: 'u_1',
        fromCity: 'Bengaluru',
        toCity: 'Pune',
        boardingPoint: { name: 'Silk Board' },
        droppingPoint: { name: 'Swargate' },
        passengers: [{ name: 'Subham', age: 27, gender: 'MALE', seatNumber: 'L1', seatFare: 1500 }],
        fareBreakdown: { totalAmount: 1600, currency: 'INR' },
      };
      const trip = {
        _id: 't_pay_1',
        tripCode: 'BLR-PUN-1',
        travelDate: '2026-12-30',
        departureTime: new Date('2026-12-30T20:00:00+05:30'),
        arrivalTime: new Date('2026-12-31T08:00:00+05:30'),
        operatorId: { name: 'Orange Tours' },
        busId: { busName: 'Volvo 9600', busType: 'AC_SLEEPER', registrationNo: 'KA01AB1234' },
      };

      const sanitizedCard = busBookingService._sanitizePaymentDetails({
        cardLast4: '4111111111114242',
        cardNetwork: 'visa',
      });
      expect(sanitizedCard).toEqual({ cardLast4: '4242', cardNetwork: 'VISA' });

      const paymentTx = {
        _id: 'tx_1',
        gateway: 'RAZORPAY',
        gatewayOrderId: 'order_1',
        gatewayPaymentId: 'pay_1',
        paymentMethod: 'CREDIT_CARD',
        paymentDetails: sanitizedCard,
        amount: 1600,
        currency: 'INR',
        status: 'CAPTURED',
        paidAt: new Date('2026-12-30T14:30:00Z'),
      };

      const ticket = await busTicketService.issueTicket({ booking, trip, paymentTx });
      expect(ticket.payment).toEqual(
        expect.objectContaining({
          method: 'CREDIT_CARD',
          cardLast4: '4242',
          cardNetwork: 'VISA',
          gateway: 'RAZORPAY',
          status: 'CAPTURED',
          amount: 1600,
        }),
      );

      const html = busTicketService.renderPrintableTicketHtml(ticket);
      expect(html).toContain('Paid via CREDIT CARD • VISA **** 4242');
    });

    it('captures UPI details cleanly on issued ticket', async () => {
      BusTicket.create.mockImplementation(async (docs) => docs);

      const booking = {
        _id: 'b_pay_2',
        pnr: 'BUSPAY02',
        userId: 'u_2',
        fromCity: 'Hyderabad',
        toCity: 'Bengaluru',
        boardingPoint: { name: 'Secunderabad' },
        droppingPoint: { name: 'Majestic' },
        passengers: [{ name: 'Aditi', age: 25, gender: 'FEMALE', seatNumber: 'U1', seatFare: 1200 }],
        fareBreakdown: { totalAmount: 1260, currency: 'INR' },
      };
      const trip = {
        _id: 't_pay_2',
        tripCode: 'HYD-BLR-2',
        travelDate: '2026-12-31',
        departureTime: new Date('2026-12-31T21:00:00+05:30'),
        arrivalTime: new Date('2027-01-01T07:00:00+05:30'),
        operatorId: { name: 'VRL Travels' },
        busId: { busName: 'VRL Sleeper', busType: 'AC_SLEEPER', registrationNo: 'KA02CD9999' },
      };
      const paymentTx = {
        _id: 'tx_2',
        gateway: 'RAZORPAY',
        gatewayOrderId: 'order_2',
        gatewayPaymentId: 'pay_2',
        paymentMethod: 'UPI',
        paymentDetails: busBookingService._sanitizePaymentDetails({
          upiId: 'aditi@okicici',
          upiApp: 'gpay',
          transactionRef: 'UTR99887766',
        }),
        amount: 1260,
        currency: 'INR',
        status: 'CAPTURED',
        paidAt: new Date('2026-12-30T15:00:00Z'),
      };

      const ticket = await busTicketService.issueTicket({ booking, trip, paymentTx });
      expect(ticket.payment).toEqual(
        expect.objectContaining({
          method: 'UPI',
          upiId: 'aditi@okicici',
          upiApp: 'GPAY',
          transactionRef: 'UTR99887766',
        }),
      );
    });

    it('extractPaymentInput supports flat and nested payment fields and verifyPayment updates booking & ticket', async () => {
      expect(
        extractPaymentInput({
          method: 'credit_card',
          cardLast4: '4242',
          cardNetwork: 'Mastercard',
        }),
      ).toEqual({
        paymentMethod: 'credit_card',
        paymentDetails: expect.objectContaining({
          cardLast4: '4242',
          cardNetwork: 'Mastercard',
        }),
      });

      const orderId = 'order_flex_1';
      const paymentId = 'pay_flex_1';
      const sig = busBookingService.computeWebhookSignature(orderId, paymentId);

      const mockTx = {
        _id: 'tx_flex_1',
        bookingId: 'b_flex_1',
        gateway: 'RAZORPAY',
        gatewayOrderId: orderId,
        amount: 1500,
        currency: 'INR',
        status: 'CREATED',
        save: jest.fn().mockResolvedValue(true),
      };
      const mockBooking = {
        _id: 'b_flex_1',
        pnr: 'BUSFLEX1',
        tripId: 't_flex_1',
        userId: 'u_flex_1',
        holdId: 'HOLD-1',
        fromCity: 'Bengaluru',
        toCity: 'Pune',
        fromStopIdx: 0,
        toStopIdx: 2,
        boardingPoint: { name: 'Silk Board' },
        droppingPoint: { name: 'Swargate' },
        passengers: [{ name: 'Subham', age: 27, gender: 'MALE', seatNumber: 'L1', seatFare: 1500 }],
        fareBreakdown: { totalAmount: 1500, currency: 'INR' },
        status: 'PAYMENT_PENDING',
        save: jest.fn().mockResolvedValue(true),
      };
      const mockTrip = {
        _id: 't_flex_1',
        tripCode: 'BLR-PUN-1',
        travelDate: '2026-12-30',
        departureTime: new Date('2026-12-30T20:00:00+05:30'),
        arrivalTime: new Date('2026-12-31T08:00:00+05:30'),
        operatorId: { name: 'Orange Tours' },
        busId: { busName: 'Volvo', busType: 'AC_SLEEPER', registrationNo: 'KA01AB1234' },
      };

      PaymentTransaction.findOne.mockResolvedValueOnce(mockTx);
      BusBooking.findById.mockResolvedValueOnce(mockBooking);
      BusTrip.findById.mockReturnValueOnce({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue(mockTrip),
          }),
        }),
      });
      SeatAllocation.insertMany.mockResolvedValueOnce([]);
      SeatHold.findOneAndUpdate.mockResolvedValueOnce({});
      SeatHold.findOne.mockResolvedValueOnce(null);
      BusTicket.create.mockImplementation(async (docs) => docs);
      const startSessionSpy = jest.spyOn(mongoose, 'startSession').mockResolvedValueOnce({
        withTransaction: jest.fn(async (fn) => fn()),
        endSession: jest.fn().mockResolvedValue(undefined),
      });

      const req = {
        body: {
          orderId,
          paymentId,
          signature: sig,
          method: 'UPI',
          upiId: 'subham@okaxis',
          upiApp: 'PHONEPE',
        },
        user: { sub: 'u_flex_1', role: { name: 'user' } },
      };
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);

      try {
        await busController.verifyPayment(req, res);
      } finally {
        startSessionSpy.mockRestore();
      }

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockBooking.payment).toEqual(
        expect.objectContaining({
          method: 'UPI',
          upiId: 'subham@okaxis',
          upiApp: 'PHONEPE',
          status: 'CAPTURED',
        }),
      );
    });
  });

  describe('Bus Ticket Email Delivery (Brevo API)', () => {
    const makeRes = () => {
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      return res;
    };

    afterEach(() => {
      jest.restoreAllMocks();
      delete process.env.BREVO_API_KEY;
      delete process.env.BREVO_SENDER_EMAIL;
    });

    it('returns { sent: false } gracefully when BREVO_API_KEY or recipient is missing', async () => {
      delete process.env.BREVO_API_KEY;
      const res = await busEmailService.sendBusTicketEmail({
        to: 'user@example.com',
        ticket: { pnr: 'BUS1', fromCity: 'BLR', toCity: 'HYD' },
      });
      expect(res.sent).toBe(false);
      expect(res.error).toContain('Email service not configured');
    });

    it('sends via Brevo HTTP API v3 when BREVO_API_KEY and BREVO_SENDER_EMAIL are configured', async () => {
      process.env.BREVO_API_KEY = 'xkeysib-test-123';
      process.env.BREVO_SENDER_EMAIL = 'myverified@gmail.com';
      const postSpy = jest.spyOn(axios, 'post').mockResolvedValueOnce({
        data: { messageId: '<brevo-msg-1@smtp-relay.mailin.fr>' },
      });

      const res = await busEmailService.sendBusTicketEmail({
        to: 'friend@gmail.com',
        ticket: {
          pnr: 'BUSBREV1',
          travelDate: '2027-01-11',
          departureTime: new Date('2027-01-11T20:30:00+05:30'),
          arrivalTime: new Date('2027-01-12T07:15:00+05:30'),
          fromCity: 'BLR',
          toCity: 'HYD',
          operatorName: 'VRL',
          busName: 'Volvo',
          registrationNo: 'KA01AB1234',
          totalAmount: 1400,
          passengers: [{ seatNumber: 'L2' }],
        },
        payment: { method: 'UPI', upiApp: 'PHONEPE' },
      });

      expect(postSpy).toHaveBeenCalledWith(
        'https://api.brevo.com/v3/smtp/email',
        expect.objectContaining({
          sender: { name: 'Deck Bus Connect', email: 'myverified@gmail.com' },
          to: [{ email: 'friend@gmail.com' }],
          subject: 'Booking Confirmed • PNR BUSBREV1 (BLR → HYD)',
          htmlContent: expect.stringContaining('11 Jan 2027'),
        }),
        expect.objectContaining({
          headers: expect.objectContaining({ 'api-key': 'xkeysib-test-123' }),
        }),
      );
      const sentHtml = postSpy.mock.calls[0][1].htmlContent;
      expect(sentHtml).toContain('Arrival:');
      expect(sentHtml).toContain('12 Jan 2027');
      expect(sentHtml).toContain('welcoming you on your next trip with Deck Bus Connect');
      expect(res).toEqual({
        sent: true,
        to: 'friend@gmail.com',
        provider: 'brevo',
        messageId: '<brevo-msg-1@smtp-relay.mailin.fr>',
      });
    });

    it('includes emailNotification: { sent: true, to } in POST /api/v1/bus/payments/verify response', async () => {
      const orderId = 'order_mail_1';
      const paymentId = 'pay_test_123';
      const sig = busBookingService.computeWebhookSignature(orderId, paymentId);

      PaymentTransaction.findOne.mockResolvedValueOnce({
        _id: 'tx_mail_1',
        bookingId: 'b_mail_1',
        gateway: 'MOCK_SANDBOX',
        gatewayOrderId: orderId,
        amount: 1500,
        currency: 'INR',
        status: 'CREATED',
        save: jest.fn().mockResolvedValue(true),
      });
      BusBooking.findById.mockResolvedValueOnce({
        _id: 'b_mail_1',
        pnr: 'BUSMAIL1',
        tripId: 't_mail_1',
        userId: 'u_mail_1',
        holdId: 'HOLD-M1',
        contactEmail: 'subham@example.com',
        fromCity: 'Bengaluru',
        toCity: 'Pune',
        fromStopIdx: 0,
        toStopIdx: 2,
        boardingPoint: { name: 'Silk Board' },
        droppingPoint: { name: 'Swargate' },
        passengers: [{ name: 'Subham', age: 27, gender: 'MALE', seatNumber: 'L1', seatFare: 1500 }],
        fareBreakdown: { totalAmount: 1500, currency: 'INR' },
        status: 'PAYMENT_PENDING',
        save: jest.fn().mockResolvedValue(true),
      });
      BusTrip.findById.mockReturnValueOnce({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue({
              _id: 't_mail_1',
              tripCode: 'BLR-PUN-1',
              travelDate: '2026-12-30',
              departureTime: new Date('2026-12-30T20:00:00+05:30'),
              arrivalTime: new Date('2026-12-31T08:00:00+05:30'),
              operatorId: { name: 'Orange Tours' },
              busId: { busName: 'Volvo', busType: 'AC_SLEEPER', registrationNo: 'KA01AB1234' },
            }),
          }),
        }),
      });
      SeatAllocation.insertMany.mockResolvedValueOnce([]);
      SeatHold.findOneAndUpdate.mockResolvedValueOnce({});
      SeatHold.findOne.mockResolvedValueOnce(null);
      BusTicket.create.mockImplementation(async (docs) => docs);

      const startSessionSpy = jest.spyOn(mongoose, 'startSession').mockResolvedValueOnce({
        withTransaction: jest.fn(async (fn) => fn()),
        endSession: jest.fn().mockResolvedValue(undefined),
      });
      const emailSpy = jest.spyOn(busEmailService, 'sendBusTicketEmail').mockResolvedValueOnce({
        sent: true,
        to: 'subham@example.com',
        provider: 'brevo',
        messageId: 'brevo_verify_1',
      });

      const res = makeRes();
      try {
        await busController.verifyPayment(
          {
            body: { orderId, paymentId, signature: sig, paymentMethod: 'UPI' },
            user: { sub: 'u_mail_1', role: { name: 'user' } },
          },
          res,
        );
      } finally {
        startSessionSpy.mockRestore();
      }

      expect(emailSpy).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'subham@example.com' }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          emailNotification: {
            sent: true,
            to: 'subham@example.com',
            provider: 'brevo',
            messageId: 'brevo_verify_1',
          },
          data: expect.objectContaining({
            emailNotification: {
              sent: true,
              to: 'subham@example.com',
              provider: 'brevo',
              messageId: 'brevo_verify_1',
            },
          }),
        }),
      );
    });

    it('POST /api/v1/bus/tickets/:pnr/email sends email to booking.contactEmail or body.to', async () => {
      BusTicket.findOne.mockResolvedValueOnce({
        _id: 'tk_1',
        pnr: 'BUSEML99',
        bookingId: 'bk_99',
        userId: 'u_99',
        fromCity: 'BLR',
        toCity: 'NAG',
        totalAmount: 1800,
        payment: { method: 'CREDIT_CARD', cardLast4: '4242' },
      });
      BusBooking.findById.mockResolvedValueOnce({
        _id: 'bk_99',
        contactEmail: 'fallback@example.com',
      });
      const emailSpy = jest.spyOn(busEmailService, 'sendBusTicketEmail').mockResolvedValueOnce({
        sent: true,
        to: 'custom@example.com',
        provider: 'brevo',
        messageId: 'brevo_99',
      });

      const res = makeRes();
      await busController.emailTicket(
        {
          params: { pnr: 'BUSEML99' },
          body: { to: 'custom@example.com' },
          user: { sub: 'u_99', role: { name: 'user' } },
        },
        res,
      );

      expect(emailSpy).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'custom@example.com' }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            sent: true,
            to: 'custom@example.com',
            provider: 'brevo',
            messageId: 'brevo_99',
          },
        }),
      );
    });

    it('sends cancellation & refund summary email via Brevo HTTP API v3', async () => {
      process.env.BREVO_API_KEY = 'xkeysib-test-cancel';
      process.env.BREVO_SENDER_EMAIL = 'myverified@gmail.com';
      const postSpy = jest.spyOn(axios, 'post').mockResolvedValueOnce({
        data: { messageId: '<brevo-cancel-1@smtp-relay.mailin.fr>' },
      });

      const res = await busEmailService.sendCancellationEmail({
        to: 'passenger@gmail.com',
        cancellation: {
          pnr: 'BUSCAN01',
          status: 'REFUNDED',
          fromCity: 'Bengaluru',
          toCity: 'Hyderabad',
          travelDate: '2027-01-15',
          releasedSeats: ['L1', 'L2'],
          originalFare: 2000,
          deductionPercent: 10,
          deductionAmount: 200,
          refundAmount: 1800,
          reason: 'Change of plan',
        },
      });

      expect(res).toEqual({
        sent: true,
        to: 'passenger@gmail.com',
        provider: 'brevo',
        messageId: '<brevo-cancel-1@smtp-relay.mailin.fr>',
      });
      expect(postSpy).toHaveBeenCalledWith(
        'https://api.brevo.com/v3/smtp/email',
        expect.objectContaining({
          to: [{ email: 'passenger@gmail.com' }],
          subject: 'Booking Cancelled • PNR BUSCAN01 (Refund: ₹1800)',
          htmlContent: expect.stringContaining('BUSCAN01'),
        }),
        expect.any(Object),
      );
      const sentHtml = postSpy.mock.calls[0][1].htmlContent;
      expect(sentHtml).toContain('1800');
      expect(sentHtml).toContain('10%');
      expect(sentHtml).toContain('L1, L2');
    });

    it('triggers cancellation refund email in POST /api/v1/bus/bookings/:pnr/cancel', async () => {
      const futureDeparture = new Date(Date.now() + 48 * 60 * 60 * 1000);
      const mockBooking = {
        _id: 'bk_can_1',
        pnr: 'BUSCAN02',
        tripId: 'trip_can_1',
        userId: 'u_can_1',
        contactEmail: 'registered@example.com',
        fromCity: 'Bengaluru',
        toCity: 'Nagpur',
        fromStopIdx: 0,
        toStopIdx: 15,
        status: 'CONFIRMED',
        fareBreakdown: { baseFareTotal: 1000, totalAmount: 1050 },
        passengers: [{ seatNumber: 'U4' }],
        payment: { method: 'UPI', status: 'CAPTURED' },
        save: jest.fn().mockResolvedValue(true),
      };
      BusBooking.findOne.mockResolvedValueOnce(mockBooking);
      BusTrip.findById.mockReturnValueOnce({
        populate: jest.fn().mockResolvedValue({
          _id: 'trip_can_1',
          travelDate: '2027-02-01',
          departureTime: futureDeparture,
          operatorId: {
            cancellationPolicy: [{ minHoursBeforeDeparture: 24, deductionPercent: 10 }],
          },
        }),
      });
      SeatAllocation.deleteMany.mockResolvedValueOnce({ deletedCount: 1 });
      BusTicket.findOneAndUpdate.mockResolvedValueOnce({});
      PaymentTransaction.findOneAndUpdate.mockResolvedValueOnce({});
      const cancelEmailSpy = jest
        .spyOn(busEmailService, 'sendCancellationEmail')
        .mockResolvedValueOnce({
          sent: true,
          to: 'registered@example.com',
          provider: 'brevo',
          messageId: 'brevo_cancel_mail_1',
        });

      const res = makeRes();
      await busController.cancelBooking(
        {
          params: { pnr: 'BUSCAN02' },
          body: { reason: 'Trip rescheduled' },
          user: { sub: 'u_can_1', role: { name: 'user' } },
        },
        res,
      );

      expect(cancelEmailSpy).toHaveBeenCalledWith({
        to: 'registered@example.com',
        cancellation: expect.objectContaining({
          pnr: 'BUSCAN02',
          status: 'REFUNDED',
          refundAmount: 900,
          deductionPercent: 10,
          deductionAmount: 100,
        }),
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          emailNotification: {
            sent: true,
            to: 'registered@example.com',
            provider: 'brevo',
            messageId: 'brevo_cancel_mail_1',
          },
          data: expect.objectContaining({
            pnr: 'BUSCAN02',
            refundAmount: 900,
            emailNotification: expect.objectContaining({
              sent: true,
              to: 'registered@example.com',
            }),
          }),
        }),
      );
    });

    it('falls back to registered User.email on cancel when contactEmail is absent', async () => {
      const User = require('../../src/models/User');
      const futureDeparture = new Date(Date.now() + 48 * 60 * 60 * 1000);
      BusBooking.findOne.mockResolvedValueOnce({
        _id: 'bk_can_2',
        pnr: 'BUSCAN03',
        tripId: 'trip_can_2',
        userId: '6a8ea18fd72e0af421264e32',
        contactEmail: '',
        fromCity: 'Delhi',
        toCity: 'Manali',
        fromStopIdx: 0,
        toStopIdx: 5,
        status: 'CONFIRMED',
        fareBreakdown: { baseFareTotal: 1500, totalAmount: 1500 },
        passengers: [{ seatNumber: 'L3' }],
        save: jest.fn().mockResolvedValue(true),
      });
      BusTrip.findById.mockReturnValueOnce({
        populate: jest.fn().mockResolvedValue({
          _id: 'trip_can_2',
          departureTime: futureDeparture,
          operatorId: {
            cancellationPolicy: [{ minHoursBeforeDeparture: 24, deductionPercent: 20 }],
          },
        }),
      });
      SeatAllocation.deleteMany.mockResolvedValueOnce({ deletedCount: 1 });
      BusTicket.findOneAndUpdate.mockResolvedValueOnce({});
      PaymentTransaction.findOneAndUpdate.mockResolvedValueOnce({});
      const userSpy = jest.spyOn(User, 'findOne').mockResolvedValueOnce({
        id: 'T900',
        email: 'userprofile@example.com',
      });
      const cancelEmailSpy = jest
        .spyOn(busEmailService, 'sendCancellationEmail')
        .mockResolvedValueOnce({
          sent: true,
          to: 'userprofile@example.com',
          provider: 'brevo',
          messageId: 'brevo_cancel_mail_2',
        });

      const res = makeRes();
      await busController.cancelBooking(
        {
          params: { pnr: 'BUSCAN03' },
          body: {},
          user: { sub: '6a8ea18fd72e0af421264e32', id: 'T900', role: { name: 'user' } },
        },
        res,
      );

      expect(userSpy).toHaveBeenCalled();
      expect(cancelEmailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'userprofile@example.com',
          cancellation: expect.objectContaining({
            pnr: 'BUSCAN03',
            refundAmount: 1200,
          }),
        }),
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('Bus Page Carousel Discovery & Admin CRUD', () => {
    const makeRes = () => {
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      return res;
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('validates FAMOUS_TOURIST_PLACES and POPULAR_CORRIDOR_ROUTES schemas with optional cityQuery/fromCity/toCity', async () => {
      const touristDoc = new BusCarousel({
        id: 'ladakh',
        title: 'Pangong Lake & Leh',
        region: 'Ladakh • Himalayas',
        cityQuery: 'Leh',
        routeHint: 'Delhi / Chandigarh → Manali → Leh',
        tag: 'High-Altitude Marvel',
        image: 'https://images.unsplash.com/photo-1581793745862-99fde7fa73d2?auto=format&fit=crop&w=1200&q=80',
        gradient: 'linear-gradient(135deg, #0284c7 0%, #1e3a8a 100%)',
        description: 'Turquoise alpine waters framed by Ladakh mountain passes.',
      });
      await expect(touristDoc.validate()).resolves.toBeUndefined();
      expect(touristDoc.type).toBe('FAMOUS_TOURIST_PLACES');

      const corridorDoc = new BusCarousel({
        id: 'delhi-manali',
        title: 'Delhi to Manali Volvo',
        region: 'Himachal Corridor',
        fromCity: 'Delhi',
        toCity: 'Manali',
        routeHint: 'Delhi → Chandigarh → Kullu → Manali',
        tag: 'Overnight Mountain Express',
        image: 'https://images.unsplash.com/photo-1581793745862-99fde7fa73d2?auto=format&fit=crop&w=1200&q=80',
        gradient: 'linear-gradient(135deg, #059669 0%, #0f172a 100%)',
        description: 'Scenic overnight sleeper and semi-sleeper coaches to Manali.',
      });
      await expect(corridorDoc.validate()).resolves.toBeUndefined();
      expect(corridorDoc.type).toBe('POPULAR_CORRIDOR_ROUTES');
    });

    it('listCarousels filters by type, supports grouped=true, and rejects invalid type with 400', async () => {
      const badRes = makeRes();
      await busController.listCarousels({ query: { type: 'UNKNOWN' } }, badRes);
      expect(badRes.status).toHaveBeenCalledWith(400);

      const mockItems = [
        { id: 'ladakh', type: 'FAMOUS_TOURIST_PLACES', cityQuery: 'Leh' },
        { id: 'delhi-manali', type: 'POPULAR_CORRIDOR_ROUTES', fromCity: 'Delhi', toCity: 'Manali' },
      ];
      const sortMock = jest.fn().mockResolvedValue(mockItems);
      const findSpy = jest.spyOn(BusCarousel, 'find').mockReturnValue({ sort: sortMock });

      const groupedRes = makeRes();
      await busController.listCarousels({ query: { grouped: 'true' } }, groupedRes);

      expect(findSpy).toHaveBeenCalledWith({ isActive: true });
      expect(groupedRes.status).toHaveBeenCalledWith(200);
      expect(groupedRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          count: 2,
          data: {
            famousTouristPlaces: [mockItems[0]],
            popularCorridorRoutes: [mockItems[1]],
          },
        }),
      );
    });

    it('createCarousel, getCarouselByIdentifier, updateCarousel, and deleteCarousel manage carousel items', async () => {
      const ladakhPayload = {
        id: 'ladakh',
        title: 'Pangong Lake & Leh',
        region: 'Ladakh • Himalayas',
        cityQuery: 'Leh',
        routeHint: 'Delhi / Chandigarh → Manali → Leh',
        tag: 'High-Altitude Marvel',
        image: 'https://images.unsplash.com/photo-1581793745862-99fde7fa73d2?auto=format&fit=crop&w=1200&q=80',
        gradient: 'linear-gradient(135deg, #0284c7 0%, #1e3a8a 100%)',
        description: 'Turquoise alpine waters framed by Ladakh mountain passes.',
      };

      const createSpy = jest.spyOn(BusCarousel, 'create').mockResolvedValueOnce({
        ...ladakhPayload,
        type: 'FAMOUS_TOURIST_PLACES',
      });
      const createRes = makeRes();
      await busController.createCarousel({ body: ladakhPayload, query: {} }, createRes);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'ladakh', type: 'FAMOUS_TOURIST_PLACES', cityQuery: 'Leh' }),
      );
      expect(createRes.status).toHaveBeenCalledWith(201);

      const findOneSpy = jest.spyOn(BusCarousel, 'findOne').mockResolvedValueOnce(null);
      const getMissingRes = makeRes();
      await busController.getCarouselByIdentifier({ params: { identifier: 'missing' } }, getMissingRes);
      expect(findOneSpy).toHaveBeenCalledWith({ id: 'missing' });
      expect(getMissingRes.status).toHaveBeenCalledWith(404);

      const updateSpy = jest
        .spyOn(BusCarousel, 'findOneAndUpdate')
        .mockResolvedValueOnce({ ...ladakhPayload, tag: 'Himalayan Gem' });
      const updateRes = makeRes();
      await busController.updateCarousel(
        { params: { identifier: 'ladakh' }, body: { tag: 'Himalayan Gem' } },
        updateRes,
      );
      expect(updateSpy).toHaveBeenCalledWith(
        { id: 'ladakh' },
        { tag: 'Himalayan Gem' },
        { new: true, runValidators: true },
      );
      expect(updateRes.status).toHaveBeenCalledWith(200);

      const deleteSpy = jest
        .spyOn(BusCarousel, 'findOneAndDelete')
        .mockResolvedValueOnce({ id: 'ladakh' });
      const deleteRes = makeRes();
      await busController.deleteCarousel({ params: { identifier: 'ladakh' } }, deleteRes);
      expect(deleteSpy).toHaveBeenCalledWith({ id: 'ladakh' });
      expect(deleteRes.status).toHaveBeenCalledWith(200);
    });

    it('protects GET /api/v1/bus/carousels and /api/v1/bus/carousels/:identifier with user/admin JWT auth', () => {
      const routes = busController.router.stack.filter((l) => l.route);
      const listRoute = routes.find(
        (r) => r.route.path === '/api/v1/bus/carousels' && r.route.methods.get,
      );
      const detailRoute = routes.find(
        (r) => r.route.path === '/api/v1/bus/carousels/:identifier' && r.route.methods.get,
      );

      expect(listRoute).toBeDefined();
      expect(detailRoute).toBeDefined();
      // verifyToken + requireRole + requirePermission + busSearchRateLimiter + handler
      expect(listRoute.route.stack.length).toBeGreaterThanOrEqual(5);
      expect(detailRoute.route.stack.length).toBeGreaterThanOrEqual(5);
    });
  });

  describe('Per-Seat Base Fare (BusVehicle seatLayout[].baseFare & BusTrip.seatFares)', () => {
    it('validates baseFare on BusVehicle.seatLayout items and uses it in getLiveSeatMap & lockSeats', async () => {
      const opId = new mongoose.Types.ObjectId();
      const busDoc = new BusVehicle({
        operatorId: opId,
        registrationNo: 'KA01FA1234',
        busName: 'Per-Seat Fare Coach',
        busType: 'AC_SLEEPER',
        totalSeats: 2,
        decks: ['LOWER', 'UPPER'],
        seatLayout: [
          {
            seatNumber: 'L1',
            deck: 'LOWER',
            row: 1,
            col: 1,
            type: 'SLEEPER',
            position: 'WINDOW',
            baseFare: 1450,
          },
          {
            seatNumber: 'U1',
            deck: 'UPPER',
            row: 1,
            col: 1,
            type: 'SLEEPER',
            position: 'WINDOW',
            basePriceMultiplier: 1.0,
          },
        ],
      });
      await expect(busDoc.validate()).resolves.toBeUndefined();
      expect(busDoc.seatLayout[0].baseFare).toBe(1450);

      const busSearchService = require('../../src/services/busSearch.service');
      const mockTrip = {
        _id: 'trip_seat_fare_1',
        tripCode: 'BLR-HYD-SF1',
        travelDate: '2027-01-15',
        departureTime: new Date('2027-01-15T20:00:00+05:30'),
        baseFare: 1000,
        taxPercent: 5,
        convenienceFee: 25,
        status: 'SCHEDULED',
        seatFares: [{ seatNumber: 'U1', baseFare: 1300 }],
        operatorId: { name: 'Orange Tours' },
        busId: {
          busName: 'Per-Seat Fare Coach',
          busType: 'AC_SLEEPER',
          decks: ['LOWER', 'UPPER'],
          seatLayout: busDoc.seatLayout,
        },
        routeId: {
          routeCode: 'BLR-HYD-NH44',
          totalDistanceKm: 575,
          stops: [
            { stopIdx: 0, city: 'Bengaluru', fareFromOrigin: 0 },
            { stopIdx: 1, city: 'Hyderabad', fareFromOrigin: 1000 },
          ],
        },
      };

      BusTrip.findById.mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue(mockTrip),
          }),
        }),
      });
      SeatAllocation.find.mockResolvedValue([]);
      SeatHold.find.mockResolvedValue([]);
      SeatHold.countDocuments.mockResolvedValue(0);
      SeatHold.create.mockImplementation(async (doc) => doc);

      const seatMap = await busSearchService.getLiveSeatMap('trip_seat_fare_1', 0, 1);
      expect(seatMap.seats[0]).toEqual(
        expect.objectContaining({ seatNumber: 'L1', baseFare: 1450, fare: 1450 }),
      );
      expect(seatMap.seats[1]).toEqual(
        expect.objectContaining({ seatNumber: 'U1', baseFare: 1300, fare: 1300 }),
      );

      const lockRes = await busLockService.lockSeats({
        tripId: 'trip_seat_fare_1',
        userId: 'u_sf_1',
        seats: ['L1', 'U1'],
        fromStopIdx: 0,
        toStopIdx: 1,
      });
      expect(lockRes.seatFares).toEqual([
        { seatNumber: 'L1', baseFare: 1450, fare: 1450 },
        { seatNumber: 'U1', baseFare: 1300, fare: 1300 },
      ]);
      expect(lockRes.fareBreakdown.baseFareTotal).toBe(2750);
    });

    it('deleteOperator deletes by code or ObjectId and returns 404 when missing', async () => {
      const opId = new mongoose.Types.ObjectId().toString();
      const deletedOp = { _id: opId, code: 'VRL', name: 'VRL Travels' };
      const deleteSpy = jest
        .spyOn(BusOperator, 'findOneAndDelete')
        .mockResolvedValueOnce(deletedOp)
        .mockResolvedValueOnce(null);

      const makeRes = () => {
        const res = {};
        res.status = jest.fn().mockReturnValue(res);
        res.json = jest.fn().mockReturnValue(res);
        return res;
      };

      const resOk = makeRes();
      await busController.deleteOperator({ params: { identifier: 'vrl' } }, resOk);
      expect(deleteSpy).toHaveBeenNthCalledWith(1, { code: 'VRL' });
      expect(resOk.status).toHaveBeenCalledWith(200);
      expect(resOk.json).toHaveBeenCalledWith(
        expect.objectContaining({
          data: deletedOp,
          message: 'Bus operator deleted',
        }),
      );

      const resMissing = makeRes();
      await busController.deleteOperator({ params: { identifier: opId } }, resMissing);
      expect(deleteSpy).toHaveBeenNthCalledWith(2, { _id: opId });
      expect(resMissing.status).toHaveBeenCalledWith(404);
      deleteSpy.mockRestore();
    });

    it('restricts the 3 critical bus delete endpoints to master JWT only (rejecting admin & user JWTs)', () => {
      const jwt = require('jsonwebtoken');
      const { getJwtSecretsForScope } = require('../../src/config/environment');
      const { buildRoleClaim, ROLES } = require('../../src/utils/rbac');

      const adminToken = jwt.sign(
        { sub: 'a_1', role: buildRoleClaim(ROLES.ADMIN), tokenScope: 'admin' },
        getJwtSecretsForScope('admin').accessSecret,
        { expiresIn: 300, audience: 'admin' },
      );
      const masterToken = jwt.sign(
        { sub: 'm_1', role: buildRoleClaim(ROLES.MASTER), tokenScope: 'master' },
        getJwtSecretsForScope('master').accessSecret,
        { expiresIn: 300, audience: 'master' },
      );

      const routes = busController.router.stack.filter((l) => l.route);
      const criticalDeletePaths = [
        '/api/v1/bus/admin/operators/:identifier',
        '/api/v1/bus/admin/buses/:identifier',
        '/api/v1/bus/admin/routes/:identifier',
      ];

      criticalDeletePaths.forEach((path) => {
        const layer = routes.find((r) => r.route.path === path && r.route.methods.delete);
        expect(layer).toBeDefined();
        const verifier = layer.route.stack[0].handle;

        const adminRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const adminNext = jest.fn();
        verifier({ headers: { authorization: `Bearer ${adminToken}` } }, adminRes, adminNext);
        expect(adminNext).not.toHaveBeenCalled();
        expect(adminRes.status).toHaveBeenCalledWith(401);

        const masterRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const masterNext = jest.fn();
        verifier({ headers: { authorization: `Bearer ${masterToken}` } }, masterRes, masterNext);
        expect(masterNext).toHaveBeenCalledTimes(1);
      });
    });
  });
});
