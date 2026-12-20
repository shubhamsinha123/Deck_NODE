const mongoose = require('mongoose');

/**
 * Normalizes shorthand viewCount strings (e.g. "10k", "1.5m", "10,000") into a Number.
 */
function parseViewCount(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (value == null) return 0;

  const normalized = String(value).trim().replace(/,/g, '').toLowerCase();
  if (!normalized) return 0;

  const match = normalized.match(/^(\d+(?:\.\d+)?)\s*([kmb])?$/);
  if (!match) {
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  const num = parseFloat(match[1]);
  const multipliers = { k: 1e3, m: 1e6, b: 1e9 };
  return Math.round(num * (multipliers[match[2]] || 1));
}

const authorSchema = new mongoose.Schema(
  {
    name: { type: String, required: false },
    role: { type: String, required: false },
    avatar: { type: String, required: false },
  },
  { _id: false },
);

const locationSchema = new mongoose.Schema(
  {
    city: { type: String, required: false },
    country: { type: String, required: false },
    flagIcon: { type: String, required: false },
  },
  { _id: false },
);

const engagementSchema = new mongoose.Schema(
  {
    viewCount: { type: Number, default: 0, set: parseViewCount },
    rating: { type: Number, default: null },
    ratingCount: { type: Number, default: 0 },
    ratingSum: { type: Number, default: 0 },
    ratedBy: { type: [mongoose.Schema.Types.Mixed], default: [] },
    likesCount: { type: Number, default: 0 },
  },
  { _id: false },
);

const schema = new mongoose.Schema({
  title: {
    type: String,
    required: false,
    unique: false,
  },
  category: {
    type: String,
    required: false,
    unique: false,
  },
  tags: {
    type: [String],
    default: [],
  },
  readTime: {
    type: String,
    required: false,
    unique: false,
  },
  isTrending: {
    type: Boolean,
    default: false,
  },
  name: {
    type: String,
    required: true,
    unique: false,
  },
  date: {
    type: String,
    required: true,
    unique: false,
  },
  image: {
    type: String,
    required: true,
    unique: false,
  },
  description: {
    type: String,
    required: true,
    unique: false,
  },
  moreDesc: {
    type: String,
    required: false,
    unique: false,
  },
  viewCount: {
    type: Number,
    required: false,
    default: 0,
    set: parseViewCount,
    unique: false,
  },
  flagIcon: {
    type: String,
    required: false,
    unique: false,
  },
  city: {
    type: String,
    required: false,
    unique: false,
  },
  country: {
    type: String,
    required: false,
    unique: false,
  },
  author: authorSchema,
  location: locationSchema,
  engagement: engagementSchema,
  likes: {
    type: Boolean,
    required: false,
    unique: false,
  },
  flag: {
    type: Boolean,
    required: false,
    unique: false,
  },
  chat: [
    {
      text: {
        type: String,
        required: false,
      },
      sender: {
        type: String,
        required: false,
      },
      timestamp: {
        type: String,
        required: false,
      },
      likes: {
        type: Number,
        required: false,
      },
      isEdited: {
        type: Boolean,
        required: false,
      },
    },
  ],
});

const Blog = mongoose.models.Blogs || mongoose.model('Blogs', schema);
module.exports = Blog;
