const mongoose = require('mongoose');

const seatHoldSchema = new mongoose.Schema(
  {
    holdId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    tripId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusTrip',
      required: true,
      index: true,
    },
    userId: {
      type: String,
      required: true,
      index: true,
    },
    seats: {
      type: [String],
      required: true,
    },
    fromStopIdx: {
      type: Number,
      required: true,
    },
    toStopIdx: {
      type: Number,
      required: true,
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'PAYMENT_PENDING', 'CONSUMED', 'RELEASED', 'EXPIRED'],
      default: 'ACTIVE',
      index: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
  },
  { timestamps: true },
);

// MongoDB TTL Index: automatically purges expired temporary holds after expiresAt + 60s buffer
seatHoldSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 60 });
seatHoldSchema.index({ tripId: 1, status: 1, expiresAt: 1 });

const SeatHold = mongoose.models.SeatHold || mongoose.model('SeatHold', seatHoldSchema);
module.exports = SeatHold;
