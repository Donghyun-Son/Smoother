'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {text} = require('./text.cjs');
const source = readFileSync(join(__dirname, '../engine/vfg.js'), 'utf8');

function setup({supported = true, validationError = null, delayedRelease = false} = {}) {
  const copies = [], calls = [], captures = [], releases = [], loads = [];
  let lost, uncaptured, complete, waiting, release, clock = 0;
  const scope = {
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
      limits: {maxTextureDimension2D: 8192}, features: new Set(supported ? ['shader-f16'] : []),
      async requestDevice({requiredFeatures}) {
        assert.deepEqual([...requiredFeatures], ['shader-f16']);
        return device;
      }
    })}}
  };
  function texture({format} = {}) { return {createView: () => ({format}), destroy() {}}; }
  const device = {
    lost: new Promise(resolve => { lost = resolve; }),
    addEventListener(_, fn) { uncaptured = fn; },
    removeEventListener(_, fn) { assert.equal(fn, uncaptured); },
    pushErrorScope() {}, async popErrorScope() { return validationError; },
    createTexture: texture, createShaderModule: () => ({}), createBindGroup: () => ({}),
    createRenderPipeline: () => ({getBindGroupLayout() {}}),
    createCommandEncoder() {
      return {beginRenderPass: () => ({setPipeline() {}, setBindGroup() {}, draw(n) { assert.equal(n, 3); }, end() {}}),
        finish() { return this; }};
    },
    queue: {
      copyExternalImageToTexture({source}) { copies.push(source); }, submit() {},
      onSubmittedWorkDone() { return waiting ?? Promise.resolve(); }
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
        },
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
  return {create: id => scope.SmootherVfgEngine.create(1920, 1080, id), copies, calls, captures, loads, releases,
    error() { uncaptured(); }, lose() { lost(); }, release() { release(); }, at(ms) { clock = ms; },
    stall() { waiting = new Promise(resolve => { complete = resolve; }); }, complete() { complete(); }};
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
