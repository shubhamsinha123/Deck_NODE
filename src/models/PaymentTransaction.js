const mongoose = require('mongoose');
const { PAYMENT_METHODS, PAYMENT_DETAILS_FIELDS } = require('../utils/paymentDetails');

const paymentTransactionSchema = new mongoose.Schema(
  {
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusBooking',
      required: true,
      index: true,
    },
    pnr: {
      type: String,
      required: true,
      index: true,
    },
    userId: {
      type: String,
      required: true,
      index: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    gateway: {
      type: String,
      enum: ['RAZORPAY', 'STRIPE', 'MOCK_SANDBOX'],
      default: 'MOCK_SANDBOX',
    },
    gatewayOrderId: {
      type: String,
      required: true,
      index: true,
    },
    gatewayPaymentId: {
      type: String,
      required: false,
      index: true,
    },
    gatewaySignature: {
      type: String,
      required: false,
    },
    paymentMethod: {
      type: String,
      enum: PAYMENT_METHODS,
      uppercase: true,
      trim: true,
    },
    paymentDetails: {
      ...PAYMENT_DETAILS_FIELDS,
    },
    paidAt: {
      type: Date,
    },
    amount: {
      type: Number,
      required: true,
    },
    currency: {
      type: String,
      default: 'INR',
    },
    status: {
      type: String,
      enum: ['CREATED', 'CAPTURED', 'FAILED', 'REFUNDED'],
      default: 'CREATED',
      index: true,
    },
    refundId: {
      type: String,
    },
    refundAmount: {
      type: Number,
      default: 0,
    },
    failureReason: {
      type: String,
    },
  },
  { timestamps: true },
);

const PaymentTransaction = mongoose.models.PaymentTransaction || mongoose.model('PaymentTransaction', paymentTransactionSchema);
module.exports = PaymentTransaction;
