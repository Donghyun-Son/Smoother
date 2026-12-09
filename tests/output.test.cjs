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

function fixture({fps = 60, inputFps = 30, playbackRate = 1, immediateWrites = false, sourceStart = 10,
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
  const sourceVideo = {get currentTime() { return sourceStart + playbackRate * (now + sourceJitter()) / 1000; }};
  const options = {video, sourceVideo, width: 1920, height: 1080, fps, inputFps, playbackRate, signal: events.signal};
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
async function paceAtRefreshes({fps, inputFps, hz, seconds, jitterMs}) {
  let seed = 7;
  const jitter = () => (seed = seed * 48271 % 2147483647) / 2147483647 * jitterMs;
  const f = fixture({fps, inputFps, immediateWrites: true, animationFrames: true});
  const sink = await f.create('lowLatency');
  const period = 1e6 / fps, steps = new Map();
  let next = 0, shown;
  for (let n = 0; n < seconds * hz; n++) {
    let time;
    while (sink.canWrite(time = 10000000 + Math.round(next * period))) { sink.write({}, time, Math.round(period)); next++; }
    f.tick(1000 / hz);
    f.refresh(f.context.performance.now() - jitter());
    await settle();
    // Skip the start, where the queue is still filling.
    if (n > hz && shown !== undefined) {
      const step = Math.round((f.writes.at(-1) - shown) / period);
      steps.set(step, (steps.get(step) ?? 0) + 1);
    }
    shown = f.writes.at(-1);
  }
  sink.close();
  return steps;
}

test('refresh-synced pacing adjusts the cadence once per beat despite timestamp jitter near a refresh boundary', async () => {
  const ntsc = 60000 / 1001;
  // 59.94 FPS on a 60 Hz display falls one frame behind every 16.7 s.
  const slow = await paceAtRefreshes({fps: ntsc, inputFps: ntsc / 2, hz: 60, seconds: 36, jitterMs: 4});
  assert.deepEqual([...slow.keys()].sort(), [0, 1]);
  assert(slow.get(0) <= 3, `${slow.get(0)} repeated frames`);
  // 119.88 FPS on a 120 Hz display falls one frame behind every 8.3 s.
  const fast = await paceAtRefreshes({fps: 2 * ntsc, inputFps: ntsc, hz: 120, seconds: 20, jitterMs: 2});
  assert.deepEqual([...fast.keys()].sort(), [0, 1]);
  assert(fast.get(0) <= 3, `${fast.get(0)} repeated frames`);
  // Twice the refresh rate shows every other frame.
  const double = await paceAtRefreshes({fps: 2 * ntsc, inputFps: ntsc, hz: 60, seconds: 20, jitterMs: 4});
  assert.deepEqual([...double.keys()].sort(), [1, 2]);
  assert(double.get(1) <= 3, `${double.get(1)} short steps`);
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
