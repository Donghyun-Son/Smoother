// Estimate the source interval in media microseconds and the display period in milliseconds.
// Use both to choose an output rate for the current playback speed.
(() => {
  'use strict';

  function estimateInterval(samples) {
    // A single step from one constant rate to another yields one boundary;
    // recurring short/long frames yield several boundaries in the same window.
    const intervals = samples.map(({delta, count}) => delta / count);
    const sorted = [...intervals].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    const tolerance = Math.max(1100, median * 0.08);
    const typical = [];
    let outside = 0, boundaries = 0;
    for (const interval of intervals) {
      const within = Math.abs(interval - median) <= tolerance;
      if (!within) outside++;
      if (typical.length && within !== typical[typical.length - 1]) boundaries++;
      typical.push(within);
    }
    const variable = outside >= 2 && boundaries >= 3;
    let ceiling = Math.max(125000, 4 * median);
    if (variable) {
      // A VFR window may contain a one-off seek/stall as well as normal
      // slow frames. Only broaden the envelope when slow intervals recur.
      ceiling = Math.min(ceiling, sorted[sorted.length - 2] * 1.5);
    }
    let elapsed = 0, frames = 0;
    let longest = 0;
    samples.forEach(({delta, count}, i) => {
      if (variable ? intervals[i] > ceiling : !typical[i]) return;
      elapsed += delta; frames += count;
      longest = Math.max(longest, intervals[i]);
    });
    const intervalUs = elapsed / frames;
    const resolution = samples.every(({delta}) => delta % 1000 === 0) ? 1000 : 1;
    return {intervalUs, errorUs: resolution / frames, variable, settled: variable || outside <= 1,
      maxGapUs: Math.max(intervalUs * 1.65, longest * 1.25)};
  }

  // The display's refresh rate, measured from the timestamps of animation frames. They lie
  // on a grid of refreshes, give or take a millisecond or two, and a busy page skips some.
  // Find how many refreshes the timestamps span: one for each animation frame, or more where
  // that puts the timestamps much closer to a grid. Then fit a line through all of them.
  function refreshPeriod(times) {
    const last = times.length - 1, start = times[0];
    let period, least = Infinity;
    for (let refreshes = last; refreshes <= 4 * last; refreshes++) {
      const candidate = (times[last] - start) / refreshes;
      let error = 0;
      for (const time of times) {
        const n = (time - start) / candidate;
        error += (n - Math.round(n)) ** 2;
      }
      // A finer grid always lies closer to noisy timestamps, so it has to halve the error.
      if (error < least / 2) { least = error; period = candidate; }
    }
    let sn = 0, st = 0, snn = 0, snt = 0;
    for (const time of times) {
      const t = time - start, n = Math.round(t / period);
      sn += n; st += t; snn += n * n; snt += n * t;
    }
    return (times.length * snt - sn * st) / (times.length * snn - sn * sn);
  }

  function rateFor({intervalUs, errorUs, variable}, playbackRate, options) {
    const {targetPreference, alignFps, refreshHz, maxMultiple = Infinity} = options;
    const inputFps = 1e6 / intervalUs;
    const automatic = targetPreference === 'auto';
    let targetFps = automatic ? Math.min(240, inputFps * 2) : targetPreference;
    // The GPU could not keep up with more frames per original for this video.
    if (targetFps > inputFps * maxMultiple) targetFps = inputFps * maxMultiple;
    // A second of media passes in 1 / playbackRate seconds, in which the display shows this
    // many frames. Where that leaves no room for more frames than the original has, doubling
    // only makes frames that are dropped again, so play the original. The margin keeps
    // 60 fps on a 59.94 Hz display, or an imprecise measurement, from counting as room.
    // With room for some more frames the target stays double: following the display instead
    // would interpolate nearly every frame shown, which costs more than doubling does.
    const shown = automatic && refreshHz ? refreshHz / playbackRate : Infinity;
    const limited = shown <= inputFps * 1.08;
    if (limited) targetFps = inputFps;
    let steps = 0;
    const multiple = Math.max(1, Math.round(targetFps / inputFps));
    const aligned = multiple * inputFps;
    if (!variable && (automatic || alignFps) && aligned <= 240 &&
        Math.abs(intervalUs - multiple * 1e6 / targetFps) <= intervalUs * 0.002 + errorUs) {
      steps = multiple;
      targetFps = aligned;
    }
    const period = 1e6 / targetFps;
    const bypass = period >= intervalUs - errorUs - 1;
    const snapUs = Math.min(500, 0.025 * period, Math.max(2, (intervalUs - period) / 2));
    return {inputFps, targetFps, steps, bypass, snapUs, limited};
  }

  globalThis.SmootherCadence = Object.freeze({estimateInterval, refreshPeriod, rateFor});
})();
