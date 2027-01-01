const mongoose = require('mongoose');
const { PAYMENT_METHODS, PAYMENT_DETAILS_FIELDS } = require('../utils/paymentDetails');

const ticketPaymentSchema = new mongoose.Schema(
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
      default: 'CAPTURED',
    },
    amount: { type: Number },
    currency: { type: String, default: 'INR' },
    ...PAYMENT_DETAILS_FIELDS,
    paidAt: { type: Date },
  },
  { _id: false },
);

const busTicketSchema = new mongoose.Schema(
  {
    pnr: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      index: true,
    },
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'BusBooking',
      required: true,
      unique: true,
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
    operatorName: { type: String, required: true },
    busName: { type: String, required: true },
    busType: { type: String, required: true },
    registrationNo: { type: String, required: true },
    fromCity: { type: String, required: true },
    toCity: { type: String, required: true },
    travelDate: { type: String, required: true },
    departureTime: { type: Date, required: true },
    arrivalTime: { type: Date, required: true },
    boardingPoint: { type: mongoose.Schema.Types.Mixed, required: true },
    droppingPoint: { type: mongoose.Schema.Types.Mixed, required: true },
    passengers: { type: [mongoose.Schema.Types.Mixed], required: true },
    totalAmount: { type: Number, required: true },
    payment: {
      type: ticketPaymentSchema,
      default: null,
    },
    qrPayload: { type: String, required: true },
    qrSignature: { type: String, required: true },
    status: {
      type: String,
      enum: ['VALID', 'BOARDED', 'CANCELLED'],
      default: 'VALID',
      index: true,
    },
    boardedAt: { type: Date },
    issuedAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

const BusTicket = mongoose.models.BusTicket || mongoose.model('BusTicket', busTicketSchema);
module.exports = BusTicket;
