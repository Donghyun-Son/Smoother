'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const context = {};
for (const file of ['shared/messages.js', 'engine/adapter.js']) {
  runInNewContext(readFileSync(join(__dirname, '..', file), 'utf8'), context);
}
const size = (width, height) => Array.from(context.YTRifeEngine.inferenceSize(width, height));

test('a picture of any shape gets about the flow samples of a 16:9 frame', () => {
  for (const [width, height] of [[1920, 1080], [1280, 720], [3840, 2160], [854, 480], [1920, 1200]]) {
    assert.deepEqual(size(width, height), [640, 384]);
  }
  assert.deepEqual(size(1080, 1920), [384, 640]);
  assert.deepEqual(size(720, 1280), [384, 640]);
  assert.deepEqual(size(2560, 1080), [768, 320]);
  assert.deepEqual(size(1440, 1080), [576, 448]);
  assert.deepEqual(size(1080, 1080), [512, 512]);
  for (let width = 400; width <= 4000; width += 180) {
    for (let height = 400; height <= 4000; height += 180) {
      const [w, h] = size(width, height);
      assert(w % 64 === 0 && h % 64 === 0);
      // Rounding each side to the network's grid moves the count by a few rows or columns.
      if (width * height > 640 * 384) assert(Math.abs(w * h / (640 * 384) - 1) < .25, `${width}×${height} → ${w}×${h}`);
    }
  }
});

test('a small picture is not enlarged beyond the network grid', () => {
  assert.deepEqual(size(320, 240), [320, 256]);
  assert.deepEqual(size(480, 360), [512, 384]);
  assert.deepEqual(size(100, 50), [128, 64]);
  assert.deepEqual(size(16, 16), [64, 64]);
});

test('an unsupported model or video size is marked as a failure that cannot pass', async () => {
  for (const args of [[1920, 1080, '4.9'], [0, 1080], [1920.5, 1080]]) {
    await assert.rejects(context.YTRifeEngine.create(...args), error => error.permanent === true);
  }
});

// Load the network and weights normally. Record the lifetime of each GPU buffer without
// allocating the large textures and tensors on a physical GPU.
function setup({failHalf = false} = {}) {
  const buffers = new Set(), requests = [];
  const pipeline = () => ({getBindGroupLayout() {}});
  const device = {
    features: new Set(), limits: {maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 128 * 1024 ** 2},
    queue: {writeBuffer() {}}, lost: new Promise(() => {}), addEventListener() {},
    pushErrorScope() {}, popErrorScope() {}, destroyed: 0, destroy() { this.destroyed++; },
    createShaderModule() {}, createComputePipeline: pipeline, createSampler() {}, createBindGroup() {},
    createTexture() { return {createView() {}, destroy() {}}; },
    createBuffer({size}) {
      const buffer = {size, destroy() { assert(buffers.delete(this), 'destroy each buffer only once'); }};
      buffers.add(buffer);
      return buffer;
    }
  };
  const adapter = {
    features: new Set(['shader-f16']), limits: {maxTextureDimension2D: 16384},
    async requestDevice(options) {
      requests.push([...options.requiredFeatures]);
      assert(!('requiredLimits' in options));
      if (failHalf && options.requiredFeatures.length) throw Error('FP16 unavailable');
      return device;
    }
  };
  const scope = {
    chrome: {runtime: {getURL: file => join(__dirname, '..', file)}},
    fetch: async file => ({ok: true, arrayBuffer: () => readFileSync(file).buffer,
      json: () => JSON.parse(readFileSync(file))}),
    navigator: {gpu: {requestAdapter: async () => adapter, getPreferredCanvasFormat: () => 'bgra8unorm'}},
    GPUTextureUsage: {}, GPUBufferUsage: {},
    OffscreenCanvas: class { getContext() { return {configure() {}, unconfigure() {}}; } }
  };
  for (const file of ['shared/messages.js', 'engine/rife.js', 'engine/adapter.js']) {
    runInNewContext(readFileSync(join(__dirname, '..', file), 'utf8'), scope);
  }
  return {create: scope.YTRifeEngine.create, requests, device, buffers};
}

test('RIFE checks texture and subtitle history sizes on each device without raising its limits', async () => {
  for (const [w, h, failHalf] of [[10240, 5760, false], [8192, 4320, false], [1080, 9000, true]]) {
    const s = setup({failHalf});
    await assert.rejects(s.create(w, h), {permanent: true, message: 'textureTooLarge'});
    assert.deepEqual(s.requests, failHalf ? [['shader-f16'], []] : [['shader-f16']]);
    assert.equal(s.buffers.size, 0);
    assert.equal(s.device.destroyed, 1);
  }
  const s = setup();
  (await s.create(8192, 4096)).close(); // Exactly 128 MiB.
});

test('RIFE releases just the ring tensors on reuse, including after a flow level change', async () => {
  for (const [w, h, count] of [[1920, 1080, 12], [3840, 2160, 8]]) {
    const s = setup(), engine = await s.create(w, h);
    const initial = new Set(s.buffers);
    for (let i = 0; i < 3; i++) {
      engine.gpu.createRing(count);
      assert.equal(s.buffers.size, initial.size + count);
      engine.gpu.release();
      assert.deepEqual(s.buffers, initial);
    }
    engine.gpu.createRing(count);
    engine.gpu.setLevel(1);
    engine.gpu.createRing(count);
    assert.equal(s.buffers.size, initial.size + count);
    engine.gpu.release();
    assert.equal(s.buffers.size, initial.size);
    engine.gpu.setLevel(0); // Reconfiguring must not destroy already released tensors.
    engine.close();
  }
});

test('a batch larger than a storage binding keeps the requested size and falls back to serial', async () => {
  const s = setup();
  // At 640 × 384 in FP32 the four-time input needs 105 MiB. A single
  // frame and the 4K subtitle history both fit under this test limit.
  s.device.limits.maxStorageBufferBindingSize = 64 * 1024 ** 2;
  const engine = await s.create(3840, 2160, undefined, 4);
  assert.equal(engine.gpu.requestedBatchSize, 4);
  assert.equal(engine.gpu.batchSize, 1);
  assert([...s.buffers].every(buffer => buffer.size <= s.device.limits.maxStorageBufferBindingSize));
  engine.close();
});

test('sharing motion avoids batch allocation and disabling subtitle protection omits the history buffer', async () => {
  const s = setup();
  const engine = await s.create(3840, 2160, undefined, 4, {perFrameMotion: false, overlayProtection: false});
  assert.equal(engine.gpu.batchSize, 1);
  assert.equal(engine.gpu.setOptimizationLevel(2), false);
  assert(![...s.buffers].some(buffer => buffer.size === 3840 * 2160 * 4));
  engine.close();
});

test('automatic RIFE switches only between pairs and keeps its network, passes and batch capacity', async () => {
  const {device, buffers, create} = setup();
  let dispatches = 0, clears = 0, builds = 0;
  const pass = {setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() { dispatches++; }, end() {}, draw() {}};
  device.createShaderModule = () => { builds++; };
  device.createRenderPipeline = device.createComputePipeline;
  device.createCommandEncoder = () => ({beginComputePass: () => pass, beginRenderPass: () => pass,
    finish() {}, clearBuffer() { clears++; }});
  device.queue.submit = () => {};
  const engine = await create(1920, 1080, undefined, 4, {
    autoOptimize: true, perFrameMotion: false, overlayProtection: false, sceneDetection: false
  });
  const {gpu} = engine;
  assert.equal(gpu.batchSize, 4);
  assert.equal(gpu.optimizationLevel, 0);
  const ring = gpu.createRing(2);
  const put = i => gpu.ingest(device.createCommandEncoder(), i);
  const times = [.2, .4, .6, .8];
  const draw = i => {
    dispatches = 0;
    gpu.interpolate(0, 1, times[i], {}, 'rgba8unorm', times);
    return dispatches;
  };
  put(0); put(1);
  const full = draw(0), initial = new Set(buffers), shaders = builds;
  assert(gpu.setOptimizationLevel(1));
  assert.equal(gpu.optimizationLevel, 1);
  assert.equal(draw(2), 3); // cut, core, grow on the same precise batch
  assert.equal(gpu.activeOptimizationLevel, 0);
  put(1);
  assert.equal(draw(1), full); // the first surviving intermediate computes the pair
  assert.equal(gpu.activeOptimizationLevel, 1);
  assert.equal(draw(3), 2); // also reuses the midpoint's cut flag
  gpu.setOptimizationLevel(2); put(1);
  assert.equal(draw(1), full - 3); // no history, core or grow
  assert.equal(draw(3), 0);
  assert(gpu.activeShareMotion);
  assert(gpu.setOptimizationLevel(2, false));
  assert.equal(draw(3), 0); // deferred until the next pair
  put(1);
  assert.equal(draw(1), full - 3);
  assert.equal(draw(3), 1); // precise slices each test for cuts
  assert.equal(gpu.activeShareMotion, false);
  gpu.setOptimizationLevel(3); put(1);
  assert.equal(draw(0), full - 4); // no cut
  gpu.setOptimizationLevel(0); put(1);
  assert.equal(draw(2), full);
  assert.equal(clears, 1, 'drop stale history after skipping pairs');
  assert.equal(gpu.activeOptimizationLevel, 0);
  assert.equal(builds, shaders);
  assert.deepEqual(buffers, initial);
  gpu.release(ring);
  engine.close();
});

test('a partial RIFE ring is released when allocation fails', async () => {
  const s = setup(), engine = await s.create(1920, 1080);
  const initial = new Set(s.buffers);
  let allocated = 0, destroyed = 0;
  s.device.createTexture = () => {
    if (allocated === 2) throw Error('allocation failed');
    allocated++;
    return {createView() {}, destroy() { destroyed++; }};
  };
  assert.throws(() => engine.gpu.createRing(3), /allocation failed/);
  assert.equal(destroyed, 2);
  assert.deepEqual(s.buffers, initial);
  engine.close();
});
