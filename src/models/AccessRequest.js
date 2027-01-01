const mongoose = require('mongoose');

const accessRequestSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2000,
    },
    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'COMPLETED', 'REJECTED'],
      default: 'PENDING',
      index: true,
    },
    approvalTokenHash: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
    },
    approvalExpiresAt: {
      type: Date,
    },
    preferredRedirectUrl: {
      type: String,
      trim: true,
    },
    preferredPath: {
      type: String,
      trim: true,
      default: '/set-password',
    },
    reviewedAt: {
      type: Date,
    },
    reviewedBy: {
      type: String,
      trim: true,
    },
    rejectionReason: {
      type: String,
      trim: true,
    },
    approvedMagicLinkExpiresAt: {
      type: Date,
    },
    createdUserId: {
      type: String,
      trim: true,
    },
    completedAt: {
      type: Date,
    },
  },
  { timestamps: true },
);

const AccessRequest = mongoose.models.AccessRequest
  || mongoose.model('AccessRequest', accessRequestSchema);

module.exports = AccessRequest;
