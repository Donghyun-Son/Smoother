'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');

function setup() {
  const scope = {GPUBufferUsage: {}, GPUMapMode: {}, performance};
  runInNewContext(readFileSync(join(__dirname, '../engine/gpu-timer.js'), 'utf8'), scope);
  let maps = 0, reads = 0, destroyed = 0;
  const resource = () => ({
    destroy() { destroyed++; },
    mapAsync() { maps++; return Promise.resolve(); },
    getMappedRange() { reads++; return new ArrayBuffer(16); },
    unmap() {}
  });
  const device = {
    features: new Set(['timestamp-query']), createQuerySet: resource, createBuffer: resource,
    createCommandEncoder: () => ({beginComputePass: () => ({end() {}}), finish() {}}),
    queue: {submit() {}}
  };
  return {timer: scope.SmootherGpuTimer.create(device, {always: true}), stats: () => ({maps, reads, destroyed})};
}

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
