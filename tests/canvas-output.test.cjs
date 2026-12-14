'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {text} = require('./helpers/text.cjs');

const read = file => readFileSync(join(__dirname, '../content/output', file), 'utf8');
const [direct, canvasOutput, output] = ['direct-output.js', 'canvas-output.js', 'native-output.js'].map(read);
const settle = () => new Promise(resolve => setImmediate(resolve));
const near = (actual, expected, message) =>
  assert(Math.abs(actual - expected) < 1e-6, `${message}: ${actual} ≠ ${expected}`);

// The page as the GPU stream sees it: a canvas with a WebGPU context on a device that records
// what each draw samples, and whose captureStream() counts the frames asked for; GPU frame
// handles of the kind gpu-frames.js makes; animation frames that run when the test says so;
// and a source clock that runs with the system clock.
function fixture({width = 1920, height = 1080, fps = 60, inputFps = 30, playbackRate = 1, sourceStart = 10, hz = 60,
  visibility = 'visible', webgpu = true, aheadMs = 8, costMs = 0, capture = true, source} = {}) {
  let now = 0, timerId = 0, refreshes = 0, streamSource, current = 0;
  const animations = new Map(), timers = new Map(), events = new AbortController();
  const draws = [], presentations = [], handles = [], prepared = [], submits = [];
  const context = {
    configured: null, unconfigured: false,
    configure(options) { this.configured = options; },
    unconfigure() { this.unconfigured = true; },
    getCurrentTexture() { return {createView: () => ({texture: ++current})}; }
  };
  // The canvas's stream asks for one frame per requestFrame().
  const track = {requests: [], stopped: false, requestFrame() { this.requests.push(now); }, stop() { this.stopped = true; }};
  const captured = {getVideoTracks: () => [track]};
  let streams = 0;
  const canvas = {
    width: 300, height: 150, contexts: [],
    getContext(type) { this.contexts.push(type); return webgpu ? context : null; },
    ...(capture && {captureStream(rate) { assert.equal(rate, 0); streams++; return captured; }})
  };
  const device = {
    createShaderModule: () => ({}), createSampler: () => ({sampler: true}),
    createRenderPipeline: () => ({getBindGroupLayout: () => ({})}),
    createBindGroup({entries}) { return {view: entries[0].resource}; },
    createCommandEncoder() {
      const commands = [];
      return {
        beginRenderPass({colorAttachments}) {
          return {setPipeline() {}, setBindGroup(_, group) { commands.push(group.view); },
            draw(n) { assert.equal(n, 3); }, end() {},
            target: colorAttachments[0].view};
        },
        finish: () => commands
      };
    },
    queue: {submit([commands]) { submits.push({at: now, views: commands}); }}
  };
  // A handle owns one reference; retain() makes another that the output owns.
  function handle(timestamp, shared) {
    const h = {timestamp, closed: false,
      get view() { return shared.view; },
      retain(ts) { return handle(ts, shared); },
      close() { assert(!this.closed, 'handle closed twice'); this.closed = true; shared.refs--; }};
    shared.refs++;
    if (shared.interpolated) h.prepare = () => shared.prepare();
    handles.push(h);
    return h;
  }
  const frames = {
    device, aheadMs: () => aheadMs, readyMs: frame => frame?.prepare ? costMs : 0,
    baseLead: (input, output, delay = 0) => Math.max(30, input - output + delay + 10),
    original(ts) { return handle(ts, {refs: 0, view: {original: ts}}); },
    // async: a render whose submit waits, as VFG High's inference does.
    interpolated(ts, {async = false} = {}) {
      const shared = {refs: 0, interpolated: true, view: null, calls: 0, release: null,
        prepare() {
          shared.calls++;
          prepared.push({pts: ts, at: now});
          if (!async) { shared.view = {interpolated: ts}; return undefined; }
          return new Promise(resolve => { shared.release = () => { shared.view = {interpolated: ts}; resolve(); }; });
        }};
      const h = handle(ts, shared);
      h.shared = shared;
      return h;
    }
  };
  class FakeMse extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); this.readyState = 'closed'; streamSource = this; }
    addSourceBuffer() { return Object.assign(new EventTarget(), {buffered: {length: 0}}); }
    endOfStream() { this.readyState = 'ended'; }
  }
  const video = Object.assign(new EventTarget(), {
    async play() {}, pause() {}, getAttribute(k) { return this[k]; }, removeAttribute(k) { delete this[k]; },
    load() {
      if (!this.src) return;
      queueMicrotask(() => { streamSource.readyState = 'open'; streamSource.dispatchEvent(new Event('sourceopen')); });
    },
    getVideoPlaybackQuality: () => ({droppedVideoFrames: 0, totalVideoFrames: 0}),
    requestVideoFrameCallback(fn) { this.shown = fn; return 7; },
    cancelVideoFrameCallback() { this.shown = null; }
  });
  const scope = {
    VideoFrame: class { close() {} }, MediaSource: FakeMse,
    VideoEncoder: class {
      static async isConfigSupported() { return {supported: true}; }
      configure() {} close() {}
    },
    navigator: {gpu: {getPreferredCanvasFormat: () => 'bgra8unorm'}},
    AbortController, performance: {now: () => now}, SmootherText: text(),
    URL: {createObjectURL: () => 'blob:test', revokeObjectURL() {}},
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, {fn, due: now + ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    document: {visibilityState: visibility},
    requestAnimationFrame(fn) { const id = ++timerId; animations.set(id, fn); return id; },
    cancelAnimationFrame(id) { animations.delete(id); }
  };
  for (const script of [direct, canvasOutput, output]) runInNewContext(script, scope);
  // source, if given, is the source position in media milliseconds at a time on the system clock.
  const sourceVideo = {get currentTime() { return source ? source(now) / 1000 : sourceStart + playbackRate * now / 1000; }};
  const options = {video, canvas, frames, sourceVideo, width, height, fps, inputFps, playbackRate,
    signal: events.signal, onPresented: info => presentations.push(info)};
  return {
    scope, canvas, context, device, frames, handles, prepared, submits, presentations, events, timers, video, track,
    captured, get streams() { return streams; },
    // What each draw showed: the timestamp of the original or interpolated frame it sampled.
    get draws() {
      return submits.filter(s => s.views.length).map(s => ({at: s.at, pts: s.views[0].original ?? s.views[0].interpolated}));
    },
    create: (outputMode = 'canvasVideo', extra = {}) =>
      scope.YTRifeNativeOutput.create({...options, outputMode, ...extra}),
    get now() { return now; },
    tick(ms) {
      now += ms;
      for (const [id, t] of timers) if (t.due <= now) { timers.delete(id); t.fn(); }
    },
    // The animation frames get the time of the refresh.
    refresh(late = 0) {
      const time = ++refreshes * 1000 / hz;
      this.tick(time + late - now);
      const callbacks = [...animations.values()];
      animations.clear();
      for (const fn of callbacks) fn(time);
    },
    get animationPending() { return animations.size > 0; }
  };
}

test('the GPU stream configures a WebGPU canvas on the frames\' device and draws each frame by its source time', async () => {
  const f = fixture(), sink = await f.create();
  assert.equal(sink.stats().outputMode, 'canvasVideo');
  assert.equal(sink.stats().codec, 'WebGPU');
  // The source size, which the <video> scales as the page's video would be.
  assert.deepEqual([f.canvas.width, f.canvas.height], [1920, 1080]);
  assert.deepEqual(f.canvas.contexts, ['webgpu']);
  assert.equal(f.context.configured.device, f.device);
  assert.equal(f.context.configured.format, 'bgra8unorm');
  const pts = [10000000, 10016667, 10033333, 10050000];
  for (const time of pts) {
    const own = f.frames.original(time);
    assert(sink.write(own, time, 16667));
    own.close();
  }
  assert(!sink.write(f.frames.original(10033333), 10033333, 16667), 'a frame no later than the last is refused');
  // At 30 → 60 FPS the frames' base lead is 33.3 - 16.7 + 10 ms, so the first frame is due at
  // 26.7 ms, and the refresh nearest that is the second.
  f.refresh();
  assert.deepEqual(f.draws, []);
  for (let n = 2; n <= 8; n++) f.refresh();
  assert.deepEqual(f.draws.map(draw => draw.pts), pts);
  f.draws.forEach((draw, i) => near(draw.at, (2 + i) * 1000 / 60, `frame ${i} drawn`));
  assert.equal(f.track.requests.length, 4);
  assert.equal(sink.stats().baseLeadMs, Math.max(30, 1000 / 30 - 1000 / 60 + 10));
});

test('every retained handle is closed once, shown or not, and the producer\'s own handles stay its own', async () => {
  const f = fixture(), sink = await f.create();
  const own = [];
  for (let i = 0; i < 6; i++) {
    const time = 10000000 + i * 16667;
    const h = i % 2 ? f.frames.interpolated(time) : f.frames.original(time);
    own.push(h);
    assert(sink.write(h, time, 16667));
  }
  assert(own.every(h => !h.closed), 'writing does not close the producer\'s handle');
  own.forEach(h => h.close());
  for (let n = 0; n < 4; n++) f.refresh(40);
  sink.close();
  assert(f.handles.every(h => h.closed));
  assert(f.context.unconfigured);
});

test('an interpolated frame renders once, a little before it is due and after the refresh\'s draw', async () => {
  const f = fixture({aheadMs: 20}), sink = await f.create();
  const original = f.frames.original(10000000), mid = f.frames.interpolated(10016667);
  sink.write(original, 10000000, 16667);
  sink.write(mid, 10016667, 16667);
  // The original is due at 26.7 ms and the interpolated frame at 43.3 ms; it renders from 23.3 ms.
  f.refresh();
  assert.deepEqual(f.prepared, []);
  f.refresh();
  assert.deepEqual(f.prepared.map(p => p.pts), [10016667]);
  // In that refresh the original went out first, and the render started after it.
  assert.equal(f.draws.length, 1);
  assert.equal(sink.stats().interpolatedDraws, 0);
  assert(f.submits.indexOf(f.submits.find(s => s.views.length)) === 0);
  for (let n = 0; n < 3; n++) f.refresh();
  assert.deepEqual(f.draws.map(d => d.pts), [10000000, 10016667]);
  assert.equal(mid.shared.calls, 1);
  assert.equal(sink.stats().interpolatedDraws, 1);
});

test('a frame whose render was not started in time starts it when shown; an awaited render delays its draw', async () => {
  const f = fixture({aheadMs: 0}), sink = await f.create();
  const late = f.frames.interpolated(10000000);
  sink.write(late, 10000000, 16667);
  f.refresh(); f.refresh();
  assert.deepEqual(f.prepared.map(p => p.pts), [10000000]);
  assert.deepEqual(f.draws.map(d => d.pts), [10000000]);

  const g = fixture({aheadMs: 0}), other = await g.create();
  const waiting = g.frames.interpolated(10000000, {async: true});
  other.write(waiting, 10000000, 16667);
  g.refresh(); g.refresh();
  assert.equal(g.prepared.length, 1);
  assert.deepEqual(g.draws, []);
  waiting.shared.release();
  await settle();
  assert.deepEqual(g.draws.map(d => d.pts), [10000000]);
});

test('suspending drops pending draws and resumes at the current source clock with the same stream', async () => {
  let offset = 0;
  const f = fixture({source: now => 10000 + now + offset}), sink = await f.create();
  const mid = f.frames.interpolated(10000000, {async: true});
  const original = f.frames.original(10033333);
  assert(sink.write(mid, mid.timestamp));
  assert(sink.write(original, original.timestamp));
  mid.close(); original.close();
  f.refresh(); f.refresh();
  assert.equal(f.prepared.length, 1);
  sink.setPlaybackRate(2);
  sink.suspend();
  assert.equal(sink.stats().queue, 0);
  mid.shared.release();
  await settle();
  assert(f.handles.every(h => h.closed));
  assert.deepEqual(f.draws, []);
  assert(!f.track.stopped && !f.context.unconfigured);

  // The page has advanced at double speed while there were no draws.
  for (let i = 0; i < 18; i++) f.refresh();
  offset = 300;
  sink.setPlaybackRate(1);
  const ts = Math.round((10000 + f.now + offset) * 1000);
  const fresh = f.frames.original(ts);
  assert(sink.write(fresh, ts));
  fresh.close();
  for (let i = 0; i < 6; i++) f.refresh();
  assert.deepEqual(f.draws.map(d => d.pts), [ts]);
  sink.close();
});

test('suspending keeps the new rate if playback resumes on a faster display without a rate event', () => {
  const f = fixture();
  const paced = f.scope.NativeRifeDirectOutput.createPaced({
    sourceVideo: {get currentTime() { return 10 + f.now / 1000; }},
    width: 640, height: 360, fps: 60, inputFps: 30, capacity: 4,
    adopt: (frame, ts) => frame.retain(ts), deliver() {}
  });
  const frame = f.frames.original(10000000);
  assert(paced.write(frame, frame.timestamp));
  frame.close();
  f.refresh();
  paced.setPlaybackRate(2);
  paced.suspend();
  assert.equal(paced.playbackRate, 2);
  assert(!f.animationPending);
  assert(f.handles.every(h => h.closed));
  paced.close();
});

test('a synchronous failure at the deadline never draws on the closed canvas', async () => {
  const f = fixture({aheadMs: 0}), errors = [];
  const sink = await f.create('canvasVideo', {onError: error => errors.push(error)});
  const mid = f.frames.interpolated(10000000);
  let attempted = 0;
  f.context.getCurrentTexture = () => { attempted++; throw Error('closed canvas'); };
  mid.shared.prepare = () => { throw Error('render failed'); };
  sink.write(mid, 10000000, 16667);
  f.refresh(); f.refresh();
  assert.equal(errors.length, 1);
  assert(f.track.stopped);
  assert.equal(attempted, 0);
  assert.equal(f.track.requests.length, 0);
  mid.close();
  assert(f.handles.every(h => h.closed));
});

test('a pre-render failure reaches the controller even when its frame is dropped before delivery', async () => {
  const f = fixture({aheadMs: 40, visibility: 'hidden'}), errors = [];
  const sink = await f.create('canvasVideo', {onError: error => errors.push(error)});
  const mid = f.frames.interpolated(10000000);
  let reject;
  const pending = new Promise((_, fail) => { reject = fail; });
  pending.catch(() => {}); // The renderer also observes settlement to advance its submission queue.
  mid.shared.prepare = () => pending;
  sink.write(mid, 10000000, 16667);
  sink.write(f.frames.original(10016667), 10016667, 16667);
  f.tick(55);
  assert.equal(sink.stats().dropped, 1);
  const fault = Object.assign(Error('inference'), {vfgInference: true});
  reject(fault);
  await settle();
  assert.deepEqual(errors, [fault]);
  assert(f.track.stopped);
});

test('a late tick draws only the newest due frame, and a dropped interpolated frame never renders', async () => {
  // In a hidden page timers write the frames, and one can come after two of them are due.
  const f = fixture({aheadMs: 0, visibility: 'hidden'}), sink = await f.create();
  const times = [10000000, 10016667, 10033333];
  for (const [i, time] of times.entries()) sink.write(i === 0 ? f.frames.interpolated(time) : f.frames.original(time), time, 16667);
  // Due at 30, 46.7 and 63.3 ms: at 55 ms the interpolated frame is superseded.
  f.tick(55);
  assert.deepEqual(f.draws.map(d => d.pts), [10016667]);
  assert.deepEqual(f.prepared, []);
  assert.equal(sink.stats().dropped, 1);
  assert.equal(sink.stats().interpolatedDraws, 0);
  f.tick(10);
  assert.deepEqual(f.draws.map(d => d.pts), [10016667, 10033333]);
});

test('the time an interpolated frame takes to render lengthens the wait; an original\'s does not', async () => {
  const f = fixture({costMs: 40}), sink = await f.create();
  // Write each frame as soon as its time comes, for longer than the two seconds of start-up.
  for (let i = 0; i < 240; i++) {
    const time = 10000000 + i * 16667;
    sink.write(i % 2 ? f.frames.interpolated(time) : f.frames.original(time), time, 16667);
    f.tick(16.667);
  }
  // Written as their time comes, the interpolated frames are ready 40 ms later. Without
  // animation frames the margin is 4 ms.
  near(sink.stats().leadMs, 44, 'lead');
  const g = fixture({costMs: 40}), plain = await g.create();
  for (let i = 0; i < 240; i++) {
    const time = 10000000 + i * 16667;
    plain.write(g.frames.original(time), time, 16667);
    g.tick(16.667);
  }
  assert.equal(plain.stats().leadMs, plain.stats().baseLeadMs);
});

test('24 → 120 learns from late originals before the first intermediates can enter the queue', async () => {
  const f = fixture({width: 3840, height: 2160, fps: 120, inputFps: 24, hz: 240, costMs: 5});
  const sink = await f.create();
  let warm;
  // A new original each ten refreshes, one source interval behind the media clock.
  // Just as in playback, reject past deadlines before allocating the handle.
  for (let tick = 1; tick <= 4 * 240; tick++) {
    f.refresh();
    if (tick % 10) continue;
    const end = tick / 2 - 5;
    const time = i => 10000000 + Math.round(i * 1e6 / 120);
    sink.observeSource(time(end));
    for (let i = Math.max(0, end - 4); i <= end; i++) {
      const ts = time(i);
      if (!sink.canWrite(ts)) continue;
      const handle = i === end ? f.frames.original(ts) : f.frames.interpolated(ts);
      assert(sink.write(handle, ts));
      handle.close();
    }
    if (tick === 240) warm = sink.stats();
  }
  assert(warm.submitted >= 100, 'the earliest intermediate must stop missing its deadline');
  assert(warm.dropped < 5);
  assert.equal(warm.leadReadyAt, Infinity);
  assert.equal(sink.stats().submitted - warm.submitted, 360);
  assert.equal(sink.stats().dropped, warm.dropped);
  assert(sink.stats().leadReadyAt >= 3000 && sink.stats().leadReadyAt < 4000);
  sink.close();
  assert(f.handles.every(h => h.closed));
});

test('startup ignores an isolated stall, scales delays by speed and bounds the wait', async () => {
  const f = fixture({fps: 120, inputFps: 24, playbackRate: 2});
  const sink = await f.create();
  const base = sink.stats().baseLeadMs;
  const observe = delay => {
    f.tick(1000 / 48);
    sink.observeSource(Math.round(1e7 + 2000 * (f.now - delay)));
  };
  for (const delay of [0, 0, 18, 0, 0]) observe(delay);
  near(sink.stats().leadMs, base, 'single late original');
  for (let i = 0; i < 5; i++) observe(15);
  assert(Math.abs(sink.stats().leadMs - f.frames.baseLead(1000 / 48, 1000 / 240, 15)) < .001);
  for (let i = 0; i < 5; i++) observe(100);
  near(sink.stats().leadMs, base + 1000 / 48, 'one extra input period at most');
  sink.close();
});

test('a speed change clears startup samples and a slow first render cannot set the startup delay', async () => {
  const f = fixture({fps: 120, inputFps: 60, visibility: 'hidden', source: ms => 10000 + 2 * ms});
  let extra = 0;
  const base = f.frames.baseLead;
  f.frames.baseLead = (...args) => base(...args) + extra;
  const sink = await f.create();
  for (let i = 0; i < 4; i++) sink.observeSource(10000000 - (4 - i) * 10000);
  sink.setPlaybackRate(2);
  const before = sink.stats().baseLeadMs;
  // No animation frames here. Drive the source at 2x from the change, including
  // several very late frames in the half second the clock takes to settle.
  const arrive = delay => {
    f.tick(25);
    sink.observeSource(1e7 + 2000 * (f.now - delay));
  };
  for (let i = 0; i < 18; i++) arrive(40);
  near(sink.stats().leadMs, before, 'rate transition');
  extra = 60;
  for (let i = 0; i < 6; i++) arrive(5);
  near(sink.stats().leadMs, before + 5, 'only the new source delay is added');
  sink.close();
});

test('the GPU stream falls back to compatibility without GPU frames, a canvas or WebGPU', async () => {
  for (const extra of [{frames: null}, {canvas: null}]) {
    const f = fixture(), sink = await f.create('canvasVideo', extra);
    assert.equal(sink.stats().outputMode, 'compatibility');
    assert.equal(sink.stats().outputFallback, text()('fallbackCanvasUnsupported'));
    sink.close();
  }
  const f = fixture({webgpu: false}), sink = await f.create();
  assert.equal(sink.stats().outputMode, 'compatibility');
  assert.equal(sink.stats().outputFallback, text()('fallbackCanvasFailed', text()('canvasContextFailed')));
  sink.close();
});

test('close and abort release queued frames, timers and animation frames', async () => {
  const f = fixture(), sink = await f.create();
  for (const own of [f.frames.original(10000000), f.frames.interpolated(10016667)]) {
    sink.write(own, own.timestamp, 16667);
    own.close();
  }
  assert(f.animationPending);
  f.events.abort();
  assert(f.handles.every(h => h.closed));
  assert(!f.animationPending);
  assert.equal(f.timers.size, 0);
  assert(f.context.unconfigured);
  assert(f.track.stopped);
  assert.equal(f.video.srcObject, null);
});

test('streamed to a video, each drawing asks the canvas stream for a frame, and the video says what was shown', async () => {
  const f = fixture(), sink = await f.create('canvasVideo');
  assert.equal(sink.stats().outputMode, 'canvasVideo');
  assert.equal(f.video.srcObject, f.captured);
  assert(f.video.muted);
  const times = [10000000, 10016667, 10033333];
  for (const time of times) sink.write(f.frames.original(time), time, 16667);
  for (let n = 0; n < 5; n++) f.refresh();
  assert.deepEqual(f.draws.map(d => d.pts), times);
  assert.equal(f.track.requests.length, 3);
  // Nothing is on screen until the video presents a frame of the stream.
  assert.equal(sink.stats().presented, 0);
  assert.equal(f.presentations.length, 0);
  const presentationTime = f.now;
  f.video.shown(f.now, {presentedFrames: 1, presentationTime, expectedDisplayTime: f.now + 16.7});
  assert.equal(sink.stats().presented, 1);
  assert.equal(f.presentations.at(-1).pts, 10033333);
  near(f.presentations.at(-1).expectedDisplayTime, presentationTime + 16.7, 'the video\'s own display time');
  assert(sink.stats().lagMs > 0);
  sink.close();
  assert(f.track.stopped);
  assert.equal(f.video.srcObject, null);
  assert.equal(f.video.shown, null);
});

test('a canvas without captureStream cannot stream to a video, which then falls back to compatibility', async () => {
  const f = fixture({capture: false}), sink = await f.create('canvasVideo');
  assert.equal(sink.stats().outputMode, 'compatibility');
  assert.equal(sink.stats().outputFallback, text()('fallbackCanvasFailed', text()('canvasUnavailable')));
  sink.close();
});

test('the GPU stream takes a new playback rate on the same canvas and stream, and counts its lag at that rate', async () => {
  // Timers write the frames, as in a hidden page; the source goes to double speed at 50 ms.
  const source = now => 10000 + (now < 50 ? now : 50 + 2 * (now - 50));
  const f = fixture({visibility: 'hidden', source}), sink = await f.create();
  const times = Array.from({length: 10}, (_, i) => 10000000 + i * 16667);
  for (const time of times) sink.write(f.frames.original(time), time, 16667);
  for (let ms = 0; ms < 50; ms++) f.tick(1);
  assert.deepEqual(f.draws.map(d => d.pts), times.slice(0, 2));
  sink.setPlaybackRate(2);
  for (let ms = 0; ms < 150; ms++) f.tick(1);
  // Every queued frame is drawn. The wait of 30 ms at 1x, the shortest there and at 2x, starts at
  // 15 ms and comes back at half a millisecond a millisecond: the picture goes on at 1x, 30 ms
  // behind the source, for 30 ms, and then plays at 2x, a frame every 8.3 ms.
  assert.deepEqual(f.draws.map(d => d.pts), times);
  assert.equal(sink.stats().dropped, 0);
  const due = ts => ts <= 50 ? ts + 30 : 80 + (ts - 50) / 2;
  for (let i = 2; i < times.length; i++) {
    const at = due((times[i] - 10000000) / 1000);
    assert(Math.abs(f.draws[i].at - at) <= 1.5, `frame ${i} drawn at ${f.draws[i].at} ms, due at ${at.toFixed(1)}`);
  }
  // Nothing was made again.
  assert.deepEqual(f.canvas.contexts, ['webgpu']);
  assert.equal(f.streams, 1);
  assert.equal(f.video.srcObject, f.captured);
  assert(!f.track.stopped);
  assert.equal(f.video.playbackRate, 1);
  // The 10 ms to the display count twice.
  const last = f.draws.at(-1);
  f.video.shown(f.now, {presentedFrames: 1, presentationTime: f.now, expectedDisplayTime: f.now + 10});
  near(sink.stats().lagMs, source(last.at) - last.pts / 1000 + (f.now + 10 - last.at) * 2, 'lag');
  assert.throws(() => sink.setPlaybackRate(0), {name: 'RangeError'});
  sink.close();
});
