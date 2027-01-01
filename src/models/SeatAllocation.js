const mongoose = require('mongoose');

/**
 * Physical per-leg seat allocation ledger.
 * Compound unique index { tripId, seatNumber, legIndex } makes overlapping double-booking
 * mathematically impossible at the MongoDB engine level.
 */
const seatAllocationSchema = new mongoose.Schema(
  {
    tripId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusTrip',
      required: true,
    },
    seatNumber: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    legIndex: {
      type: Number, // Represents segment [legIndex -> legIndex + 1]
      required: true,
    },
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusBooking',
      required: true,
      index: true,
    },
    pnr: {
      type: String,
      required: true,
    },
    passengerGender: {
      type: String,
      enum: ['MALE', 'FEMALE', 'OTHER'],
      default: 'OTHER',
    },
  },
  { timestamps: true },
);

// Hard database-level concurrency lock against overlapping seat reservations
seatAllocationSchema.index({ tripId: 1, seatNumber: 1, legIndex: 1 }, { unique: true });

const SeatAllocation = mongoose.models.SeatAllocation || mongoose.model('SeatAllocation', seatAllocationSchema);
module.exports = SeatAllocation;
