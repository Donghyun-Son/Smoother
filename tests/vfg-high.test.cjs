'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');

// Exercise the real command sequencing without loading Wasm or opening a GPU.
const source = readFileSync(join(__dirname, '..', 'engine', 'vfg-high.js'), 'utf8')
  .replace(/\bimport\(/, 'loadTestModule(');
const model = {width: 960, height: 544, backbone: Uint8Array.of(1).buffer, flow: Uint8Array.of(2).buffer};
const features = ['b4_mot_ps', 'b4_app_ps', 'b5_mot_ps', 'b5_app_ps'];
const usage = {STORAGE: 1, UNIFORM: 2, COPY_SRC: 4, COPY_DST: 8};

function setup({fail, limit = 128 * 1024 * 1024} = {}) {
  const buffers = [], tensors = [], sessions = [], groups = [], calls = [], uniforms = [], imports = [], bound = [];
  const ort = {
    env: {wasm: {}},
    Tensor: class {
      constructor(type, data, dims) {
        this.type = type;
        this.dims = Array.from(dims);
        this.data = data;
        this.disposed = 0;
        tensors.push(this);
      }
      static fromGpuBuffer(buffer, {dataType, dims}) {
        assert.equal(dataType, 'float16');
        assert.equal(buffer.size, dims.reduce((size, d) => size * d, 2));
        assert.equal(buffer.usage, usage.STORAGE | usage.COPY_SRC | usage.COPY_DST);
        return Object.assign(new this(dataType, null, dims), {gpuBuffer: buffer});
      }
      dispose() { this.disposed++; }
    },
    InferenceSession: {async create(bytes, options) {
      const [provider] = options.executionProviders;
      assert.equal(provider.name, 'webgpu');
      assert.equal(provider.preferredLayout, 'NCHW');
      assert.equal(provider.device, undefined, 'Use ORT device 0 for external buffers');
      ort.env.webgpu = {device};
      assert.equal(options.preferredOutputLocation, 'gpu-buffer');
      const backbone = bytes[0] === 1;
      if (!backbone && fail === 'head-open') throw Error('head-open');
      const session = {
        inputNames: backbone ? ['imgs_pad'] : ['imgs_pad', ...features, 'timestep'],
        outputNames: backbone ? features : fail === 'wrong-names' ? ['flow', 'other'] : ['flow', 'mask'],
        feeds: [], released: 0,
        async run(inputs, outputs) {
          assert.deepEqual(Object.keys(inputs).sort(), [...this.inputNames].sort());
          assert.deepEqual(Object.keys(outputs).sort(), [...this.outputNames].sort());
          this.feeds.push({inputs, outputs});
          calls.push(backbone ? 'backbone' : 'flow');
          if (!backbone && fail === 'inference') throw Error('inference');
          return outputs;
        },
        async release() {
          assert(buffers.every(buffer => !buffer.destroyed));
          this.released++;
          if (backbone && fail === 'release') throw Error('release');
        }
      };
      sessions.push(session);
      return session;
    }}
  };
  function encoder() {
    return {finish() { return this; }, beginComputePass() {
      let name;
      return {
        setPipeline(pipe) { name = pipe.name; },
        setBindGroup(index, group) { assert.equal(index, 0); assert.equal(group.name, name); bound.push(group); },
        dispatchWorkgroups(x, y) { calls.push([name, x, y]); },
        end() {}
      };
    }};
  }
  const device = {
    features: new Set(['shader-f16']),
    limits: {maxStorageBufferBindingSize: limit},
    queue: {
      submit() { calls.push('submit'); },
      writeBuffer(buffer, start, values) {
        assert(buffer.usage & usage.UNIFORM);
        assert.equal(start, 0);
        uniforms.push(Array.from(values));
      }
    },
    createBuffer(options) {
      const buffer = {...options, destroyed: 0, destroy() { this.destroyed++; }};
      buffers.push(buffer);
      return buffer;
    },
    createSampler() { return {}; },
    createCommandEncoder: encoder,
    createShaderModule({code}) {
      assert.match(code, /enable f16;/);
      assert.doesNotMatch(code, /\bactive\s*:/, 'active is a WGSL reserved word');
      return {code};
    },
    async createComputePipelineAsync({compute}) {
      const name = compute.entryPoint;
      assert(compute.module.code.includes('fn ' + name + '('));
      if (name === fail) throw Error(name);
      return {name, getBindGroupLayout() { return name; }};
    },
    createBindGroup({layout, entries}) {
      const group = {name: layout, resources: Object.fromEntries(entries.map(e => [e.binding, e.resource]))};
      groups.push(group);
      return group;
    }
  };
  const context = {
    chrome: {runtime: {getURL: path => 'chrome-extension://test/' + path}}, GPUBufferUsage: usage,
    async loadTestModule(url) { imports.push(url); return ort; }
  };
  runInNewContext(source, context);
  const create = (width = 1920, height = 1080, data = model) =>
    context.SmootherVfgHigh.create({limits: device.limits}, width, height, data);
  function checkCleanup() {
    assert(tensors.every(tensor => tensor.disposed === 1));
    assert(sessions.every(session => session.released === 1));
    assert(buffers.every(buffer => buffer.destroyed === 1));
  }
  return {create, encoder, checkCleanup, imports, ort, sessions, groups, calls, uniforms, tensors, buffers, bound};
}

test('High binds FP16 graphs on one device and pads a 1080p input to the static graph', async () => {
  const s = setup();
  const pipeline = await s.create();
  assert.deepEqual(s.imports, ['chrome-extension://test/engine/ort/ort.webgpu.bundle.min.mjs']);
  assert.equal(s.ort.env.wasm.wasmPaths.wasm, 'chrome-extension://test/engine/ort/ort-wasm-simd-threaded.asyncify.wasm');
  assert.equal(s.ort.env.wasm.numThreads, 1);
  assert.deepEqual(s.uniforms, [[960, 544, 960, 540, 0, 2]]);
  const a = {}, b = {}, out = {};
  await pipeline.encode(s.encoder(), a, b, out, 0.25, false);
  const [backbone, head] = s.sessions;
  const base = backbone.feeds[0], flow = head.feeds[0];
  assert.deepEqual(base.inputs.imgs_pad.dims, [2, 3, 544, 960]);
  assert.equal(base.inputs.imgs_pad, flow.inputs.imgs_pad);
  for (const name of features) {
    assert.equal(base.outputs[name], flow.inputs[name]);
    assert.deepEqual(base.outputs[name].dims, name.startsWith('b4') ? [2, 16, 272, 480] : [2, 32, 136, 240]);
  }
  assert.deepEqual(flow.outputs.flow.dims, [1, 8, 544, 960]);
  assert.deepEqual(flow.outputs.mask.dims, [1, 4, 544, 960]);
  const [pack, cut, draw] = s.groups.map(group => group.resources);
  for (const bindings of [pack, cut, draw]) {
    assert.equal(bindings[1], a);
    assert.equal(bindings[2], b);
  }
  assert.equal(pack[4].buffer, base.inputs.imgs_pad.gpuBuffer);
  assert.equal(cut[4].buffer, flow.outputs.flow.gpuBuffer);
  assert.equal(cut[5].buffer, flow.outputs.mask.gpuBuffer);
  assert.equal(cut[6], undefined);
  assert.equal(draw[6], out);
  assert.equal(cut[7].buffer, draw[7].buffer);
  assert.deepEqual(s.calls, [['pack', 120, 68], 'submit', 'backbone', 'flow', ['checkCut', 1, 1], ['compose', 240, 135]]);
  await pipeline.encode(s.encoder(), a, b, out, 0.75, true);
  assert.equal(s.groups.length, 3);
  assert.equal(backbone.feeds.length, 1);
  assert.equal(head.feeds.length, 2);
  for (const [i, {inputs}] of head.feeds.entries()) {
    assert.equal(inputs.timestep.type, 'float16');
    assert.deepEqual(inputs.timestep.dims, [1, 1, 1, 1]);
    assert.equal(inputs.timestep.data[0], i === 0 ? 0.25 : 0.75);
    assert.equal(inputs.timestep.disposed, 1);
  }
  await pipeline.encode(s.encoder(), b, a, out, 0.5, false);
  assert.equal(backbone.feeds.length, 2);
  assert.equal(s.groups[3].resources[1], b);
  assert.equal(s.groups[3].resources[2], a);
  await pipeline.destroy();
  s.checkCleanup();
});

test('High rejects incompatible shapes and device limits without opening any sessions', async () => {
  const s = setup({limit: 16 * 960 * 544 - 1});
  await assert.rejects(s.create(), {code: 'size'});
  assert.equal(s.buffers.length, 0);
  const normal = setup();
  await assert.rejects(normal.create(1280, 960), {code: 'size'});
  await assert.rejects(normal.create(1080, 1920), {code: 'size'});
  await assert.rejects(normal.create(1920, 1080, {...model, height: 540}), {code: 'size'});
  assert.equal(normal.imports.length, 0);
  const upright = await normal.create(1080, 1920, {...model, width: 544, height: 960});
  assert.deepEqual(normal.uniforms, [[544, 960, 540, 960, 2, 0]]);
  await upright.destroy();
  normal.checkCleanup();
});

test('High checks the runtime device limit before opening the head or allocating tensors', async () => {
  const s = setup();
  const open = s.ort.InferenceSession.create;
  s.ort.InferenceSession.create = async (...args) => {
    const session = await open(...args);
    s.ort.env.webgpu.device.limits = {maxStorageBufferBindingSize: 16 * model.width * model.height - 1};
    return session;
  };
  await assert.rejects(s.create(), {code: 'size'});
  assert.equal(s.sessions.length, 1);
  assert.equal(s.buffers.length, 0);
  s.checkCleanup();
});

test('High checks cancellation after each async inference before starting the next stage', async () => {
  for (const stage of ['backbone', 'flow']) {
    const s = setup(), pipeline = await s.create();
    const check = () => { if (s.calls.at(-1) === stage) throw Error('cancelled'); };
    await assert.rejects(pipeline.encode(s.encoder(), {}, {}, {}, 0.5, false, check), /cancelled/);
    assert.equal(s.calls.at(-1), stage);
    await pipeline.destroy();
    s.checkCleanup();
  }
});

test('High releases partially created sessions and buffers on invalid graphs and failed shader creation', async () => {
  for (const fail of ['head-open', 'wrong-names', 'compose']) {
    const s = setup({fail});
    await assert.rejects(s.create(), fail === 'wrong-names' ? /graph interface/ : new RegExp(fail));
    assert(s.sessions.length > 0);
    s.checkCleanup();
  }
});

test('High disposes a failed timestep, skips composition, and tolerates an asynchronous release error', async () => {
  for (const fail of ['inference', 'release']) {
    const s = setup({fail});
    const pipeline = await s.create();
    if (fail === 'inference') {
      await assert.rejects(pipeline.encode(s.encoder(), {}, {}, {}, 0.5, false), /inference/);
      assert.equal(s.sessions[1].feeds[0].inputs.timestep.disposed, 1);
      assert.equal(s.calls.at(-1), 'flow');
    }
    await pipeline.destroy();
    s.checkCleanup();
  }
});

test('High keys bind groups by previous, current and output together, keeps the most recent and forgets views',
  async () => {
    const s = setup();
    const pipeline = await s.create();
    const [a, b, c] = [{}, {}, {}], out = {}, other = {};
    const encode = (prev, curr, dest = out) => pipeline.encode(s.encoder(), prev, curr, dest, 0.5, false);
    const created = () => s.groups.length / 3;
    await encode(a, b);
    // Keyed by the previous view alone, this pair would read b instead of c.
    await encode(a, c);
    assert.equal(created(), 2);
    for (const {resources} of s.bound.slice(-3)) {
      assert.equal(resources[1], a);
      assert.equal(resources[2], c);
    }
    await encode(a, b, other);
    assert.equal(created(), 3);
    assert.equal(s.bound.at(-1).resources[6], other);
    await encode(a, b);
    await encode(a, c);
    assert.equal(created(), 3);
    assert.equal(s.bound.at(-1).resources[2], c);
    // Released views lose their groups; the rest stay.
    pipeline.forget(b);
    await encode(a, c);
    assert.equal(created(), 3);
    await encode(a, b);
    assert.equal(created(), 4);

    // At most 16 combinations are kept. A combination used again moves to the front, so the
    // least recently used one goes first.
    const fresh = setup(), bounded = await fresh.create();
    const views = Array.from({length: 20}, () => ({}));
    const use = i => bounded.encode(fresh.encoder(), views[i], views[i + 1], out, 0.5, false);
    const made = () => fresh.groups.length / 3;
    for (let i = 0; i < 16; i++) await use(i);
    await use(0);
    assert.equal(made(), 16);
    await use(16);
    assert.equal(made(), 17);
    await use(0);
    assert.equal(made(), 17);
    await use(1);
    assert.equal(made(), 18);
    for (const p of [pipeline, bounded]) await p.destroy();
    s.checkCleanup();
    fresh.checkCleanup();
  });
