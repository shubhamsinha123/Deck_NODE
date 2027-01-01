const mongoose = require('mongoose');

const magicLinkTokenSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: false,
      index: true,
      trim: true,
    },
    name: {
      type: String,
      required: false,
      trim: true,
    },
    accessRequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AccessRequest',
      required: false,
      index: true,
    },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    purpose: {
      type: String,
      enum: ['CREATE_PASSWORD', 'ONBOARD_SIGNUP'],
      default: 'CREATE_PASSWORD',
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    used: {
      type: Boolean,
      default: false,
      index: true,
    },
    usedAt: {
      type: Date,
    },
  },
  { timestamps: true },
);

// Automatically remove expired magic link records in MongoDB
magicLinkTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const MagicLinkToken = mongoose.models.MagicLinkToken
  || mongoose.model('MagicLinkToken', magicLinkTokenSchema);

module.exports = MagicLinkToken;
