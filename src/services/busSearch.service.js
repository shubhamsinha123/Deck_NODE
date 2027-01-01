/* eslint-disable class-methods-use-this */
const BusRoute = require('../models/BusRoute');
const BusTrip = require('../models/BusTrip');
const SeatHold = require('../models/SeatHold');
const SeatAllocation = require('../models/SeatAllocation');
const AppError = require('../exceptions/AppError');
const {
  getLegIndices,
  segmentsOverlap,
  computeSegmentBaseFare,
  resolveSeatBaseFare,
  computeSeatSegmentFare,
} = require('../utils/busLayout');

const CITY_ALIASES = {
  bangalore: 'bengaluru',
  ananthapur: 'anantapur',
  bombay: 'mumbai',
  madras: 'chennai',
  calcutta: 'kolkata',
  poona: 'pune',
  mysore: 'mysuru',
  mangalore: 'mangaluru',
  baroda: 'vadodara',
  trivandrum: 'thiruvananthapuram',
  cochin: 'kochi',
  benares: 'varanasi',
  kashi: 'varanasi',
  allahabad: 'prayagraj',
  gurgaon: 'gurugram',
};

function normalizeCityToken(value) {
  const clean = String(value || '').trim().toLowerCase();
  return CITY_ALIASES[clean] || clean;
}

class BusSearchService {
  /**
   * Lists distinct cities & city codes serviced across active bus routes.
   */
  async listServicedCities(query = '') {
    const routes = await BusRoute.find({ isActive: true }).select('stops');
    const cityMap = new Map();

    routes.forEach((route) => {
      (route.stops || []).forEach((stop) => {
        const key = `${stop.cityCode}:${stop.city.toLowerCase()}`;
        if (!cityMap.has(key)) {
          cityMap.set(key, {
            city: stop.city,
            cityCode: stop.cityCode,
          });
        }
      });
    });

    let cities = Array.from(cityMap.values());
    if (query) {
      const q = query.trim().toLowerCase();
      cities = cities.filter(
        (c) => c.city.toLowerCase().includes(q) || c.cityCode.toLowerCase().includes(q),
      );
    }

    return cities.sort((a, b) => a.city.localeCompare(b.city));
  }

  /**
   * Searches scheduled bus trips matching (from -> to) stops on a given date,
   * supporting intermediate segment matching and live available seat count.
   */
  async searchTrips(filters = {}) {
    const {
      from,
      to,
      date,
      busType,
      ac,
      sort = 'departure:asc',
    } = filters;

    if (!from || !to) {
      throw new AppError("Both 'from' and 'to' city/code query parameters are required", 400);
    }

    const fromNorm = normalizeCityToken(from);
    const toNorm = normalizeCityToken(to);

    // 1. Find routes containing both stops in order (fromStopIdx < toStopIdx)
    const activeRoutes = await BusRoute.find({ isActive: true });
    const matchedRoutes = [];

    activeRoutes.forEach((route) => {
      const stops = route.stops || [];
      const fromStop = stops.find(
        (s) => normalizeCityToken(s.city) === fromNorm
          || s.cityCode.toLowerCase() === fromNorm,
      );
      const toStop = stops.find(
        (s) => normalizeCityToken(s.city) === toNorm
          || s.cityCode.toLowerCase() === toNorm,
      );

      if (fromStop && toStop && fromStop.stopIdx < toStop.stopIdx) {
        matchedRoutes.push({ route, fromStop, toStop });
      }
    });

    if (matchedRoutes.length === 0) {
      return [];
    }

    const routeLookup = new Map(matchedRoutes.map((m) => [String(m.route._id), m]));

    // 2. Query matching BusTrips
    const tripQuery = {
      routeId: { $in: matchedRoutes.map((m) => m.route._id) },
      status: { $in: ['SCHEDULED', 'BOARDING'] },
    };
    if (date) {
      tripQuery.travelDate = String(date).trim();
    }

    const trips = await BusTrip.find(tripQuery)
      .populate('operatorId')
      .populate('busId')
      .populate('routeId');

    const now = new Date();
    const filteredTrips = trips.filter((trip) => {
      const bus = trip.busId;
      const routeMatch = routeLookup.get(String(trip.routeId?._id || trip.routeId));
      if (!bus || !routeMatch) return false;
      if (busType && bus.busType !== String(busType).toUpperCase()) return false;
      if (ac === 'true' && !bus.isAc) return false;
      if (ac === 'false' && bus.isAc) return false;
      return true;
    });

    const results = await Promise.all(
      filteredTrips.map(async (trip) => {
        const bus = trip.busId;
        const operator = trip.operatorId;
        const { fromStop, toStop } = routeLookup.get(String(trip.routeId?._id || trip.routeId));
        const legs = getLegIndices(fromStop.stopIdx, toStop.stopIdx);

        const [allocations, activeHolds] = await Promise.all([
          SeatAllocation.find({
            tripId: trip._id,
            legIndex: { $in: legs },
          }).select('seatNumber'),
          SeatHold.find({
            tripId: trip._id,
            status: { $in: ['ACTIVE', 'PAYMENT_PENDING'] },
            expiresAt: { $gt: now },
          }).select('seats fromStopIdx toStopIdx'),
        ]);

        const blockedSet = new Set(allocations.map((a) => a.seatNumber));
        activeHolds.forEach((hold) => {
          if (segmentsOverlap(fromStop.stopIdx, toStop.stopIdx, hold.fromStopIdx, hold.toStopIdx)) {
            (hold.seats || []).forEach((s) => blockedSet.add(s));
          }
        });

        const availableSeats = Math.max(0, bus.totalSeats - blockedSet.size);
        const seatFares = (bus.seatLayout || []).map((seat) => computeSeatSegmentFare({
          trip,
          seatTemplate: seat,
          route: trip.routeId,
          fromStopIdx: fromStop.stopIdx,
          toStopIdx: toStop.stopIdx,
        }));
        const startingFare = seatFares.length > 0
          ? Math.min(...seatFares)
          : computeSegmentBaseFare(
            trip.baseFare,
            trip.routeId,
            fromStop.stopIdx,
            toStop.stopIdx,
          );

        const depOffsetMs = (fromStop.departureOffsetMinutes || 0) * 60000;
        const arrOffsetMs = (toStop.arrivalOffsetMinutes || 0) * 60000;
        const segDeparture = new Date(trip.departureTime.getTime() + depOffsetMs);
        const segArrival = new Date(trip.departureTime.getTime() + arrOffsetMs);
        const durationMinutes = Math.max(30, Math.round((segArrival - segDeparture) / 60000));

        return {
          tripId: trip._id,
          tripCode: trip.tripCode,
          travelDate: trip.travelDate,
          operator: {
            name: operator?.name,
            rating: operator?.rating,
            totalReviews: operator?.totalReviews,
          },
          bus: {
            busName: bus.busName,
            busType: bus.busType,
            isAc: bus.isAc,
            totalSeats: bus.totalSeats,
            amenities: bus.amenities,
          },
          segment: {
            fromCity: fromStop.city,
            fromCode: fromStop.cityCode,
            fromStopIdx: fromStop.stopIdx,
            toCity: toStop.city,
            toCode: toStop.cityCode,
            toStopIdx: toStop.stopIdx,
            boardingPoints: fromStop.boardingPoints,
            droppingPoints: toStop.droppingPoints,
            departureTime: segDeparture,
            arrivalTime: segArrival,
            durationMinutes,
          },
          startingFare,
          availableSeats,
          status: trip.status,
        };
      }),
    );

    // 3. Apply sorting
    if (sort === 'fare:asc') {
      results.sort((a, b) => a.startingFare - b.startingFare);
    } else if (sort === 'fare:desc') {
      results.sort((a, b) => b.startingFare - a.startingFare);
    } else if (sort === 'rating:desc') {
      results.sort((a, b) => (b.operator?.rating || 0) - (a.operator?.rating || 0));
    } else if (sort === 'seats:desc') {
      results.sort((a, b) => b.availableSeats - a.availableSeats);
    } else {
      results.sort((a, b) => new Date(a.segment.departureTime) - new Date(b.segment.departureTime));
    }

    return results;
  }

  /**
   * Returns live seat layout matrix merged with real-time BOOKED & LOCKED status
   * for the requested segment [fromStopIdx, toStopIdx).
   */
  async getLiveSeatMap(tripId, fromStopIdxParam, toStopIdxParam) {
    const trip = await BusTrip.findById(tripId)
      .populate('operatorId')
      .populate('busId')
      .populate('routeId');

    if (!trip) {
      throw new AppError('Bus trip not found', 404);
    }

    const stops = trip.routeId?.stops || [];
    const fromIdx = fromStopIdxParam !== undefined ? Number(fromStopIdxParam) : 0;
    const toIdx = toStopIdxParam !== undefined ? Number(toStopIdxParam) : stops.length - 1;

    const isInvalidIdx = Number.isNaN(fromIdx)
      || Number.isNaN(toIdx)
      || fromIdx < 0
      || toIdx <= fromIdx
      || toIdx >= stops.length;
    if (isInvalidIdx) {
      throw new AppError('Invalid route segment indices', 400);
    }

    const legs = getLegIndices(fromIdx, toIdx);
    const now = new Date();

    const [allocations, activeHolds] = await Promise.all([
      SeatAllocation.find({
        tripId: trip._id,
        legIndex: { $in: legs },
      }),
      SeatHold.find({
        tripId: trip._id,
        status: { $in: ['ACTIVE', 'PAYMENT_PENDING'] },
        expiresAt: { $gt: now },
      }),
    ]);

    const bookedSeatMap = new Map();
    allocations.forEach((alloc) => {
      bookedSeatMap.set(alloc.seatNumber, alloc.passengerGender);
    });

    const lockedSeatMap = new Map();
    activeHolds.forEach((hold) => {
      if (segmentsOverlap(fromIdx, toIdx, hold.fromStopIdx, hold.toStopIdx)) {
        (hold.seats || []).forEach((s) => {
          lockedSeatMap.set(s, {
            holdId: hold.holdId,
            userId: hold.userId,
            expiresAt: hold.expiresAt,
          });
        });
      }
    });

    const seats = (trip.busId?.seatLayout || []).map((seat) => {
      const seatNo = seat.seatNumber;
      const explicitBaseFare = resolveSeatBaseFare(trip, seat);
      const effectiveBaseFare = explicitBaseFare !== null
        ? explicitBaseFare
        : Math.round(trip.baseFare * (seat.basePriceMultiplier || 1.0));
      const fare = computeSeatSegmentFare({
        trip,
        seatTemplate: seat,
        route: trip.routeId,
        fromStopIdx: fromIdx,
        toStopIdx: toIdx,
      });
      let status = 'AVAILABLE';
      let bookedByGender = null;
      let lockExpiresAt = null;

      if (bookedSeatMap.has(seatNo)) {
        status = 'BOOKED';
        bookedByGender = bookedSeatMap.get(seatNo);
      } else if (lockedSeatMap.has(seatNo)) {
        status = 'LOCKED';
        lockExpiresAt = lockedSeatMap.get(seatNo).expiresAt;
      }

      return {
        seatNumber: seatNo,
        deck: seat.deck,
        row: seat.row,
        col: seat.col,
        type: seat.type,
        position: seat.position,
        ladiesOnly: seat.ladiesOnly,
        baseFare: effectiveBaseFare,
        basePriceMultiplier: seat.basePriceMultiplier || 1.0,
        fare,
        status,
        bookedByGender,
        lockExpiresAt,
      };
    });

    const fromStop = stops.find((s) => s.stopIdx === fromIdx);
    const toStop = stops.find((s) => s.stopIdx === toIdx);
    const tripDepMs = trip.departureTime ? new Date(trip.departureTime).getTime() : null;

    const mappedStops = stops.map((s) => ({
      stopIdx: s.stopIdx,
      city: s.city,
      cityCode: s.cityCode,
      distanceKm: s.distanceKm,
      arrivalOffsetMinutes: s.arrivalOffsetMinutes,
      departureOffsetMinutes: s.departureOffsetMinutes,
      arrivalTime: tripDepMs ? new Date(tripDepMs + (s.arrivalOffsetMinutes || 0) * 60000) : null,
      departureTime: tripDepMs
        ? new Date(tripDepMs + (s.departureOffsetMinutes || 0) * 60000)
        : null,
      fareFromOrigin: s.fareFromOrigin,
      inSelectedSegment: s.stopIdx >= fromIdx && s.stopIdx <= toIdx,
      boardingPoints: s.boardingPoints || [],
      droppingPoints: s.droppingPoints || [],
    }));

    return {
      tripId: trip._id,
      tripCode: trip.tripCode,
      routeCode: trip.routeId?.routeCode,
      totalDistanceKm: trip.routeId?.totalDistanceKm,
      travelDate: trip.travelDate,
      operatorName: trip.operatorId?.name,
      busName: trip.busId?.busName,
      busType: trip.busId?.busType,
      decks: trip.busId?.decks || ['LOWER'],
      taxPercent: trip.taxPercent,
      convenienceFee: trip.convenienceFee,
      segment: {
        fromStopIdx: fromIdx,
        toStopIdx: toIdx,
        fromCity: fromStop?.city,
        toCity: toStop?.city,
        boardingPoints: fromStop?.boardingPoints || [],
        droppingPoints: toStop?.droppingPoints || [],
      },
      stops: mappedStops,
      summary: {
        totalSeats: seats.length,
        available: seats.filter((s) => s.status === 'AVAILABLE').length,
        locked: seats.filter((s) => s.status === 'LOCKED').length,
        booked: seats.filter((s) => s.status === 'BOOKED').length,
      },
      seats,
    };
  }
}

const busSearchService = new BusSearchService();
busSearchService.normalizeCityToken = normalizeCityToken;

module.exports = busSearchService;
