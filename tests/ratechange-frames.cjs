'use strict';

// Rows and samples are in the formats logged by ratechange-probe.js. Allocate a
// counter delta to the interval containing its latest observation. A new output
// starts its own sequence, so a rebuild cannot look like a burst of lost frames.
function outputCounts(rows, samples, from, to, visibleAt = () => true) {
  const previous = new Map(), draws = new Map();
  let presented = 0, callbacks = 0, tagged = 0, interpolatedDraws = null;
  for (const [now, , , count, generated, , id] of rows) {
    if (now >= to) break;
    if (now >= from && visibleAt(now)) {
      callbacks++;
      if (generated) tagged++;
      const last = previous.get(id);
      presented += count > last ? count - last : 1;
    }
    previous.set(id, count);
  }
  for (const [now, id, , , , , , count] of samples) {
    if (now >= to) break;
    if (!Number.isFinite(count)) continue;
    if (now >= from && visibleAt(now)) interpolatedDraws = (interpolatedDraws ?? 0) + count - (draws.get(id) ?? 0);
    draws.set(id, count);
  }
  return {presented, callbacks, tagged, interpolatedDraws};
}

// Canvas callbacks can skip nearly every interpolated frame on macOS. Check
// draws and composition separately so a stalled video cannot pass on draws alone.
function interpolating(counts, minimum = 1) {
  return counts.presented >= minimum && (counts.interpolatedDraws ?? counts.tagged) >= minimum;
}

module.exports = {outputCounts, interpolating};
