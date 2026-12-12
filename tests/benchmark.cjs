'use strict';

// node tests/benchmark.cjs <MP4> <Chrome for Testing> [before-extension-dir | --vfg-small file.bin file.json | --vfg-high backbone.onnx flow.onnx]
// SMOOTHER_BENCH_TARGET sets the target FPS (default 60). SMOOTHER_BENCH_MODES lists the output modes to run,
// comma-separated (default canvasVideo,lowLatency,compatibility). SMOOTHER_BENCH_HEADED=1 runs a visible
// full-screen window on the primary display, where the browser presents video through the GPU's video
// processor and its own color profile (so RTX Video Super Resolution and HDR can apply), and counts
// how often Chrome turns them on for the picture on screen.
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const fs = require('node:fs');
const {createReadStream, statSync} = fs;
const {createHash} = require('node:crypto');
const {createServer} = require('node:http');
const {resolve, join, dirname, basename} = require('node:path');
const {tmpdir} = require('node:os');

const [file, executablePath, comparison, ...weights] = process.argv.slice(2);
if (!file || !executablePath) throw new Error('Expected an MP4 file and Chrome for Testing executable.');
const engine = {'--vfg-small': 'vfg-small', '--vfg-high': 'vfg-high'}[comparison] || 'rife';
const model = {'vfg-small': 'VFG Small', 'vfg-high': 'VFG High', rife: 'Practical-RIFE v4.25'}[engine];
const before = engine === 'rife' ? comparison : undefined;
if ((before?.startsWith('--')) || weights.length !== (engine === 'rife' ? 0 : 2)) {
  throw new Error('Expected an optional comparison directory or a VFG flag with two model files.');
}
const extension = resolve(__dirname, '..');
const size = statSync(file).size;
const warmup = 4, duration = 8;
const headed = process.env.SMOOTHER_BENCH_HEADED === '1';
const targetFps = Number(process.env.SMOOTHER_BENCH_TARGET || 60);
const modes = (process.env.SMOOTHER_BENCH_MODES || 'canvasVideo,lowLatency,compatibility').split(',').map(mode => mode.trim()).filter(Boolean);
if (!(targetFps >= 1 && targetFps <= 240)) throw new Error('SMOOTHER_BENCH_TARGET must be between 1 and 240.');
const server = createServer((req, res) => {
  if (req.url !== '/clip.mp4') {
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end(headed
      ? '<!doctype html><title>RIFE benchmark</title><style>html,body{margin:0;background:#000;overflow:hidden}' +
        'video{width:100vw;height:100vh;display:block}</style><video muted playsinline preload="auto" src="/clip.mp4"></video>'
      : '<!doctype html><title>RIFE benchmark</title><video width="640" muted playsinline preload="auto" src="/clip.mp4"></video>');
    return;
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
  if (start > end || start >= size) { res.writeHead(416); res.end(); return; }
  res.writeHead(range ? 206 : 200, {
    'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
    ...(range ? {'Content-Range': `bytes ${start}-${end}/${size}`} : {})
  });
  const stream = createReadStream(file, {start, end});
  res.on('close', () => stream.destroy());
  stream.pipe(res);
});

// Observe the same output timestamps in each version through a test-only probe.
function prepare(source, parent, name) {
  const dir = join(parent, name);
  fs.cpSync(resolve(source), dir, {recursive: true, filter: path => {
    const skip = ['.git', 'node_modules', '__pycache__', 'tests', 'benchmarks', 'release', 'local-models'];
    return !skip.includes(basename(path));
  }});
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const scripts = manifest.content_scripts?.find(entry => entry.js?.includes('playback.js')).js;
  if (scripts) {
    scripts.splice(scripts.indexOf('playback.js'), 0, 'benchmark-probe.js');
  } else {
    // The background script adds the scripts to pages once the user grants access to sites.
    // No test can answer Chrome's question, so this copy has the access from the start.
    manifest.host_permissions = manifest.optional_host_permissions;
    delete manifest.optional_host_permissions;
    const background = join(dir, 'background.js'), code = fs.readFileSync(background, 'utf8');
    if (!code.includes("'playback.js'")) throw Error('Expected the background script to name playback.js.');
    const instrumented = code.replace("'playback.js'", "'benchmark-probe.js', 'playback.js'");
    // Registration is visible before the worker finishes its sweep of restored tabs.
    // Finish that sweep before navigating so the probe cannot be injected twice.
    fs.writeFileSync(background, instrumented + `
      chrome.runtime.onMessage.addListener((message, sender, reply) => {
        if (message?.type !== 'rife-benchmark-ready') return;
        Promise.resolve(typeof pending === 'undefined' ? null : pending).then(() => reply(true));
        return true;
      });`);
  }
  fs.copyFileSync(join(__dirname, 'benchmark-probe.js'), join(dir, 'benchmark-probe.js'));
  fs.writeFileSync(join(dir, 'probe-controller.html'), '<!doctype html><title>RIFE benchmark</title>');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return dir;
}

function manifestUsesStaticScripts(dir) {
  return JSON.parse(fs.readFileSync(join(dir, 'manifest.json'), 'utf8'))
    .content_scripts?.some(entry => entry.js?.includes('playback.js'));
}

// Means per call between two cumulative snapshots, and the share of wall time the GPU spent on interpolation.
function profileBetween(a, b, elapsedMs) {
  if (!a || !b) return null;
  const mean = (total, count) => count > 0 ? total / count : null;
  const delta = (x, y, key) => (y?.[key] ?? 0) - (x?.[key] ?? 0);
  const engine = a.engine && b.engine ? {
    calls: delta(a.engine, b.engine, 'count'),
    encodeMs: mean(delta(a.engine, b.engine, 'encodeMs'), delta(a.engine, b.engine, 'count')),
    waitMs: mean(delta(a.engine, b.engine, 'waitMs'), delta(a.engine, b.engine, 'count')),
    gpuSamples: delta(a.engine, b.engine, 'gpuCount'),
    gpuMs: mean(delta(a.engine, b.engine, 'gpuMs'), delta(a.engine, b.engine, 'gpuCount')),
    gpuBusy: delta(a.engine, b.engine, 'gpuCount') > 0 ? delta(a.engine, b.engine, 'gpuMs') /
      delta(a.engine, b.engine, 'gpuCount') * delta(a.engine, b.engine, 'count') / elapsedMs : null
  } : null;
  return {
    captureMs: mean(delta(a, b, 'captureMs'), delta(a, b, 'captures')), captures: delta(a, b, 'captures'),
    writeMs: mean(delta(a, b, 'writeMs'), delta(a, b, 'writes')), writes: delta(a, b, 'writes'),
    slotWaitMs: mean(delta(a, b, 'slotWaitMs'), delta(a, b, 'slotWaits')), slotWaits: delta(a, b, 'slotWaits'),
    engine
  };
}

function percentile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) * q)];
}

async function trial(label, dir, mode) {
  const ctx = await chromium.launchPersistentContext('', {
    executablePath, headless: !headed, viewport: headed ? null : {width: 1024, height: 768}, chromiumSandbox: true,
    ignoreDefaultArgs: ['--disable-extensions', ...(headed ? ['--force-color-profile=srgb'] : [])],
    args: ['--enable-gpu', '--autoplay-policy=no-user-gesture-required',
      ...(headed ? ['--window-position=0,0', '--start-fullscreen'] : []),
      '--disable-extensions-except=' + dir, '--load-extension=' + dir]
  });
  try {
    const page = ctx.pages()[0], ctl = await ctx.newPage();
    // The list can be empty right after launch.
    let id;
    for (let attempt = 0; attempt < 20 && !id; attempt++) {
      if (attempt) await new Promise(done => setTimeout(done, 250));
      await ctl.goto('chrome://extensions-internals');
      const installed = JSON.parse(await ctl.locator('pre').innerText());
      id = installed.find(e => e.path && resolve(e.path).toLowerCase() === dir.toLowerCase())?.id;
    }
    if (!id) throw Error('Test extension did not load.');
    if (engine !== 'rife') {
      // Import through the same local validation and IndexedDB path as the user.
      await ctl.goto('chrome-extension://' + id + '/models.html');
      const row = ctl.locator('[data-model="' + engine + '"]');
      await row.locator('input[type=file]').setInputFiles(weights);
      await ctl.waitForFunction(id => document.querySelector('[data-model="' + id + '"] .status').dataset.installed === 'true'
        || document.getElementById('save-error').textContent, engine);
      const failure = await ctl.locator('#save-error').textContent();
      if (failure) throw Error(failure);
    } else {
      await ctl.goto('chrome-extension://' + id + '/probe-controller.html');
    }
    await ctl.evaluate(([outputMode, interpolationEngine, targetFps]) => chrome.storage.local.set({
      interpolationEnabled: true, targetFps, alignFps: true, outputMode, interpolationEngine
    }), [mode, engine, targetFps]);
    // Before a page loads, the background script has to register the scripts for it.
    await ctl.waitForFunction(async () => !chrome.scripting || (await chrome.scripting.getRegisteredContentScripts()).length > 0);
    if (!manifestUsesStaticScripts(dir)) await ctl.evaluate(() => chrome.runtime.sendMessage({type: 'rife-benchmark-ready'}));
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.bringToFront();
    const tabId = await ctl.evaluate(async () => (await chrome.tabs.query({active: true, currentWindow: true}))[0].id);
    const message = type => ctl.evaluate(({id, type}) => chrome.tabs.sendMessage(id, {type}, {frameId: 0}), {id: tabId, type});
    const source = page.locator('video').first();
    await source.evaluate(async video => { await video.play(); });
    if (!await source.evaluate(v => v.duration > 15)) throw Error('Test requires video duration >15s.');
    const position = t => page.waitForFunction(value => document.querySelector('video').currentTime >= value, t, {timeout: 20000});
    await position(warmup);
    const a = await message('rife-status');
    const ca = await message('rife-benchmark-counters');
    // A short trace in the window on screen: how often Chrome asks the driver for super
    // resolution and RTX HDR on the video it presents.
    let videoProcessing = null;
    if (headed) {
      await ctx.browser().startTracing(page, {categories: ['gpu']});
      await new Promise(done => setTimeout(done, 2000));
      const events = JSON.parse((await ctx.browser().stopTracing()).toString()).traceEvents;
      const stamps = events.filter(e => e.ts).map(e => e.ts);
      const seconds = (Math.max(...stamps) - Math.min(...stamps)) / 1e6;
      const rate = (name, on) => +(events.filter(e => e.name === name && e.args?.on === on).length / seconds).toFixed(1);
      videoProcessing = {superResolutionOn: rate('ToggleNvidiaVpSuperResolution', true),
        superResolutionOff: rate('ToggleNvidiaVpSuperResolution', false),
        trueHdrOn: rate('ToggleNvidiaVpTrueHDR', true), trueHdrOff: rate('ToggleNvidiaVpTrueHDR', false)};
    }
    await position(warmup + duration);
    const b = await message('rife-status');
    const cb = await message('rife-benchmark-counters');
    if ([a, b].some(s => s.kind !== 'running' || !s.visible || s.modelName !== model || s.engineFallback) ||
        (label !== 'before' && b.outputMode !== mode)) throw Error('Unexpected playback state ' + JSON.stringify({a, b}));
    const trace = (await message('rife-benchmark-samples')).filter(row => row.time >= warmup && row.time < warmup + duration);
    const lag = trace.map(row => row.lag).filter(Number.isFinite);
    const nativeLag = (await message('rife-benchmark-native') || [])
      .filter(row => row.time >= warmup && row.time < warmup + duration).map(row => row.lag).filter(Number.isFinite);
    if (!ca || !cb) throw Error('Benchmark probe did not attach to ' + mode);
    if (lag.length < 0.9 * trace.length || trace.length < 120) {
      throw Error('Too few matching ' + mode + ' samples: ' + lag.length + ' of ' + trace.length);
    }
    const first = trace[0], last = trace.at(-1);
    const gaps = trace.slice(1).map((row, i) => row.expected - trace[i].expected);
    const count = b.interpolationCount - a.interpolationCount;
    if (!(count > 0)) throw Error('No completed interpolation');
    const resumes = [];
    for (const pauseMs of [350, 700]) {
      await source.evaluate(v => v.pause());
      await page.waitForFunction(() => document.documentElement.dataset.ytRifeState !== 'running');
      await new Promise(done => setTimeout(done, pauseMs));
      const resumeMs = await page.evaluate(async () => {
        const root = document.documentElement, t = performance.now();
        const visible = new Promise((done, reject) => {
          const observer = new MutationObserver(() => {
            if (root.dataset.ytRifeState === 'running') {
              observer.disconnect(); clearTimeout(timer); done(performance.now() - t);
            }
          });
          const timer = setTimeout(() => { observer.disconnect(); reject(Error('Resume did not restore interpolation')); }, 10000);
          observer.observe(root, {attributes:true, attributeFilter:['data-yt-rife-state']});
        });
        await document.querySelector('video').play();
        return visible;
      });
      resumes.push(resumeMs);
    }
    const displayed = (cb.outputTotal - ca.outputTotal) - (cb.outputDropped - ca.outputDropped);
    return {
      label, chrome: ctx.browser().version(), width: b.width, height: b.height, inputFps: b.inputFps,
      targetFps: b.targetFps, outputMode: b.outputMode || 'compatibility', codec: b.codec, inferences: count,
      meanInterpolationMs: (b.interpolationTotalMs - a.interpolationTotalMs) / count,
      presentedFps: 1000 * (last.presented - first.presented) / (last.expected - first.expected),
      playerFps: 1000 * displayed / (cb.time - ca.time),
      sourceDrops: cb.sourceDropped - ca.sourceDropped, outputSubmitted: cb.submitted - ca.submitted,
      sinkDrops: cb.sinkDropped - ca.sinkDropped, medianLagMs: percentile(lag, 0.5),
      nativeLagMs: nativeLag.length ? percentile(nativeLag, 0.5) : null,
      addedLagMs: nativeLag.length ? percentile(lag, 0.5) - percentile(nativeLag, 0.5) : null,
      outputDrops: (cb.outputDropped - ca.outputDropped) + (cb.sinkDropped - ca.sinkDropped),
      p95LagMs: percentile(lag, 0.95), p95FrameIntervalMs: percentile(gaps, 0.95),
      lagSamples: lag.length, resumeToRunningMs: resumes, leadMs: b.leadMs, baseLeadMs: b.baseLeadMs, lateMs: b.lateMs,
      gpuFrames: b.gpuFrames, flowLevel: b.flowLevel, videoProcessing, profile: profileBetween(a.profile, b.profile, cb.time - ca.time)
    };
  } finally { await ctx.close(); }
}

async function main() {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  // Chrome reports the extension's real path, and the temporary directory may be a link.
  const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'rife-benchmark-')));
  try {
    const after = prepare(extension, temp, 'after');
    const cases = modes.map(mode => ({label: mode, dir: after, mode}));
    if (before) cases.unshift({label:'before',dir:prepare(before,temp,'before'),mode:'compatibility'});
    await new Promise(done => server.listen(0,'127.0.0.1',done));
    const runs = [];
    for (const entry of [...cases, ...[...cases].reverse()]) {
      const row = await trial(entry.label, entry.dir, entry.mode);
      runs.push(row);
      const p = row.profile, e = p?.engine, ms = value => value == null ? '-' : value.toFixed(2);
      console.error(row.label, row.presentedFps.toFixed(2) + ' fps,', row.medianLagMs.toFixed(1) + ' ms lag,',
        '(native ' + ms(row.nativeLagMs) + ', added ' + ms(row.addedLagMs) + ', drops ' + row.sinkDrops + '),',
        'interp', ms(row.meanInterpolationMs), '= encode', ms(e?.encodeMs), '+ wait', ms(e?.waitMs), '| gpu', ms(e?.gpuMs),
        'busy', e?.gpuBusy == null ? '-' : (100 * e.gpuBusy).toFixed(1) + '%', '| capture', ms(p?.captureMs),
        'write', ms(p?.writeMs), 'slot wait', ms(p?.slotWaitMs) + ' x' + (p?.slotWaits ?? '-'),
        '| lead', ms(row.leadMs), 'base', ms(row.baseLeadMs), 'late', ms(row.lateMs),
        row.gpuFrames ? '| render p90 ' + ms(row.gpuFrames.costMs) + ' capture gpu ' + ms(row.gpuFrames.captureGpuMs) +
          ' level ' + row.flowLevel + ' skipped ' + row.gpuFrames.skipped : '',
        row.videoProcessing ? '| VSR ' + row.videoProcessing.superResolutionOn + '/s HDR ' + row.videoProcessing.trueHdrOn + '/s' : '');
    }
    console.log(JSON.stringify({clipSHA256:hash.digest('hex'), sourceSegmentSeconds:[warmup,warmup+duration],
      requestedFps:targetFps, model, headless:!headed, runs},null,2));
  } finally {
    if (server.listening) server.close();
    if (dirname(temp) === fs.realpathSync(tmpdir())) fs.rmSync(temp, {recursive:true, force:true});
  }
}
main().catch(error => {console.error(error); process.exitCode = 1;});
