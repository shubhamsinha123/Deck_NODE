const mongoose = require('mongoose');

function normalizeSeatType(value) {
  if (!value) return 'SLEEPER';
  const norm = String(value).trim().toUpperCase().replace(/[-\s]+/g, '_');
  if (norm === 'SEAT') return 'SEATER';
  if (norm === 'BERTH') return 'SLEEPER';
  return norm;
}

const seatTemplateSchema = new mongoose.Schema(
  {
    seatNumber: { type: String, required: true },
    deck: {
      type: String,
      enum: ['LOWER', 'UPPER'],
      uppercase: true,
      trim: true,
      default: 'LOWER',
    },
    row: { type: Number, required: true },
    col: { type: Number, required: true },
    type: {
      type: String,
      enum: ['SEATER', 'SEAT', 'SLEEPER', 'SEMI_SLEEPER'],
      set: normalizeSeatType,
      default: 'SLEEPER',
    },
    position: {
      type: String,
      enum: ['WINDOW', 'AISLE', 'MIDDLE'],
      uppercase: true,
      trim: true,
      default: 'WINDOW',
    },
    baseFare: {
      type: Number,
      min: 0,
    },
    basePriceMultiplier: {
      type: Number,
      default: 1.0,
      min: 0.5,
    },
    ladiesOnly: {
      type: Boolean,
      default: false,
    },
  },
  { _id: false },
);

const busVehicleSchema = new mongoose.Schema(
  {
    operatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusOperator',
      required: true,
      index: true,
    },
    registrationNo: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    busName: {
      type: String,
      required: true,
      trim: true,
    },
    busType: {
      type: String,
      enum: [
        'AC_SLEEPER',
        'NON_AC_SLEEPER',
        'AC_SEATER',
        'NON_AC_SEATER',
        'AC_SEMI_SLEEPER',
        'AC_SEATER_SLEEPER',
        'NON_AC_SEATER_SLEEPER',
        'VOLVO_MULTI_AXLE',
      ],
      uppercase: true,
      trim: true,
      required: true,
    },
    isAc: {
      type: Boolean,
      default: true,
    },
    totalSeats: {
      type: Number,
      required: true,
      min: 1,
    },
    decks: {
      type: [String],
      default: ['LOWER'],
    },
    seatLayout: {
      type: [seatTemplateSchema],
      required: true,
    },
    amenities: {
      type: [String],
      default: ['CHARGING', 'GPS', 'EMERGENCY_EXIT'],
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true },
);

const BusVehicle = mongoose.models.BusVehicle || mongoose.model('BusVehicle', busVehicleSchema);
module.exports = BusVehicle;
