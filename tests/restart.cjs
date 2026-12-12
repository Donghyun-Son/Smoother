'use strict';

// node tests/restart.cjs <Chrome for Testing executable> [unpacked extension directory]
// Reuse both paths. A fresh install cannot reproduce a cached worker from an in-place update.
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {createServer} = require('node:http');
const {tmpdir} = require('node:os');
const {basename, dirname, join, resolve} = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');

async function waitFor(read, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  assert.fail(description);
}

async function main() {
  const executablePath = process.argv[2];
  if (!executablePath) throw Error('Expected the Chrome for Testing executable path.');
  const source = fs.realpathSync(process.argv[3] || resolve(__dirname, '..'));
  const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'smoother-restart-')));
  const dir = join(temp, 'extension'), profile = join(temp, 'profile');
  const server = createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end('<!doctype html><title>Smoother restart</title>');
  });
  const launch = restore => chromium.launchPersistentContext(profile, {
    executablePath, headless: true, ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir,
      ...(restore ? ['--restore-last-session'] : [])]
  });
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const skip = ['.git', 'node_modules', 'tests', 'benchmarks', 'release', 'local-models'];
    fs.cpSync(source, dir, {recursive: true, filter: path => !skip.includes(basename(path))});
    const manifestPath = join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    // Grant access in the test copy only, as in benchmark.cjs.
    manifest.host_permissions = manifest.optional_host_permissions;
    delete manifest.optional_host_permissions;
    fs.writeFileSync(join(dir, 'controller.html'), '<!doctype html><title>Controller</title>');

    // An unpacked 0.7.1 install could still have the worker and script list from 0.6.0.
    const previous = {...manifest, version: '0.7.1', background: {service_worker: 'background.js'}};
    fs.writeFileSync(manifestPath, JSON.stringify(previous));
    const background = join(dir, 'background.js');
    const current = fs.readFileSync(background, 'utf8');
    fs.writeFileSync(background, current.replace("'resolution.js', ", ''));
    const first = await launch(false);
    let controller;
    try {
      const page = first.pages()[0];
      await page.goto('chrome://extensions-internals');
      const entries = JSON.parse(await page.locator('pre').innerText());
      const id = entries.find(e => e.path && resolve(e.path).toLowerCase() === dir.toLowerCase())?.id;
      assert(id, 'The test extension must be installed.');
      controller = 'chrome-extension://' + id + '/controller.html';
      await page.goto(controller);
      await page.evaluate(() => chrome.storage.local.set({interpolationEnabled: true}));
      const old = await waitFor(() => page.evaluate(async () =>
        (await chrome.scripting.getRegisteredContentScripts())[0]), 'The old worker did not register its scripts');
      assert(old.js.includes('playback.js') && !old.js.includes('resolution.js'));
      await page.goto(url);
    } finally { await first.close(); }

    fs.writeFileSync(background, current);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    for (const label of ['in-place update', 'next restart']) {
      const context = await launch(true);
      try {
        const restored = await waitFor(() => context.pages().find(page => page.url() === url),
          'Chrome must restore the original tab');
        const ctl = await context.newPage();
        await ctl.goto(controller);
        const check = phase => waitFor(() => ctl.evaluate(async url => {
          const [tab] = await chrome.tabs.query({url});
          if (!tab || await chrome.action.getBadgeText({}) !== 'ON') return false;
          const state = await chrome.tabs.sendMessage(tab.id, {type: 'rife-status'}, {frameId: 0}).catch(() => null);
          return state?.kind === 'waiting' && state.site === '127.0.0.1';
        }, url), label + ': no playback response ' + phase);
        await check('in the restored tab');
        await restored.reload();
        await check('after navigation');
        await ctl.close();
        console.log(label + ': playback responds in the restored tab and after navigation');
      } finally { await context.close(); }
    }
  } finally {
    server.close();
    if (dirname(temp) === fs.realpathSync(tmpdir())) fs.rmSync(temp, {recursive: true, force: true});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
