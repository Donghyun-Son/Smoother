'use strict';

// Compare Smoother's VFG models with the official NVIDIA SDK on the same frames.
// First: uv run tools/vfg_sdk_reference.py <work directory>
// Then:  node tests/vfg-parity.cjs <Chrome for Testing> <work directory>
//          [--vfg-small <bin file> <json file>] [--vfg-high <backbone file> <flow file>]
// Use a 960x544 High graph pair: its grid matches the SDK's 540-line motion estimation at 960x540.
// Prints PSNR between every pair of results, measured inside a 16-pixel border.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {createServer} = require('node:http');
const {tmpdir} = require('node:os');
const {basename, dirname, join, resolve} = require('node:path');

const border = 16;
const sdkModes = ['sdk-low', 'sdk-medium', 'sdk-high'];

// Runs in the extension's isolated world on the loopback page. Frames are drawn on a canvas
// as in tests/webgpu-vfg.cjs, and each result is read back as sRGB RGBA and posted as RGB.
async function probe(models, pairs, steps, width, height) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', {alpha: false, colorSpace: 'srgb'});
  const log = [];
  async function frame(name, timestamp) {
    const rgb = new Uint8Array(await (await fetch('/frames/' + name + '.rgb')).arrayBuffer());
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
      rgba[j] = rgb[i]; rgba[j + 1] = rgb[i + 1]; rgba[j + 2] = rgb[i + 2]; rgba[j + 3] = 255;
    }
    ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
    const f = new VideoFrame(canvas, {timestamp, alpha: 'discard'});
    const back = new Uint8Array(rgba.length);
    await f.copyTo(back, {format: 'RGBA', colorSpace: 'srgb'});
    if (back.some((v, i) => v !== rgba[i])) throw Error(name + ' changed on its way into a VideoFrame');
    return f;
  }
  for (const id of models) {
    const engine = await SmootherVfgEngine.create(width, height, id);
    try {
      for (const pair of pairs) {
        const a = await frame(pair + '_1', 0), b = await frame(pair + '_2', 40000);
        try {
          for (const t of steps) {
            const out = await engine.interpolate(a, b, t * 40000, t);
            const rgba = new Uint8Array(width * height * 4);
            try { await out.copyTo(rgba, {format: 'RGBA', colorSpace: 'srgb'}); } finally { out.close(); }
            const rgb = new Uint8Array(width * height * 3);
            for (let i = 0, j = 0; j < rgba.length; i += 3, j += 4) {
              rgb[i] = rgba[j]; rgb[i + 1] = rgba[j + 1]; rgb[i + 2] = rgba[j + 2];
            }
            const res = await fetch('/out/smoother-' + id + '_' + pair + '_t' + t + '.rgb', {method: 'POST', body: rgb});
            if (!res.ok) throw Error('Upload failed with HTTP ' + res.status);
          }
        } finally { a.close(); b.close(); }
        engine.resetInputs();
      }
      log.push(id + ': ' + engine.modelName);
    } finally { engine.close(); }
  }
  return log;
}

function prepare(dir, origin, models, pairs, reference) {
  const root = resolve(__dirname, '..');
  const skip = new Set(['tests', 'benchmarks', 'tools', 'node_modules', 'release', 'local-models']);
  fs.cpSync(root, dir, {recursive: true, filter: path =>
    path === root || (!basename(path).startsWith('.') && !skip.has(basename(path)))});
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const background = fs.readFileSync(join(dir, 'background.js'), 'utf8');
  const list = /const scripts = \[([^\]]+)\]/.exec(background)?.[1];
  const js = [...(list || '').matchAll(/'([^']+\.js)'/g)].map(m => m[1]);
  assert(js.includes('engine/vfg.js'), 'Missing VFG content scripts');
  manifest.content_scripts = [{matches: ['http://127.0.0.1/*'], js: [...js, 'parity-probe.js'], run_at: 'document_idle'}];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const [width, height] = reference.size;
  fs.writeFileSync(join(dir, 'parity-probe.js'), `
    if (location.origin === ${JSON.stringify(origin)}) {
      (${probe})(${JSON.stringify(models)}, ${JSON.stringify(pairs)}, ${JSON.stringify(reference.steps)}, ${width}, ${height})
        .then(log => ({log, errors: []}), error => ({errors: [String(error?.stack || error)]}))
        .then(result => { document.getElementById('result').textContent = JSON.stringify(result); });
    }`);
}

function psnr(a, b, width, height) {
  let sum = 0, n = 0;
  for (let y = border; y < height - border; y++) {
    for (let i = (y * width + border) * 3, end = (y * width + width - border) * 3; i < end; i++) {
      const d = a[i] - b[i];
      sum += d * d;
      n++;
    }
  }
  return sum ? 10 * Math.log10(255 * 255 * n / sum) : Infinity;
}

async function run(chrome, work, imports, pairs, reference) {
  const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
  const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'smoother-parity-')));
  const dir = join(temp, 'extension');
  const server = createServer((req, res) => {
    const file = /^\/(frames|out)\/([\w.-]+\.rgb)$/.exec(req.url);
    if (req.method === 'GET' && file?.[1] === 'frames') {
      res.writeHead(200, {'Content-Type': 'application/octet-stream'});
      return res.end(fs.readFileSync(join(work, 'frames', file[2])));
    }
    if (req.method === 'POST' && file?.[1] === 'out' && file[2].startsWith('smoother-')) {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        fs.writeFileSync(join(work, 'out', file[2]), Buffer.concat(chunks));
        res.writeHead(204);
        res.end();
      });
      return;
    }
    res.writeHead(200, {'Content-Type': 'text/html', 'Cache-Control': 'no-store'});
    res.end('<!doctype html><title>VFG parity</title><pre id="result"></pre>');
  });
  let context;
  try {
    await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
    const origin = 'http://127.0.0.1:' + server.address().port;
    prepare(dir, origin, Object.keys(imports), pairs, reference);
    context = await chromium.launchPersistentContext(join(temp, 'profile'), {
      executablePath: fs.realpathSync(chrome), headless: true, chromiumSandbox: true,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-gpu', '--disable-extensions-except=' + dir, '--load-extension=' + dir]
    });
    const page = context.pages()[0];
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let id;
    for (let attempt = 0; attempt < 20 && !id; attempt++) {
      if (attempt) await new Promise(done => setTimeout(done, 250));
      await page.goto('chrome://extensions-internals');
      const installed = JSON.parse(await page.locator('pre').innerText());
      id = installed.find(e => e.path && resolve(e.path).toLowerCase() === dir.toLowerCase())?.id;
    }
    assert(id, 'Temporary extension did not load');
    await page.goto('chrome-extension://' + id + '/models.html');
    for (const [model, files] of Object.entries(imports)) {
      const selector = '[data-model="' + model + '"]';
      await page.waitForFunction(s => !document.querySelector(s + ' .import').disabled ||
        document.getElementById('save-error').textContent, selector);
      await page.locator(selector + ' input[type=file]').setInputFiles(files);
      await page.waitForFunction(s => document.querySelector(s + ' .status').dataset.installed === 'true' ||
        document.getElementById('save-error').textContent, selector, {timeout: 90000});
      assert.equal(await page.locator('#save-error').textContent(), '', model + ' import failed');
    }
    await page.goto(origin);
    await page.waitForFunction(() => document.getElementById('result').textContent, null, {timeout: 180000});
    const result = JSON.parse(await page.locator('#result').textContent());
    result.errors.push(...errors);
    assert.deepEqual(result.errors, []);
    return {chrome: context.browser().version(), log: result.log};
  } finally {
    try { await context?.close(); }
    finally {
      if (server.listening) server.close();
      if (dirname(temp) === fs.realpathSync(tmpdir()) && basename(temp).startsWith('smoother-parity-')) {
        fs.rmSync(temp, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
      }
    }
  }
}

async function main() {
  const [chrome, work, ...rest] = process.argv.slice(2);
  const imports = {};
  for (let i = 0; i < rest.length; i += 3) {
    assert(['--vfg-small', '--vfg-high'].includes(rest[i]) && rest[i + 2], 'Expected --vfg-small or --vfg-high with two files');
    imports[rest[i].slice(2)] = rest.slice(i + 1, i + 3).map(file => fs.realpathSync(file));
  }
  assert(chrome && work && Object.keys(imports).length, 'Expected Chrome for Testing, a work directory and a model');
  const reference = JSON.parse(fs.readFileSync(join(work, 'reference.json'), 'utf8'));
  const pairs = [...new Set(Object.keys(reference.frames).map(name => name.replace(/_\d\.rgb$/, '')))];
  const [width, height] = reference.size;
  const browser = await run(chrome, work, imports, pairs, reference);

  const sources = [...sdkModes, ...Object.keys(imports).map(id => 'smoother-' + id)];
  const read = name => fs.readFileSync(join(work, 'out', name + '.rgb'));
  const cases = [];
  for (const pair of pairs) {
    for (const t of reference.steps) {
      const images = Object.fromEntries(sources.map(s => [s, read(s + '_' + pair + '_t' + t)]));
      const scores = {};
      for (let i = 0; i < sources.length; i++) {
        for (let j = i + 1; j < sources.length; j++) {
          scores[sources[i] + ' | ' + sources[j]] = +psnr(images[sources[i]], images[sources[j]], width, height).toFixed(2);
        }
      }
      cases.push({pair, t, psnrDb: scores});
    }
  }
  const mean = {};
  for (const key of Object.keys(cases[0].psnrDb)) {
    mean[key] = +(cases.reduce((sum, c) => sum + c.psnrDb[key], 0) / cases.length).toFixed(2);
  }
  console.log(JSON.stringify({...browser, reference, borderPx: border, meanPsnrDb: mean, cases}, null, 2));

  // Regression guards for the results recorded in benchmarks/rtx5090-vfg-sdk-parity.json.
  for (const {pair, t, psnrDb} of cases) {
    if (imports['vfg-high']) {
      assert(psnrDb['sdk-high | smoother-vfg-high'] >= 50, `High drifted from SDK High on ${pair} t=${t}`);
    }
    if (imports['vfg-small']) {
      const closest = sdkModes.reduce((best, m) =>
        psnrDb[m + ' | smoother-vfg-small'] > psnrDb[best + ' | smoother-vfg-small'] ? m : best);
      assert.equal(closest, 'sdk-low', `Small is no longer closest to SDK Low on ${pair} t=${t}`);
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
