'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {outputCounts, interpolating} = require('./helpers/ratechange-frames.cjs');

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

test('startup checks both canvas draws and composition when callbacks skip the generated frames', () => {
  const rows = [[10, 0, 0, 408, 0, 0, 1], [1000, 0, 0, 468, 0, 0, 1]];
  const samples = [[10, 1, 0, 0, 0, 0, 0, 204], [1000, 1, 0, 0, 0, 0, 0, 234]];
  assert(interpolating(outputCounts(rows, samples, 20, 1020), 11));
  assert(!interpolating(outputCounts([], samples, 20, 1020), 11));
  assert(!interpolating(outputCounts(rows, [], 20, 1020), 11));
  const tagged = [[1000, 0, 0, 1, 1, 0, 2]];
  assert(interpolating(outputCounts(tagged, [], 20, 1020)));
  assert(!interpolating(outputCounts(tagged, [[1000, 2, 0, 0, 0, 0, 0, 0]], 20, 1020)));
});

test('hidden canvas draws and callbacks do not count as interpolation on screen', () => {
  const rows = [[100, 0, 0, 30, 1, 0, 1], [150, 0, 0, 31, 0, 0, 1]];
  const samples = [[100, 1, 0, 0, 0, 0, 0, 15], [150, 1, 0, 0, 0, 0, 0, 15]];
  assert.deepEqual(outputCounts(rows, samples, 0, 200, t => t > 100),
    {presented: 1, callbacks: 1, tagged: 0, interpolatedDraws: 0});
});
