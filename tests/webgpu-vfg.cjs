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
  function center(rgb, w = width) {
    let count = 0, sum = 0;
    for (let i = 0; i < rgb.length; i += 4) {
      if (rgb[i] - rgb[i + 2] < 65) continue;
      count++;
      sum += (i / 4) % w;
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
  // engine.gpu: playback's path. Ring slots are filled the way playback fills them, from the
  // same source frames, and results are read back from rgba8unorm targets of two sizes.
  async function checkGpu(a, b, c, transition, blends, fractions) {
    const gpu = engine.gpu, device = gpu.device, out = {fullMaxErrors: [], reducedCenters: []};
    const ring = gpu.createRing(3);
    function put(index, frame) {
      device.queue.copyExternalImageToTexture({source: frame}, {texture: ring[index].texture, colorSpace: 'srgb'},
        [width, height]);
      const encoder = device.createCommandEncoder();
      gpu.ingest(encoder, index);
      device.queue.submit([encoder.finish()]);
    }
    const target = (w, h) => device.createTexture({size: [w, h], format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
    async function render(i, j, t, texture) {
      await gpu.interpolate(i, j, t, texture.createView(), 'rgba8unorm');
      const w = texture.width, h = texture.height, stride = Math.ceil(w * 4 / 256) * 256;
      const buffer = device.createBuffer({size: stride * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
      try {
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow: stride}, [w, h]);
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const padded = new Uint8Array(buffer.getMappedRange()), rgba = new Uint8Array(w * h * 4);
        for (let y = 0; y < h; y++) rgba.set(padded.subarray(y * stride, y * stride + w * 4), y * w * 4);
        return rgba;
      } finally { buffer.destroy(); }
    }
    const full = target(width, height), reduced = target(480, 270);
    // Taken before any ring call, so that the VideoFrame path's own encode cannot be what
    // makes the ring's next pair recompute its features.
    const reference = await interpolate(a, c, .5);
    try {
      put(0, a);
      put(1, b);
      for (const [i, t] of fractions.entries()) {
        out.fullMaxErrors.push(maxError(await render(0, 1, t, full), blends[i]));
        out.reducedCenters.push(center(await render(0, 1, t, reduced), 480));
      }
      // The same pixels at 3/4 scale: x maps to (x + 0.5) * 0.75 - 0.5.
      out.expectedCenters = result.centers.map(x => (x + 0.5) * 0.75 - 0.5);
      // A new frame in slot 1 must not reuse High's features for the pair (a, b).
      put(1, c);
      out.ingestMaxError = maxError(await render(0, 1, .5, full), reference);
      // A cut from c holds c, as the VideoFrame path holds the previous original.
      const held = await pixels(c);
      put(2, transition);
      out.cutMaxError = 0;
      for (const t of fractions) {
        out.cutMaxError = Math.max(out.cutMaxError, maxError(await render(1, 2, t, full), held));
      }
      gpu.release();
      out.releasedRejects = await gpu.interpolate(0, 1, .5, full.createView(), 'rgba8unorm')
        .then(() => false, () => true);
      return out;
    } finally {
      full.destroy();
      reduced.destroy();
    }
  }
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
    const blends = [];
    for (const t of fractions) {
      const rgb = await interpolate(a, b, t);
      blends.push(rgb);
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
    result.gpu = await checkGpu(a, b, c, transition, blends, fractions);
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
  const skip = new Set(['tests', 'benchmarks', 'tools', 'node_modules', 'release', 'local-models']);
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
    const gpu = result.gpu;
    assert(gpu.fullMaxErrors.every(error => error === 0), 'engine.gpu should match the VideoFrame path exactly');
    assert.equal(gpu.ingestMaxError, 0, 'A slot ingested again must not reuse the features of its old frame');
    assert(gpu.cutMaxError <= 1, 'engine.gpu should hold the preceding original on a hard cut');
    assert(gpu.releasedRejects, 'A released ring should refuse to interpolate');
    assert(gpu.reducedCenters.every(Number.isFinite), 'Moving object missing from the reduced target');
    if (synthetic) {
      assert(result.midpointBlendMaxError <= 1, 'Expected a 50/50 blend with zero motion');
      assert(result.gray.every((value, i) => Math.abs(value - (85 + i * 5)) <= 1), 'Incorrect timestep blend');
    } else {
      const [a, b] = result.inputCenters;
      result.centers.forEach((c, i) => assert(Math.abs(c - (a + (b - a) * (i + 1) / 4)) < 1.5,
        'Interpolated object missed the requested time'));
      gpu.reducedCenters.forEach((c, i) => assert(Math.abs(c - gpu.expectedCenters[i]) < 1 &&
        (i === 0 || c > gpu.reducedCenters[i - 1]), 'The reduced target should follow the motion'));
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
