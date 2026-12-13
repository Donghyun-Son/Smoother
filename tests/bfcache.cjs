'use strict';

// node tests/bfcache.cjs <Chrome for Testing executable>
// Leave a page for the back/forward cache and return to it, with the effect on and off.
// Chrome closes any extension port such a page still holds and logs that in the worker
// as an unchecked runtime.lastError. Pages must let go first, and report again on return.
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

// Playwright does not report what Chrome itself logs in a service worker, such as an
// unchecked error. A second DevTools client on the same browser reads every page and worker.
async function observe(profile) {
  const file = join(profile, 'DevToolsActivePort');
  const [port, path] = await waitFor(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim().split('\n'),
    lines => lines?.length === 2, 'Chrome did not open its DevTools port');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  let nextId = 0;
  const pending = new Map(), sessions = new Map(), attached = new Set(), logs = [];
  const send = (method, params = {}, sessionId) => new Promise((done, fail) => {
    const id = ++nextId;
    pending.set(id, {done, fail});
    ws.send(JSON.stringify({id, method, params, ...(sessionId && {sessionId})}));
  });
  const record = (sessionId, text, error) => {
    const {type, url} = sessions.get(sessionId) || {};
    logs.push({type, url, text, error});
  };
  function attach(info) {
    if (!['service_worker', 'page'].includes(info.type) || attached.has(info.targetId)) return;
    attached.add(info.targetId);
    send('Target.attachToTarget', {targetId: info.targetId, flatten: true}).then(({sessionId}) => {
      sessions.set(sessionId, info);
      for (const method of ['Runtime.enable', 'Log.enable', ...(info.type === 'page' ? ['Page.enable'] : [])]) {
        send(method, {}, sessionId).catch(() => {});
      }
    }, () => attached.delete(info.targetId));
  }
  ws.onmessage = ({data}) => {
    const {id, error, result, method, params, sessionId} = JSON.parse(data);
    if (id) {
      const request = pending.get(id);
      pending.delete(id);
      if (error) request.fail(Error(JSON.stringify(error)));
      else request.done(result);
    } else if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      attach(params.targetInfo);
    } else if (method === 'Target.detachedFromTarget') {
      attached.delete(sessions.get(params.sessionId)?.targetId);
    } else if (method === 'Log.entryAdded') {
      // Chrome adds unchecked errors here, not through the console API.
      record(sessionId, params.entry.text, params.entry.level === 'error');
    } else if (method === 'Runtime.consoleAPICalled') {
      record(sessionId, params.args.map(arg => arg.value ?? arg.description).join(' '), params.type === 'error');
    } else if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails;
      record(sessionId, details.exception?.description || details.text, true);
    } else if (method === 'Page.backForwardCacheNotUsed') {
      record(sessionId, 'Not restored from the cache: ' + JSON.stringify(params.notRestoredExplanations), false);
    }
  };
  await send('Target.setDiscoverTargets', {discover: true});
  return {logs, close: () => ws.close()};
}

async function main() {
  const [executablePath] = process.argv.slice(2);
  if (!executablePath) throw Error('Expected a Chrome for Testing executable.');
  // Pages without video are enough: the top frame reports that it found none.
  const server = createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end('<!doctype html><title>Page</title>' +
      '<script>addEventListener("pageshow", event => (window.shows ||= []).push(event.persisted));</script>');
  });
  const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'smoother-bfcache-')));
  const dir = join(temp, 'extension'), profile = join(temp, 'profile');
  let context, watcher;
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const base = 'http://127.0.0.1:' + server.address().port;
    const skip = ['.git', 'node_modules', 'tests', 'benchmarks', 'release', 'local-models'];
    fs.cpSync(resolve(__dirname, '..'), dir, {recursive: true, filter: path => !skip.includes(basename(path))});
    const manifestPath = join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.host_permissions = manifest.optional_host_permissions;
    delete manifest.optional_host_permissions;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(join(dir, 'controller.html'), '<!doctype html><title>Controller</title>');

    context = await chromium.launchPersistentContext(profile, {
      executablePath, headless: true, chromiumSandbox: true,
      // Playwright turns the back/forward cache off unless told otherwise.
      ignoreDefaultArgs: ['--disable-extensions', '--disable-back-forward-cache'],
      args: ['--remote-debugging-port=0', '--disable-extensions-except=' + dir, '--load-extension=' + dir]
    });
    watcher = await observe(profile);
    const ctl = await context.newPage();
    const id = await waitFor(async () => {
      await ctl.goto('chrome://extensions-internals');
      const entries = JSON.parse(await ctl.locator('pre').innerText());
      return entries.find(e => e.path && resolve(e.path).toLowerCase() === dir.toLowerCase())?.id;
    }, Boolean, 'Extension did not load');
    await ctl.goto('chrome-extension://' + id + '/controller.html');
    const store = values => ctl.evaluate(values => chrome.storage.local.set(values), values);
    const noVideo = await ctl.evaluate(() => chrome.i18n.getMessage('toolbarNoVideo'));
    await store({interpolationEnabled: true});
    await waitFor(() => ctl.evaluate(() => chrome.scripting.getRegisteredContentScripts()),
      scripts => scripts.length === 1, 'Missing playback registration');

    // Each round has its own tab, so that no port is left over from the round before.
    async function round(name, prepare, settled, description, turnOnWhileAway = false) {
      const page = await context.newPage();
      const url = base + '/' + name;
      await page.goto(url);
      await page.bringToFront();
      const tabId = await ctl.evaluate(async url => (await chrome.tabs.query({url}))[0].id, url);
      const read = () => ctl.evaluate(async tabId => ({
        title: await chrome.action.getTitle({tabId}),
        state: await chrome.tabs.sendMessage(tabId, {type: 'rife-status'}).catch(() => null)
      }), tabId);
      if (turnOnWhileAway) assert.equal((await read()).state, null, 'The cached page must start without scripts');
      else await waitFor(read, ({title}) => title.includes(noVideo), 'The page did not report to the toolbar');
      await prepare(read);
      const from = watcher.logs.length;
      await page.goto(base + '/next');
      if (turnOnWhileAway) {
        await store({interpolationEnabled: true});
        await waitFor(read, ({state}) => state?.kind === 'waiting', 'The next page did not turn on');
      }
      await delay(1000);
      // A page restored from the cache fires pageshow, but no load.
      await page.goBack({waitUntil: 'commit'});
      let shows;
      for (let attempt = 0; attempt < 30 && shows?.length !== 2; attempt++) {
        await delay(100);
        shows = await page.evaluate(() => window.shows).catch(() => null);
      }
      const logs = () => watcher.logs.slice(from);
      assert.deepEqual(shows, [false, true], name + ': the page did not return from the back/forward cache: ' +
        JSON.stringify(logs().filter(entry => entry.text.startsWith('Not restored'))));
      await delay(500);
      assert.deepEqual(logs().filter(entry => entry.error), [], name + ': errors logged while the page was away');
      const after = await waitFor(read, settled, name + ': ' + description);
      console.log(`${name}: restored from the cache with no errors logged. Toolbar: ${JSON.stringify(after.title)}`);
      await page.close();
    }

    await round('on', async () => {}, ({title}) => title.includes(noVideo),
      'the returning page did not report its state again');
    await round('off', async read => {
      await store({interpolationEnabled: false});
      await waitFor(read, ({state}) => state?.kind === 'off', 'The page did not turn off');
      await delay(300);
    }, ({state}) => state?.kind === 'off', 'the returning page did not stay off');
    if (await ctl.evaluate(async () => 'frozen' in await chrome.tabs.getCurrent())) {
      await round('first-enable', async () => {}, ({state}) => state?.kind === 'waiting',
        'the returning page did not get its first scripts', true);
    }
    console.log('Leaving for the back/forward cache and returning, with the effect on and off, passed.');
  } finally {
    watcher?.close();
    await context?.close();
    server.close();
    if (dirname(temp) === fs.realpathSync(tmpdir())) fs.rmSync(temp, {recursive: true, force: true, maxRetries: 5});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
