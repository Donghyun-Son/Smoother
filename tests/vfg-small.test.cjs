'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash, webcrypto} = require('node:crypto');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');

const source = readFileSync(join(__dirname, '../engine/vfg-small.js'), 'utf8');
function library(overrides = {}) {
  const context = {ArrayBuffer, crypto: webcrypto, Float16Array: globalThis.Float16Array,
    GPUBufferUsage: {STORAGE: 128, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64}, ...overrides};
  runInNewContext(source, context);
  return context.SmootherVfgSmall;
}

// Zero-valued 4x4 test tensors exercise packing, binding and dispatch without model
// assets. The extension authenticates real user imports before calling this layer.
function fixture() {
  const tensors = {};
  let offset = 0;
  function layer(name, bias = true) {
    for (const suffix of bias ? ['weight', 'bias'] : ['weight']) {
      tensors[name + '_' + suffix] = {offset, size: 32, dtype: 'float16', logical_shape: [4, 4, 1, 1]};
      offset += 32;
    }
  }
  for (let stage = 1; stage <= 3; stage++) {
    const prefix = 'feature_bone_block' + stage + '_conv_';
    if (stage > 1) {
      layer('feature_bone_patch_embed' + stage + '_0');
      layer('feature_bone_patch_embed' + stage + '_1', false);
    }
    for (let i = 0; i < 4; i++) layer(prefix + i, i % 2 === 0);
  }
  for (let i = 0; i < 7; i++) layer('feature_bone_patch_embed4_layers_' + i);
  for (const stage of [4, 5]) {
    layer('feature_bone_patch_embed' + stage + '_proj');
    for (let i = 0; i < 4; i++) {
      const p = 'feature_bone_block' + stage + '_block_' + i + '_';
      layer(p + 'window_norm_norm', false);
      layer(p + 'window_attention_to_qkv', false);
      layer(p + 'window_attention_to_out');
      layer(p + 'ff_norm_norm', false);
      layer(p + 'feed_forward_net_0');
      layer(p + 'feed_forward_net_2');
      tensors[p + 'window_attention_pos_embedding'] = {offset, size: 32, dtype: 'float16', logical_shape: [4, 4]};
      offset += 32;
    }
  }
  for (let i = 0; i < 3; i++) {
    layer('block_0_conv_' + i + '_0');
    if (i < 2) layer('block_0_conv_' + i + '_1', false);
  }
  const bytes = new ArrayBuffer(2438448);
  return {bytes, manifest: {model: 'vfg-small', byte_order: 'little_endian', tensor_count: 130,
    tensors, total_size_bytes: bytes.byteLength, raw_payload_bytes: 2438440,
    bundle_sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex')}};
}

function mockDevice() {
  const buffers = [], writes = [], passes = [], groups = [];
  const device = {
    features: new Set(['shader-f16']), limits: {maxTextureDimension2D: 8192},
    queue: {writeBuffer(buffer, offset, data) {
      assert(offset + data.byteLength <= buffer.size);
      writes.push({label: buffer.label, offset, data});
    }},
    createShaderModule({code}) {
      assert.match(code, /^enable f16;/);
      assert.doesNotMatch(code, /^\s*#/m);
      return {code};
    },
    async createComputePipelineAsync({label, compute}) {
      assert(compute.module.code.includes('fn ' + compute.entryPoint + '('));
      return {getBindGroupLayout: () => label};
    },
    createBuffer(desc) {
      const buffer = {...desc, destroyed: false, destroy() { assert(!this.destroyed); this.destroyed = true; }};
      buffers.push(buffer);
      return buffer;
    },
    createSampler: () => ({}),
    createBindGroup(desc) { groups.push(desc); return desc; },
  };
  const encoder = {
    clearBuffer(buf) { assert.equal(buf.label, 'vfg-hist'); },
    beginComputePass({label}) {
      const pass = {label, calls: []};
      passes.push(pass);
      return {setPipeline() {}, setBindGroup() {}, end() {}, dispatchWorkgroups(...xyz) { pass.calls.push(xyz); }};
    },
  };
  return {device, buffers, writes, encoder, passes, groups};
}

test('Small has no runtime dependency on a network or a browser with native FP16 support at script load', async () => {
  const {device} = mockDevice();
  await assert.rejects(library({Float16Array: undefined}).create(device, 1, 1, {}), /Float16Array/);
  device.features.clear();
  await assert.rejects(library().create(device, 1, 1, {}), /shader-f16/);
  assert.doesNotMatch(source, /\b(?:fetch|import|eval)\s*\(/);
});

const requiresF16 = {skip: typeof Float16Array === 'undefined' && 'Requires Node with Float16Array'};
test('Small rejects invalid dimensions and a corrupt payload before GPU allocation', requiresF16, async () => {
  const {device, buffers} = mockDevice(), {create} = library();
  const data = fixture();
  await assert.rejects(create(device, 0, 1080, data), /dimensions/);
  new Uint8Array(data.bytes)[1000] = 1;
  await assert.rejects(create(device, 1920, 1080, data), /SHA-256 mismatch/);
  assert.equal(buffers.length, 0);
});

test('Small encodes at full output resolution and reuses GPU resources across timesteps', requiresF16, async () => {
  const {device, buffers, writes, encoder, passes, groups} = mockDevice();
  const small = await library().create(device, 1920, 1080, fixture());
  const a = {}, b = {}, out = {};
  assert.throws(() => small.encode(encoder, a, b, out, 1), /timestep/);
  small.encode(encoder, a, b, out, 0.25);
  assert.deepEqual(passes.map(p => p.label), ['vfg-downscale', 'vfg-backbone', 'vfg-warp']);
  assert.deepEqual(passes[0].calls, [[60, 34, 1]]); // 960 x 544
  assert.deepEqual(passes[2].calls, [[120, 68, 1]]); // 1920 x 1080
  const warp = groups.find(g => g.layout === 'vfg-warp');
  assert.equal(warp.entries[0].resource, a);
  assert.equal(warp.entries[1].resource, b);
  assert.equal(warp.entries[5].resource, out);
  const count = groups.length;
  small.encode(encoder, a, b, out, 0.75);
  assert.equal(groups.length, count);
  assert.deepEqual(writes.filter(w => w.offset === 27 * 256).map(w => new Float32Array(w.data)[4]), [0.25, 0.75]);
  small.destroy();
  small.destroy();
  assert(buffers.length > 0 && buffers.every(b => b.destroyed));
  assert.throws(() => small.encode(encoder, a, b, out, 0.5), /closed/);
});

test('Small frees the weights after shader compilation fails and permits retry', requiresF16, async () => {
  const {device, buffers} = mockDevice(), {create} = library(), data = fixture();
  const compile = device.createComputePipelineAsync;
  device.createComputePipelineAsync = async () => { throw Error('compile failed'); };
  await assert.rejects(create(device, 1280, 720, data), /compile failed/);
  assert(buffers.length && buffers.every(b => b.destroyed));
  device.createComputePipelineAsync = compile;
  const first = await create(device, 1280, 720, data), second = await create(device, 720, 1280, data);
  const retained = buffers.filter(b => !b.destroyed && b.label.startsWith('weights-'));
  assert.equal(retained.length, 1);
  first.destroy();
  assert(!retained[0].destroyed);
  second.destroy();
  assert(buffers.every(b => b.destroyed));
});
