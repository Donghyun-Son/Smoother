'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {text} = require('./helpers/text.cjs');

const source = readFileSync(join(__dirname, '..', 'content/output/gpu-frames.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

// A device that records submits and textures, and an engine GPU interface that records what it
// was asked to render. `async` makes interpolate submit later, as VFG High does.
function setup({width = 1920, height = 1080, async = false, ringSize, timers, isVfg = false, clock = performance} = {}) {
  const submits = [], textures = [], renders = [], ingests = [], imports = [], decoded = [];
  const video = {id: 'video', playbackRate: 1};
  class VideoFrame {
    constructor(source, {timestamp}) {
      assert.equal(source, video);
      this.timestamp = timestamp;
      this.closes = 0;
      decoded.push(this);
    }
    close() { this.closes++; }
  }
  let release = [];
  const texture = (size, format) => {
    const t = {size, format, destroyed: false, destroy() { this.destroyed = true; }, createView: () => ({texture: t})};
    textures.push(t);
    return t;
  };
  const device = {
    features: new Set(timers ? ['timestamp-query'] : []),
    createShaderModule: () => ({}), createSampler: () => ({}),
    createRenderPipeline: () => ({getBindGroupLayout: () => ({})}),
    createBindGroup: ({entries}) => ({entries}),
    createTexture: ({size, format}) => texture(size, format),
    importExternalTexture({source}) { imports.push(source); return {external: true}; },
    createCommandEncoder() {
      const commands = [];
      return {commands, beginRenderPass: ({colorAttachments}) => ({setPipeline() {}, setBindGroup() {},
        draw() { commands.push({draw: colorAttachments[0].view}); }, end() {}}),
      finish() { return commands; }};
    },
    queue: {submit([commands]) { submits.push(commands); }, onSubmittedWorkDone: () => Promise.resolve()}
  };
  let ring = [];
  const gpu = {
    device,
    createRing(count) {
      ring = Array.from({length: count}, (_, i) => ({texture: texture([width, height], 'rgba8unorm'), view: {ring: i}}));
      return ring;
    },
    ingest(encoder, index) { ingests.push(index); encoder.commands.push({ingest: index}); },
    interpolate(a, b, fraction, view, format) {
      renders.push({a, b, fraction, view, format});
      if (!async) return undefined;
      return new Promise(resolve => release.push(resolve));
    },
    released: 0,
    release() { this.released++; }
  };
  const scope = {SmootherText: text(), performance: clock, VideoFrame, SmootherGpuTimer: timers, GPUTextureUsage: {RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4},
    navigator: {gpu: {getPreferredCanvasFormat: () => 'bgra8unorm'}}};
  runInNewContext(source, scope);
  const frames = scope.SmootherGpuFrames.create({engine: {gpu, isVfg}, video, width, height, ringSize});
  return {frames, gpu, device, video, submits, textures, renders, ingests, imports, decoded,
    get ring() { return ring; },
    finishRender() { const next = release.shift(); next?.(); }};
}

test('the ring holds up to 256 MiB of source frames, between 6 and 12 of them', () => {
  assert.equal(setup().ring.length, 12);
  assert.equal(setup({width: 3840, height: 2160}).ring.length, 8);
  assert.equal(setup({width: 7680, height: 4320}).ring.length, 6);
});

test('each video frame is drawn once into a free ring texture and encoded in the same submit', async () => {
  const s = setup({ringSize: 2});
  const a = s.frames.capture(1000);
  assert.equal(s.imports.length, 1);
  assert.equal(s.imports[0], s.decoded[0]);
  assert.equal(s.imports[0].timestamp, 1000);
  assert.equal(s.submits.length, 1);
  assert.deepEqual(s.submits[0], [{draw: s.ring[0].view}, {ingest: 0}]);
  assert.equal(a.timestamp, 1000);
  assert.equal(a.view, s.ring[0].view);
  const b = s.frames.capture(2000);
  assert.equal(b.view, s.ring[1].view);
  await settle(); // The uploads finished, but the ring handles are still in use.
  assert.deepEqual(s.decoded.map(frame => frame.closes), [1, 1]);
  // With both textures still in use, the next frame is skipped rather than overwriting one.
  assert.equal(s.frames.capture(3000), null);
  assert.equal(s.frames.stats().skipped, 1);
  const kept = a.retain(1000);
  a.close();
  assert.equal(s.frames.capture(3000), null);
  kept.close();
  assert.equal(s.frames.capture(3000).view, s.ring[0].view);
});

// Release the ring handle right away, but keep the GPU queue stalled independently.
function stalledCapture(options = {}) {
  const pending = [];
  const s = setup(options);
  s.device.queue.onSubmittedWorkDone = () => new Promise((resolve, reject) => pending.push({resolve, reject}));
  function capture(rate) {
    s.video.playbackRate = rate;
    const frame = s.frames.capture(s.imports.length * 1000);
    assert(frame, 'a free ring slot should allow immediate capture');
    frame.close();
    return s.imports.at(-1);
  }
  return {...s, pending, capture};
}

test('every resolution retains the timestamped decoder frame through upload across speed changes', async () => {
  for (const [width, height] of [[320, 180], [1280, 720], [1920, 1080], [2560, 1440], [3840, 2160]]) {
    const s = stalledCapture({width, height});
    for (const [i, rate] of [1, 2, 1, 0.5].entries()) {
      const frame = s.capture(rate);
      assert.equal(frame, s.decoded[i], width + 'x' + height);
      assert.equal(frame.timestamp, i * 1000);
      assert.equal(s.pending.length, i + 1);
      await settle();
      assert.equal(frame.closes, 0);
      s.pending[i].resolve();
      await settle();
      assert.equal(frame.closes, 1);
    }
  }
});

test('a stalled queue bounds decoder holds, even when the ring is free and the rate changes', async () => {
  const s = stalledCapture({width: 1080, height: 1920, ringSize: 2});
  const first = s.capture(1.5), second = s.capture(2);
  assert.equal(s.frames.stats().inUse, 0);
  assert.equal(s.frames.capture(2000), null);
  assert.equal(s.frames.stats().skipped, 1);
  s.video.playbackRate = 1;
  assert.equal(s.frames.capture(3000), null);
  assert.equal(s.decoded.length, 2);
  s.pending[0].reject(Error('device lost'));
  await settle();
  assert.equal(first.closes, 1);
  const third = s.capture(2);
  s.frames.close(); // The engine may stay warm while these uploads finish.
  assert.equal(second.closes + third.closes, 0);
  s.pending[1].resolve();
  s.pending[2].reject(Error('device lost'));
  await settle();
  assert.deepEqual(s.decoded.map(frame => frame.closes), [1, 1, 1]);
});

test('1080p can submit a full default ring synchronously and recover from a rejected queue', async () => {
  const s = stalledCapture();
  for (let i = 0; i < s.ring.length; i++) s.capture(1);
  assert.equal(s.submits.length, 12);
  assert.equal(s.frames.capture(12000), null);
  for (const entry of s.pending) entry.reject(Error('queue failed'));
  await settle();
  assert(s.decoded.every(frame => frame.closes === 1));
  const recovered = s.capture(1);
  s.pending.at(-1).resolve();
  await settle();
  assert.equal(recovered.closes, 1);
});

test('a synchronous upload failure frees the decoder frame and its capacity immediately', async () => {
  const s = stalledCapture({ringSize: 2});
  for (const [object, method] of [[s.device, 'importExternalTexture'], [s.gpu, 'ingest'],
    [s.device.queue, 'submit'], [s.device.queue, 'onSubmittedWorkDone']]) {
    const original = object[method], error = Error(method);
    object[method] = () => { throw error; };
    assert.throws(() => s.capture(2), e => e === error);
    object[method] = original;
    assert.equal(s.decoded.at(-1).closes, 1);
  }
  assert.equal(s.pending.length, 0);
  assert.equal(s.frames.stats().inUse, 0);
  s.capture(2);
  s.pending[0].resolve();
  await settle();
  assert.deepEqual(s.decoded.map(frame => frame.closes), [1, 1, 1, 1, 1]);
});

test('capture profiling and decoder release share a single queue completion', async () => {
  const results = [];
  const timers = {create: () => ({start: () => ({slot: 0}), stop() {}, submitted() {},
    done() { results.push('done'); }, failed() { results.push('failed'); }, close() {}})};
  const s = stalledCapture({width: 4096, height: 2160, timers});
  s.capture(2);
  s.capture(2);
  assert.equal(s.pending.length, 2);
  s.pending[0].resolve();
  s.pending[1].reject(Error('device lost'));
  await settle();
  assert.deepEqual(results, ['done', 'failed']);
  assert.deepEqual(s.decoded.map(frame => frame.closes), [1, 1]);
});

test('an interpolated frame keeps its inputs until it renders, renders once, and returns its texture', async () => {
  const s = setup({ringSize: 2});
  const a = s.frames.capture(1000), b = s.frames.capture(2000);
  const mid = s.frames.interpolated(a, b, 1500, 0.5);
  a.close(); b.close();
  await settle();
  // The inputs stay in the ring while the render is still to come.
  assert.equal(s.frames.capture(3000), null);
  const shown = mid.retain(1500);
  mid.close();
  assert.equal(shown.view, undefined);
  assert.equal(shown.prepare(), null);
  assert.equal(shown.prepare(), null);
  assert.equal(s.renders.length, 1);
  assert.deepEqual({...s.renders[0], view: undefined}, {a: 0, b: 1, fraction: 0.5, view: undefined, format: 'bgra8unorm'});
  assert.equal(shown.view, s.renders[0].view);
  // Rendered: the ring textures are free again, and the output texture returns to the pool.
  const c = s.frames.capture(3000), d = s.frames.capture(4000);
  assert(c && d);
  const output = s.textures.find(t => t.createView && t.format === 'bgra8unorm');
  shown.close();
  const next = s.frames.interpolated(c, d, 3500, 0.5);
  c.close(); d.close();
  next.prepare();
  assert.equal(s.textures.filter(t => t.format === 'bgra8unorm').length, 1, 'the pooled texture was reused');
  assert(!output.destroyed);
  next.close();
});

test('an engine that submits asynchronously gets its renders one at a time, in order', async () => {
  const s = setup({async: true, ringSize: 4});
  const a = s.frames.capture(1000), b = s.frames.capture(2000);
  const one = s.frames.interpolated(a, b, 1250, 0.25), two = s.frames.interpolated(a, b, 1500, 0.5);
  const first = one.prepare(), second = two.prepare();
  assert.equal(typeof first.then, 'function');
  assert.equal(s.renders.length, 1);
  s.finishRender();
  await first;
  await settle();
  assert.equal(s.renders.length, 2);
  assert.equal(s.renders[1].fraction, 0.5);
  s.finishRender();
  await second;
});

test('a dropped asynchronous interpolation keeps its inputs until submission', async () => {
  const s = setup({async: true, ringSize: 2});
  const a = s.frames.capture(0), b = s.frames.capture(2000);
  const mid = s.frames.interpolated(a, b, 1000, .5);
  const pending = mid.prepare();
  a.close(); b.close(); mid.close();
  assert.equal(s.frames.capture(3000), null);
  s.finishRender();
  await pending;
  assert.equal(s.frames.stats().inUse, 0);
  assert(s.frames.capture(4000));
});

test('a render without a free timestamp slot excludes time queued behind timed renders', async () => {
  let now = 0, next = 0;
  const timers = {create(_, {always, onSample}) {
    if (!always) return null;
    return {start: () => ({slot: next < 4 ? next++ : -1}), stop() {}, submitted() {}, close() {},
      done(call) { if (call.slot >= 0) onSample(4); }};
  }};
  const {frames, device} = setup({timers, clock: {now: () => now}});
  const a = frames.capture(0), b = frames.capture(6000);
  const pending = [];
  device.queue.onSubmittedWorkDone = () => new Promise(resolve => pending.push(resolve));
  for (let i = 1; i <= 5; i++) {
    const mid = frames.interpolated(a, b, i * 1000, i / 6);
    mid.prepare();
    mid.close();
  }
  // All five were submitted at zero. Only the last one needs the completion clock.
  for (const complete of pending) {
    now += 4;
    complete();
    await settle();
  }
  assert.equal(frames.stats().renders, 5);
  assert.equal(frames.stats().renderGpuMs, 20);
  assert.equal(frames.stats().costMs, 4);
  a.close(); b.close(); frames.close();
});

test('queue completions count renders before timestamp readback and exclude time behind another render', async () => {
  let now = 0;
  const readbacks = [];
  const timers = {create(_, {always, onSample}) {
    if (!always) return null;
    return {start: () => ({slot: 0}), stop() {}, submitted() {}, close() {},
      done(call, elapsed) { readbacks.push(ms => onSample(ms ?? elapsed)); }};
  }};
  const {frames, device} = setup({timers, clock: {now: () => now}});
  const a = frames.capture(0), b = frames.capture(3000);
  const pending = [];
  device.queue.onSubmittedWorkDone = () => new Promise(resolve => pending.push(resolve));
  for (const time of [1000, 2000]) {
    const mid = frames.interpolated(a, b, time, time / 3000);
    mid.prepare();
    mid.close();
  }
  assert.equal(frames.timing().count, 0);
  for (const finish of pending) {
    now += 5;
    finish();
    await settle();
  }
  assert.deepEqual({...frames.timing()}, {count: 2, totalMs: 10});
  assert.equal(frames.stats().renders, 2);
  readbacks[0](3); // Measured by the GPU.
  readbacks[1](null); // The queue estimate excludes the first five milliseconds.
  assert.equal(frames.stats().renderGpuMs, 8);
  assert.deepEqual({...frames.timing()}, {count: 2, totalMs: 10});
  a.close(); b.close(); frames.close();
});

test('failed capture and failed VFG renders release their query slots, with only inference errors tagged', async () => {
  const failed = [], closed = [];
  const timers = {create(_, {always}) {
    const name = always ? 'render' : 'capture';
    return {start: () => ({slot: 0, name}), stop() {}, submitted() {}, done() {},
      failed(call) { failed.push(call.name); }, close() { closed.push(name); }};
  }};
  const s = setup({timers, isVfg: true, ringSize: 2});
  const original = s.device.importExternalTexture;
  const error = new Error('input unreadable');
  s.device.importExternalTexture = () => { throw error; };
  assert.throws(() => s.frames.capture(0), e => e === error && !e.vfgInference);
  s.device.importExternalTexture = original;
  assert.deepEqual(failed, ['capture']);
  for (const async of [false, true]) {
    const a = s.frames.capture(0), b = s.frames.capture(2000);
    const mid = s.frames.interpolated(a, b, 1000, .5);
    a.close(); b.close();
    const fault = Object.freeze(Error('inference'));
    s.gpu.interpolate = () => { if (async) return Promise.reject(fault); throw fault; };
    const tagged = e => e.vfgInference === true && e.cause === fault;
    if (async) await assert.rejects(mid.prepare(), tagged);
    else assert.throws(() => mid.prepare(), tagged);
    assert.equal(s.frames.stats().inUse, 0);
    mid.close();
    await settle();
  }
  assert.deepEqual(failed, ['capture', 'render', 'render']);
  s.frames.close(); s.frames.close();
  assert.deepEqual(closed.sort(), ['capture', 'render']);
});

test('closing releases the ring and the pooled textures', () => {
  const s = setup({ringSize: 2});
  const a = s.frames.capture(1000), b = s.frames.capture(2000);
  const mid = s.frames.interpolated(a, b, 1500, 0.5);
  mid.prepare();
  mid.close();
  s.frames.close();
  assert.equal(s.gpu.released, 1);
  assert(s.textures.filter(t => t.format === 'bgra8unorm').every(t => t.destroyed));
  assert.equal(s.frames.capture(3000), null);
});

test('the shortest wait goes by the periods on the system clock, which a playback rate divides', () => {
  const {frames} = setup(), cost = frames.stats().costMs;
  // Periods at 1x and at 2x, where both are half as long. 30 → 60 FPS lines up at any rate, and
  // waits for an input period less an output period; 24 → 60 does not, and waits for a whole one.
  for (const rate of [1, 2]) {
    const input = 1000 / (30 * rate), output = 1000 / (60 * rate);
    assert.equal(frames.baseLead(input, output), Math.max(30, input - output + cost + 10));
    assert.equal(frames.baseLead(input, output, 20), 20 + (input - output) + cost + 10);
    assert.equal(frames.baseLead(1000 / (24 * rate), output), Math.max(30, 1000 / (24 * rate) + cost + 10));
  }
  // 24 → 60 FPS needs 60 ms at 1x and 39 ms at 2x, with the 8 ms render cost assumed at first.
  assert(frames.baseLead(1000 / 48, 1000 / 120) < frames.baseLead(1000 / 24, 1000 / 60));
});
