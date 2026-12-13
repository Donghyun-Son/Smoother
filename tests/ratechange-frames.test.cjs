'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {outputCounts} = require('./ratechange-frames.cjs');

test('composition, draws and callback tags stay separate across missed callbacks and new outputs', () => {
  const rows = [[0, 0, 0, 100, 0, 0, 1], [20, 0, 0, 103, 1, 0, 1], [30, 0, 0, 1, 0, 0, 2],
    [40, 0, 0, 3, 0, 0, 2], [55, 0, 0, 4, 1, 0, 2]];
  const samples = [[0, 1, 0, 0, 0, 0, 0, 10], [20, 1, 0, 0, 0, 0, 0, 12], [39, 2, 0, 0, 0, 0, 0, 1]];
  assert.deepEqual(outputCounts(rows, samples, 1, 55),
    {presented: 6, callbacks: 3, tagged: 1, interpolatedDraws: 3});
  // A comparison build may have no draw counter.
  assert.deepEqual(outputCounts(rows, [], 30, 40),
    {presented: 1, callbacks: 1, tagged: 0, interpolatedDraws: null});
});
