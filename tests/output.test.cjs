'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {text} = require('./helpers/text.cjs');

const direct = readFileSync(join(__dirname, '..', 'content/output/direct-output.js'), 'utf8');
const output = readFileSync(join(__dirname, '..', 'content/output/native-output.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture({width = 1920, height = 1080, fps = 60, inputFps = 30, playbackRate = 1, immediateWrites = false, sourceStart = 10,
  animationFrames = false, sourceJitter = () => 0, source} = {}) {
  let now = 0, timerId = 0, frameCallback, streamSource, resolveWrite;
  const animations = new Map();
  const frames = [], writes = [], writtenAt = [], timers = new Map(), events = new AbortController();
  const writer = {
    closed: new Promise(() => {}),
    write(frame) {
      writes.push(frame.timestamp);
      writtenAt.push(now);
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
  // source, if given, is the source position in media milliseconds at a time on the system clock.
  const sourceVideo = {get currentTime() {
    return source ? source(now) / 1000 : sourceStart + playbackRate * (now + sourceJitter(now)) / 1000;
  }};
  const options = {video, sourceVideo, width, height, fps, inputFps, playbackRate, signal: events.signal};
  return {
    context, video, frames, writes, writtenAt, events, sourceVideo,
    get now() { return now; },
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

// Like Playback, finish the current pair in order and keep only one newer original.
// Even an immediate writer and free inference lose pairs if the wait fills the three
// surfaces for longer than that pending original can stay in the producer.
async function pace4K(delay, {hz = 240, steps = 2, speedUp = true, passThrough = false} = {}) {
  const media = ms => 10000 + ms + (speedUp ? Math.min(4000, Math.max(0, ms - 1000)) : 0);
  const fps = 60 * steps;
  const f = fixture({width: 3840, height: 2160, fps, inputFps: 60, source: media,
    immediateWrites: true, animationFrames: true});
  const sink = await f.create('lowLatency');
  let next = 0, pending = null, previous = null, work = null, lost = 0;
  async function drain() {
    while (pending !== null) {
      const n = pending;
      pending = null;
      const originalsOnly = passThrough && f.now >= 1000 && f.now < 5000;
      const first = !originalsOnly && previous !== null && n === previous + 1 ? steps * previous + 1 : steps * n;
      for (let tick = first; tick <= steps * n; tick++) {
        const ts = 10000000 + Math.round(tick * 1e6 / fps);
        if (sink.canWrite(ts) || await sink.waitForSlot(ts)) sink.write({}, ts);
      }
      previous = n;
    }
  }
  const base = [];
  for (let refresh = 0; refresh < 6 * hz; refresh++) {
    const now = refresh * 1000 / hz;
    f.tick(now - f.now);
    if (speedUp && (now === 1000 || now === 5000)) sink.setPlaybackRate(now === 1000 ? 2 : 1);
    if (now === 2000) sink.setInputFps(60); // The same cadence should keep the fit.
    if (media(now - delay(now)) >= 10000 + next * 1000 / 60 - 1e-6) {
      if (pending !== null && now > 1500 && now < 5000) lost++;
      pending = next++;
      work ??= drain().finally(() => { work = null; });
    }
    f.refresh();
    await settle();
    assert(sink.stats().queue <= 3);
    base.push(sink.stats().baseLeadMs);
  }
  sink.close();
  await work;
  assert(f.frames.every(frame => frame.closed));
  return {lost, base, count: (from, to) => f.writtenAt.filter(t => t >= from && t < to).length};
}

test('4K direct output leaves room for the next original at 2x without retaining more surfaces', async () => {
  for (const delay of [0, 25]) {
    const {lost, base, count} = await pace4K(() => delay);
    assert.equal(lost, 0, 'the pending original was overwritten at 2x');
    assert.equal(base[200], 45);
    assert.equal(base.at(-1), 45);
    if (delay === 25) assert(base.every(ms => ms === 45));
    assert(count(1500, 5000) >= 838, 'all but two of 840 frames written at 2x');
  }
});

test('4K direct output recovers when source frames start arriving later than the shortened wait', async () => {
  for (const ramp of [0, 500]) {
    const {base, count} = await pace4K(now => now < 2000 ? 0 : ramp ? 32 * Math.min(1, (now - 2000) / ramp) : 32);
    assert(base[450] < 30, 'the queue shortened its wait at 2x');
    for (let t = 2500; t < 5000; t += 500) {
      assert(count(t, t + 500) >= 118, `${count(t, t + 500)} frames at ${t} ms after a ${ramp} ms ramp`);
    }
    assert(count(5500, 6000) >= 59, 'normal playback resumes');
  }
});

test('4K direct output keeps every original at 120 Hz during 2x pass-through', async () => {
  for (const delay of [5, 10]) {
    const {count} = await pace4K(() => delay, {hz: 120, passThrough: true});
    assert.equal(count(1500, 3000), 180);
  }
});

test('4K direct output keeps a steady 60 to 180 FPS cadence on a 180 Hz display', async () => {
  for (const delay of [0, 4]) {
    const {count} = await pace4K(() => delay, {hz: 180, steps: 3, speedUp: false});
    assert.equal(count(1000, 5000), 720);
  }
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

// A source clock at 10 s that changes rate: each change [at, rate, rampMs] goes from the rate
// before to the new one evenly over rampMs, or at once without one, in media milliseconds.
function changingClock(initial, changes) {
  return now => {
    let ms = 10000 + initial * now, before = initial;
    for (const [at, rate, ramp = 0] of changes) {
      const t = now - at;
      if (t > 0) ms += (rate - before) * (t < ramp ? t * t / (2 * ramp) : t - ramp / 2);
      before = rate;
    }
    return ms;
  };
}
const ticks = async (f, ms) => { for (let i = 0; i < ms; i++) { f.tick(1); await settle(); } };

test('after a change of playback rate the queued frames come due at the new pace, and none is dropped', async () => {
  const f = fixture({immediateWrites: true, source: changingClock(1, [[100, 2]])});
  const sink = await f.create('lowLatency');
  const times = Array.from({length: 12}, (_, i) => 10000000 + i * 16667);
  for (const time of times) assert(sink.write({}, time, 16667));
  await ticks(f, 100);
  assert.deepEqual(f.writes, times.slice(0, 3));
  sink.setPlaybackRate(2);
  await ticks(f, 200);
  assert.deepEqual(f.writes, times);
  assert.equal(sink.stats().dropped, 0);
  // The picture goes on at 1x, 65 ms behind the source, until the wait has moved from 32.5 ms to
  // the 61.7 ms allowed at 2x, by half a millisecond a millisecond: 58.3 ms after the change.
  // From then on it plays at 2x, 61.7 ms behind, a frame every 8.3 ms.
  const end = 100 + (61.667 - 32.5) / 0.5;
  const due = ts => ts <= end - 65 ? ts + 65 : end + (ts - (end - 65)) / 2;
  for (let i = 3; i < times.length; i++) {
    const at = due((times[i] - 10000000) / 1000);
    assert(Math.abs(f.writtenAt[i] - at) <= 1.5, `frame ${i} written at ${f.writtenAt[i]} ms, due at ${at.toFixed(1)}`);
  }
  sink.close();
});

// Write frames 1/480 s of media apart as the source reaches them, show them at the refreshes of
// a 240 Hz display, and change the rate at the times of calls ([at, rate]). Returns for each
// refresh the media time of the frame on screen, and when a frame went out at it, the source
// position that the output went by and the true one.
async function clockAcrossRates({changes, calls, seconds, wobble = () => 0}) {
  const hz = 240, period = 1e6 / 480, clock = changingClock(1, changes), source = now => clock(now) + wobble(now);
  const f = fixture({animationFrames: true, source});
  const log = [];
  let shown = null, sourceMs = null;
  const paced = f.context.NativeRifeDirectOutput.createPaced({sourceVideo: f.sourceVideo, width: 1920, height: 1080,
    fps: 480, inputFps: 30, capacity: 96,
    deliver(frame, timing) { shown = frame.timestamp / 1000; sourceMs = timing.sourceMs; }});
  const pending = [...calls];
  let next = 0;
  for (let n = 1; n <= seconds * hz; n++) {
    while (10000000 + next * period <= source(f.now) * 1000 + 20000 && paced.canWrite()) {
      paced.write({}, 10000000 + Math.round(next * period), Math.round(period));
      next++;
    }
    const refresh = n * 1000 / hz;
    while (pending.length && pending[0][0] <= refresh) {
      const [at, rate] = pending.shift();
      f.tick(at - f.now);
      paced.setPlaybackRate(rate);
    }
    f.tick(refresh - f.now);
    sourceMs = null;
    f.refresh();
    await settle();
    log.push({now: f.now, shown, sourceMs, actual: clock(f.now)});
  }
  paced.close();
  return log;
}

test('the picture goes on without a stop or a leap across a change of rate, and the clock follows within 150 ms',
  async () => {
    // The media clock changes pace over 40 ms, as audio does, and ratechange comes 10 ms in; also
    // with the audio wobble, 1.5x → 2x → 1.5x 30 ms apart as a hold let go at once, and 2x → 0.5x.
    // Chromium's own clock goes on at the old pace for 80 ms after ratechange, then takes 20 ms.
    for (const {changes, calls, wobble} of [
      {changes: [[2000, 2, 40], [4000, 1, 40]], calls: [[2010, 2], [4010, 1]]},
      {changes: [[2000, 2, 40], [4000, 1, 40]], calls: [[2010, 2], [4010, 1]], wobble: audioClock},
      {changes: [[1000, 1.5], [2000, 2, 40], [2030, 1.5, 40]], calls: [[1000, 1.5], [2010, 2], [2040, 1.5]]},
      {changes: [[2000, 2, 40], [4000, 0.5, 40]], calls: [[2010, 2], [4010, 0.5]]},
      {changes: [[2080, 2, 20], [4080, 1, 20]], calls: [[2000, 2], [4000, 1]]}
    ]) {
      const log = (await clockAcrossRates({changes, calls, seconds: 5, wobble})).filter(entry => entry.now > 500);
      const rateAt = now => changes.filter(([at]) => at <= now).at(-1)?.[1] ?? 1;
      const label = JSON.stringify(calls);
      // The frame on screen moves on at every refresh or every other one, at 0.5x every third:
      // 2.1 ms of media a frame and 4.2 ms a refresh. It never moves more than the source
      // does in a refresh at the faster rate, two frames, and the 2 ms of display time a refresh
      // by which the estimate of the clock may move.
      let still = 0;
      for (let i = 1; i < log.length; i++) {
        const [a, b] = [log[i - 1], log[i]], fastest = Math.max(rateAt(a.now - 200), rateAt(b.now));
        still = b.shown === a.shown ? still + 1 : 0;
        assert(still <= (fastest < 1 || rateAt(b.now) < 1 ? 2 : 1), `${label}: the picture stood still at ${b.now.toFixed(1)} ms`);
        const leap = b.shown - a.shown;
        assert(leap <= fastest * 1000 / 240 + 2 * 1000 / 480 + 2 * fastest,
          `${label}: the picture leapt ${leap.toFixed(1)} ms at ${b.now.toFixed(1)} ms`);
      }
      // From 150 ms after each change of the clock, it reads the source to within a millisecond
      // of display time.
      for (const [i, [at, , ramp = 0]] of changes.entries()) {
        const end = changes[i + 1]?.[0] ?? Infinity;
        for (const entry of log.filter(e => e.sourceMs !== null && e.now > at + ramp + 150 && e.now < Math.min(end, at + 1000))) {
          if (wobble) continue;
          const off = Math.abs(entry.sourceMs - entry.actual) / rateAt(entry.now);
          assert(off < 1, `${label}: ${off.toFixed(2)} ms off at ${entry.now.toFixed(1)} ms`);
        }
      }
    }
  });

test('1x → 2x → 1x within a second shows every frame and leaves the wait where it was', async () => {
  const f = fixture({immediateWrites: true, source: changingClock(1, [[3000, 2], [3400, 1]])});
  const sink = await f.create('lowLatency');
  const source = f.sourceVideo;
  let next = 0;
  const write = () => {
    while (10000000 + next * 16667 <= source.currentTime * 1e6 + 5000) assert(sink.write({}, 10000000 + next++ * 16667, 16667));
  };
  for (let ms = 0; ms < 3000; ms++) { write(); f.tick(1); await settle(); }
  assert.equal(sink.stats().leadMs, 65);
  sink.setPlaybackRate(2);
  // The picture holds its place: 65 ms at 1x are 32.5 ms at 2x, moving to the 61.7 ms allowed there.
  assert.equal(sink.stats().leadMs, 32.5);
  for (let ms = 0; ms < 400; ms++) { write(); f.tick(1); await settle(); }
  const before = sink.stats().leadMs;
  assert(Math.abs(before - (45 + 1000 / 60)) < 1e-9, `${before} ms at 2x`);
  sink.setPlaybackRate(1);
  assert(Math.abs(sink.stats().leadMs - 2 * before) < 1e-9);
  for (let ms = 0; ms < 3000; ms++) { write(); f.tick(1); await settle(); }
  assert.equal(sink.stats().leadMs, 65);
  assert.equal(sink.stats().dropped, 0);
  assert.deepEqual(f.writes, Array.from({length: f.writes.length}, (_, i) => 10000000 + i * 16667));
  assert(f.writes.length > 6000 / 16.667 - 10);
  sink.close();
});

test('the lag of the low-latency track counts the time to its display at the rate in effect', async () => {
  const f = fixture({immediateWrites: true}), sink = await f.create('lowLatency');
  assert(sink.write({}, 10000000, 16667));
  f.tick(65); await settle();
  f.presented(10000000);
  assert.equal(Math.round(sink.stats().lagMs), 69);
  sink.setPlaybackRate(2);
  f.presented(10000000);
  // 65 ms of source time since the frame's own, and the 4 ms to its display count twice.
  assert.equal(Math.round(sink.stats().lagMs), 73);
  sink.close();
});

test('an invalid playback rate is refused and an unchanged one changes nothing', async () => {
  for (const mode of ['lowLatency', 'compatibility']) {
    const f = fixture(), sink = await f.create(mode);
    for (const rate of [0, -1, NaN, Infinity, undefined, '2']) {
      assert.throws(() => sink.setPlaybackRate(rate), {name: 'RangeError'}, `${mode}: ${rate}`);
    }
    if (mode === 'compatibility') {
      let sets = 0;
      Object.defineProperty(f.video, 'playbackRate', {get: () => 1, set() { sets++; }});
      sink.setPlaybackRate(1);
      assert.equal(sets, 0);
    } else {
      assert(sink.write({}, 10000000, 16667));
      f.tick(30);
      sink.setPlaybackRate(1);
      assert.equal(sink.stats().leadMs, 65);
      f.tick(34);
      assert.deepEqual(f.writes, []);
      f.tick(1);
      assert.deepEqual(f.writes, [10000000]);
    }
    sink.close();
  }
});

// When a source clock reaches a media time, in milliseconds since 10 s of media.
const passedAt = (clock, ms) => {
  let low = 0, high = 1e6;
  while (high - low > 1e-6) { const mid = (low + high) / 2; if (clock(mid) - 10000 < ms) low = mid; else high = mid; }
  return high;
};
// The GPU stream's shortest wait with 8 ms of render time.
// The GPU stream's shortest wait, with the render time of state.cost as gpu-frames.js measures it.
const gpuBaseLeadFor = state => (input, output) => {
  const ratio = input / output, steps = Math.round(ratio);
  return Math.max(30, (steps >= 1 && Math.abs(ratio - steps) < 0.01 ? input - output : input) + state.cost + 10);
};
const gpuBaseLead = gpuBaseLeadFor({cost: 8});
// The frames of a 30 FPS source at 60 FPS, as the controller writes them: for each original the
// frame between it and the one before, if that one came a source frame earlier, then the
// original, both ready a fixed processing time after the source presented the original.
// originals: [{ms, at}], media time and when the source presented it.
function framesFrom(originals, processingMs) {
  const frames = [];
  for (const [i, {ms, at}] of originals.entries()) {
    const ready = at + processingMs, before = originals[i - 1]?.ms;
    if (Math.abs(ms - before - 1000 / 30) < 0.01) frames.push({ready, ts: 10000000 + Math.round((ms - 1000 / 60) * 1000)});
    frames.push({ready, ts: 10000000 + Math.round(ms * 1000)});
  }
  return frames;
}
// The source presents each original as its clock passes it.
const onClock = (clock, seconds) => Array.from({length: seconds * 30}, (_, k) =>
  ({ms: k * 1000 / 30, at: passedAt(clock, k * 1000 / 30)}));

// Write the frames as they are ready, change the rate at the calls ([at, rate], or [at, action]
// for an action on the output), and show the frames at the refreshes of a 240 Hz display. Returns the frames shown, those refused, and the
// wait in effect at each refresh.
async function paceReady({clock, frames, calls, baseLead, seconds, hz = 240, fps = 60, inputFps = 30}) {
  const f = fixture({animationFrames: true, source: clock});
  const shown = [], refused = [], waits = [];
  const paced = f.context.NativeRifeDirectOutput.createPaced({sourceVideo: f.sourceVideo, width: 1920, height: 1080,
    fps, inputFps, capacity: 24, baseLead, deliver(frame) { shown.push({now: f.now, ts: frame.timestamp}); }});
  const pending = [...calls];
  let next = 0;
  for (let n = 1; n <= seconds * hz; n++) {
    const refresh = n * 1000 / hz;
    for (;;) {
      const at = Math.max(f.now, frames[next]?.ready ?? Infinity), call = pending[0]?.[0] ?? Infinity;
      if (Math.min(at, call) > refresh) break;
      if (call <= at) {
        f.tick(call - f.now);
        const action = pending.shift()[1];
        if (typeof action === 'function') action(paced);
        else paced.setPlaybackRate(action);
        continue;
      }
      f.tick(at - f.now);
      const {ts} = frames[next++];
      if (!paced.write({}, ts, 16667)) refused.push({now: f.now, ts});
    }
    f.tick(refresh - f.now);
    f.refresh();
    await settle();
    waits.push({now: f.now, leadMs: paced.stats().leadMs, lateMs: paced.stats().lateMs});
  }
  paced.close();
  return {shown, refused, waits};
}
// The longest time without a new frame on screen, between two times.
const longestGap = (shown, from, to) => {
  const inside = shown.filter(frame => frame.now >= from && frame.now <= to);
  return Math.max(...inside.slice(1).map((frame, i) => frame.now - inside[i].now));
};

test('frames ready a while after the source passed them are not refused across 1x → 2x, nor does the picture stall',
  async () => {
    // The source clock goes to 2x at 4 s, as video without audio does, and ratechange comes 5 ms
    // later. 35 ms of processing makes the GPU stream wait 58 ms at 1x, as measured in Chromium;
    // at 2x the frames between originals are then ready 43 ms after the source passed them.
    // Taking the new pace at once would show them after 29 ms: they would be refused as past due.
    const clock = changingClock(1, [[4000, 2]]), frames = framesFrom(onClock(clock, 6), 35);
    for (const baseLead of [gpuBaseLead, undefined]) {
      const {shown, refused, waits} = await paceReady({clock, frames, calls: [[4005, 2]], baseLead, seconds: 6});
      // Until the wait has settled, three seconds in, the frames between originals come too late.
      assert.deepEqual(refused.filter(frame => frame.now > 3500), []);
      const after = shown.filter(frame => frame.now > 3500);
      assert(after.length > 2.5 * 60);
      for (let i = 1; i < after.length; i++) {
        assert.equal(Math.round((after[i].ts - after[i - 1].ts) * 60 / 1e6), 1);
      }
      // Never longer than one output period at the old pace, give or take a refresh.
      assert(longestGap(shown, 3500, 6000) <= 1000 / 60 + 1000 / 240 + 0.01, `${longestGap(shown, 3500, 6000)} ms`);
      // Within the waits allowed at 2x: up to 46.7 ms for the GPU stream, 61.7 ms for the track.
      assert(waits.at(-1).leadMs <= (baseLead ? 30 : 45) + 1000 / 60 + 1e-9, `${waits.at(-1).leadMs} ms at 2x`);
    }
  });

// The page's video around the first 1x → 2x of nine runs in Chromium 156 (GPU stream, headless,
// low latency), from ratechange on: [ms after it, media time of the frame presented,
// currentTime then], both in ms of media from the first frame. The clock reads 15 ms ahead at
// once, then goes on at about the old pace for 80 to 90 ms; the video goes on at the old pace for
// 75 to 90 ms, presenting each frame 30 to 40 ms after the clock passed it, then skips 100 to
// 133 ms of media to a frame up to 36 ms ahead of the clock, and in six of the runs skips 67 ms
// more 26 to 37 ms later.
const measuredSkips = [
  [[-63.4, 0, 41.8], [-25.9, 33.3, 70.2], [3.3, 66.7, 115.1], [36.6, 100, 147.8], [74.3, 133.3, 188.2],
    [107.5, 266.7, 245.5], [136.6, 300, 283.4], [161.5, 333.3, 333.4], [174.1, 366.7, 358.4], [195, 400, 400.1]],
  [[-72.7, 0, 19], [-43.6, 33.3, 39.7], [-10.2, 66.7, 74.9], [27.3, 100, 124.8], [60.7, 133.3, 163.2],
    [89.8, 166.7, 199.7], [123.2, 266.7, 249.3], [148.2, 300, 295.1], [164.7, 333.3, 329.2], [185.7, 366.7, 370.1]],
  [[-55.1, 0, 39.6], [-21.9, 33.3, 74.1], [11.4, 66.7, 118.6], [40.7, 100, 158.2], [78.1, 200, 201.1],
    [107.3, 266.7, 230.4], [140.6, 300, 299.2], [161.5, 333.3, 338.3], [174, 366.7, 362.3], [190.7, 400, 396.7]],
  [[-47.7, 0, 29], [-14.3, 33.3, 63.8], [19, 66.7, 100.6], [48.1, 100, 131.7], [85.6, 133.3, 182.9],
    [119, 266.7, 239.4], [156.5, 300, 295.1], [173.2, 333.3, 328.4], [189.8, 366.7, 361.9], [206.6, 400, 395.3]],
  // Round five: three headed runs, headless and low latency. The video skips 100 ms of media and
  // then, 26 to 37 ms later, 67 ms more to a frame 20 to 25 ms ahead of the clock.
  [[-54.4, 0, 21.1], [-25.2, 33.3, 52], [8.1, 66.7, 102.4], [41.4, 100, 131.2], [74.8, 133.3, 165.6],
    [108.2, 233.3, 205], [145.6, 300, 275.7], [170.6, 333.3, 325.6], [187.3, 366.7, 358], [208.1, 400, 400.9]],
  [[-60.8, 0, 25.3], [-27.5, 33.3, 61.4], [5.8, 66.7, 109.7], [39.2, 100, 139.9], [76.6, 133.3, 179],
    [110, 233.3, 230.2], [143.3, 300, 297], [164.2, 333.3, 338.8], [180.8, 366.7, 363.8], [201.7, 400, 394.3]],
  [[-47.2, 0, 13.3], [-13.9, 33.3, 49.7], [19.5, 66.7, 102.6], [52.8, 100, 126], [90.3, 133.3, 168.2],
    [119.4, 233.3, 223.8], [152.8, 300, 289.5], [173.6, 333.3, 329.6], [194.5, 366.7, 372.3], [219.5, 400, 402.2]],
  [[-56.1, 0, 33.6], [-27, 33.3, 65.8], [10.5, 66.7, 111.9], [39.7, 100, 136.9], [73, 133.3, 171.6],
    [110.5, 233.3, 232.5], [139.6, 300, 291.1], [173, 333.3, 337.6], [185.5, 366.7, 361.7], [206.3, 400, 404.3]],
  [[-46.8, 0, 28.3], [-13.5, 33.3, 64.4], [19.8, 66.7, 113.1], [53.1, 100, 149.9], [90.7, 133.3, 178.2],
    [119.8, 233.3, 225], [153.1, 300, 288.8], [178.1, 333.3, 338.6], [190.6, 366.7, 363.5], [207.3, 400, 397.3]],
  // Round six, three headed runs. In the first and third the wait before the change was 72 and
  // 68 ms, and the frames of the next 135 and 112 ms were refused.
  [[-69.2, 0, 37.5], [-31.6, 33.3, 78.3], [-2.5, 66.7, 106.2], [35, 100, 157.6], [68.4, 133.3, 186.9],
    [97.5, 166.7, 222.1], [135, 300, 297.3], [164.2, 333.3, 334.5], [176.7, 366.7, 360.3], [193.4, 400, 393.8]],
  [[-66.3, 0, 11.2], [-32.9, 33.3, 48.7], [0.4, 66.7, 93.4], [33.7, 100, 117.2], [67.1, 133.3, 155.7],
    [104.6, 233.3, 215.6], [133.8, 300, 274.1], [171.3, 333.3, 328.8], [192, 366.7, 370.7], [204.6, 400, 395.8]],
  [[-63.7, 0, 40.5], [-26.2, 33.3, 80.4], [7.2, 66.7, 124.6], [40.5, 100, 156.6], [69.6, 133.3, 182.4],
    [107.2, 266.7, 248.2], [140.4, 333.3, 314.8], [173.8, 366.7, 361.4], [190.5, 400, 395], [207.2, 433.3, 428.4]]
];

test('the frame after the source\'s own skip at a change of rate shows as it comes, not a wait later', async () => {
  // Ratechange at 4 s. Before the measured stretch the clock runs at 1x and the video presents
  // each frame as long after the clock passed it as the first measured one; after it, at 2x and
  // as long after as the last one. The frames are written 1 ms after they are presented, as
  // measured. As the controller does, the output gets the cadence it has at the change, and the
  // GPU stream's render time, 8 ms as assumed at first, is 4 ms by then.
  for (const [run, measured] of measuredSkips.entries()) {
    // The media times are whole source frames of 1/30 s.
    const rows = measured.map(([rel, m, cur]) => [rel, Math.round(m * 30 / 1000) * 1000 / 30, cur]);
    const [first, last] = [rows[0], rows.at(-1)];
    const reading = rel => {
      if (rel <= first[0]) return first[2] + rel - first[0];
      if (rel >= last[0]) return last[2] + 2 * (rel - last[0]);
      const i = rows.findIndex(row => row[0] > rel), [a, b] = [rows[i - 1], rows[i]];
      return a[2] + (b[2] - a[2]) * (rel - a[0]) / (b[0] - a[0]);
    };
    const clock = now => 10000 + 4000 + reading(now - 4000);
    const originals = [];
    for (let k = Math.ceil((4000 + first[1] - 500) * 30 / 1000); k >= 1; k--) {
      const ms = 4000 + first[1] - k * 1000 / 30;
      if (ms >= 0) originals.push({ms, at: passedAt(clock, ms + first[2] - first[1])});
    }
    for (const [rel, m] of rows) originals.push({ms: 4000 + m, at: 4000 + rel});
    for (let k = 1; k < 30; k++) {
      const ms = 4000 + last[1] + k * 1000 / 30;
      originals.push({ms, at: passedAt(clock, ms + last[2] - last[1])});
    }
    const frames = framesFrom(originals, 1);
    const sourceGap = Math.max(...rows.slice(1).map((row, i) => row[0] - rows[i][0]));
    for (const gpu of [true, false]) {
      const label = `run ${run + 1}, ${gpu ? 'GPU stream' : 'track'}`;
      const render = {cost: 8}, baseLead = gpu ? gpuBaseLeadFor(render) : undefined;
      const {shown, refused} = await paceReady({clock, frames, baseLead, seconds: 5,
        calls: [[1000, () => { render.cost = 4; }], [4000, paced => paced.setInputFps(30)], [4000, 2]]});
      assert.deepEqual(refused.filter(frame => frame.now > 3500), [], label);
      // No longer than the source's own longest gap, an output frame and the 1 ms it takes to
      // write a frame, where it was 62.5 to 91.7 ms here before the picture caught up with both
      // skips and kept its own pace after them, as it was measured: 62.4 to 75.1 ms.
      const gap = longestGap(shown, 3700, 4600);
      const bound = Math.max(sourceGap, 1000 / 30) + 1000 / 60 + 1;
      assert(gap <= bound, `${label}: ${gap.toFixed(1)} ms`);
      // Every frame written from the skip on shows, in order.
      const from = 10000000 + (4000 + rows.find((row, i) => i && row[1] - rows[i - 1][1] > 50)[1]) * 1000 - 1;
      assert.deepEqual(shown.filter(frame => frame.ts >= from).map(frame => frame.ts),
        frames.filter(frame => frame.ts >= from && frame.ts <= shown.at(-1).ts).map(frame => frame.ts), label);
    }
  }
});

test('the same cadence keeps the wait that late frames asked for when the render time has moved; a new one measures again',
  async () => {
    // Frames between originals ready 47 ms after the source passed the next original: with 12 ms
    // of render time at first the GPU stream waits about 70 ms at 1x, out of 38.7 to 72 ms. By
    // 3.5 s the render time is 8 ms, which makes the shortest wait 34.7 ms. The controller then
    // passes the cadence it has, and at 3.6 s the rate changes, as video without audio does.
    const clock = changingClock(1, [[3600, 2]]), render = {cost: 12};
    const frames = framesFrom(onClock(clock, 6), 47);
    const looks = {};
    const look = name => paced => { looks[name] = {...paced.stats()}; };
    const {refused, waits} = await paceReady({clock, frames, baseLead: gpuBaseLeadFor(render), seconds: 6, calls: [
      [3500, look('before')], [3500, paced => { render.cost = 8; paced.setInputFps(30); }], [3500, look('same cadence')],
      [3600, 2], [3600, look('rate')], [5000, look('2x')], [5000, paced => paced.setInputFps(24)], [5000, look('new cadence')]]});
    assert(looks.before.leadMs > 65, `${looks.before.leadMs} ms`);
    // Neither the same cadence nor the change of rate takes the wait or what it was measured from.
    assert.equal(looks['same cadence'].leadMs, looks.before.leadMs);
    assert.equal(looks['same cadence'].lateMs, looks.before.lateMs);
    assert.equal(looks['same cadence'].baseLeadMs, 1000 / 30 - 1000 / 60 + 8 + 10);
    // In between it shortens by the millisecond a second that any wait does, here 0.1 ms, though
    // it is now longer than the 68 ms that the shorter shortest wait allows.
    assert(Math.abs(looks.rate.leadMs - looks.before.leadMs) < 0.15, `${looks.rate.leadMs} ms`);
    assert(looks.rate.leadMs > 34.7 + 1000 / 30);
    assert.equal(looks.rate.lateMs, looks.before.lateMs);
    // Taken at 2x, the wait is held to the 46.7 ms allowed there, and what late frames asked
    // for at 1x is still remembered.
    assert(waits.some(w => w.now > 3600 && w.now < 3700 && Math.abs(w.leadMs - (30 + 1000 / 60)) < 1e-9), 'the rate is taken');
    assert(looks['2x'].lateMs >= looks.before.lateMs, `${looks['2x'].lateMs} ms late`);
    // 24 → 60 FPS at 2x does not line up: the shortest wait is the input period, 20.8 ms, and
    // 18 ms more. Frames of another cadence are ready at other times: the wait starts there.
    assert(Math.abs(looks['new cadence'].leadMs - (1000 / 48 + 8 + 10)) < 1e-9, `${looks['new cadence'].leadMs} ms`);
    assert.equal(looks['new cadence'].lateMs, -Infinity);
    // Frames taking 47 ms are refused at 2x, where the longest wait is 46.7 ms, but not up to then.
    assert.deepEqual(refused.filter(frame => frame.now > 3300 && frame.now < 3600), []);
  });

test('frames are accepted by the clock they go out by, not by a reading that has stepped ahead at a change of rate',
  async () => {
    // The GPU stream at its shortest wait, 30.7 ms with 4 ms of render time, as in the first
    // second and a half, before late frames lengthen it. The video presents each frame 25 ms of
    // media after the clock passed it, and the frame between two originals is ready with the
    // second: 25 + 16.7 + 1 ms after the clock passed it, 11 ms past due, within a frame. At
    // ratechange the reading steps 15 ms ahead, then goes on at 1x for 80 ms and then at 2x. By
    // the reading, those frames of the old pace would be 26 ms past due, more than a frame of
    // 16.7 ms: refused.
    // The video keeps to the clock without the step.
    const paced = now => 10000 + now + Math.max(0, now - 1580), clock = now => paced(now) + (now >= 1500 ? 15 : 0);
    const originals = Array.from({length: 75}, (_, k) => ({ms: k * 1000 / 30, at: passedAt(paced, k * 1000 / 30 + 25)}));
    const frames = framesFrom(originals, 1);
    const {shown, refused} = await paceReady({clock, frames, baseLead: gpuBaseLeadFor({cost: 4}), seconds: 2.4,
      calls: [[1500, paced => paced.setInputFps(30)], [1500, 2]]});
    assert.deepEqual(refused.filter(frame => frame.now > 500), []);
    // Every original shows, a source frame apart at the old pace and half that at the new.
    // (The frames between them come with the next original, 11 ms past due as said, and give way
    // to it at the refresh, as they would without a change: the wait has not been lengthened yet.)
    assert(longestGap(shown, 1400, 1700) <= 1000 / 30 + 1000 / 240 + 0.01, `${longestGap(shown, 1400, 1700)} ms`);
  });

test('originals passed through two source frames apart after a change of rate are paced, not pulled forward',
  async () => {
    // A 60 FPS source at 2x on a 60 Hz display, passed through to a 120 FPS output: from the
    // change at 4 s Chromium presents every other frame, 33.3 ms of media apart, four output
    // frames, each on time as its clock passes it. Only originals are written, 5 ms after. With
    // the clock 4 ms of media ahead of the refreshes, each frame is due a little after the
    // refresh nearest to it at 2x: counted in output frames, each would be pulled forward. With
    // the clock on the refreshes, each is due 5 ms before the nearest one, more than the 4.2 ms
    // output frame late: the newest due all the same, it shows there.
    for (const ahead of [4, 0]) {
      const clock = now => changingClock(1, [[4000, 2]])(now) + ahead;
      const originals = [];
      for (let ms = 0; ms < 6000;) {
        originals.push({ms, at: passedAt(clock, ms)});
        ms += passedAt(clock, ms) < 4000 ? 1000 / 60 : 2000 / 60;
      }
      const frames = originals.map(({ms, at}) => ({ready: at + 5, ts: 10000000 + Math.round(ms * 1000)}));
      const {shown, refused, waits} = await paceReady({clock, frames, calls: [[4000, 2]], seconds: 5, hz: 60,
        fps: 120, inputFps: 60});
      assert.deepEqual(refused.filter(frame => frame.now > 3500), []);
      // Every original shows, in order, a refresh apart at 2x as at 1x, up to the end.
      const after = shown.filter(frame => frame.now > 3500);
      assert(after.at(-1).now > 4990);
      assert.deepEqual(after.map(frame => frame.ts), frames.filter(frame => frame.ts >= after[0].ts &&
        frame.ts <= after.at(-1).ts).map(frame => frame.ts));
      assert(longestGap(shown, 3500, 5000) <= 1000 / 60 + 0.01, `${longestGap(shown, 3500, 5000)} ms`);
      // Once the clock has shown the change, at the next refresh, the wait only glides up from
      // 22.5 ms to the 45 ms allowed at 2x, and stays there: nothing pulls it down in the half
      // second after the change.
      const later = waits.filter(w => w.now > 4000 + 1000 / 60);
      assert(later[0].leadMs < 45);
      for (let i = 1; i < later.length; i++) {
        assert(later[i].leadMs >= later[i - 1].leadMs - 1e-9, `the wait fell at ${later[i].now.toFixed(1)} ms`);
      }
      assert.equal(later.at(-1).leadMs, 45);
    }
  });

test('a wait held to the longest allowed at 2x comes back with the glide after 2x → 1x, not when the quiet ends',
  async () => {
    // 35 ms of processing: the GPU stream waits 57.8 ms at 1x, more than the 46.7 ms allowed at
    // 2x. The source goes to 2x at 4 s and back at 5 s, as video without audio does.
    const clock = changingClock(1, [[4000, 2], [5000, 1]]), frames = framesFrom(onClock(clock, 7), 35);
    const {shown, refused, waits} = await paceReady({clock, frames, calls: [[4000, 2], [5000, 1]],
      baseLead: gpuBaseLead, seconds: 7});
    const before = waits.filter(w => w.now < 4000).at(-1).leadMs;
    assert(before > 1000 / 60 + 30 + 5, `${before} ms at 1x`);
    assert(Math.abs(waits.filter(w => w.now < 5000).at(-1).leadMs - (30 + 1000 / 60)) < 1e-9);
    // From twice 46.7 ms at a millisecond a millisecond, the glide ends at the wait from before,
    // less the millisecond a second by which it would have shortened at 1x as well. From there
    // it goes on shortening by that, and steps up at no time, nor when the quiet half second ends.
    // The readings show the change a refresh after it, which can leave the glide that much short.
    const back = before - 1, end = 5000 + 2 * (30 + 1000 / 60) - back;
    const after = waits.filter(w => w.now > end + 1000 / 240 + 1 && w.now < 7000);
    assert(Math.abs(after[0].leadMs - back) < 0.05, `${after[0].leadMs.toFixed(2)} ms after the glide, ${before.toFixed(2)} before`);
    for (let i = 1; i < after.length; i++) {
      const change = after[i].leadMs - after[i - 1].leadMs;
      assert(change <= 1e-9 && change > -0.05, `${change.toFixed(3)} ms at ${after[i].now.toFixed(0)} ms`);
    }
    assert.deepEqual(refused.filter(frame => frame.now > 3500), []);
    assert(longestGap(shown, 5000, 7000) <= 1000 / 60 + 1000 / 240 + 0.01, `${longestGap(shown, 5000, 7000)} ms`);
  });

test('after 2x → 1x the picture goes on at 2x for one wait: nothing is skipped on a display faster than that', async () => {
  for (const hz of [240, 60]) {
    const change = 3000, source = changingClock(2, [[change, 1]]);
    const f = fixture({animationFrames: true, source, playbackRate: 2});
    const paced = f.context.NativeRifeDirectOutput.createPaced({sourceVideo: f.sourceVideo, width: 1920, height: 1080,
      fps: 60, inputFps: 30, playbackRate: 2, capacity: 24, deliver() {}});
    let next = 0, before, end;
    for (let n = 1; n <= 4 * hz; n++) {
      const refresh = n * 1000 / hz;
      while (10000000 + next * 1e6 / 60 <= source(f.now) * 1000 + 20000 && paced.canWrite()) {
        paced.write({}, 10000000 + Math.round(next * 1e6 / 60), 16667);
        next++;
      }
      if (f.now < change && refresh >= change) {
        f.tick(change - f.now);
        assert.equal(paced.stats().leadMs, 45);
        before = paced.stats().dropped;
        paced.setPlaybackRate(1);
        // The source clock slows down at the call, which its readings show 16 ms later. From the
        // call the wait goes from 90 ms to the 65 ms that 1x needs at a millisecond a millisecond.
        assert.equal(paced.stats().leadMs, 45);
        end = change + 25;
      }
      f.tick(refresh - f.now);
      f.refresh();
      await settle();
      if (hz === 240 && Math.abs(f.now - (change + 20)) < 1) {
        assert(Math.abs(paced.stats().leadMs - (90 - (f.now - change))) < 1e-6, `${paced.stats().leadMs} ms`);
      }
      if (end !== undefined && f.now >= end + 2 * 1000 / hz && typeof end === 'number') {
        // At 240 Hz every frame of the 120 a second shows. At 60 Hz the 2x pace shows every
        // other frame, as before the change: for 25 ms that skips the frames due beyond one a
        // refresh, at most 3 - 1.
        const skipped = paced.stats().dropped - before;
        assert(skipped <= (hz === 240 ? 0 : Math.ceil(25 / (1000 / 120)) - Math.floor(25 / (1000 / 60))),
          `${hz} Hz: ${skipped} frames skipped`);
        before = paced.stats().dropped;
        end = null;
      }
    }
    assert.equal(paced.stats().leadMs, 65);
    // At 1x nothing more is skipped at either rate.
    assert.equal(paced.stats().dropped, before, `${hz} Hz`);
    paced.close();
  }
});

test('a second change of rate before the first is through goes on from where the picture is', async () => {
  // 2x for 20 ms: the picture goes on at 1x for 20 ms, then at 2x for 20 ms, then at 1x again,
  // 20 ms of media further on: each frame shows the wait after the source passed it.
  const f = fixture({immediateWrites: true, source: changingClock(1, [[1000, 2], [1020, 1]])});
  const sink = await f.create('lowLatency');
  const due = ts => ts <= 955 ? ts + 65 : ts <= 995 ? 1020 + (ts - 955) / 2 : ts + 45;
  let next = 0;
  for (let ms = 0; ms < 1500; ms++) {
    while (10000000 + next * 16667 <= f.sourceVideo.currentTime * 1e6 + 5000) {
      assert(sink.write({}, 10000000 + next * 16667, 16667));
      next++;
    }
    if (f.now === 1000) sink.setPlaybackRate(2);
    if (f.now === 1020) {
      assert.equal(sink.stats().leadMs, 32.5 + 10);
      sink.setPlaybackRate(1);
      assert.equal(sink.stats().leadMs, 85);
    }
    f.tick(1);
    await settle();
  }
  assert.equal(sink.stats().dropped, 0);
  assert.equal(sink.stats().leadMs, 65);
  for (const [i, ts] of f.writes.entries()) {
    const at = due((ts - 10000000) / 1000);
    if (at > 900) assert(Math.abs(f.writtenAt[i] - at) <= 1.5, `frame ${i} written at ${f.writtenAt[i]} ms, due at ${at.toFixed(1)}`);
  }
  sink.close();
});
