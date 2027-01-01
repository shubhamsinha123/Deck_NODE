const mongoose = require('mongoose');

const seatFareOverrideSchema = new mongoose.Schema(
  {
    seatNumber: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    baseFare: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false },
);

const busTripSchema = new mongoose.Schema(
  {
    tripCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    operatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusOperator',
      required: true,
      index: true,
    },
    busId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusVehicle',
      required: true,
      index: true,
    },
    routeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusRoute',
      required: true,
      index: true,
    },
    travelDate: {
      type: String, // YYYY-MM-DD in IST/route timezone for fast indexed date searches
      required: true,
      index: true,
    },
    departureTime: {
      type: Date,
      required: true,
      index: true,
    },
    arrivalTime: {
      type: Date,
      required: true,
    },
    baseFare: {
      type: Number,
      required: true,
      min: 1,
    },
    seatFares: {
      type: [seatFareOverrideSchema],
      default: [],
    },
    taxPercent: {
      type: Number,
      default: 5, // 5% GST on AC buses
    },
    convenienceFee: {
      type: Number,
      default: 25,
    },
    status: {
      type: String,
      enum: ['SCHEDULED', 'BOARDING', 'DEPARTED', 'COMPLETED', 'CANCELLED'],
      default: 'SCHEDULED',
      index: true,
    },
  },
  { timestamps: true },
);

busTripSchema.index({ routeId: 1, travelDate: 1, status: 1 });

const BusTrip = mongoose.models.BusTrip || mongoose.model('BusTrip', busTripSchema);
module.exports = BusTrip;
