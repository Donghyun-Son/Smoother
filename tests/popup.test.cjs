'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {text} = require('./text.cjs');

const code = readFileSync(join(__dirname, '..', 'popup.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

// The popup with stored settings, in front of a tab whose page reports the given state.
async function popup(stored, state, locale = 'en', grant = true, session = {}) {
  const elements = new Map(), changed = [], requests = [];
  let onMessage;
  const element = id => {
    if (!elements.has(id)) elements.set(id, Object.assign(new EventTarget(), {textContent: '', hidden: false, checked: false, disabled: false}));
    return elements.get(id);
  };
  const context = {
    document: {getElementById: element}, SmootherText: text(locale), RifeSettingsUI: {showBackend() {}},
    crypto: {randomUUID: () => 'request'}, setInterval: () => 1, clearInterval() {},
    chrome: {
      permissions: {
        async request(permissions) {
          requests.push({origins: Array.from(permissions.origins), noted: 'enableRequested' in session});
          return grant;
        }
      },
      storage: {
        session: {
          async get(key) { return key in session ? {[key]: session[key]} : {}; },
          async set(values) { Object.assign(session, values); },
          async remove(key) { delete session[key]; }
        },
        local: {
          async get(defaults) { return {...defaults, ...stored}; },
          async set(values) {
            Object.assign(stored, values);
            const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, {newValue}]));
            for (const listener of changed) listener(changes, 'local');
          }
        },
        onChanged: {addListener(listener) { changed.push(listener); }}
      },
      tabs: {
        async query() { return [{id: 7}]; },
        async sendMessage(tabId, message) {
          if (!state) throw Error('No page script in this tab.');
          queueMicrotask(() => onMessage({type: 'rife-frame', token: message.token, state}, {tab: {id: tabId}}));
        }
      },
      runtime: {onMessage: {addListener(listener) { onMessage = listener; }}}
    }
  };
  runInNewContext(code, context);
  await settle();
  return {
    element, requests, session, stored,
    // The list as the popup saved it.
    sites: () => Array.from(stored.disabledSites ?? []),
    async toggle(id, checked) {
      element(id).checked = checked;
      element(id).dispatchEvent(new Event('change'));
      await settle();
    }
  };
}

test('the popup turns a site off and on, and shows the switch only where a page reports its site', async () => {
  const p = await popup({interpolationEnabled: true}, {kind: 'waiting', detail: 'Interpolation starts when a video plays.', site: 'example.test'});
  assert.equal(p.element('site-setting').hidden, false);
  assert.equal(p.element('site-label').textContent, 'Use on this site (example.test)');
  assert.equal(p.element('site-enabled').checked, true);
  await p.toggle('site-enabled', false);
  assert.deepEqual(p.sites(), ['example.test']);
  assert.equal(p.element('site-enabled').checked, false);
  await p.toggle('site-enabled', true);
  assert.deepEqual(p.sites(), []);

  // Sites that are already off stay in the list.
  const other = await popup({interpolationEnabled: true, disabledSites: ['a.test', 'example.test']}, {kind: 'off', detail: '', site: 'example.test'});
  assert.equal(other.element('site-enabled').checked, false);
  await other.toggle('site-enabled', true);
  assert.deepEqual(other.sites(), ['a.test']);

  const off = await popup({interpolationEnabled: false, disabledSites: ['example.test']}, {kind: 'off', detail: 'Auto-apply is off.'});
  assert.equal(off.element('site-setting').hidden, true);
  assert.equal(off.element('detail').textContent, 'Turn on Auto-apply to start interpolating web video.');
  const elsewhere = await popup({interpolationEnabled: true}, null);
  assert.equal(elsewhere.element('site-setting').hidden, true);
  assert.equal(elsewhere.element('detail').textContent, 'Open a page with a web video. If one is already open, reload the page.');
});

test('the popup shows playback figures in the language of the browser', async () => {
  const state = {kind: 'running', detail: 'Playing.', site: 'example.test', visible: true, codec: 'avc1.42e02a', outputMode: 'compatibility',
    inputFps: 29.97, targetFps: 59.94, outputFps: 59.87, interpolationMs: 12.34, generated: 1234, lagMs: 95.4};
  const en = await popup({interpolationEnabled: true}, state);
  const shown = p => Object.fromEntries(['rate', 'actual', 'interpolation', 'generated', 'codec', 'delay'].map(id => [id, p.element(id).textContent]));
  assert.equal(en.element('stats').hidden, false);
  assert.deepEqual(shown(en), {rate: '29.97 → 59.94 fps', actual: '59.9 fps', interpolation: '12.3 ms/frame',
    generated: (1234).toLocaleString() + ' frames', codec: 'Compatibility · avc1.42e02a', delay: '95 ms'});
  const ko = await popup({interpolationEnabled: true}, {...state, outputMode: 'lowLatency', interpolationMs: null}, 'ko');
  assert.equal(ko.element('site-label').textContent, '이 사이트(example.test)에서 사용');
  assert.deepEqual(shown(ko), {rate: '29.97 → 59.94 fps', actual: '59.9 fps', interpolation: '측정 중',
    generated: (1234).toLocaleString() + '장', codec: '저지연 · 동영상 트랙', delay: '95 ms'});
});

test('turning Auto-apply on asks for access to all sites first', async () => {
  const p = await popup({interpolationEnabled: false}, null);
  await p.toggle('enabled', true);
  // The note for the background script is there when Chrome asks, and gone after the answer.
  assert.deepEqual(p.requests, [{origins: ['https://*/*', 'http://*/*'], noted: true}]);
  assert.equal(p.stored.interpolationEnabled, true);
  assert(!('enableRequested' in p.session));
  await p.toggle('enabled', false);
  assert.equal(p.stored.interpolationEnabled, false);
  assert.equal(p.requests.length, 1);

  const refused = await popup({interpolationEnabled: false}, null, 'en', false);
  await refused.toggle('enabled', true);
  assert.equal(refused.stored.interpolationEnabled, false);
  assert.equal(refused.element('enabled').checked, false);
  assert.match(refused.element('detail').textContent, /needs access to sites/);
  assert(!('enableRequested' in refused.session));

  // After access was lost, as in an update, the popup says why Auto-apply is off.
  const lost = await popup({interpolationEnabled: false}, null, 'en', true, {accessLost: true});
  assert.match(lost.element('detail').textContent, /no longer has access to sites/);
});
