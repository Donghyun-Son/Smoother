'use strict';

// node tests/webgpu-models.cjs <Chrome for Testing executable> [unpacked extension directory]
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const {resolve} = require('node:path');
const {realpathSync} = require('node:fs');
const assert = require('node:assert/strict');

async function checkModel(forceFp32) {
  const width = 640, height = 360;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', {alpha: false, colorSpace: 'srgb'});
  function source(x, timestamp) {
    ctx.fillStyle = '#131b28';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#23364b';
    for (let y = 0; y < height; y += 12) ctx.fillRect(0, y, width, 2);
    ctx.fillStyle = '#c34a32';
    ctx.fillRect(x, 105, 80, 72);
    ctx.fillStyle = '#fc754a';
    for (let i = 0; i < 8; i++) ctx.fillRect(x + 8 * i, 125, 4, 32);
    return new VideoFrame(canvas, {timestamp, alpha: 'discard'});
  }
  async function pixels(frame) {
    const rgb = new Uint8Array(width * height * 4);
    await frame.copyTo(rgb, {format: 'RGBA', colorSpace: 'srgb'});
    return rgb;
  }
  const a = source(144, 0), b = source(156, 40000), c = source(168, 80000);
  ctx.fillStyle = '#fafff2';
  ctx.fillRect(0, 0, width, height);
  const cut = new VideoFrame(canvas, {timestamp: 80000, alpha: 'discard'});
  const float16 = globalThis.Float16Array;
  let engine;
  try {
    if (forceFp32) globalThis.Float16Array = undefined;
    engine = await YTRifeEngine.create(width, height);
    const centers = [];
    for (const fraction of [.25, .5, .75]) {
      const frame = await engine.interpolate(a, b, 40000 * fraction, fraction);
      try {
        const bytes = await pixels(frame);
        let count = 0, sum = 0;
        for (let i = 0; i < bytes.length; i += 4) {
          if (bytes[i] - bytes[i + 2] < 65) continue;
          count++;
          sum += (i / 4) % width;
        }
        centers.push(sum / count);
      } finally { frame.close(); }
    }
    // The next pair reuses b's encoded features after all the block scratch buffers have been overwritten.
    async function nextMidpoint() {
      const frame = await engine.interpolate(b, c, 60000, .5);
      try { return await pixels(frame); }
      finally { frame.close(); }
    }
    const reused = await nextMidpoint();
    engine.resetInputs();
    const fresh = await nextMidpoint();
    const reusedMatchesFresh = reused.every((value, i) => value === fresh[i]);
    engine.resetInputs();
    const held = await engine.interpolate(b, cut, 60000, .5);
    try {
      const before = await pixels(b), after = await pixels(held);
      return {modelId: engine.modelId, name: engine.modelName, precision: engine.precision,
        centers, reusedMatchesFresh, heldPrevious: before.every((value, i) => value === after[i])};
    } finally { held.close(); }
  } finally {
    globalThis.Float16Array = float16;
    engine?.close(); a.close(); b.close(); c.close(); cut.close();
  }
}

async function main() {
  const executablePath = process.argv[2];
  const extension = realpathSync(process.argv[3] || resolve(__dirname, '..'));
  if (!executablePath) throw Error('Expected the Chrome for Testing executable path.');
  const context = await chromium.launchPersistentContext('', {executablePath, headless: true,
    ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-gpu',
      '--disable-extensions-except=' + extension, '--load-extension=' + extension]});
  try {
    const page = context.pages()[0];
    await page.goto('chrome://extensions-internals');
    const entries = JSON.parse(await page.locator('pre').innerText());
    const id = entries.find(e => e.path && resolve(e.path).toLowerCase() === extension.toLowerCase())?.id;
    assert(id, 'Project extension must be loaded in Chrome.');
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('chrome-extension://' + id + '/popup.html');
    assert.equal(await page.locator('#model').textContent(), 'Practical-RIFE v4.25');
    await page.addScriptTag({url: 'engine/rife.js'});
    await page.addScriptTag({url: 'engine/adapter.js'});
    for (const forceFp32 of [false, true]) {
      const result = await page.evaluate(checkModel, forceFp32);
      assert.equal(result.modelId, '4.25');
      assert.equal(result.name, 'Practical-RIFE v4.25');
      if (forceFp32) assert.equal(result.precision, 'FP32');
      assert(result.reusedMatchesFresh, 'Reusing an encoded frame should give the same pixels as encoding the pair again.');
      assert(result.heldPrevious, 'A hard cut should preserve the complete preceding frame.');
      result.centers.forEach((x, i) => assert(Math.abs(x - (186.5 + i * 3)) <= 1,
        'Interpolated object should advance at the requested time.'));
      console.log(result.name, result.precision, result.centers);
    }
    await assert.rejects(page.evaluate(() => YTRifeEngine.create(128, 128, 'unknown')),
      /Unsupported RIFE model|지원하지 않는 RIFE 모델/);
    assert.deepEqual(errors, [], 'The extension popup must run without uncaught exceptions.');
  } finally { await context.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
