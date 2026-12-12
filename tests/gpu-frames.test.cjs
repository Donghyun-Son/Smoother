'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {text} = require('./text.cjs');

const source = readFileSync(join(__dirname, '..', 'gpu-frames.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

// A device that records submits and textures, and an engine GPU interface that records what it
// was asked to render. `async` makes interpolate submit later, as VFG High does.
function setup({width = 1920, height = 1080, async = false, ringSize} = {}) {
  const submits = [], textures = [], renders = [], ingests = [], imports = [];
  let release = [];
  const texture = (size, format) => {
    const t = {size, format, destroyed: false, destroy() { this.destroyed = true; }, createView: () => ({texture: t})};
    textures.push(t);
    return t;
  };
  const device = {
    features: new Set(),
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
  const scope = {SmootherText: text(), performance, GPUTextureUsage: {RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4},
    navigator: {gpu: {getPreferredCanvasFormat: () => 'bgra8unorm'}}};
  runInNewContext(source, scope);
  const video = {id: 'video'};
  const frames = scope.SmootherGpuFrames.create({engine: {gpu}, video, width, height, ringSize});
  return {frames, gpu, device, video, submits, textures, renders, ingests, imports,
    get ring() { return ring; },
    finishRender() { const next = release.shift(); next?.(); }};
}

test('the ring holds up to 256 MiB of source frames, between 6 and 12 of them', () => {
  assert.equal(setup().ring.length, 12);
  assert.equal(setup({width: 3840, height: 2160}).ring.length, 8);
  assert.equal(setup({width: 7680, height: 4320}).ring.length, 6);
});

test('each video frame is drawn once into a free ring texture and encoded in the same submit', () => {
  const s = setup({ringSize: 2});
  const a = s.frames.capture(1000);
  assert.deepEqual(s.imports, [s.video]);
  assert.equal(s.submits.length, 1);
  assert.deepEqual(s.submits[0], [{draw: s.ring[0].view}, {ingest: 0}]);
  assert.equal(a.timestamp, 1000);
  assert.equal(a.view, s.ring[0].view);
  const b = s.frames.capture(2000);
  assert.equal(b.view, s.ring[1].view);
  // With both textures still in use, the next frame is skipped rather than overwriting one.
  assert.equal(s.frames.capture(3000), null);
  assert.equal(s.frames.stats().skipped, 1);
  const kept = a.retain(1000);
  a.close();
  assert.equal(s.frames.capture(3000), null);
  kept.close();
  assert.equal(s.frames.capture(3000).view, s.ring[0].view);
});

test('an interpolated frame keeps its inputs until it renders, renders once, and returns its texture', () => {
  const s = setup({ringSize: 2});
  const a = s.frames.capture(1000), b = s.frames.capture(2000);
  const mid = s.frames.interpolated(a, b, 1500, 0.5);
  a.close(); b.close();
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
  assert(s.frames.capture(3000));
  const output = s.textures.find(t => t.createView && t.format === 'bgra8unorm');
  shown.close();
  const next = s.frames.interpolated(s.frames.capture(4000) ?? s.frames.capture(4000), s.frames.capture(5000) ?? a, 4500, 0.5);
  next.prepare();
  assert.equal(s.textures.filter(t => t.format === 'bgra8unorm').length, 1, 'the pooled texture was reused');
  assert(!output.destroyed);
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
    assert.equal(frames.baseLead(1000 / (24 * rate), output), Math.max(30, 1000 / (24 * rate) + cost + 10));
  }
  // 24 → 60 FPS needs 60 ms at 1x and 39 ms at 2x, with the 8 ms render cost assumed at first.
  assert(frames.baseLead(1000 / 48, 1000 / 120) < frames.baseLead(1000 / 24, 1000 / 60));
});
