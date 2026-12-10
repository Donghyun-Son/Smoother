'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const context = {};
for (const file of ['messages.js', 'engine/adapter.js']) {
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
