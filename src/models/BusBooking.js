const mongoose = require('mongoose');
const { PAYMENT_METHODS, PAYMENT_DETAILS_FIELDS } = require('../utils/paymentDetails');

const bookingPaymentSchema = new mongoose.Schema(
  {
    transactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PaymentTransaction',
    },
    paymentId: { type: String, trim: true },
    orderId: { type: String, trim: true },
    gateway: { type: String, trim: true },
    method: {
      type: String,
      enum: PAYMENT_METHODS,
      uppercase: true,
      trim: true,
    },
    status: {
      type: String,
      enum: ['PENDING', 'CAPTURED', 'FAILED', 'REFUNDED'],
      default: 'PENDING',
    },
    amount: { type: Number },
    currency: { type: String, default: 'INR' },
    ...PAYMENT_DETAILS_FIELDS,
    paidAt: { type: Date },
  },
  { _id: false },
);

const busPassengerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    age: {
      type: Number, required: true, min: 1, max: 120,
    },
    gender: {
      type: String,
      enum: ['MALE', 'FEMALE', 'OTHER'],
      required: true,
    },
    seatNumber: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    seatFare: { type: Number, required: true },
  },
  { _id: false },
);

const busBookingSchema = new mongoose.Schema(
  {
    pnr: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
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
    holdId: {
      type: String,
      required: true,
      index: true,
    },
    contactEmail: {
      type: String,
      required: true,
      trim: true,
    },
    contactPhone: {
      type: String,
      required: true,
      trim: true,
    },
    fromStopIdx: {
      type: Number,
      required: true,
    },
    toStopIdx: {
      type: Number,
      required: true,
    },
    fromCity: {
      type: String,
      required: true,
    },
    toCity: {
      type: String,
      required: true,
    },
    boardingPoint: {
      pointId: { type: String },
      name: { type: String, required: true },
      address: { type: String },
      time: { type: String },
    },
    droppingPoint: {
      pointId: { type: String },
      name: { type: String, required: true },
      address: { type: String },
      time: { type: String },
    },
    passengers: {
      type: [busPassengerSchema],
      required: true,
    },
    fareBreakdown: {
      baseFareTotal: { type: Number, required: true },
      taxAmount: { type: Number, required: true },
      convenienceFee: { type: Number, required: true },
      discount: { type: Number, default: 0 },
      totalAmount: { type: Number, required: true },
      currency: { type: String, default: 'INR' },
    },
    status: {
      type: String,
      enum: ['PAYMENT_PENDING', 'CONFIRMED', 'CANCELLED', 'REFUND_PENDING', 'REFUNDED', 'FAILED'],
      default: 'PAYMENT_PENDING',
      index: true,
    },
    payment: {
      type: bookingPaymentSchema,
      default: null,
    },
    cancellation: {
      cancelledAt: { type: Date },
      reason: { type: String },
      deductionPercent: { type: Number },
      refundAmount: { type: Number },
    },
  },
  { timestamps: true },
);

busBookingSchema.index({ userId: 1, createdAt: -1 });

const BusBooking = mongoose.models.BusBooking || mongoose.model('BusBooking', busBookingSchema);
module.exports = BusBooking;
