const mongoose = require('mongoose');

const cancellationSlabSchema = new mongoose.Schema(
  {
    minHoursBeforeDeparture: { type: Number, required: true },
    deductionPercent: {
      type: Number, required: true, min: 0, max: 100,
    },
  },
  { _id: false },
);

const busOperatorSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    contactPhone: {
      type: String,
      required: true,
    },
    contactEmail: {
      type: String,
      required: false,
    },
    rating: {
      type: Number,
      default: 4.2,
      min: 0,
      max: 5,
    },
    totalReviews: {
      type: Number,
      default: 0,
    },
    cancellationPolicy: {
      type: [cancellationSlabSchema],
      default: [
        { minHoursBeforeDeparture: 24, deductionPercent: 10 },
        { minHoursBeforeDeparture: 12, deductionPercent: 25 },
        { minHoursBeforeDeparture: 4, deductionPercent: 50 },
        { minHoursBeforeDeparture: 0, deductionPercent: 100 },
      ],
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true },
);

const BusOperator = mongoose.models.BusOperator || mongoose.model('BusOperator', busOperatorSchema);
module.exports = BusOperator;
