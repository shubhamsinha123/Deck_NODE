const mongoose = require('mongoose');

const CAROUSEL_TYPES = Object.freeze([
  'FAMOUS_TOURIST_PLACES',
  'POPULAR_CORRIDOR_ROUTES',
]);

const busCarouselSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      index: true,
    },
    type: {
      type: String,
      enum: CAROUSEL_TYPES,
      required: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    region: {
      type: String,
      required: true,
      trim: true,
    },
    cityQuery: {
      type: String,
      required: false,
      trim: true,
    },
    fromCity: {
      type: String,
      required: false,
      trim: true,
    },
    toCity: {
      type: String,
      required: false,
      trim: true,
    },
    routeHint: {
      type: String,
      required: true,
      trim: true,
    },
    tag: {
      type: String,
      required: true,
      trim: true,
    },
    image: {
      type: String,
      required: true,
      trim: true,
    },
    gradient: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      required: true,
      trim: true,
    },
    displayOrder: {
      type: Number,
      default: 0,
      index: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
  },
  { timestamps: true },
);

busCarouselSchema.pre('validate', function inferCarouselType(next) {
  if (!this.type) {
    if (this.fromCity || this.toCity) {
      this.type = 'POPULAR_CORRIDOR_ROUTES';
    } else if (this.cityQuery) {
      this.type = 'FAMOUS_TOURIST_PLACES';
    }
  }
  next();
});

busCarouselSchema.index({ type: 1, isActive: 1, displayOrder: 1 });

const BusCarousel = mongoose.models.BusCarousel || mongoose.model('BusCarousel', busCarouselSchema);

module.exports = BusCarousel;
module.exports.CAROUSEL_TYPES = CAROUSEL_TYPES;
