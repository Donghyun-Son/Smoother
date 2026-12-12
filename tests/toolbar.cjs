'use strict';

// node tests/toolbar.cjs <SDR MP4 below 60 fps> <Chrome for Testing executable>
// Observe Chrome's action without ever opening the popup. Only the iframe has a video.
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {createServer} = require('node:http');
const {tmpdir} = require('node:os');
const {basename, dirname, join, resolve} = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');

async function waitFor(read, accept, description) {
  let value;
  for (let attempt = 0; attempt < 120; attempt++) {
    value = await read();
    if (accept(value)) return value;
    await delay(100);
  }
  assert.fail(description + ': ' + JSON.stringify(value));
}

async function main() {
  const [file, executablePath] = process.argv.slice(2);
  if (!file || !executablePath) throw Error('Expected an MP4 file and Chrome for Testing executable.');
  const size = fs.statSync(file).size;
  const server = createServer((req, res) => {
    if (req.url !== '/clip.mp4') {
      res.writeHead(200, {'Content-Type': 'text/html'});
      if (req.url === '/') res.end('<!doctype html><iframe id="player" width="700" height="420" src="/player"></iframe><iframe src="/empty"></iframe>');
      else if (req.url === '/player') res.end('<!doctype html><video id="source" width="640" height="360" muted playsinline loop src="/clip.mp4"></video>');
      else res.end('<!doctype html><title>Idle frame</title>');
      return;
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
    if (start > end) { res.writeHead(416); res.end(); return; }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
      ...(range ? {'Content-Range': `bytes ${start}-${end}/${size}`} : {})
    });
    const stream = fs.createReadStream(file, {start, end});
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
  const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'smoother-toolbar-')));
  const dir = join(temp, 'extension');
  let context;
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const skip = ['.git', 'node_modules', 'tests', 'benchmarks', 'release', 'local-models'];
    fs.cpSync(resolve(__dirname, '..'), dir, {recursive: true, filter: path => !skip.includes(basename(path))});
    const manifestPath = join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.host_permissions = manifest.optional_host_permissions;
    delete manifest.optional_host_permissions;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(join(dir, 'controller.html'), '<!doctype html><title>Controller</title>');

    context = await chromium.launchPersistentContext(join(temp, 'profile'), {
      executablePath, headless: true, chromiumSandbox: true, ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-gpu', '--autoplay-policy=no-user-gesture-required',
        '--disable-extensions-except=' + dir, '--load-extension=' + dir]
    });
    const page = context.pages()[0], ctl = await context.newPage();
    const id = await waitFor(async () => {
      await ctl.goto('chrome://extensions-internals');
      const entries = JSON.parse(await ctl.locator('pre').innerText());
      return entries.find(e => e.path && resolve(e.path).toLowerCase() === dir.toLowerCase())?.id;
    }, Boolean, 'Extension did not load');
    await ctl.goto('chrome-extension://' + id + '/controller.html');
    const store = values => ctl.evaluate(values => chrome.storage.local.set(values), values);
    const message = name => ctl.evaluate(name => chrome.i18n.getMessage(name), name);
    await store({interpolationEnabled: true, targetFps: 60, alignFps: false});
    await waitFor(() => ctl.evaluate(() => chrome.scripting.getRegisteredContentScripts()),
      scripts => scripts.length === 1, 'Missing playback registration');
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.bringToFront();
    const target = await ctl.evaluate(async () => {
      const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
      const frames = await chrome.scripting.executeScript({target: {tabId: tab.id, allFrames: true},
        func: () => !!document.getElementById('source')});
      return {tabId: tab.id, frameId: frames.find(frame => frame.result)?.frameId};
    });
    assert(target.frameId > 0, 'The source must be in a child frame');
    const read = () => ctl.evaluate(async ({tabId, frameId}) => ({
      badge: await chrome.action.getBadgeText({tabId}), title: await chrome.action.getTitle({tabId}),
      state: await chrome.tabs.sendMessage(tabId, {type: 'rife-status'}, {frameId}).catch(() => null)
    }), target);
    const source = page.frameLocator('#player').locator('#source');
    await source.evaluate(video => video.play());
    const active = await waitFor(read, ({badge, title, state}) => {
      if (state?.kind !== 'running' || !state.visible || !(state.outputFps > 0)) return false;
      const rates = [...title.matchAll(/(\d+(?:[.,]\d+)?)\s*fps/gi)].map(match => Number(match[1].replace(',', '.')));
      return badge === String(Math.round(state.outputFps)) && Math.abs(rates[0] - state.inputFps) <= 0.5 &&
        Math.abs(rates[1] - state.outputFps) <= 0.5;
    }, 'Badge and title did not match the visible player');
    assert.equal(await ctl.evaluate(() => chrome.action.getBadgeText({})), 'ON');
    console.log('Embedded video:', active.badge, active.title);

    async function expectStatus(badge, ...keys) {
      const reasons = await Promise.all(keys.map(message));
      await waitFor(read, result => result.badge === badge && reasons.some(reason => reason && result.title.includes(reason)),
        'Missing ' + keys.join(' or ') + ' tooltip with badge ' + badge);
    }
    // The source already exceeds this target. The badge must drop the last
    // measured FPS and the title must include the player's exact reason.
    await store({targetFps: 1});
    const bypass = await waitFor(read, ({badge, title, state}) =>
      badge === '–' && state?.kind === 'original' && state.detail && title.includes(state.detail),
      'The original-playback reason did not reach the toolbar');
    console.log('Original playback:', bypass.title);
    await source.evaluate(video => video.pause());
    await expectStatus('ON', 'toolbarPaused');
    // Suspend the worker in this isolated profile. Removing the player must also
    // clear a reason that was last displayed before the worker went to sleep.
    const cdp = await context.newCDPSession(ctl);
    let workerStatus;
    cdp.on('ServiceWorker.workerVersionUpdated', ({versions}) => {
      const worker = versions.find(row => row.scriptURL === 'chrome-extension://' + id + '/' + manifest.background.service_worker);
      if (worker) workerStatus = worker.runningStatus;
    });
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    await waitFor(() => workerStatus, status => status === 'stopped', 'Worker did not stop');
    await page.locator('#player').evaluate(frame => frame.remove());
    await expectStatus('ON', 'toolbarNoVideo');
    await store({disabledSites: ['127.0.0.1']});
    await expectStatus('–', 'siteOff', 'effectOffSite');
    await store({interpolationEnabled: false});
    await expectStatus('OFF', 'toolbarOff');
    await store({interpolationEnabled: true, disabledSites: []});
    await expectStatus('ON', 'toolbarNoVideo');
    console.log('Pause, worker suspension, iframe removal, site exclusion and power toggling passed.');
  } finally {
    await context?.close();
    server.close();
    if (dirname(temp) === fs.realpathSync(tmpdir())) fs.rmSync(temp, {recursive: true, force: true});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
