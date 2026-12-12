'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {text} = require('./text.cjs');

const read = file => readFileSync(join(__dirname, '..', file), 'utf8');
const [direct, canvasOutput, output] = ['direct-output.js', 'canvas-output.js', 'native-output.js'].map(read);
const settle = () => new Promise(resolve => setImmediate(resolve));
const near = (actual, expected, message) =>
  assert(Math.abs(actual - expected) < 1e-6, `${message}: ${actual} ≠ ${expected}`);

// The page as canvas output sees it: a canvas with a WebGPU context on a device that records
// what each draw samples, GPU frame handles of the kind gpu-frames.js makes, animation frames
// that run when the test says so, and a source clock that runs with the system clock.
function fixture({width = 1920, height = 1080, fps = 60, inputFps = 30, playbackRate = 1, sourceStart = 10,
  visibility = 'visible', webgpu = true, aheadMs = 8, costMs = 0, capture = true} = {}) {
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
  const canvas = {
    width: 300, height: 150, contexts: [],
    getContext(type) { this.contexts.push(type); return webgpu ? context : null; },
    ...(capture && {captureStream(rate) { assert.equal(rate, 0); return captured; }})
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
    baseLead: (input, output) => Math.max(30, input - output + 10),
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
  const sourceVideo = {get currentTime() { return sourceStart + playbackRate * now / 1000; }};
  const options = {video, canvas, frames, sourceVideo, width, height, fps, inputFps, playbackRate,
    signal: events.signal, onPresented: info => presentations.push(info)};
  return {
    scope, canvas, context, device, frames, handles, prepared, submits, presentations, events, timers, video, track,
    captured,
    // What each draw showed: the timestamp of the original or interpolated frame it sampled.
    get draws() {
      return submits.filter(s => s.views.length).map(s => ({at: s.at, pts: s.views[0].original ?? s.views[0].interpolated}));
    },
    create: (outputMode = 'canvas', extra = {}) =>
      scope.YTRifeNativeOutput.create({...options, outputMode, ...extra}),
    get now() { return now; },
    tick(ms) {
      now += ms;
      for (const [id, t] of timers) if (t.due <= now) { timers.delete(id); t.fn(); }
    },
    // The next refresh of a 60 Hz display; its animation frames get the time of the refresh.
    refresh(late = 0) {
      const time = ++refreshes * 1000 / 60;
      this.tick(time + late - now);
      const callbacks = [...animations.values()];
      animations.clear();
      for (const fn of callbacks) fn(time);
    },
    get animationPending() { return animations.size > 0; }
  };
}

test('canvas output configures a WebGPU canvas on the frames\' device and draws each frame by its source time', async () => {
  const f = fixture(), sink = await f.create();
  assert.equal(sink.stats().outputMode, 'canvas');
  assert.equal(sink.stats().codec, 'WebGPU');
  assert.deepEqual([f.canvas.width, f.canvas.height], [1920, 1080]);
  assert.deepEqual(f.canvas.contexts, ['webgpu']);
  assert.equal(f.context.configured.device, f.device);
  assert.equal(f.context.configured.format, 'bgra8unorm');
  sink.resize(1280, 720);
  assert.deepEqual([f.canvas.width, f.canvas.height], [1280, 720]);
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
  assert.equal(sink.stats().presented, 4);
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
  assert(f.submits.indexOf(f.submits.find(s => s.views.length)) === 0);
  for (let n = 0; n < 3; n++) f.refresh();
  assert.deepEqual(f.draws.map(d => d.pts), [10000000, 10016667]);
  assert.equal(mid.shared.calls, 1);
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

test('onPresented reports each drawn frame with the refresh it is expected to reach the screen at', async () => {
  const f = fixture(), sink = await f.create();
  sink.write(f.frames.original(10000000), 10000000, 16667);
  f.refresh(); f.refresh();
  assert.equal(f.presentations.length, 1);
  const [shown] = f.presentations;
  assert.equal(shown.pts, 10000000);
  near(shown.expectedDisplayTime, 3 * 1000 / 60, 'the refresh after the draw');
  assert.equal(shown.presented, 1);
  assert(sink.stats().lagMs > 0);
});

test('canvas output falls back to compatibility without GPU frames, a canvas or WebGPU', async () => {
  for (const extra of [{frames: null}, {canvas: null}]) {
    const f = fixture(), sink = await f.create('canvas', extra);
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
