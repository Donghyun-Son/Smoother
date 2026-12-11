'use strict';

// node tests/webgpu-vfg.cjs <Chrome for Testing> --vfg-small <vfg-small.bin> <vfg-small.json>
// node tests/webgpu-vfg.cjs <Chrome for Testing> --vfg-high <backbone.onnx> <flow.onnx>
// node tests/webgpu-vfg.cjs <Chrome for Testing> --synthetic-high <backbone.onnx> <flow.onnx>
// Generate the latter pair with: uv run tools/make_test_ema32.py <empty scratch directory>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {createServer} = require('node:http');
const {tmpdir} = require('node:os');
const {basename, dirname, join, resolve} = require('node:path');

// Serialized into the temporary extension, running in the same isolated world
// as playback.js. Only aggregate measurements cross into the local test page.
async function checkVfg(id, synthetic) {
  const width = 640, height = 360;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', {alpha: false, colorSpace: 'srgb'});
  const inputs = [];
  function capture(timestamp) {
    const frame = new VideoFrame(canvas, {timestamp, alpha: 'discard'});
    inputs.push(frame);
    return frame;
  }
  function fill(color) {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, width, height);
  }
  function source(x, timestamp) {
    fill('#131b28');
    ctx.fillStyle = '#23364b';
    for (let y = 0; y < height; y += 12) ctx.fillRect(0, y, width, 2);
    ctx.fillStyle = '#c34a32';
    ctx.fillRect(x, 105, 80, 72);
    ctx.fillStyle = '#fc754a';
    for (let i = 0; i < 8; i++) ctx.fillRect(x + 8 * i, 125, 4, 32);
    return capture(timestamp);
  }
  async function pixels(frame) {
    if (frame.displayWidth !== width || frame.displayHeight !== height) throw Error('Wrong output dimensions');
    const rgb = new Uint8Array(width * height * 4);
    await frame.copyTo(rgb, {format: 'RGBA', colorSpace: 'srgb'});
    return rgb;
  }
  function center(rgb) {
    let count = 0, sum = 0;
    for (let i = 0; i < rgb.length; i += 4) {
      if (rgb[i] - rgb[i + 2] < 65) continue;
      count++;
      sum += (i / 4) % width;
    }
    return count ? sum / count : null;
  }
  function maxError(rgb, a, b = a, t = 0) {
    let max = 0;
    for (let i = 0; i < rgb.length; i++) {
      max = Math.max(max, Math.abs(rgb[i] - ((1 - t) * a[i] + t * b[i])));
    }
    return max;
  }
  const result = {id, timestamps: [], centers: [], errors: []};
  let engine;
  async function interpolate(a, b, t) {
    const time = a.timestamp + t * (b.timestamp - a.timestamp);
    const frame = await engine.interpolate(a, b, time, t);
    try {
      result.timestamps.push(frame.timestamp);
      if (frame.timestamp !== time) throw Error('Expected timestamp ' + time + ', got ' + frame.timestamp);
      return await pixels(frame);
    } finally { frame.close(); }
  }
  try {
    const adapter = await navigator.gpu?.requestAdapter({powerPreference: 'high-performance'});
    if (!adapter) throw Error('WebGPU adapter unavailable');
    result.vendor = adapter.info?.vendor || 'unknown';
    result.architecture = adapter.info?.architecture;
    result.shaderF16 = adapter.features.has('shader-f16');
    engine = await SmootherVfgEngine.create(width, height, id);
    result.modelId = engine.modelId;
    result.precision = engine.precision;
    const a = source(144, 0), b = source(156, 40000), c = source(168, 80000);
    const before = await pixels(a), after = await pixels(b);
    result.inputCenters = [center(before), center(after)];
    const fractions = [.25, .5, .75];
    for (const t of fractions) {
      const rgb = await interpolate(a, b, t);
      result.centers.push(center(rgb));
      if (t === .5) result.midpointBlendMaxError = maxError(rgb, before, after, t);
    }
    const reused = await interpolate(b, c, .5);
    engine.resetInputs();
    const fresh = await interpolate(b, c, .5);
    result.reuseMaxError = maxError(reused, fresh);
    result.reusedMatchesFresh = result.reuseMaxError === 0;
    // Frames come back before their GPU work ends: three asked for in a row, with two allowed
    // on the GPU, must match the same frames asked for one at a time.
    const alone = [];
    for (const t of fractions) alone.push(await interpolate(b, c, t));
    const queued = [];
    for (const t of fractions) queued.push(await engine.interpolate(b, c, b.timestamp + t * (c.timestamp - b.timestamp), t));
    result.queueMaxError = 0;
    for (let i = 0; i < queued.length; i++) {
      try { result.queueMaxError = Math.max(result.queueMaxError, maxError(await pixels(queued[i]), alone[i])); }
      finally { queued[i].close(); }
    }
    result.timedCalls = engine.timing().count;
    fill('#fafff2');
    engine.resetInputs();
    const transition = capture(80000);
    result.cutMaxError = 0;
    for (const t of fractions) {
      const cut = await interpolate(b, transition, t);
      result.cutMaxError = Math.max(result.cutMaxError, maxError(cut, after));
    }
    result.heldPrevious = result.cutMaxError === 0;
    if (synthetic) {
      // The fixture produces zero flow and a predictable blend of two gray
      // images. A stuck timestep or stale cached input must not pass this check.
      engine.resetInputs();
      fill('#505050');
      const low = capture(0);
      fill('#646464');
      const high = capture(40000);
      result.gray = [];
      for (const t of fractions) {
        const rgb = await interpolate(low, high, t);
        result.gray.push(rgb[0]);
      }
    }
    result.reusable = engine.reusable;
  } catch (error) {
    result.errors.push(String(error?.stack || error));
  } finally {
    for (const frame of inputs) frame.close();
    engine?.close();
  }
  return result;
}

function prepare(dir, origin, model, synthetic) {
  const root = resolve(__dirname, '..');
  const skip = new Set(['tests', 'benchmarks', 'tools', 'node_modules', 'release']);
  fs.cpSync(root, dir, {recursive: true, filter: path =>
    path === root || (!basename(path).startsWith('.') && !skip.has(basename(path)))});
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  // Register production scripts only on the loopback page. Keep the real
  // service worker, extension CSP, model storage, ORT and WebGPU paths intact.
  const background = fs.readFileSync(join(dir, 'background.js'), 'utf8');
  const list = /const scripts = \[([^\]]+)\]/.exec(background)?.[1];
  const js = [...(list || '').matchAll(/'([^']+\.js)'/g)].map(m => m[1]);
  assert(js.includes('engine/vfg.js') && js.includes('playback.js'), 'Missing VFG content scripts');
  manifest.content_scripts = [{matches: ['http://127.0.0.1/*'], js: [...js, 'vfg-probe.js'], run_at: 'document_idle'}];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  fs.writeFileSync(join(dir, 'vfg-probe.js'), `
    if (location.origin === ${JSON.stringify(origin)}) {
      (${checkVfg})(${JSON.stringify(model)}, ${synthetic})
        .catch(error => ({errors: [String(error?.stack || error)]}))
        .then(result => { document.getElementById('result').textContent = JSON.stringify(result); });
    }`);
}

async function main() {
  const [chrome, flag, ...files] = process.argv.slice(2);
  const synthetic = flag === '--synthetic-high';
  const model = flag === '--vfg-small' ? 'vfg-small' : synthetic || flag === '--vfg-high' ? 'vfg-high' : null;
  if (!chrome || !model || files.length !== 2) throw Error('Expected Chrome for Testing, a VFG model flag and two model files.');
  const executablePath = fs.realpathSync(chrome);
  const weights = files.map(file => fs.realpathSync(file));
  const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
  const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'smoother-vfg-')));
  const dir = join(temp, 'extension');
  const server = createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html', 'Cache-Control': 'no-store'});
    res.end('<!doctype html><title>VFG test</title><pre id="result"></pre>');
  });
  let context;
  try {
    await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
    const origin = 'http://127.0.0.1:' + server.address().port;
    prepare(dir, origin, model, synthetic);
    context = await chromium.launchPersistentContext(join(temp, 'profile'), {
      executablePath, headless: true, chromiumSandbox: true, ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-gpu', '--disable-extensions-except=' + dir, '--load-extension=' + dir]
    });
    const page = context.pages()[0];
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (['error', 'warning'].includes(message.type())) console.error(message.type(), message.text());
    });
    let id;
    for (let attempt = 0; attempt < 20 && !id; attempt++) {
      if (attempt) await new Promise(done => setTimeout(done, 250));
      await page.goto('chrome://extensions-internals');
      const installed = JSON.parse(await page.locator('pre').innerText());
      id = installed.find(e => e.path && resolve(e.path).toLowerCase() === dir.toLowerCase())?.id;
    }
    assert(id, 'Temporary extension did not load');
    await page.goto('chrome-extension://' + id + '/models.html');
    const selector = '[data-model="' + model + '"]';
    await page.waitForFunction(s => !document.querySelector(s + ' .import').disabled ||
      document.getElementById('save-error').textContent, selector);
    const failure = () => page.locator('#save-error').textContent();
    assert.equal(await failure(), '');
    await page.locator(selector + ' input[type=file]').setInputFiles(weights);
    await page.waitForFunction(s => document.querySelector(s + ' .status').dataset.installed === 'true' ||
      document.getElementById('save-error').textContent, selector, {timeout: 90000});
    assert.equal(await failure(), '');
    await page.goto(origin);
    await page.waitForFunction(() => document.getElementById('result').textContent, null, {timeout: 120000});
    const result = JSON.parse(await page.locator('#result').textContent());
    result.errors.push(...errors);
    console.log(JSON.stringify({chrome: context.browser().version(), fixture: flag, ...result}, null, 2));
    assert.deepEqual(result.errors, []);
    assert.equal(result.modelId, model);
    assert.deepEqual(result.timestamps.slice(0, 3), [10000, 20000, 30000]);
    assert.equal(result.centers.length, 3);
    assert(result.centers.every(Number.isFinite), 'Moving object missing');
    assert(result.reusable && result.reusedMatchesFresh, 'Reusing an input changed the pixels');
    assert.equal(result.queueMaxError, 0, 'Frames asked for while earlier ones run changed the pixels');
    assert(result.timedCalls >= 9, 'The engine should time every interpolation whose GPU work finished');
    assert(result.cutMaxError <= 1, 'A hard cut should hold the preceding original');
    if (synthetic) {
      assert(result.midpointBlendMaxError <= 1, 'Expected a 50/50 blend with zero motion');
      assert(result.gray.every((value, i) => Math.abs(value - (85 + i * 5)) <= 1), 'Incorrect timestep blend');
    } else {
      const [a, b] = result.inputCenters;
      result.centers.forEach((c, i) => assert(Math.abs(c - (a + (b - a) * (i + 1) / 4)) < 1.5,
        'Interpolated object missed the requested time'));
    }
  } finally {
    try { await context?.close(); }
    finally {
      if (server.listening) server.close();
      if (dirname(temp) === fs.realpathSync(tmpdir()) && basename(temp).startsWith('smoother-vfg-')) {
        fs.rmSync(temp, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
      }
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
