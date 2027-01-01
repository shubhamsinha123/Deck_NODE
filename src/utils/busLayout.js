/**
 * Seat Layout Builders & Multi-Stop Segment Overlap Math
 */

/**
 * Generates a realistic 2x1 Sleeper Bus layout (15 Lower + 15 Upper = 30 berths).
 * Column 2 is left empty to represent the center walking aisle.
 */
function buildSleeper2x1Layout() {
  const seats = [];
  const rows = 5;

  ['LOWER', 'UPPER'].forEach((deck) => {
    const prefix = deck === 'LOWER' ? 'L' : 'U';
    let idx = 1;
    for (let row = 1; row <= rows; row += 1) {
      // Left single window berth (col 1)
      seats.push({
        seatNumber: `${prefix}${idx}`,
        deck,
        row,
        col: 1,
        type: 'SLEEPER',
        position: 'WINDOW',
        basePriceMultiplier: deck === 'LOWER' ? 1.05 : 1.0,
        ladiesOnly: false,
      });
      idx += 1;

      // Right double berths (col 3 = aisle, col 4 = window)
      seats.push({
        seatNumber: `${prefix}${idx}`,
        deck,
        row,
        col: 3,
        type: 'SLEEPER',
        position: 'AISLE',
        basePriceMultiplier: deck === 'LOWER' ? 1.05 : 1.0,
        ladiesOnly: false,
      });
      idx += 1;

      seats.push({
        seatNumber: `${prefix}${idx}`,
        deck,
        row,
        col: 4,
        type: 'SLEEPER',
        position: 'WINDOW',
        basePriceMultiplier: deck === 'LOWER' ? 1.05 : 1.0,
        ladiesOnly: false,
      });
      idx += 1;
    }
  });

  return seats;
}

/**
 * Generates a 2x2 Volvo Seater Bus layout (10 rows x 4 seats = 40 seats).
 * Column 3 represents the center aisle (cols 1,2 left; cols 4,5 right).
 */
function buildSeater2x2Layout() {
  const seats = [];
  const rows = 10;
  let idx = 1;

  for (let row = 1; row <= rows; row += 1) {
    seats.push(
      {
        seatNumber: `S${idx}`,
        deck: 'LOWER',
        row,
        col: 1,
        type: 'SEATER',
        position: 'WINDOW',
        basePriceMultiplier: row <= 2 ? 1.1 : 1.0,
        ladiesOnly: false,
      },
      {
        seatNumber: `S${idx + 1}`,
        deck: 'LOWER',
        row,
        col: 2,
        type: 'SEATER',
        position: 'AISLE',
        basePriceMultiplier: row <= 2 ? 1.1 : 1.0,
        ladiesOnly: false,
      },
      {
        seatNumber: `S${idx + 2}`,
        deck: 'LOWER',
        row,
        col: 4,
        type: 'SEATER',
        position: 'AISLE',
        basePriceMultiplier: row <= 2 ? 1.1 : 1.0,
        ladiesOnly: false,
      },
      {
        seatNumber: `S${idx + 3}`,
        deck: 'LOWER',
        row,
        col: 5,
        type: 'SEATER',
        position: 'WINDOW',
        basePriceMultiplier: row <= 2 ? 1.1 : 1.0,
        ladiesOnly: false,
      },
    );
    idx += 4;
  }

  return seats;
}

/**
 * Checks whether two route segments [aFrom, aTo) and [bFrom, bTo) overlap.
 */
function segmentsOverlap(aFrom, aTo, bFrom, bTo) {
  return aFrom < bTo && aTo > bFrom;
}

/**
 * Converts a segment [fromStopIdx, toStopIdx) into discrete leg indices.
 * Example: fromStopIdx=1, toStopIdx=4 -> [1, 2, 3].
 */
function getLegIndices(fromStopIdx, toStopIdx) {
  const legs = [];
  for (let i = fromStopIdx; i < toStopIdx; i += 1) {
    legs.push(i);
  }
  return legs;
}

/**
 * Computes segment fare ratio based on stop fares or distance.
 */
function computeSegmentBaseFare(tripBaseFare, route, fromStopIdx, toStopIdx) {
  const stops = route?.stops || [];
  const fromStop = stops.find((s) => s.stopIdx === fromStopIdx);
  const toStop = stops.find((s) => s.stopIdx === toStopIdx);

  if (fromStop && toStop && toStop.fareFromOrigin > fromStop.fareFromOrigin) {
    const lastStop = stops[stops.length - 1];
    const maxFare = Math.max(1, lastStop.fareFromOrigin);
    const ratio = (toStop.fareFromOrigin - fromStop.fareFromOrigin) / maxFare;
    if (ratio > 0) {
      return Math.round(tripBaseFare * ratio);
    }
  }

  const totalLegs = Math.max(1, stops.length - 1);
  const requestedLegs = Math.max(1, toStopIdx - fromStopIdx);
  return Math.round((tripBaseFare * requestedLegs) / totalLegs);
}

/**
 * Resolves explicit per-seat baseFare from trip.seatFares override or bus seatLayout template.
 * Returns null if no seat-level baseFare is configured.
 */
function resolveSeatBaseFare(trip, seatTemplate) {
  const seatNo = String(seatTemplate?.seatNumber || '').trim().toUpperCase();
  const tripSeatOverrides = Array.isArray(trip?.seatFares) ? trip.seatFares : [];
  const tripOverride = tripSeatOverrides.find(
    (entry) => String(entry?.seatNumber || '').trim().toUpperCase() === seatNo,
  );
  if (typeof tripOverride?.baseFare === 'number' && Number.isFinite(tripOverride.baseFare)) {
    return tripOverride.baseFare;
  }
  if (typeof seatTemplate?.baseFare === 'number' && Number.isFinite(seatTemplate.baseFare)) {
    return seatTemplate.baseFare;
  }
  return null;
}

/**
 * Computes authoritative segment fare for a single seat:
 * uses explicit per-seat baseFare (scaled by route segment) when configured,
 * otherwise falls back to trip.baseFare * segmentRatio * basePriceMultiplier.
 */
function computeSeatSegmentFare({
  trip,
  seatTemplate,
  route,
  fromStopIdx,
  toStopIdx,
}) {
  const seatBaseFare = resolveSeatBaseFare(trip, seatTemplate);
  if (seatBaseFare !== null) {
    return computeSegmentBaseFare(seatBaseFare, route, fromStopIdx, toStopIdx);
  }
  const segBaseFare = computeSegmentBaseFare(trip.baseFare, route, fromStopIdx, toStopIdx);
  const multiplier = seatTemplate?.basePriceMultiplier || 1.0;
  return Math.round(segBaseFare * multiplier);
}

module.exports = {
  buildSleeper2x1Layout,
  buildSeater2x2Layout,
  segmentsOverlap,
  getLegIndices,
  computeSegmentBaseFare,
  resolveSeatBaseFare,
  computeSeatSegmentFare,
};
