'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {text} = require('./text.cjs');

const code = readFileSync(join(__dirname, '..', 'background.js'), 'utf8');
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };

// The background script with a browser that has the given tabs. Each frame of a tab says
// whether the page scripts are already in it.
async function background({enabled = false, granted = false, registered = false, tabs = [], locale = 'en'} = {}) {
  const local = {interpolationEnabled: enabled}, session = {}, events = {}, added = [];
  const browser = {granted, scripts: registered ? [{id: 'smoother'}] : [], now: 1000000};
  const listen = name => ({addListener(listener) { events[name] = listener; }});
  const toolbar = {};
  const chrome = {
    i18n: {getMessage: text(locale)},
    action: {
      async setBadgeText({text}) { toolbar.text = text; },
      async setBadgeBackgroundColor({color}) { toolbar.background = color; },
      async setBadgeTextColor({color}) { toolbar.foreground = color; },
      async setTitle({title}) { toolbar.title = title; }
    },
    runtime: {onInstalled: listen('installed'), onStartup: listen('startup')},
    permissions: {onAdded: listen('added'), onRemoved: listen('removed'), async contains() { return browser.granted; }},
    storage: {
      onChanged: listen('changed'),
      local: {
        async get(defaults) { return {...defaults, ...local}; },
        async set(values) {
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
      async unregisterContentScripts() { browser.scripts = []; },
      async executeScript({target, func, files}) {
        const tab = tabs.find(entry => entry.id === target.tabId);
        if (tab.restricted) throw Error('Cannot access the contents of the page.');
        if (func) return tab.frames.map((loaded, frameId) => ({frameId, result: loaded}));
        added.push({tab: tab.id, frames: Array.from(target.frameIds), files: Array.from(files)});
        for (const frameId of target.frameIds) tab.frames[frameId] = true;
        return [];
      }
    },
    tabs: {async query(filter) { browser.query = filter; return tabs; }}
  };
  const context = {chrome, console: {warn() {}}, Date: {now: () => browser.now},
    importScripts(file) { runInNewContext(readFileSync(join(__dirname, '..', file), 'utf8'), context); }};
  runInNewContext(code, context);
  return {
    browser, toolbar, local, session, added,
    async fire(name, ...args) { await events[name](...args); await settle(); },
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
  assert.equal(script.js[0], 'messages.js');
  assert.equal(script.js.at(-1), 'playback.js');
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
