'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {text} = require('./text.cjs');

const direct = readFileSync(join(__dirname, '..', 'direct-output.js'), 'utf8');
const output = readFileSync(join(__dirname, '..', 'native-output.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture({width = 1920, height = 1080, fps = 60, inputFps = 30, playbackRate = 1, immediateWrites = false, sourceStart = 10,
  animationFrames = false, sourceJitter = () => 0} = {}) {
  let now = 0, timerId = 0, frameCallback, streamSource, resolveWrite;
  const animations = new Map();
  const frames = [], writes = [], timers = new Map(), events = new AbortController();
  const writer = {
    closed: new Promise(() => {}),
    write(frame) {
      writes.push(frame.timestamp);
      return immediateWrites ? Promise.resolve() : new Promise(r => { resolveWrite = r; });
    },
    async abort() { resolveWrite?.(); }, releaseLock() {}
  };
  class Track {
    constructor() { this.writable = {getWriter: () => writer}; }
    stop() { this.stopped = true; }
  }
  class VideoFrame {
    constructor(_, init) { Object.assign(this, init); frames.push(this); }
    close() { assert(!this.closed, 'frame closed twice'); this.closed = true; }
  }
  class FakeMse extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); this.readyState = 'closed'; streamSource = this; }
    addSourceBuffer() { return Object.assign(new EventTarget(), {buffered: {length: 0}}); }
    endOfStream() { this.readyState = 'ended'; }
  }
  const video = Object.assign(new EventTarget(), {
    async play() {}, pause() {}, getAttribute(k) { return this[k]; }, removeAttribute(k) { delete this[k]; },
    load() {
      if (this.src) queueMicrotask(() => { streamSource.readyState = 'open'; streamSource.dispatchEvent(new Event('sourceopen')); });
    },
    getVideoPlaybackQuality: () => ({droppedVideoFrames: 0, totalVideoFrames: 0}),
    requestVideoFrameCallback(fn) { frameCallback = fn; return 1; },
    cancelVideoFrameCallback() { frameCallback = null; }
  });
  const context = {
    MediaStreamTrackGenerator: Track, MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
    VideoFrame, MediaSource: FakeMse,
    VideoEncoder: class {
      static async isConfigSupported() { return {supported: true}; }
      configure() {} close() {}
    },
    AbortController, performance: {now: () => now}, SmootherText: text(),
    URL: {createObjectURL: () => 'blob:test', revokeObjectURL() {}},
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, {fn, due: now + ms}); return id; },
    clearTimeout(id) { timers.delete(id); }
  };
  if (animationFrames) Object.assign(context, {
    document: {visibilityState: 'visible'},
    requestAnimationFrame(fn) { const id = ++timerId; animations.set(id, fn); return id; },
    cancelAnimationFrame(id) { animations.delete(id); }
  });
  runInNewContext(direct, context);
  runInNewContext(output, context);
  const sourceVideo = {get currentTime() { return sourceStart + playbackRate * (now + sourceJitter(now)) / 1000; }};
  const options = {video, sourceVideo, width, height, fps, inputFps, playbackRate, signal: events.signal};
  return {
    context, video, frames, writes, events,
    create: outputMode => context.YTRifeNativeOutput.create({...options, outputMode}),
    tick(ms) {
      now += ms;
      for (const [id, t] of timers) if (t.due <= now) { timers.delete(id); t.fn(); }
    },
    refresh(time = now) {
      const callbacks = [...animations.values()];
      animations.clear();
      for (const fn of callbacks) fn(time);
    },
    get animationPending() { return animations.size > 0; },
    presented(us) { frameCallback(now, {mediaTime: us / 1e6, presentedFrames: 1, expectedDisplayTime: now + 4}); },
    release: () => resolveWrite()
  };
}

test('direct output paces source PTS, preserves order, and reports a display clock estimate', async () => {
  const f = fixture(), sink = await f.create('lowLatency');
  assert.equal(sink.stats().outputMode, 'lowLatency');
  assert(sink.write({}, 10000000, 16667));
  assert(sink.write({}, 10016667, 16667));
  assert(!sink.write({}, 10016667, 16667));
  f.tick(64);
  assert.deepEqual(f.writes, []);
  f.tick(1);
  assert.deepEqual(f.writes, [10000000]);
  f.presented(10000000);
  assert.equal(Math.round(sink.stats().lagMs), 69);
  f.presented(0); // An unrelated live-stream clock must not be subtracted from the source PTS.
  assert.equal(sink.stats().lagMs, null);
  f.release(); await settle();
  f.tick(17);
  assert.deepEqual(f.writes, [10000000, 10016667]);
  f.events.abort(); await settle();
  assert.equal(sink.canWrite(), false);
  assert(f.frames.every(frame => frame.closed));
  assert.equal(f.video.srcObject, null);
  sink.close();
});

test('direct output bounds retained frames and skips superseded deadlines on a stalled tick', async () => {
  const f = fixture(), sink = await f.create('lowLatency');
  let i = 0;
  while (sink.canWrite() && i < 100) sink.write({}, 10000000 + i++ * 16667, 16667);
  assert(i > 1 && i < 100);
  assert(!sink.write({}, 12000000));
  f.tick(65 + Math.ceil((i - 1) * 16.667) + 5);
  assert.deepEqual(f.writes, [10000000 + (i - 1) * 16667]);
  assert.equal(sink.stats().dropped, i);
  sink.close(); await settle();
  assert(f.frames.every(frame => frame.closed));
});

test('large direct surfaces share a 96 MiB budget, including the frame being written', async () => {
  for (const [width, height, capacity] of [[4096, 2160, 2], [5120, 2880, 1], [6144, 4096, 1]]) {
    const f = fixture({width, height}), sink = await f.create('lowLatency');
    assert.equal(sink.stats().outputMode, 'lowLatency');
    let time = 10000000;
    for (let i = 0; i < capacity; i++, time += 16667) assert(sink.write({}, time));
    const available = sink.waitForSlot(time);
    f.tick(65); // The writer still owns the first surface.
    assert.equal(sink.canWrite(time), false);
    assert.equal(f.frames.filter(frame => !frame.closed).length, capacity);
    f.release();
    assert.equal(await available, true);
    assert(sink.write({}, time));
    assert.equal(f.frames.filter(frame => !frame.closed).length, capacity);
    sink.close();
    assert(f.frames.every(frame => frame.closed));
  }
});

test('an invalid output size or a system without an encoder is marked as a failure that cannot pass', async () => {
  const f = fixture();
  await assert.rejects(f.context.YTRifeNativeOutput.create({video: f.video, width: 1, height: 1080, fps: 60}),
    error => error.permanent === true);
  f.context.VideoEncoder.isConfigSupported = async () => ({supported: false});
  await assert.rejects(f.create('compatibility'), error => error.permanent === true && /encoder/i.test(error.message));
});

test('a new input rate does not end a wait for a surface that is still in use', async () => {
  const f = fixture({width: 5120, height: 2880}), sink = await f.create('lowLatency');
  assert(sink.write({}, 10000000, 16667));
  let result;
  sink.waitForSlot(10016667).then(value => { result = value; });
  sink.setInputFps(24);
  await settle();
  assert.equal(result, undefined);
  f.tick(65); // The first frame goes to the writer and still holds the only surface.
  await settle();
  assert.equal(result, undefined);
  f.release(); await settle();
  assert.equal(result, true);
  assert(sink.write({}, 10016667, 16667));

  // Without a free surface the wait still ends at the deadline.
  let late;
  sink.waitForSlot(10033333).then(value => { late = value; });
  sink.setInputFps(30);
  f.tick(40); await settle();
  assert.equal(late, false);
  sink.close(); await settle();
  assert(f.frames.every(frame => frame.closed));
});

test('a frame larger than 96 MiB switches to compatibility before creating a track', async () => {
  const f = fixture({width: 7680, height: 4320});
  let tracks = 0;
  f.context.MediaStreamTrackGenerator = class { constructor() { tracks++; } };
  const sink = await f.create('lowLatency');
  assert.equal(sink.stats().outputMode, 'compatibility');
  assert.match(sink.stats().outputFallback, /96 MiB/);
  assert.equal(tracks, 0);
  sink.close();
});

test('rebased or ambiguous initial compositor clocks never produce a lag from aliased old PTS', async () => {
  for (const missingFirstCallback of [false, true]) {
    const f = fixture({sourceStart: .25, immediateWrites: true}), sink = await f.create('lowLatency');
    assert(sink.write({}, 250000, 16667));
    f.tick(65); await settle();
    if (!missingFirstCallback) {
      f.presented(0); // First generated PTS was .25s, first displayed time is zero.
      assert.equal(sink.stats().lagMs, null);
    }
    for (let i = 1; i <= 15; i++) {
      const time = 250000 + Math.round(i * 1e6 / 60);
      assert(sink.write({}, time, 16667));
      f.tick(1000 / 60); await settle();
    }
    assert.equal(f.writes.at(-1), 500000);
    f.presented(250000); // The actual .50s frame rebases to the first frame's .25s PTS.
    assert.equal(sink.stats().lagMs, null);
    sink.close();
  }
});

test('5 → 240 FPS uses bounded producer backpressure at quarter speed and double speed', async () => {
  for (const playbackRate of [.25, 2]) {
    const f = fixture({fps: 240, inputFps: 5, playbackRate, immediateWrites: true});
    const sink = await f.create('lowLatency');
    const wallInterval = 200 / playbackRate;
    f.tick(wallInterval);
    let maxQueued = 0;
    const timestamps = Array.from({length: 48}, (_, i) => 10000000 + Math.round(i * 1e6 / 240));
    const produce = (async () => {
      for (const time of timestamps) {
        if (!sink.canWrite(time)) assert(await sink.waitForSlot(time), 'a timely tick should get a slot');
        assert(sink.write({}, time, 4167));
        maxQueued = Math.max(maxQueued, sink.stats().queue);
      }
    })();
    for (let ms = 0; ms < wallInterval + 20; ms++) {
      f.tick(1);
      await settle();
    }
    await produce;
    assert.deepEqual(f.writes, timestamps);
    assert(maxQueued <= 12); // 1080p surfaces in the 96 MiB queue budget.
    sink.close();
    assert(f.frames.every(frame => frame.closed));
  }
});

test('expired presentation deadlines suppress stale frames, and abort wakes a waiting producer', async () => {
  const f = fixture(), sink = await f.create('lowLatency');
  let ts = 10000000;
  while (sink.canWrite(ts)) {
    assert(sink.write({}, ts, 16667));
    ts += 16667;
  }
  const deadline = sink.waitForSlot(ts);
  f.tick(1000);
  assert.equal(await deadline, false);
  assert.equal(sink.canWrite(ts), false);
  assert.equal(sink.write({}, ts), false);
  assert.deepEqual(f.writes, []);

  ts = 11000000;
  while (sink.canWrite(ts)) { assert(sink.write({}, ts)); ts += 16667; }
  const waiting = sink.waitForSlot(ts);
  f.events.abort();
  assert.equal(await waiting, false);
  assert(f.frames.every(frame => frame.closed));
});

test('changing input cadence reschedules the lookahead using the source clock', async () => {
  const f = fixture(), sink = await f.create('lowLatency');
  sink.write({}, 10000000, 16667);
  sink.setInputFps(12);
  f.tick(70);
  assert.deepEqual(f.writes, []);
  sink.setInputFps(30);
  assert.deepEqual(f.writes, [10000000]);
  sink.close(); await settle();
  assert(f.frames.every(frame => frame.closed));
});

test('high-rate sources retain the shorter 45 ms deadline budget', async () => {
  const f = fixture({fps: 120, inputFps: 60, immediateWrites: true});
  const sink = await f.create('lowLatency');
  sink.write({}, 10000000);
  f.tick(44);
  assert.deepEqual(f.writes, []);
  f.tick(1);
  assert.deepEqual(f.writes, [10000000]);
  await settle();
  sink.close();
});

test('the default is compatibility, and unavailable direct output reports why it fell back', async () => {
  const f = fixture();
  f.context.MediaStreamTrackGenerator = undefined;
  const fallback = await f.create('lowLatency');
  assert.equal(fallback.stats().outputMode, 'compatibility');
  assert.match(fallback.stats().outputFallback, /compatibility output is used/);
  fallback.close();
  const compat = await f.create();
  assert.equal(compat.stats().outputMode, 'compatibility');
  assert.equal(compat.stats().outputFallback, null);
  compat.close();
});

// Show the newest written frame at every refresh while a producer keeps the queue full.
// Animation frame timestamps come up to jitterMs before the actual refresh.
// Returns how many frames each refresh advanced by, how many refreshes lay between two frames,
// and for each frame the time on the system clock at which it was shown, less its own time.
// With stalled, no animation frame runs for that many refreshes in every 48.
async function paceAtRefreshes({fps, inputFps, hz, seconds, jitterMs, playbackRate = 1, sourceJitter, stalled = 0}) {
  let seed = 7;
  const jitter = () => (seed = seed * 48271 % 2147483647) / 2147483647 * jitterMs;
  const f = fixture({fps, inputFps, playbackRate, sourceJitter, immediateWrites: true, animationFrames: true});
  const sink = await f.create('lowLatency');
  const period = 1e6 / fps, steps = new Map(), spacing = new Map(), shownAt = [];
  let next = 0, shown, refresh;
  for (let n = 0; n < seconds * hz; n++) {
    let time;
    while (sink.canWrite(time = 10000000 + Math.round(next * period))) { sink.write({}, time, Math.round(period)); next++; }
    f.tick(1000 / hz);
    if (n % 48 >= stalled) f.refresh(f.context.performance.now() - jitter());
    await settle();
    // Skip the start, where the queue is still filling.
    if (n > hz && shown !== undefined) {
      const step = Math.round((f.writes.at(-1) - shown) / period);
      steps.set(step, (steps.get(step) ?? 0) + 1);
      if (step) {
        spacing.set(n - refresh, (spacing.get(n - refresh) ?? 0) + 1);
        shownAt.push({now: f.context.performance.now(),
          late: f.context.performance.now() - (f.writes.at(-1) / 1000 - 10000) / playbackRate});
      }
    }
    if (f.writes.at(-1) !== shown) refresh = n;
    shown = f.writes.at(-1);
  }
  sink.close();
  return {steps, spacing, shownAt};
}

test('refresh-synced pacing adjusts the cadence once per beat despite timestamp jitter near a refresh boundary', async () => {
  const ntsc = 60000 / 1001;
  // 59.94 FPS on a 60 Hz display falls one frame behind every 16.7 s.
  const {steps: slow} = await paceAtRefreshes({fps: ntsc, inputFps: ntsc / 2, hz: 60, seconds: 36, jitterMs: 4});
  assert.deepEqual([...slow.keys()].sort(), [0, 1]);
  assert(slow.get(0) <= 3, `${slow.get(0)} repeated frames`);
  // 119.88 FPS on a 120 Hz display falls one frame behind every 8.3 s.
  const {steps: fast} = await paceAtRefreshes({fps: 2 * ntsc, inputFps: ntsc, hz: 120, seconds: 20, jitterMs: 2});
  assert.deepEqual([...fast.keys()].sort(), [0, 1]);
  assert(fast.get(0) <= 3, `${fast.get(0)} repeated frames`);
  // Twice the refresh rate shows every other frame.
  const {steps: double} = await paceAtRefreshes({fps: 2 * ntsc, inputFps: ntsc, hz: 60, seconds: 20, jitterMs: 4});
  assert.deepEqual([...double.keys()].sort(), [1, 2]);
  assert(double.get(1) <= 3, `${double.get(1)} short steps`);
});

// The media clock against the system clock, in milliseconds, as measured in Chromium on Windows
// while audio plays at 48 kHz: ahead by another 9.5 / 7 ms every 20 ms, then still for 9.5 ms.
const audioClock = now => {
  const phase = now % 160;
  return phase < 150.5 ? Math.floor(phase / 20) * 9.5 / 7 : 160 - phase;
};
// At double speed it stands still for 10 ms, and makes that up at once 40 ms later.
const audioClockDoubleSpeed = now => {
  const phase = now % 160;
  return phase < 110 ? 0 : phase < 120 ? 110 - phase : -10;
};
const spread = frames => Math.max(...frames.map(frame => frame.late)) - Math.min(...frames.map(frame => frame.late));

test('a media clock that wobbles with its audio by more than a refresh leaves the cadence alone', async () => {
  const ntsc = 60000 / 1001;
  // 59.94 FPS on a 240 Hz display takes four refreshes a frame, and a fifth every 4.2 s.
  const normal = await paceAtRefreshes({fps: ntsc, inputFps: ntsc / 2, hz: 240, seconds: 20, jitterMs: 1,
    sourceJitter: audioClock});
  assert.deepEqual([...normal.spacing.keys()].sort(), [4, 5]);
  assert(normal.spacing.get(5) <= 6, `${normal.spacing.get(5)} long frames`);
  // Each frame within a refresh of its time, give or take the millisecond that the clock moves by.
  assert(spread(normal.shownAt) < 1000 / 240 + 2, `frames shown over ${spread(normal.shownAt)} ms`);
  // The same output at double speed takes two refreshes a frame, and a third every 2.1 s.
  const double = await paceAtRefreshes({fps: ntsc, inputFps: ntsc / 2, hz: 240, seconds: 20, jitterMs: 1,
    playbackRate: 2, sourceJitter: audioClockDoubleSpeed});
  assert.deepEqual([...double.spacing.keys()].sort(), [2, 3]);
  assert(double.spacing.get(3) <= 11, `${double.spacing.get(3)} long frames`);
  // 60 Hz has room for the wobble either way.
  const sixty = await paceAtRefreshes({fps: ntsc, inputFps: ntsc / 2, hz: 60, seconds: 36, jitterMs: 4,
    sourceJitter: audioClock});
  assert.deepEqual([...sixty.steps.keys()].sort(), [0, 1]);
  assert(sixty.steps.get(0) <= 3, `${sixty.steps.get(0)} repeated frames`);
});

test('timers that write for late animation frames go by the averaged clock', async () => {
  const ntsc = 60000 / 1001;
  // A refresh takes the frame due within half a refresh. The first timer runs two refreshes after
  // the last animation frame, so a frame that had just missed that one is a refresh and a half late.
  const {shownAt} = await paceAtRefreshes({fps: ntsc, inputFps: ntsc / 2, hz: 240, seconds: 20, jitterMs: 1,
    sourceJitter: audioClock, stalled: 6});
  assert(spread(shownAt) < 2 * 1000 / 240 + 2, `frames shown over ${spread(shownAt)} ms`);
});

test('a media clock that falls behind at once, as when audio stalls, is followed within half a second', async () => {
  const ntsc = 60000 / 1001;
  const stall = now => audioClock(now) - (now >= 8000 ? 40 : 0);
  const {shownAt} = await paceAtRefreshes({fps: ntsc, inputFps: ntsc / 2, hz: 240, seconds: 16, jitterMs: 1,
    sourceJitter: stall});
  const before = shownAt.filter(frame => frame.now < 8000), after = shownAt.filter(frame => frame.now >= 8500);
  const middle = frames => frames.map(frame => frame.late).sort((a, b) => a - b)[frames.length >> 1];
  assert(Math.abs(middle(after) - middle(before) - 40) < 1.5, `moved by ${middle(after) - middle(before)} ms`);
  assert(spread(after) < 1000 / 240 + 2, `frames shown over ${spread(after)} ms`);
});

// Hand over each frame, in order, once it is ready: behind(frame, now) milliseconds after the
// source passed it. An intermediate frame needs the next original, so it is ready later than
// the original that follows it. Returns for each frame shown the time on the system clock,
// less its own time.
async function paceReadyFrames({hz, seconds, behind}) {
  const f = fixture({immediateWrites: true, animationFrames: true});
  const sink = await f.create('lowLatency');
  const period = 1e6 / 60, shownAt = [];
  let next = 0, seen = 0;
  const clock = () => f.context.performance.now();
  for (let n = 0; n < seconds * hz; n++) {
    const refresh = (n + 1) * 1000 / hz;
    for (;;) {
      const ready = Math.max(clock(), next * period / 1000 + behind(next, clock()));
      if (ready > refresh) break;
      f.tick(ready - clock());
      sink.write({}, 10000000 + Math.round(next * period), Math.round(period));
      next++;
    }
    f.tick(refresh - clock());
    f.refresh();
    await settle();
    for (; seen < f.writes.length; seen++) {
      const frame = Math.round((f.writes[seen] - 10000000) / period);
      shownAt.push({now: clock(), frame, original: frame % 2 === 0, late: clock() - (f.writes[seen] - 10000000) / 1000});
    }
  }
  sink.close();
  return shownAt;
}
const intermediatesBehind = ms => frame => frame % 2 ? ms : 20;
const latest = frames => Math.max(...frames.map(frame => frame.late));
const earliest = frames => Math.min(...frames.map(frame => frame.late));

test('frames that are ready later than the wait allows lengthen it, to half a refresh more than they take', async () => {
  for (const hz of [240, 60]) {
    const refresh = 1000 / hz;
    // 70 ms is past the 65 ms wait: the intermediate frames would show late, between originals on time.
    const shown = (await paceReadyFrames({hz, seconds: 8, behind: intermediatesBehind(70)})).filter(frame => frame.now > 4000);
    assert.equal(shown.length, 240, `${hz} Hz: every frame shows`);
    assert(spread(shown) < refresh + 0.5, `${hz} Hz: frames ${spread(shown).toFixed(2)} ms apart in lateness`);
    assert(earliest(shown) > 70 + 4 - 0.5 && latest(shown) < 70 + 4 + refresh + 0.5,
      `${hz} Hz: shown ${earliest(shown).toFixed(1)} to ${latest(shown).toFixed(1)} ms after their time`);
  }
  // Frames that are ready in time leave the wait as it is.
  const early = (await paceReadyFrames({hz: 240, seconds: 8, behind: intermediatesBehind(50)})).filter(frame => frame.now > 4000);
  assert(earliest(early) > 65 - 2.6 && latest(early) < 65 + 2.6, `${earliest(early).toFixed(1)} to ${latest(early).toFixed(1)} ms`);
});

test('a hitch that delays a few frames, or holds up all of them for a second, does not lengthen the wait', async () => {
  // One frame takes 90 ms, and holds up the two after it.
  const stray = (await paceReadyFrames({hz: 240, seconds: 8, behind: frame => frame === 301 ? 90 : frame % 2 ? 50 : 20}))
    .filter(frame => frame.now > 4000);
  assert(!stray.some(frame => frame.frame === 301));
  const others = stray.filter(frame => frame.frame < 301 || frame.frame > 303);
  assert.equal(others.length, 240 - 3);
  assert(latest(others) < 65 + 2.6, `${latest(others).toFixed(1)} ms`);
  // The frames of one second are ready 200 ms late: too late for any wait that is allowed.
  const stalled = (await paceReadyFrames({hz: 240, seconds: 10,
    behind: frame => frame >= 300 && frame <= 360 ? 200 : frame % 2 ? 50 : 20})).filter(frame => frame.now > 7500);
  assert.equal(stalled.length, 150);
  assert(earliest(stalled) > 65 - 2.6 && latest(stalled) < 65 + 2.6,
    `${earliest(stalled).toFixed(1)} to ${latest(stalled).toFixed(1)} ms`);
});

test('the wait grows by at most one input interval', async () => {
  const shown = (await paceReadyFrames({hz: 240, seconds: 8, behind: intermediatesBehind(100)})).filter(frame => frame.now > 4000);
  const limit = 65 + 1000 / 30;
  // The intermediate frames are then still late, by less than a frame, and show as they come.
  assert(shown.some(frame => !frame.original));
  assert(latest(shown.filter(frame => !frame.original)) < 100 + 2 * 1000 / 240 + 0.5);
  assert(earliest(shown) > limit - 2.6, `${earliest(shown).toFixed(1)} ms`);
});

test('the wait shortens again, slowly, after frames have been ready sooner for a minute', async () => {
  // The intermediate frames take 70 ms from the third to the eighth second, and 40 ms otherwise.
  const shown = await paceReadyFrames({hz: 120, seconds: 82,
    behind: (frame, now) => frame % 2 ? (now > 2500 && now < 8000 ? 70 : 40) : 20});
  const between = (from, to) => shown.filter(frame => frame.now > from && frame.now <= to);
  const refresh = 1000 / 120, long = 70 + refresh / 2 + 4;
  // Chromium's own half-minute swing has to come round before the wait can be taken back.
  const held = between(9000, 60000);
  assert(earliest(held) > long - refresh / 2 - 0.5 && latest(held) < long + refresh / 2 + 0.5,
    `held at ${earliest(held).toFixed(1)} to ${latest(held).toFixed(1)} ms`);
  const back = between(78000, 82000);
  assert(earliest(back) > 65 - refresh / 2 - 0.5 && latest(back) < 65 + refresh / 2 + 0.5,
    `back at ${earliest(back).toFixed(1)} to ${latest(back).toFixed(1)} ms`);
  // On the way, no frame is left out and none shows more than a refresh off its neighbours.
  const falling = between(60000, 78000);
  assert(falling.length >= 18 * 60);
  for (let i = 1; i < falling.length; i++) {
    assert.equal(falling[i].frame, falling[i - 1].frame + 1);
    assert(Math.abs(falling[i].late - falling[i - 1].late) < refresh + 0.5, `step at ${falling[i].now.toFixed(0)} ms`);
  }
});

test('hidden pages and stalled animation frames still write frames from timers', async () => {
  const hidden = fixture({animationFrames: true});
  hidden.context.document.visibilityState = 'hidden';
  const sink = await hidden.create('lowLatency');
  assert(sink.write({}, 10000000, 16667));
  hidden.tick(65);
  assert.deepEqual(hidden.writes, [10000000]);
  assert(!hidden.animationPending);
  sink.close();

  const stalled = fixture({animationFrames: true}), waiting = await stalled.create('lowLatency');
  assert(waiting.write({}, 10000000, 16667));
  for (let ms = 0; ms < 60; ms += 5) stalled.tick(5);
  assert(stalled.animationPending);
  assert.deepEqual(stalled.writes, []);
  for (let ms = 0; ms < 20; ms += 5) stalled.tick(5);
  assert.deepEqual(stalled.writes, [10000000]);
  stalled.release(); await settle();
  // A later animation frame returns to refresh-synced writes.
  assert(waiting.write({}, 10033333, 16667));
  assert(stalled.animationPending);
  stalled.refresh();
  for (let ms = 0; ms < 25; ms += 5) stalled.tick(5);
  assert.deepEqual(stalled.writes, [10000000]);
  assert(stalled.animationPending);
  stalled.refresh();
  assert.deepEqual(stalled.writes, [10000000, 10033333]);
  stalled.release(); await settle();
  waiting.close(); await settle();
  assert(stalled.frames.every(frame => frame.closed));
});
