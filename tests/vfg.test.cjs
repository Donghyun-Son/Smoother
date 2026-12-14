'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {text} = require('./helpers/text.cjs');
const source = readFileSync(join(__dirname, '../engine/vfg.js'), 'utf8');

function setup({supported = true, validationError = null, delayedRelease = false, timer} = {}) {
  const copies = [], calls = [], captures = [], releases = [], loads = [];
  const textures = [], pairs = [], formats = [], targets = [], forgotten = [];
  let lost, uncaptured, complete, waiting, release, held, resume, clock = 0, submits = 0, waits = 0;
  const scope = {
    SmootherGpuTimer: timer,
    SmootherText: text(), Float16Array, performance: {now: () => clock}, GPUTextureUsage: {TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4, STORAGE_BINDING: 8},
    SmootherModelClient: {async load(id) { loads.push(id); return {id}; }},
    OffscreenCanvas: class {
      getContext(type) {
        assert.equal(type, 'webgpu');
        return {configure({device: d}) { assert.equal(d, device); },
          unconfigure() { releases.push('context'); }, getCurrentTexture() { return texture(); }};
      }
    },
    VideoFrame: class {
      constructor(canvas, {timestamp}) { this.timestamp = timestamp; captures.push(this); }
      close() { this.closed = true; }
    },
    navigator: {gpu: {getPreferredCanvasFormat: () => 'bgra8unorm', requestAdapter: async () => ({
      limits: {maxTextureDimension2D: 16384}, features: new Set(supported ? ['shader-f16'] : []),
      async requestDevice(options) {
        assert(!('requiredLimits' in options));
        assert.deepEqual([...options.requiredFeatures], ['shader-f16']);
        return device;
      }
    })}}
  };
  function texture(options = {}) {
    const made = {...options, destroyed: 0, createView: () => ({format: options.format, texture: made}),
      destroy() { made.destroyed++; }};
    textures.push(made);
    return made;
  }
  const device = {
    limits: {maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 128 * 1024 ** 2},
    lost: new Promise(resolve => { lost = resolve; }),
    addEventListener(_, fn) { uncaptured = fn; },
    removeEventListener(_, fn) { assert.equal(fn, uncaptured); },
    pushErrorScope() {}, async popErrorScope() { return validationError; },
    createTexture: texture, createShaderModule: () => ({}), createBindGroup: () => ({}), createSampler: () => ({}),
    createRenderPipeline: () => ({getBindGroupLayout() {}}),
    async createRenderPipelineAsync({fragment}) {
      formats.push(fragment.targets[0].format);
      return {getBindGroupLayout() {}};
    },
    createCommandEncoder() {
      return {beginRenderPass({colorAttachments: [{view}]}) {
        targets.push(view);
        return {setPipeline() {}, setBindGroup() {}, draw(n) { assert.equal(n, 3); }, end() {}};
      }, finish() { return this; }};
    },
    queue: {
      copyExternalImageToTexture({source}) { copies.push(source); }, submit() { submits++; },
      onSubmittedWorkDone() { waits++; return waiting ?? Promise.resolve(); }
    },
    destroy() { releases.push('device'); }
  };
  function backend(id) {
    return {async create(d, w, h, model) {
      if (id === 'vfg-small') assert.equal(d, device);
      else assert.notEqual(d, device);
      assert.equal(model.id, id);
      return {
        device,
        encode(_, a, b, out, fraction, samePair) {
          assert.equal(a.format, 'rgba8unorm');
          assert.equal(b.format, 'rgba8unorm');
          assert.notEqual(a, b);
          assert.equal(out.format, 'rgba16float');
          calls.push([fraction, samePair]);
          pairs.push([a, b]);
          return held;
        },
        // Only High keeps bind groups that must be dropped with a released ring.
        ...id === 'vfg-high' ? {forget(view) { forgotten.push(view); }} : {},
        destroy() {
          releases.push('pipeline');
          if (delayedRelease) return new Promise(resolve => { release = resolve; });
        }
      };
    }};
  }
  scope.SmootherVfgSmall = backend('vfg-small');
  scope.SmootherVfgHigh = backend('vfg-high');
  runInNewContext(source, scope);
  return {create: (id, w = 1920, h = 1080) => scope.SmootherVfgEngine.create(w, h, id), copies, calls, captures, loads, releases,
    device, textures, pairs, formats, targets, forgotten, submits: () => submits, waits: () => waits,
    error() { uncaptured(); }, lose() { lost(); }, release() { release(); }, at(ms) { clock = ms; },
    stall() { waiting = new Promise(resolve => { complete = resolve; }); }, complete() { complete(); },
    // Keep the pipeline's encode pending, as High's does while inference runs.
    hold() { held = new Promise(resolve => { resume = resolve; }); }, resume() { held = undefined; resume(); }};
}
const frame = () => ({displayWidth: 1920, displayHeight: 1080});

test('both VFG adapters retain input textures and the original media timestamps', async () => {
  for (const id of ['vfg-small', 'vfg-high']) {
    const env = setup({delayedRelease: id === 'vfg-high'});
    const e = await env.create(id);
    const a = frame(), b = frame(), c = frame();
    const first = await e.interpolate(a, b, 2001, 0.25);
    assert.equal(first.timestamp, 2001);
    await e.interpolate(a, b, 5001, 0.75);
    await e.interpolate(b, c, 8001, 0.5);
    assert.equal(env.copies.length, 3);
    assert.equal(env.copies[2], c);
    e.resetInputs();
    await e.interpolate(b, c, 9001, 0.6);
    assert.equal(env.copies.length, 5);
    assert.deepEqual(env.calls, [[0.25, false], [0.75, true], [0.5, false], [0.6, false]]);
    e.close(); e.close();
    if (id === 'vfg-high') {
      assert.deepEqual(env.releases, ['context', 'pipeline']);
      env.release();
      await new Promise(setImmediate);
    }
    assert(!first.closed);
    assert.equal(e.reusable, false);
    assert.deepEqual(env.releases, id === 'vfg-high' ? ['context', 'pipeline'] : ['context', 'pipeline', 'device']);
  }
});

test('unsupported hardware never reads the model and setup failures dispose partial state', async () => {
  const env = setup({supported: false});
  await assert.rejects(env.create('vfg-small'), {code: 'unsupported'});
  assert.deepEqual(env.loads, []);
  const fail = setup({validationError: Error('invalid shader')});
  await assert.rejects(fail.create('vfg-small'), /invalid shader/);
  assert.deepEqual(fail.releases, ['context', 'pipeline', 'device']);
});

test('VFG distinguishes adapter, device and Small workspace size limits from missing FP16', async () => {
  for (const id of ['vfg-small', 'vfg-high']) {
    const s = setup({delayedRelease: id === 'vfg-high'});
    await assert.rejects(s.create(id, 1920, 17000), {code: 'size'});
    assert.deepEqual(s.loads, []);
    await assert.rejects(s.create(id, 9000, 1080), {code: 'size'});
    assert.deepEqual(s.textures, []);
    assert.deepEqual(s.releases, id === 'vfg-high' ? ['pipeline'] : ['device']);
    if (id === 'vfg-high') s.release();
  }
  const small = setup();
  small.device.limits.maxTextureDimension2D = 16384;
  await assert.rejects(small.create('vfg-small', 16000, 540), {code: 'size'});
  assert.deepEqual(small.textures, []);
  const s = setup();
  // 4K scales to 960 by 540 with a 16-pixel alignment border.
  s.device.limits.maxStorageBufferBindingSize = 960 * 544 * 16;
  (await s.create('vfg-small', 2160, 3840)).close();
});

test('a failed VFG setup releases its profiling timer, including on the shared High device', async () => {
  for (const id of ['vfg-small', 'vfg-high']) {
    let closed = 0;
    const timer = {features: (_, features) => features, create: () => ({close() { closed++; }})};
    const s = setup({validationError: Error('invalid shader'), delayedRelease: id === 'vfg-high', timer});
    await assert.rejects(s.create(id), /invalid shader/);
    assert.equal(closed, 1);
    if (id === 'vfg-high') s.release();
  }
});

test('closing High waits for a pending encode before freeing the runtime', async () => {
  for (const gpu of [true, false]) {
    const s = setup({delayedRelease: true}), engine = await s.create('vfg-high');
    s.hold();
    if (gpu) engine.gpu.createRing(2);
    const pending = gpu ? engine.gpu.interpolate(0, 1, .5, {}, 'bgra8unorm')
      : engine.interpolate(frame(), frame(), 1, .5);
    await new Promise(setImmediate);
    assert.equal(s.calls.length, 1);
    if (gpu) engine.gpu.release();
    engine.close();
    engine.close();
    assert.equal(engine.reusable, false);
    assert(!s.releases.includes('pipeline'));
    s.resume();
    await assert.rejects(pending);
    assert.equal(s.submits(), 0);
    assert.deepEqual(s.releases, ['context', 'pipeline']);
    s.release();
  }
});

test('VFG checks sizes and fractions, keeps two frames on the GPU, and stops after a loss', async () => {
  const env = setup(), e = await env.create('vfg-small');
  const a = frame(), b = frame();
  for (const value of [0, 1, NaN]) await assert.rejects(e.interpolate(a, b, 1, value));
  await assert.rejects(e.interpolate(a, {...b, displayWidth: 960}, 1, .5));
  env.stall();
  // Frames come back once submitted; a third waits until the GPU has finished the first.
  const first = await e.interpolate(a, b, 1, .5);
  const second = await e.interpolate(a, b, 2, .6);
  let waited = false;
  const third = e.interpolate(a, b, 3, .7).finally(() => { waited = true; });
  await new Promise(setImmediate);
  assert.equal(waited, false);
  assert.equal(e.reusable, false);
  await assert.rejects(e.interpolate(a, b, 4, .8), {message: text()('engineBusy')});
  assert.equal(e.timing().count, 0);
  env.lose();
  env.complete();
  await assert.rejects(third);
  assert(!first.closed && !second.closed);
  assert(env.captures[2]?.closed !== false);
  assert.equal(e.reusable, false);
  e.close();
});

test('VFG times the GPU work of each frame, not its wait behind the frame before', async () => {
  const env = setup(), e = await env.create('vfg-small');
  const a = frame(), b = frame();
  env.stall();
  env.at(0);
  await e.interpolate(a, b, 1, .5);
  env.at(1);
  await e.interpolate(a, b, 2, .6);
  assert.deepEqual({...e.timing()}, {count: 0, totalMs: 0});
  // Both finish at 10 ms: the second ran on the GPU only after the first.
  env.at(10);
  env.complete();
  await new Promise(setImmediate);
  assert.deepEqual({...e.timing()}, {count: 2, totalMs: 10});
  e.close();
});

// The engine runs in another context, so its RangeError is matched by name.
const range = {name: 'RangeError'};
// Ring indices of the slots each encode read, from the views the pipeline was given.
const slotsOf = (env, ring) => env.pairs.map(pair => pair.map(view => ring.findIndex(slot => slot.view === view)));

test('engine.gpu allocates a ring and reuses High\'s backbone only while the pair and both slots are unchanged',
  async () => {
    for (const id of ['vfg-small', 'vfg-high']) {
      const env = setup({delayedRelease: id === 'vfg-high'}), e = await env.create(id), gpu = e.gpu;
      assert.equal(gpu.device, env.device);
      assert.equal(gpu.levels, 1);
      gpu.setLevel(0);
      assert.throws(() => gpu.setLevel(1), range);
      const before = env.textures.length;
      const ring = gpu.createRing(3);
      assert.equal(ring.length, 3);
      for (const [i, {texture, view}] of ring.entries()) {
        assert.equal(texture, env.textures[before + i]);
        assert.deepEqual([...texture.size], [1920, 1080]);
        assert.equal(texture.format, 'rgba8unorm');
        assert.equal(texture.usage, 1 | 2 | 4, 'TEXTURE_BINDING | COPY_DST | RENDER_ATTACHMENT');
        assert.equal(view.texture, texture);
      }
      // VFG records nothing per frame: any use of the encoder would throw.
      const encoder = Object.freeze({});
      const target = {}, draw = (a, b, t) => gpu.interpolate(a, b, t, target, 'bgra8unorm');
      for (const i of [0, 1, 2]) gpu.ingest(encoder, i);
      await draw(0, 1, .25);
      await draw(0, 1, .75);
      gpu.ingest(encoder, 2);
      await draw(0, 1, .5);
      gpu.ingest(encoder, 1);
      await draw(0, 1, .5);
      await draw(1, 2, .5);
      await draw(1, 2, .6);
      await draw(2, 1, .5);
      assert.deepEqual(slotsOf(env, ring), [[0, 1], [0, 1], [0, 1], [0, 1], [1, 2], [1, 2], [2, 1]]);
      // Reused for the same pair, also after an unrelated slot changed; recomputed after a new
      // frame in slot 1, for a new pair, and for the same slots in the reverse order.
      assert.deepEqual(env.calls.map(([, same]) => same), [false, true, true, false, false, true, false]);
      assert.deepEqual(env.calls.map(([t]) => t), [.25, .75, .5, .5, .5, .6, .5]);
      assert(env.targets.every(view => view === target));
      assert.equal(env.targets.length, 7);
      assert.equal(env.submits(), 7);
      e.close();
    }
  });

test('engine.gpu submits each frame without waiting for the GPU and builds one draw per target format', async () => {
  for (const id of ['vfg-small', 'vfg-high']) {
    const env = setup({delayedRelease: id === 'vfg-high'}), e = await env.create(id), gpu = e.gpu;
    gpu.createRing(2);
    // Unlike the VideoFrame path, nothing waits for earlier frames to finish on the GPU.
    env.stall();
    const small = {}, large = {};
    for (let i = 0; i < 6; i++) {
      await gpu.interpolate(0, 1, (i + 1) / 8, i % 2 ? small : large, i < 4 ? 'bgra8unorm' : 'rgba8unorm');
    }
    assert.equal(env.waits(), 0);
    assert.equal(env.submits(), 6);
    assert.deepEqual(env.targets, [large, small, large, small, large, small]);
    assert.deepEqual(env.formats, ['bgra8unorm', 'rgba8unorm']);
    // Calls come one at a time; a second one while the first is recording is refused.
    const first = gpu.interpolate(0, 1, .5, small, 'bgra8unorm');
    await assert.rejects(gpu.interpolate(0, 1, .6, small, 'bgra8unorm'), {message: text()('engineBusy')});
    await first;
    assert.equal(e.reusable, true);
    e.close();
  }
});

test('engine.gpu checks its arguments, keeps the VideoFrame path apart, and releases its ring', async () => {
  for (const id of ['vfg-small', 'vfg-high']) {
    const env = setup({delayedRelease: id === 'vfg-high'}), e = await env.create(id), gpu = e.gpu;
    const target = {}, draw = (a, b, t) => gpu.interpolate(a, b, t, target, 'bgra8unorm');
    assert.throws(() => gpu.createRing(1), range);
    await assert.rejects(draw(0, 1, .5), range);
    const old = gpu.createRing(3);
    for (const value of [0, 1, NaN]) await assert.rejects(draw(0, 1, value), {message: text()('fractionInvalid')});
    for (const [a, b] of [[0, 3], [-1, 0], [0, 1.5], ['0', 1]]) await assert.rejects(draw(a, b, .5), range);
    assert.throws(() => gpu.ingest({}, 3), range);
    await draw(0, 1, .5);
    // A new ring replaces the old one, whose textures and High's bind groups for them go.
    const ring = gpu.createRing(2);
    assert(old.every(slot => slot.texture.destroyed === 1));
    assert.deepEqual(env.forgotten, id === 'vfg-high' ? Array.from(old, slot => slot.view) : []);
    await draw(0, 1, .5);
    await draw(0, 1, .6);
    // Both paths share the pipeline, so neither reuses features the other overwrote.
    const a = frame(), b = frame();
    await e.interpolate(a, b, 1, .5);
    await draw(0, 1, .7);
    await draw(0, 1, .8);
    await e.interpolate(a, b, 2, .5);
    assert.deepEqual(env.calls.map(([, same]) => same), [false, false, true, false, false, true, false]);
    // Releasing during an encode, as while High awaits inference, submits nothing.
    const submitted = env.submits();
    env.hold();
    const pending = draw(0, 1, .5);
    await new Promise(setImmediate);
    gpu.release();
    env.resume();
    await assert.rejects(pending, {message: text()('engineClosed')});
    assert.equal(env.submits(), submitted);
    assert(ring.every(slot => slot.texture.destroyed === 1));
    await assert.rejects(draw(0, 1, .5), range);
    // close() also releases a ring, and nothing works afterwards.
    const last = gpu.createRing(2);
    e.close();
    assert(last.every(slot => slot.texture.destroyed === 1));
    assert.throws(() => gpu.ingest({}, 0), {message: text()('engineClosed')});
    await assert.rejects(draw(0, 1, .5), {message: text()('engineClosed')});
    assert.throws(() => gpu.createRing(2), {message: text()('engineClosed')});
  }
});

test('packaged High runtime runs a synthetic ONNX graph locally with string compilation disabled', async () => {
  const {execFileSync} = require('node:child_process');
  // ModelProto with one float32 input, one Relu and one output, opset 17.
  const code = `
    import * as ort from './engine/ort/ort.webgpu.bundle.min.mjs';
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmBinary = Uint8Array.from(fs.readFileSync('engine/ort/ort-wasm-simd-threaded.asyncify.wasm')).buffer;
    const graph = Buffer.from('0808420210113a360a0c0a0178120179220452656c751204746573745a0f0a0178120a0a08080112040a020801620f0a0179120a0a08080112040a020801', 'hex');
    const session = await ort.InferenceSession.create(graph, {executionProviders: ['wasm']});
    try {
      for (const v of [-5, 7]) {
        const x = new ort.Tensor('float32', new Float32Array([v]), [1]);
        const {y} = await session.run({x});
        assert.equal(y.data[0], Math.max(v, 0));
        x.dispose(); y.dispose();
      }
    } finally { await session.release(); }
  `;
  execFileSync(process.execPath, ['--disallow-code-generation-from-strings', '--input-type=module', '-e', code],
    {cwd: join(__dirname, '..'), stdio: 'pipe'});
});
