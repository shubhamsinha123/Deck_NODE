const mongoose = require('mongoose');

const boardingDroppingSchema = new mongoose.Schema(
  {
    pointId: { type: String, required: true },
    name: { type: String, required: true },
    address: { type: String, required: false },
    landmark: { type: String, required: false },
    offsetMinutes: { type: Number, default: 0 }, // Minutes from trip departureTime
  },
  { _id: false },
);

const routeStopSchema = new mongoose.Schema(
  {
    stopIdx: { type: Number, required: true },
    city: { type: String, required: true, trim: true },
    cityCode: {
      type: String, required: true, uppercase: true, trim: true,
    },
    distanceKm: { type: Number, default: 0 },
    arrivalOffsetMinutes: { type: Number, default: 0 },
    departureOffsetMinutes: { type: Number, default: 0 },
    fareFromOrigin: { type: Number, default: 0 },
    boardingPoints: { type: [boardingDroppingSchema], default: [] },
    droppingPoints: { type: [boardingDroppingSchema], default: [] },
  },
  { _id: false },
);

const busRouteSchema = new mongoose.Schema(
  {
    routeCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    originCity: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    originCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    destinationCity: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    destinationCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    totalDistanceKm: {
      type: Number,
      required: true,
    },
    estimatedDurationMinutes: {
      type: Number,
      required: true,
    },
    stops: {
      type: [routeStopSchema],
      required: true,
      validate: {
        validator: (stops) => Array.isArray(stops) && stops.length >= 2,
        message: 'A bus route must have at least 2 stops (origin and destination)',
      },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true },
);

busRouteSchema.index({ 'stops.cityCode': 1 });
busRouteSchema.index({ 'stops.city': 1 });

const BusRoute = mongoose.models.BusRoute || mongoose.model('BusRoute', busRouteSchema);
module.exports = BusRoute;
