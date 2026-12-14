'use strict';

const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {readFileSync, statSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {text} = require('./helpers/text.cjs');
const {scripts, required} = require('../tools/extension-files.cjs');

const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'manifest.json'), 'utf8'));
const code = readFileSync(join(__dirname, '..', manifest.background.service_worker), 'utf8');
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
const extensionId = 'test-extension';
const extensionUrl = path => 'chrome-extension://' + extensionId + '/' + path;

// The background script with a browser that has the given tabs. Each frame of a tab says
// whether the page scripts are already in it.
async function background({enabled = false, granted = false, registered = false, tabs = [], locale = 'en'} = {}) {
  const local = {interpolationEnabled: enabled}, session = {}, events = {}, added = [], writes = [];
  const browser = {granted, scripts: registered ? [{id: 'smoother'}] : [], now: 1000000, installChecks: 0, probes: [],
    popups: 0, createdTabs: []};
  const listen = name => ({addListener(listener) { events[name] = listener; }});
  const toolbar = {}, badges = new Map(), paints = [];
  function action(tabId, key, value) {
    if (tabId == null) toolbar[key] = value;
    else {
      if (!badges.has(tabId)) badges.set(tabId, {});
      badges.get(tabId)[key] = value;
      paints.push({tabId, key, value});
    }
  }
  const translate = text(locale);
  const chrome = {
    i18n: {getMessage: (name, parts = []) => translate(name, ...parts)},
    commands: {onCommand: listen('command')},
    action: {
      async openPopup() {
        if (browser.rejectPopup) throw Error('Cannot open popup.');
        browser.popups++;
      },
      async getBadgeText() { return toolbar.text || ''; },
      async setBadgeText({tabId, text}) { action(tabId, 'text', text); },
      async setBadgeBackgroundColor({tabId, color}) { action(tabId, 'background', color); },
      async setBadgeTextColor({tabId, color}) { action(tabId, 'foreground', color); },
      async setTitle({tabId, title}) { action(tabId, 'title', title); }
    },
    runtime: {id: extensionId, getURL: extensionUrl, onMessage: listen('message'), onConnect: listen('connect'),
      onInstalled: listen('installed'), onStartup: listen('startup')},
    management: {async getSelf() { browser.installChecks++; return {installType: 'normal'}; }},
    permissions: {onAdded: listen('added'), onRemoved: listen('removed'), async contains() { return browser.granted; }},
    storage: {
      onChanged: listen('changed'),
      local: {
        async get(defaults) { return {...defaults, ...local}; },
        async set(values) {
          if (browser.failNextSave) {
            browser.failNextSave = false;
            throw Error('Storage unavailable');
          }
          writes.push(structuredClone(values));
          const changes = {};
          for (const [key, newValue] of Object.entries(values)) {
            if (local[key] !== newValue) changes[key] = {newValue};
            local[key] = newValue;
          }
          if (Object.keys(changes).length) events.changed(changes, 'local');
        }
      },
      session: {
        async get(key) { return key in session ? {[key]: session[key]} : {}; },
        async set(values) { Object.assign(session, values); },
        async remove(key) { delete session[key]; }
      }
    },
    scripting: {
      async getRegisteredContentScripts() { return browser.scripts; },
      async registerContentScripts(list) { browser.scripts = list; },
      async updateContentScripts(changes) {
        for (const change of changes) Object.assign(browser.scripts.find(script => script.id === change.id), change);
      },
      async unregisterContentScripts() { browser.scripts = []; },
      async executeScript({target, func, files}) {
        const tab = tabs.find(entry => entry.id === target.tabId);
        if (tab.restricted) throw Error('Cannot access the contents of the page.');
        if (func) {
          browser.probes.push(tab.id);
          if (tab.loading) await tab.loading;
          return tab.frames.map((loaded, frameId) => ({frameId, result: loaded}));
        }
        added.push({tab: tab.id, frames: Array.from(target.frameIds), files: Array.from(files)});
        for (const frameId of target.frameIds) tab.frames[frameId] = true;
        return [];
      }
    },
    tabs: {
      onUpdated: listen('updated'),
      async create({url}) { browser.createdTabs.push(url); },
      async query(filter) { browser.query = filter; return tabs; },
      async sendMessage(tabId, message) { browser.refresh = {tabId, type: message.type}; }
    }
  };
  const context = {chrome, URL, crypto: {randomUUID}, console: {warn() {}}, Date: {now: () => browser.now},
    self: {
      addEventListener(name, listener) { events[name] = listener; },
      async skipWaiting() { browser.skippedWaiting = true; }
    },
    importScripts(...files) {
      for (const file of files) {
        const url = new URL(file, extensionUrl(manifest.background.service_worker));
        runInNewContext(readFileSync(join(__dirname, '..', url.pathname), 'utf8'), context);
      }
    }};
  runInNewContext(code, context);
  return {
    browser, toolbar, badges, paints, local, session, added, writes,
    connect(tabId, frameId = 0, id = extensionId) {
      const channel = {};
      events.connect({name: 'smoother-toolbar', sender: {id, tab: {id: tabId}, frameId},
        onMessage: {addListener(fn) { channel.post = fn; }},
        onDisconnect: {addListener(fn) { channel.disconnect = fn; }}});
      // Chrome closes the port of a page entering the back/forward cache with an error, and
      // logs it as unchecked unless the listener reads it. Returns whether the listener did.
      channel.evict = () => {
        let read = false;
        Object.defineProperty(chrome.runtime, 'lastError', {configurable: true, get() {
          read = true;
          return {message: 'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.'};
        }});
        try { channel.disconnect(); } finally { delete chrome.runtime.lastError; }
        return read;
      };
      return channel;
    },
    send(message, sender = {id: extensionId, url: extensionUrl('popup.html')}) {
      return new Promise(resolve => {
        if (events.message(message, sender, resolve) !== true) resolve(undefined);
      });
    },
    async fire(name, ...args) { await events[name](...args); await settle(); },
    async workerEvent(name) {
      let ready;
      events[name]({waitUntil(promise) { ready = promise; }});
      assert(ready, name + ' must wait for its asynchronous work');
      await ready;
    },
    async store(values) { await chrome.storage.local.set(values); await settle(); }
  };
}

test('turning the effect on registers the page scripts and adds them to the frames that lack them', async () => {
  const b = await background({granted: true, tabs: [
    {id: 1, frames: [false, false]}, {id: 2, frames: [true, false, true]}, {id: 3, frames: [true]},
    {id: 4, restricted: true, frames: [false]}, {id: 5, frames: [false]}]});
  await b.fire('installed');
  assert.equal(b.toolbar.text, 'OFF');
  assert.equal(b.toolbar.title, text()('toolbarOff'));
  const muted = b.toolbar.background;
  assert.deepEqual(b.browser.scripts, []);
  await b.store({interpolationEnabled: true});
  assert.equal(b.toolbar.text, 'ON');
  assert.equal(b.toolbar.title, text()('toolbarOn'));
  assert.notEqual(b.toolbar.background, muted);
  assert.equal(b.toolbar.foreground, '#ffffff');
  const [script] = b.browser.scripts;
  assert.equal(script.id, 'smoother');
  assert.deepEqual(Array.from(script.matches), ['https://*/*', 'http://*/*']);
  assert(script.allFrames && script.matchOriginAsFallback && script.runAt === 'document_idle');
  assert.equal(script.js[0], 'shared/messages.js');
  assert.equal(script.js.at(-1), 'content/playback.js');
  assert.deepEqual(b.added.map(({tab, frames}) => [tab, frames]), [[1, [0, 1]], [2, [1]], [5, [0]]]);
  assert(b.added.every(({files}) => files.join() === Array.from(script.js).join()));
  assert.deepEqual(Array.from(b.browser.query.url), ['https://*/*', 'http://*/*']);

  // Turning it off stops adding the scripts to new pages, and turning it on again adds nothing twice.
  await b.store({interpolationEnabled: false});
  assert.equal(b.toolbar.text, 'OFF');
  assert.equal(b.toolbar.background, muted);
  assert.equal(b.toolbar.title, text()('toolbarOff'));
  assert.deepEqual(b.browser.scripts, []);
  await b.store({interpolationEnabled: true});
  assert.equal(b.browser.scripts.length, 1);
  assert.equal(b.added.length, 3);
});

test('Chrome updates renew scripts without reimporting deleted local models', async () => {
  const b = await background({enabled: true, granted: true});
  await b.fire('installed', {reason: 'chrome_update'});
  assert.equal(b.browser.scripts.length, 1);
  assert.equal(b.browser.installChecks, 0);
  await b.fire('installed', {reason: 'install'});
  await b.fire('installed', {reason: 'update'});
  assert.equal(b.browser.installChecks, 2);
});

test('a loading tab cannot delay power off or receive a late injection', async () => {
  let finish;
  const loading = new Promise(resolve => { finish = resolve; });
  const b = await background({granted: true, tabs: [{id: 1, frames: [false], loading}, {id: 2, frames: [false]}]});
  await b.store({interpolationEnabled: true});
  assert.deepEqual(b.browser.probes, [1, 2]);
  assert.deepEqual(b.added.map(entry => entry.tab), [2]);
  await b.store({interpolationEnabled: false});
  assert.equal(b.toolbar.text, 'OFF');
  assert.equal(b.browser.scripts.length, 0);
  finish();
  await settle();
  assert.deepEqual(b.added.map(entry => entry.tab), [2]);
});

test('a rapid off and on replaces a pending probe even if the registration stayed in place', async () => {
  let finish;
  const tab = {id: 1, frames: [false], loading: new Promise(resolve => { finish = resolve; })};
  const b = await background({granted: true, tabs: [tab]});
  await b.store({interpolationEnabled: true});
  tab.loading = null;
  await Promise.all([b.store({interpolationEnabled: false}), b.store({interpolationEnabled: true})]);
  finish();
  await settle();
  assert.deepEqual(b.added.map(entry => entry.tab), [1]);
});

test('only an unfrozen tab with power and access gets a check for missing scripts', async () => {
  const tab = {id: 7, url: 'https://example.test/', frames: [true, false]};
  const b = await background({enabled: true, granted: true, tabs: [tab]});
  const update = change => b.fire('updated', tab.id, change, tab);
  await update({status: 'complete'});
  await update({frozen: true});
  assert.deepEqual(b.browser.probes, []);
  await update({frozen: false});
  assert.deepEqual(b.browser.probes, [7]);
  assert.deepEqual(b.added.map(entry => entry.frames), [[1]]);
  await update({frozen: false});
  assert.equal(b.added.length, 1);
  b.browser.granted = false;
  await update({frozen: false});
  b.browser.granted = true;
  await b.store({interpolationEnabled: false});
  await update({frozen: false});
  assert.deepEqual(b.browser.probes, [7, 7]);
});

test('the page scripts load after their dependencies', async () => {
  const b = await background({granted: true});
  await b.fire('installed');
  await b.store({interpolationEnabled: true});
  const files = Array.from(b.browser.scripts[0].js);
  const follows = (later, earlier) => files.includes(earlier) && files.indexOf(later) === files.indexOf(earlier) + 1;
  // Engines may time their GPU work. Canvas output paces frames with the core of direct output,
  // and the output chooser needs both.
  assert(follows('engine/rife.js', 'engine/gpu-timer.js'));
  assert(follows('content/output/gpu-frames.js', 'content/output/direct-output.js'));
  assert(follows('content/output/canvas-output.js', 'content/output/gpu-frames.js'));
  assert(follows('content/output/native-output.js', 'content/output/canvas-output.js'));
  // Playback needs the cadence calculations and the stats panel.
  assert(files.includes('content/cadence.js') && files.indexOf('content/cadence.js') < files.indexOf('content/playback.js'));
  assert(follows('content/stats-overlay.js', 'content/presentation.js'));
  assert(follows('content/playback.js', 'content/stats-overlay.js'));
  assert.deepEqual(files.filter(file => !scripts.includes(file)), []);
});

test('the ZIP includes all files referenced by the manifest, worker and extension pages', () => {
  const source = readFileSync(join(__dirname, '..', 'tools', 'package.sh'), 'utf8');
  const packaged = new Set(source.match(/\nfiles=\(([^)]*)\)/)[1].trim().split(/\s+/));
  assert.deepEqual([...required].filter(file => !packaged.has(file)), []);
  for (const file of packaged) assert(statSync(join(__dirname, '..', file)).isFile(), file);
});

test('only visible interpolated video shows measured FPS, independently for each tab', async () => {
  const b = await background({enabled: true, granted: true, locale: 'ko'});
  await b.fire('startup');
  const one = b.connect(7), two = b.connect(8);
  const playing = {kind: 'running', visible: true, inputFps: 23.976, targetFps: 120};
  one.post(playing);
  const badge = b.badges.get(7);
  assert.equal(badge.text, '…');
  assert.match(badge.title, /측정 중/);
  one.post({...playing, outputFps: 117.65});
  assert.equal(badge.text, '118');
  assert.match(badge.title, /원본 23.98 fps → 실제 출력 117.7 fps/);
  const writes = b.paints.length;
  one.post({...playing, outputFps: 117.67});
  assert.equal(b.paints.length, writes, 'identical display values should not repaint');
  two.post({kind: 'original', detail: 'HDR 영상은 보간하지 않습니다.'});
  assert.equal(b.badges.get(8).text, '–');
  assert.match(b.badges.get(8).title, /HDR/);
  assert.equal(badge.text, '118');
  one.post({...playing, outputFps: 117.65, visible: false});
  assert.equal(badge.text, '–');
  assert(badge.title.includes(text('ko')('originalControlsShown')));
  assert(!badge.title.includes('117'));
  one.post({kind: 'error', detail: 'WebGPU 사용 불가'});
  assert.equal(badge.text, '!');
  assert.match(badge.title, /WebGPU/);
  assert.equal(b.toolbar.text, 'ON');
  await b.store({interpolationEnabled: false});
  one.post({...playing, outputFps: 91});
  for (const status of b.badges.values()) {
    assert.equal(status.text, 'OFF');
    assert.equal(status.title, text('ko')('toolbarOff'));
  }
});

test('an idle page cannot hide its playing iframe, and a removed iframe leaves no stale FPS', async () => {
  const b = await background({enabled: true, granted: true});
  // A port can wake an idle worker before any of its startup listeners have run.
  const small = b.connect(1, 3), top = b.connect(1), large = b.connect(1, 4);
  assert.deepEqual(b.browser.refresh, {tabId: 1, type: 'smoother-toolbar-refresh'});
  const state = {kind: 'running', visible: true, inputFps: 24, width: 640, height: 360};
  large.post({...state, width: 1920, height: 1080, outputFps: 59.92});
  small.post({...state, outputFps: 49.6});
  top.post({kind: 'waiting', detail: text()('toolbarNoVideo')});
  const badge = b.badges.get(1);
  assert.equal(badge.text, '60');
  assert.match(badge.title, /59.9 fps/);
  large.disconnect();
  assert.equal(badge.text, '50');
  small.disconnect();
  assert.equal(badge.text, 'ON');
  assert(badge.title.includes(text()('toolbarNoVideo')));
  top.post({kind: 'off', detail: text()('siteOff')});
  assert.equal(badge.text, '–');
  assert(badge.title.includes(text()('effectOffSite')));
  assert.equal(b.connect(1, 2, 'another-extension').post, undefined);
  assert.equal(b.connect(-1).post, undefined);
});

test('a page entering the back/forward cache leaves the toolbar without an unchecked error', async () => {
  const b = await background({enabled: true, granted: true});
  const port = b.connect(5);
  port.post({kind: 'running', visible: true, inputFps: 24, outputFps: 48});
  assert.equal(b.badges.get(5).text, '48');
  assert(port.evict(), 'the disconnect listener must read runtime.lastError');
  assert.equal(b.badges.get(5).text, 'ON');
});

test('a port is tracked even if the previous player leaves before the first report', async () => {
  const b = await background({enabled: true, granted: true});
  await b.fire('startup');
  const earlier = b.connect(9, 1);
  earlier.post({kind: 'waiting'});
  const playing = b.connect(9, 2);
  earlier.disconnect();
  playing.post({kind: 'running', visible: true, inputFps: 24, outputFps: 119.97});
  b.connect(9).post({kind: 'waiting'});
  assert.equal(b.badges.get(9).text, '120');
  await b.store({interpolationEnabled: false});
  assert.equal(b.badges.get(9).text, 'OFF');
});

test('concurrent site edits preserve other entries and retries are idempotent', async () => {
  const b = await background();
  const manager = {id: extensionId, url: extensionUrl('sites.html?view=list#sites'), tab: {id: 9}};
  const edit = (site, enabled, sender) => b.send({type: 'set-site-enabled', site, enabled}, sender);
  b.local.disabledSites = ['keep.example', 'Old.Host', 'Old.Host'];
  const replies = await Promise.all([
    edit('localhost', false), edit('Old.Host', true, manager), edit('[::1]', false),
    edit('127.0.0.1', false), edit('localhost', true, manager), edit('[::1]', false)
  ]);
  assert(replies.every(result => result.ok));
  assert.deepEqual(Array.from(b.local.disabledSites), ['keep.example', '[::1]', '127.0.0.1']);
  const saved = b.local.disabledSites;
  assert((await edit('localhost', true, manager)).ok);
  assert((await edit('127.0.0.1', false)).ok);
  assert.equal(b.local.disabledSites, saved);
  b.browser.failNextSave = true;
  const [failed, retried] = await Promise.all([edit('[::1]', true), edit('[::1]', true)]);
  assert.equal(failed.ok, false);
  assert.equal(retried.ok, true);
  assert.deepEqual(Array.from(b.local.disabledSites), ['keep.example', '127.0.0.1']);
});

test('only the settings pages can change site exceptions and invalid edits leave the list intact', async () => {
  const b = await background();
  const message = {type: 'set-site-enabled', site: 'video.example', enabled: false};
  for (const sender of [
    {id: extensionId, url: 'https://content.example/popup.html', tab: {id: 9}},
    {id: extensionId, url: extensionUrl('store/privacy.html')},
    {id: 'another-extension', url: extensionUrl('sites.html')},
    {id: extensionId}
  ]) assert.equal((await b.send(message, sender)).ok, false);
  for (const site of ['', null, 'video.example:80', 'video.example/']) {
    assert.equal((await b.send({...message, site})).ok, false);
  }
  assert.equal((await b.send({...message, enabled: 'false'})).ok, false);
  assert.equal(await b.send({type: 'rife-frame'}), undefined);
  assert.equal(b.local.disabledSites, undefined);
});

test('the manager clears every exception in one write between earlier and later site edits', async () => {
  const b = await background();
  b.local.disabledSites = ['old.example', 'Legacy.Host', 'old.example'];
  const manager = {id: extensionId, url: extensionUrl('sites.html?view=list#sites')};
  const all = {type: 'enable-all-sites'};
  const exclude = site => b.send({type: 'set-site-enabled', site, enabled: false});
  const replies = await Promise.all([exclude('before.example'), b.send(all, manager), exclude('after.example')]);
  assert(replies.every(result => result.ok));
  assert.deepEqual(b.writes, [
    {disabledSites: ['old.example', 'Legacy.Host', 'old.example', 'before.example']},
    {disabledSites: [], siteRestoreUndo: {id: b.local.siteRestoreUndo.id, sites: ['old.example', 'Legacy.Host', 'before.example']}},
    {disabledSites: ['after.example']}
  ]);
  assert.equal(b.local.interpolationEnabled, false);
  assert.deepEqual(Array.from(b.local.disabledSites), ['after.example']);

  const firstUndo = b.local.siteRestoreUndo;
  b.browser.failNextSave = true;
  assert.equal((await b.send(all, manager)).ok, false);
  assert.deepEqual(Array.from(b.local.disabledSites), ['after.example']);
  assert.equal(b.local.siteRestoreUndo, firstUndo);
  assert((await b.send(all, manager)).ok);
  assert.deepEqual(Array.from(b.local.disabledSites), []);
  assert.notEqual(b.local.siteRestoreUndo.id, firstUndo.id);
  assert.deepEqual(Array.from(b.local.siteRestoreUndo.sites), ['after.example']);
  assert.equal((await b.send({type: 'undo-enable-all-sites', id: firstUndo.id}, manager)).ok, false);
});

test('bulk undo restores the latest snapshot once and preserves subsequent choices from other pages', async () => {
  const b = await background();
  b.local.disabledSites = ['Legacy.Host', '', 42, 'stay.example', 'explicit.example', 'changed.example', 'Legacy.Host'];
  const manager = {id: extensionId, url: extensionUrl('sites.html'), tab: {id: 3}};
  const otherTab = {...manager, tab: {id: 4}};
  const all = {type: 'enable-all-sites'};
  const edit = (site, enabled) => b.send({type: 'set-site-enabled', site, enabled});
  assert((await b.send(all, manager)).ok);
  const {id, sites} = b.local.siteRestoreUndo;
  assert.deepEqual(Array.from(sites), ['Legacy.Host', 'stay.example', 'explicit.example', 'changed.example']);
  assert((await b.send(all, otherTab)).ok);
  assert.equal(b.writes.length, 1);
  assert.equal(b.local.siteRestoreUndo.id, id);

  const edits = await Promise.all([
    edit('explicit.example', true), edit('changed.example', false), edit('changed.example', true),
    edit('new.example', false)
  ]);
  assert(edits.every(reply => reply.ok));
  assert.deepEqual(b.writes[1], {siteRestoreUndo: {id, sites: ['Legacy.Host', 'stay.example', 'changed.example']}});
  assert.deepEqual(b.writes[2], {disabledSites: ['changed.example'], siteRestoreUndo: {id, sites: ['Legacy.Host', 'stay.example']}});

  const undo = {type: 'undo-enable-all-sites', id};
  b.browser.failNextSave = true;
  assert.equal((await b.send(undo, manager)).ok, false);
  assert.deepEqual(Array.from(b.local.disabledSites), ['new.example']);
  assert.equal(b.local.siteRestoreUndo.id, id);
  const [first, retry, after] = await Promise.all([b.send(undo, otherTab), b.send(undo, manager), edit('after.example', false)]);
  assert.equal(first.ok, true);
  assert.equal(retry.ok, false);
  assert.equal(after.ok, true);
  assert.deepEqual(b.writes.at(-2), {disabledSites: ['new.example', 'Legacy.Host', 'stay.example'], siteRestoreUndo: null});
  assert.deepEqual(Array.from(b.local.disabledSites), ['new.example', 'Legacy.Host', 'stay.example', 'after.example']);
  assert.equal(b.local.interpolationEnabled, false);
});

test('an explicit choice for the last restorable site removes the undo action', async () => {
  const b = await background();
  const manager = {id: extensionId, url: extensionUrl('sites.html')};
  b.local.disabledSites = ['video.example'];
  await b.send({type: 'enable-all-sites'}, manager);
  const undo = {type: 'undo-enable-all-sites', id: b.local.siteRestoreUndo.id};
  b.browser.failNextSave = true;
  const edit = {type: 'set-site-enabled', site: 'video.example', enabled: false};
  assert.equal((await b.send(edit)).ok, false);
  assert.equal(b.local.siteRestoreUndo.id, undo.id);
  assert.deepEqual(Array.from(b.local.disabledSites), []);
  assert((await b.send(edit)).ok);
  assert.deepEqual(b.writes.at(-1), {disabledSites: ['video.example'], siteRestoreUndo: null});
  assert.equal((await b.send(undo, manager)).ok, false);
});

test('bulk changes and undo require the extension manager page', async () => {
  const b = await background({enabled: true, granted: true});
  b.local.disabledSites = ['keep.example'];
  const all = {type: 'enable-all-sites'};
  const untrusted = [
    {id: extensionId, url: extensionUrl('popup.html')},
    {id: extensionId, url: 'https://example.test/sites.html'},
    {id: 'another-extension', url: extensionUrl('sites.html')}
  ];
  for (const sender of untrusted) assert.equal((await b.send(all, sender)).ok, false);
  assert.deepEqual(b.writes, []);
  assert.deepEqual(b.local.disabledSites, ['keep.example']);
  const manager = {id: extensionId, url: extensionUrl('sites.html')};
  assert((await b.send(all, manager)).ok);
  const undo = {type: 'undo-enable-all-sites', id: b.local.siteRestoreUndo.id};
  for (const sender of untrusted) assert.equal((await b.send(undo, sender)).ok, false);
  assert.equal((await b.send({type: undo.type}, manager)).ok, false);
  assert((await b.send(undo, manager)).ok);
  assert.deepEqual(Array.from(b.local.disabledSites), ['keep.example']);
  assert.equal(b.local.interpolationEnabled, true);
});

test('the effect does not stay on without access to sites', async () => {
  const fresh = await background({enabled: true, granted: false});
  await fresh.fire('installed');
  assert.equal(fresh.local.interpolationEnabled, false);
  assert.equal(fresh.toolbar.text, 'OFF');
  assert.deepEqual(fresh.browser.scripts, []);
  // The popup can say why, until access is back.
  assert.equal(fresh.session.accessLost, true);
  fresh.browser.granted = true;
  await fresh.store({interpolationEnabled: true});
  assert(!('accessLost' in fresh.session));

  const withdrawn = await background({enabled: true, granted: true, registered: true, locale: 'ko'});
  await withdrawn.fire('startup');
  assert.equal(withdrawn.toolbar.text, 'ON');
  assert.equal(withdrawn.toolbar.title, text('ko')('toolbarOn'));
  assert.equal(withdrawn.browser.scripts.length, 1);
  withdrawn.browser.granted = false;
  await withdrawn.fire('removed', {origins: ['https://*/*']});
  assert.equal(withdrawn.local.interpolationEnabled, false);
  assert.equal(withdrawn.toolbar.text, 'OFF');
  assert.equal(withdrawn.toolbar.title, text('ko')('toolbarOff'));
  assert.deepEqual(withdrawn.browser.scripts, []);
});

test('an update that dropped the registration gets it back', async () => {
  const b = await background({enabled: true, granted: true, tabs: [{id: 1, frames: [true]}]});
  await b.fire('installed', {reason: 'update'});
  assert.equal(b.browser.scripts.length, 1);
  assert.deepEqual(b.added, []);
});

test('a replacement worker repairs a pre-resolution registration even if it missed startup', async () => {
  const b = await background({enabled: true, granted: true, tabs: [{id: 1, frames: [true, false]}]});
  b.browser.scripts = [{id: 'smoother', js: ['messages.js', 'engine/rife.js', 'engine/adapter.js',
    'direct-output.js', 'native-output.js', 'media-sites.js', 'presentation.js', 'playback.js']}];
  await b.workerEvent('install');
  assert(b.browser.skippedWaiting);
  await b.workerEvent('activate');
  const [registration] = b.browser.scripts;
  const files = Array.from(registration.js);
  assert(registration.allFrames && registration.persistAcrossSessions);
  assert(files.includes('shared/resolution.js') && files.indexOf('shared/resolution.js') < files.indexOf('content/playback.js'));
  assert.deepEqual(b.added, [{tab: 1, frames: [1], files}]);
  assert.equal(b.toolbar.text, 'ON');
});

test('startup repairs only missing frames even when the saved script list is current', async () => {
  const first = await background({enabled: true, granted: true});
  await first.fire('installed');
  const b = await background({enabled: true, granted: true, tabs: [
    {id: 1, restricted: true, frames: [false]}, {id: 2, frames: [true, false]}, {id: 3, frames: [true]}]});
  b.browser.scripts = first.browser.scripts;
  await b.fire('startup');
  assert.equal(b.browser.query.discarded, false);
  assert.deepEqual(b.added, [{tab: 2, frames: [1], files: Array.from(first.browser.scripts[0].js)}]);
  await b.workerEvent('activate');
  assert.equal(b.added.length, 1);
  assert.deepEqual(b.writes, []);
});

test('startup and activation never inject without both power and site access', async () => {
  for (const [enabled, granted] of [[false, true], [true, false]]) {
    const b = await background({enabled, granted, registered: true, tabs: [{id: 1, frames: [false]}]});
    await b.workerEvent('activate');
    await b.fire('startup');
    assert.equal(b.browser.query, undefined);
    assert.deepEqual(b.browser.scripts, []);
    assert.equal(b.toolbar.text, 'OFF');
  }
});

test('an update that kept an older script list refreshes it before the next startup', async () => {
  const b = await background({enabled: true, granted: true, registered: true});
  await b.fire('installed', {reason: 'update'});
  assert(b.browser.scripts[0].js.includes('shared/resolution.js'));
  delete b.browser.query;
  await b.fire('added', {origins: ['https://example.test/*']});
  assert.equal(b.browser.query, undefined);
  await b.fire('startup');
  assert.equal(b.browser.query.discarded, false);
});

test('an update replaces a registration that already lists the current scripts', async () => {
  const tab = {id: 1, frames: [false, true]};
  const b = await background({enabled: true, granted: true, tabs: [tab]});
  await b.fire('startup');
  const [earlier] = b.browser.scripts;
  assert.deepEqual(b.added.map(({frames}) => frames), [[0]]);
  // The updated extension's scripts run apart from the ones that the earlier version left in a page.
  tab.frames = [false, false];
  await b.fire('installed', {reason: 'update'});
  const [renewed] = b.browser.scripts;
  assert.equal(b.browser.scripts.length, 1);
  assert.notEqual(renewed, earlier);
  assert.deepEqual(Array.from(renewed.js), Array.from(earlier.js));
  assert.deepEqual(b.added.map(({frames}) => frames), [[0], [0, 1]]);
  assert.equal(b.toolbar.text, 'ON');
  // A restart keeps the registration.
  await b.fire('startup');
  assert.equal(b.browser.scripts[0], renewed);
  assert.equal(b.added.length, 2);

  // While the effect is off, an update registers nothing.
  const off = await background({granted: true, tabs: [{id: 1, frames: [false]}]});
  await off.fire('installed', {reason: 'update'});
  assert.deepEqual(off.browser.scripts, []);
  assert.deepEqual(off.added, []);
});

test('access that the popup asked for turns the effect on, other access does not', async () => {
  const asked = await background({tabs: [{id: 1, frames: [false]}]});
  asked.session.enableRequested = asked.browser.now - 5000;
  asked.browser.granted = true;
  await asked.fire('added', {origins: ['https://*/*', 'http://*/*']});
  assert.equal(asked.local.interpolationEnabled, true);
  assert.equal(asked.toolbar.text, 'ON');
  assert.equal(asked.browser.scripts.length, 1);
  assert.equal(asked.added.length, 1);
  assert(!('enableRequested' in asked.session));

  const unasked = await background();
  unasked.browser.granted = true;
  await unasked.fire('added', {origins: ['https://*/*', 'http://*/*']});
  assert.equal(unasked.local.interpolationEnabled, false);
  assert.equal(unasked.toolbar.text, 'OFF');
  assert.deepEqual(unasked.browser.scripts, []);

  const stale = await background();
  stale.session.enableRequested = stale.browser.now - 600000;
  stale.browser.granted = true;
  await stale.fire('added', {origins: ['https://*/*', 'http://*/*']});
  assert.equal(stale.local.interpolationEnabled, false);

  // Access to a single site is not what the popup asked for.
  const partial = await background();
  partial.session.enableRequested = partial.browser.now;
  await partial.fire('added', {origins: ['https://example.test/*']});
  assert.equal(partial.local.interpolationEnabled, false);
  assert.equal(partial.toolbar.text, 'OFF');
});

test('pages reach the model files only through a per-session address, not the extension ID', () => {
  assert.notEqual(manifest.web_accessible_resources.length, 0);
  for (const entry of manifest.web_accessible_resources) assert.equal(entry.use_dynamic_url, true);
});

test('the shortcut turns the stats panel on and off, and ignores other commands', async () => {
  const b = await background();
  await b.fire('command', 'toggle-stats');
  assert.equal(b.local.statsOverlay, true);
  b.browser.now += 1000;
  await b.fire('command', 'another-command');
  assert.equal(b.local.statsOverlay, true);
  b.browser.now += 1000;
  await b.fire('command', 'toggle-stats');
  assert.equal(b.local.statsOverlay, false);
  assert.deepEqual(b.writes, [{statsOverlay: true}, {statsOverlay: false}]);
  // The panel's own close button may have turned it off in the meantime.
  b.local.statsOverlay = false;
  b.browser.now += 1000;
  await b.fire('command', 'toggle-stats');
  assert.equal(b.local.statsOverlay, true);
});

test('one key press that arrives twice turns the stats panel on only once', async () => {
  const b = await background();
  // Both at once, before either reads the setting.
  await Promise.all([b.fire('command', 'toggle-stats'), b.fire('command', 'toggle-stats')]);
  assert.equal(b.local.statsOverlay, true);
  assert.deepEqual(b.writes, [{statsOverlay: true}]);
  // Two milliseconds apart, as seen in Chromium.
  b.browser.now += 1000;
  await b.fire('command', 'toggle-stats');
  b.browser.now += 2;
  await b.fire('command', 'toggle-stats');
  assert.equal(b.local.statsOverlay, false);
  assert.deepEqual(b.writes, [{statsOverlay: true}, {statsOverlay: false}]);
  // Another command does not start the window.
  b.browser.now += 1000;
  await b.fire('command', 'another-command');
  b.browser.now += 2;
  await b.fire('command', 'toggle-stats');
  assert.equal(b.local.statsOverlay, true);
  b.browser.now += 249;
  await b.fire('command', 'toggle-stats');
  assert.equal(b.local.statsOverlay, true);
  b.browser.now += 1;
  await b.fire('command', 'toggle-stats');
  assert.equal(b.local.statsOverlay, false);
});

test('the interpolation shortcut switches global playback and leaves site and stats choices intact', async () => {
  const b = await background({granted: true, tabs: [{id: 1, frames: [false]}]});
  b.local.disabledSites = ['example.test'];
  b.local.statsOverlay = true;
  const toggle = () => b.fire('command', 'toggle-interpolation');
  await Promise.all([toggle(), toggle()]);
  assert.equal(b.local.interpolationEnabled, true);
  assert.equal(b.toolbar.text, 'ON');
  assert.equal(b.browser.scripts.length, 1);
  assert.equal(b.added.length, 1);
  b.browser.now += 2;
  await toggle();
  assert.deepEqual(b.writes, [{interpolationEnabled: true}]);
  b.browser.now += 248;
  await toggle();
  assert.equal(b.local.interpolationEnabled, false);
  assert.equal(b.toolbar.text, 'OFF');
  assert.equal(b.browser.scripts.length, 0);
  assert.equal(b.browser.popups, 0);
  assert.deepEqual(b.browser.createdTabs, []);
  assert.deepEqual(b.local.disabledSites, ['example.test']);
  assert.equal(b.local.statsOverlay, true);
});

test('the two shortcuts have independent repeat guards and recover after a failed write', async () => {
  const b = await background({granted: true});
  b.browser.failNextSave = true;
  await b.fire('command', 'toggle-interpolation');
  assert.equal(b.local.interpolationEnabled, false);
  b.browser.now += 500;
  await Promise.all([b.fire('command', 'toggle-stats'), b.fire('command', 'toggle-interpolation')]);
  assert.deepEqual(b.writes, [{statsOverlay: true}, {interpolationEnabled: true}]);
  // Queued presses read back the last write, even when storage hasn't resolved yet.
  const press = () => {
    b.browser.now += 500;
    return b.fire('command', 'toggle-interpolation');
  };
  await Promise.all([press(), press()]);
  assert.deepEqual(b.writes.slice(2), [{interpolationEnabled: false}, {interpolationEnabled: true}]);
});

test('without site access the interpolation shortcut opens the consent UI and leaves power off', async () => {
  for (const rejectPopup of [false, true]) {
    const b = await background();
    b.browser.rejectPopup = rejectPopup;
    await b.fire('command', 'toggle-interpolation');
    assert.equal(b.browser.popups, rejectPopup ? 0 : 1);
    assert.deepEqual(b.browser.createdTabs, rejectPopup ? [extensionUrl('popup.html')] : []);
    assert.equal(b.local.interpolationEnabled, false);
    assert.deepEqual(b.browser.scripts, []);
    assert.deepEqual(b.writes, []);
    assert(!('enableRequested' in b.session));
    b.browser.granted = true;
    await b.fire('added');
    assert.equal(b.local.interpolationEnabled, false);
    b.browser.now += 500;
    await b.fire('command', 'toggle-interpolation');
    assert.equal(b.local.interpolationEnabled, true);
  }
  // Turning off still works if the permission removal event hasn't reached the worker yet.
  const stale = await background({enabled: true, registered: true});
  await stale.fire('command', 'toggle-interpolation');
  assert.equal(stale.local.interpolationEnabled, false);
  assert.deepEqual(stale.browser.scripts, []);
  assert.equal(stale.browser.popups, 0);
  assert.deepEqual(stale.browser.createdTabs, []);
});

test('the manifest offers distinct localized shortcuts and asks for no more permissions', () => {
  const shortcuts = {'toggle-interpolation': 'Alt+Shift+V', 'toggle-stats': 'Ctrl+Shift+S'};
  assert.deepEqual(Object.keys(manifest.commands).sort(), Object.keys(shortcuts));
  for (const [id, shortcut] of Object.entries(shortcuts)) {
    const command = manifest.commands[id];
    assert.equal(command.suggested_key.default, shortcut);
    assert.notEqual(command.global, true);
    const [, name] = command.description.match(/^__MSG_(\w+)__$/);
    for (const locale of ['en', 'ko']) assert(text(locale)(name));
  }
  assert.deepEqual(manifest.permissions, ['storage', 'scripting']);
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*', 'http://*/*']);
  assert.equal(manifest.host_permissions, undefined);
});
