'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');

function setup({info, platform, readback = () => [0n, 0n], rejectMap = false} = {}) {
  const scope = {GPUBufferUsage: {}, GPUMapMode: {}, performance, navigator: {userAgentData: {platform}}};
  runInNewContext(readFileSync(join(__dirname, '../engine/gpu-timer.js'), 'utf8'), scope);
  let maps = 0, reads = 0, destroyed = 0;
  const resource = () => ({
    destroy() { destroyed++; },
    mapAsync() { maps++; return rejectMap ? Promise.reject(Error('readback failed')) : Promise.resolve(); },
    getMappedRange() { reads++; return new BigUint64Array(readback()).buffer; },
    unmap() {}
  });
  const device = {
    adapterInfo: info, features: new Set(['timestamp-query']), createQuerySet: resource, createBuffer: resource,
    createCommandEncoder: () => ({beginComputePass: () => ({end() {}}), finish() {}}),
    queue: {submit() {}}
  };
  const samples = [];
  const features = scope.SmootherGpuTimer.features({info, features: device.features}, ['shader-f16']);
  const timer = scope.SmootherGpuTimer.create(device, {always: true, onSample: ms => samples.push(ms)});
  return {timer, samples, features, stats: () => ({maps, reads, destroyed})};
}

test('Metal skips empty timestamp passes even on a shared device with the feature enabled', () => {
  for (const options of [{info: {vendor: 'apple'}}, {info: {architecture: 'metal-3'}}, {platform: 'macOS'}]) {
    const {timer, features, stats} = setup(options);
    assert.deepEqual([...features], ['shader-f16']);
    const call = timer.start();
    assert.equal(call.slot, -1);
    timer.submitted(call);
    timer.done(call);
    assert.equal(timer.totals().count, 1);
    assert.equal(timer.totals().gpuCount, 0);
    timer.close();
    assert.deepEqual(stats(), {maps: 0, reads: 0, destroyed: 0});
  }
});

test('a rejected or invalid query reports its queue estimate once and releases the slot', async () => {
  for (const options of [{}, {readback: () => [15n, 14n]}, {rejectMap: true}]) {
    const {timer, features, samples} = setup(options);
    assert.deepEqual([...features], ['shader-f16', 'timestamp-query']);
    for (let i = 0; i < 5; i++) {
      const call = timer.start();
      assert(call.slot >= 0);
      timer.submitted(call);
      timer.done(call, 3 + i);
      await new Promise(setImmediate);
    }
    assert.deepEqual(samples, [3, 4, 5, 6, 7]);
    assert.equal(timer.totals().gpuCount, 0);
    assert.equal(timer.totals().count, 5);
    timer.close();
  }
});

test('a valid GPU sample takes precedence over the completion clock', async () => {
  const {timer, samples} = setup({readback: () => [100n, 2500100n]});
  const call = timer.start();
  timer.submitted(call);
  timer.done(call, 9);
  await new Promise(setImmediate);
  assert.deepEqual(samples, [2.5]);
  assert.equal(timer.totals().gpuCount, 1);
  assert.equal(timer.totals().gpuMs, 2.5);
  timer.close();
});

test('closing the GPU timer cancels pending readbacks and ignores later queue completions', async () => {
  const {timer, stats} = setup();
  const first = timer.start(), second = timer.start();
  timer.submitted(first);
  timer.submitted(second);
  timer.done(first);
  timer.close();
  timer.close();
  timer.done(second);
  await new Promise(setImmediate);
  // A query set, a resolve buffer and four readback buffers.
  assert.deepEqual(stats(), {maps: 1, reads: 0, destroyed: 6});
});

test('failed timestamp spans return their slots on every turn of the ring', () => {
  const {timer} = setup();
  for (let i = 0; i < 12; i++) {
    const call = timer.start();
    assert(call.slot >= 0);
    timer.failed(call);
  }
  timer.close();
});
