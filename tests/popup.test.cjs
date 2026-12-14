'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {text} = require('./helpers/text.cjs');
const {pageAssets} = require('../tools/extension-files.cjs');

// Run the popup scripts in document order, with a test double for the model store.
const scripts = pageAssets('popup.html')
  .filter(file => file.endsWith('.js') && file !== 'engine/model-store.js')
  .map(file => readFileSync(join(__dirname, '..', file), 'utf8'));
const settle = () => new Promise(resolve => setImmediate(resolve));

// The popup with stored settings, in front of a tab whose page reports the given state.
// Chrome lists the extension's commands with the shortcut that is assigned to each.
async function popup(stored, state, locale = 'en', grant = true, session = {}, siteReply = {ok: true},
  commands = [{name: 'toggle-stats', shortcut: 'Ctrl+Shift+S'}, {name: 'toggle-interpolation', shortcut: 'Alt+Shift+V'}]) {
  const elements = new Map(), changed = [], requests = [], siteRequests = [];
  const t = text(locale);
  let onMessage, refreshTick, accessAdded, accessRemoved, serial = 0, failNextSave = false;
  let hasAccess = stored.interpolationEnabled === true;
  const element = id => {
    if (!elements.has(id)) elements.set(id, Object.assign(new EventTarget(), {
      dataset: {}, textContent: '', hidden: false, checked: false, disabled: false, value: '', validity: {valid: true},
      setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; },
      focus() { this.focused = true; }, select() {}, reportValidity() { return this.validity.valid; }
    }));
    return elements.get(id);
  };
  const options = [];
  const html = readFileSync(join(__dirname, '..', 'popup.html'), 'utf8');
  const presets = [...html.matchAll(/data-fps="(\w+)"/g)].map(([, fps]) => {
    const button = element('preset-' + fps);
    button.dataset.fps = fps;
    return button;
  });
  const entries = {'[data-fps]': presets, '[data-engine]': [], '[data-method]': []};
  for (const [, key, value] of html.matchAll(/data-(engine|method)="([\w-]+)"/g)) {
    const entry = element(key + '-' + value);
    entry.dataset[key] = value;
    entries['[data-' + key + ']'].push(entry);
  }
  const opened = [];
  const models = {};
  element('skip-resolution').add = option => options.push(option);
  const context = {
    SmootherModelStore: {async list() { return models; }},
    document: {getElementById: element, documentElement: {},
      querySelectorAll: selector => entries[selector] ?? []},
    Option: function(text, value) { return {text, value}; },
    crypto: {randomUUID: () => String(++serial)}, setInterval: fn => { refreshTick = fn; return 1; }, clearInterval() {},
    chrome: {
      i18n: {getMessage: (name, parts) => t(name, ...parts)},
      permissions: {
        async contains() { return hasAccess; },
        onAdded: {addListener(fn) { accessAdded = fn; }},
        onRemoved: {addListener(fn) { accessRemoved = fn; }},
        async request(permissions) {
          requests.push({origins: Array.from(permissions.origins), noted: 'enableRequested' in session});
          if (!(await grant)) return false;
          hasAccess = true;
          accessAdded();
          return true;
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
            if (failNextSave) {
              failNextSave = false;
              throw Error('Storage unavailable');
            }
            Object.assign(stored, values);
            const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, {newValue}]));
            for (const listener of changed) listener(changes, 'local');
          }
        },
        onChanged: {addListener(listener) { changed.push(listener); }}
      },
      commands: {async getAll() { return commands; }},
      tabs: {
        async create({url}) { opened.push(url); },
        async query() { return [{id: 7}]; },
        async sendMessage(tabId, message) {
          if (!state) throw Error('No page script in this tab.');
          for (const frame of [].concat(state))
            queueMicrotask(() => onMessage({type: 'rife-frame', token: message.token, state: frame}, {tab: {id: tabId}}));
        }
      },
      runtime: {
        onMessage: {addListener(listener) { onMessage = listener; }},
        async sendMessage({type, site, enabled}) {
          siteRequests.push({type, site, enabled});
          if (siteReply.ok) {
            const remaining = (stored.disabledSites ?? []).filter(name => name !== site);
            await context.chrome.storage.local.set({disabledSites: enabled ? remaining : [...remaining, site]});
          }
          return siteReply;
        }
      }
    }
  };
  for (const script of scripts) runInNewContext(script, context);
  await settle();
  return {
    element, requests, siteRequests, session, stored, options, models, opened,
    setPrefs: context.chrome.storage.local.set,
    failNextSave() { failNextSave = true; },
    async poll(next) { state = next; await refreshTick(); await settle(); },
    async revokeAccess() { hasAccess = false; await accessRemoved(); },
    // The list as the popup saved it.
    sites: () => Array.from(stored.disabledSites ?? []),
    async toggle(id, checked) {
      if (id === 'enabled') {
        if (element(id).ariaChecked !== String(checked)) element(id).dispatchEvent(new Event('click'));
      } else {
        element(id).checked = checked;
        element(id).dispatchEvent(new Event('change'));
      }
      await settle();
    }
  };
}

test('the model preference, its installation status and the active engine remain distinct', async () => {
  const t = text('ko');
  const idle = await popup({}, null);
  assert.equal(idle.element('model').textContent, 'Practical-RIFE v4.25');
  await idle.setPrefs({interpolationEngine: 'vfg-high'});
  assert.equal(idle.element('model').textContent, 'VFG High');
  const state = {kind: 'running', visible: true, modelName: 'Practical-RIFE v4.25'};
  const p = await popup({interpolationEnabled: true}, state, 'ko');
  const engine = p.element('interpolation-engine'), status = p.element('model-status');
  assert.equal(engine.value, 'rife');
  assert.equal(status.textContent, '');
  engine.value = 'vfg-small';
  engine.dispatchEvent(new Event('change'));
  await settle();
  assert.equal(p.stored.interpolationEngine, 'vfg-small');
  assert.equal(status.textContent, t('modelMissing'));
  const engineFallback = t('vfgMissing'), outputFallback = t('fallbackDirectUnsupported');
  await p.poll({...state, engineFallback, outputFallback});
  assert.equal(p.element('model').textContent, 'Practical-RIFE v4.25');
  assert.equal(p.element('model-label').textContent, t('activeModel'));
  assert.equal(p.element('detail').textContent, engineFallback + ' ' + outputFallback);
  p.models['vfg-small'] = true;
  await p.setPrefs({vfgRevision: 'changed'});
  await p.poll({...state, modelName: 'VFG Small'});
  assert.equal(status.textContent, t('modelInstalled'));
  assert.equal(p.element('model').textContent, 'VFG Small');
  assert.equal(p.element('detail').hidden, true);
  await p.setPrefs({interpolationEngine: 'vfg-high'});
  await settle();
  assert.equal(engine.value, 'vfg-high');
  assert.equal(status.textContent, t('modelMissing'));
  await p.setPrefs({interpolationEngine: 'unknown'});
  assert.equal(engine.value, 'rife');
  assert.equal(status.textContent, '');
});

test('the model page imports a file pair and reports failed replacements without losing the saved model', async () => {
  const t = text('ko'), elements = {}, models = {}, imported = [];
  const get = id => elements[id] ??= Object.assign(new EventTarget(), {
    dataset: {}, hidden: true, textContent: '', focus() { this.focused = true; }
  });
  const row = {dataset: {model: 'vfg-high'}, querySelector: get};
  get('h2').textContent = 'VFG High';
  const document = {
    documentElement: {}, getElementById: get,
    querySelectorAll: selector => selector === '[data-model]' ? [row] : selector === 'section button' ? [get('.import'), get('.remove')] : []
  };
  const SmootherModelStore = {
    async list() { return models; },
    async install(id, files) {
      imported.push(files.map(file => file.name).join(','));
      if (files.length !== 2) throw Error(t('vfgHighFilesInvalid'));
      models[id] = {width: 960, height: 544};
    },
    async remove(id) { delete models[id]; }
  };
  runInNewContext(readFileSync(join(__dirname, '..', 'ui/models.js'), 'utf8'), {
    document, SmootherText: t, SmootherModelStore, chrome: {storage: {onChanged: {addListener() {}}}}
  });
  await settle();
  assert.equal(get('.status').textContent, t('modelMissing'));
  const select = async (...names) => {
    get('input').files = names.map(name => ({name}));
    get('input').dispatchEvent(new Event('change'));
    await settle();
  };
  await select();
  await select('backbone.onnx', 'flow.onnx');
  assert.deepEqual(imported, ['backbone.onnx,flow.onnx']);
  assert.equal(get('.status').textContent, t('modelInstalledSize', 960, 544));
  assert.equal(get('.remove').hidden, false);
  assert.equal(get('.import span').textContent, t('replaceModel'));
  await select('wrong.onnx');
  assert.equal(get('save-error').textContent, t('vfgHighFilesInvalid'));
  assert.equal(get('details').open, true);
  assert.equal(get('.remove').hidden, false);
  get('.remove').dispatchEvent(new Event('click'));
  await settle();
  assert.equal(get('.status').textContent, t('modelMissing'));
  assert.equal(get('.remove').hidden, true);
  assert.equal(get('feedback').textContent, t('modelRemoved', 'VFG High'));
  assert.equal(get('.import').focused, true);
});

test('the popup turns a site off and on, and shows the switch only where a page reports its site', async () => {
  const p = await popup({interpolationEnabled: true}, {kind: 'waiting', detail: 'Interpolation starts when a video plays.', site: 'example.test'});
  assert.equal(p.element('site-setting').hidden, false);
  assert.equal(p.element('site-label').textContent, 'example.test');
  assert.equal(p.element('site-enabled').checked, true);
  await p.toggle('site-enabled', false);
  assert.deepEqual(p.sites(), ['example.test']);
  assert.equal(p.element('excluded-count').textContent, '1 off');
  assert.equal(p.element('site-enabled').checked, false);
  assert.equal(p.element('status-title').textContent, 'Off on this site');
  await p.toggle('site-enabled', true);
  assert.deepEqual(p.sites(), []);
  assert.equal(p.element('excluded-count').textContent, '0 off');
  assert.deepEqual(p.siteRequests, [
    {type: 'set-site-enabled', site: 'example.test', enabled: false},
    {type: 'set-site-enabled', site: 'example.test', enabled: true}
  ]);

  // Sites that are already off stay in the list.
  const other = await popup({interpolationEnabled: true, disabledSites: ['a.test', 'example.test']}, {kind: 'off', detail: '', site: 'example.test'});
  assert.equal(other.element('site-enabled').checked, false);
  await other.toggle('site-enabled', true);
  assert.deepEqual(other.sites(), ['a.test']);

  const off = await popup({interpolationEnabled: false, disabledSites: ['example.test']}, {kind: 'off', detail: text()('stateOff')});
  assert.equal(off.element('excluded-count').textContent, '1 off');
  assert.equal(off.element('site-setting').hidden, true);
  assert.equal(off.element('status-card').hidden, true);
  assert.equal(off.element('status-title').textContent, 'Interpolation off');
  assert.equal(off.element('detail').hidden, true);
  const elsewhere = await popup({interpolationEnabled: true}, null);
  assert.equal(elsewhere.element('site-setting').hidden, true);
  assert.equal(elsewhere.element('status-title').textContent, 'Waiting for playback');
  assert.equal(elsewhere.element('detail').textContent, text()('noVideoPage'));
});

test('a site edit that failed to save restores the switch and shows the error', async () => {
  const p = await popup({interpolationEnabled: true}, {kind: 'waiting', site: 'example.test'},
    'en', true, {}, {ok: false});
  await p.toggle('site-enabled', false);
  assert.equal(p.element('site-enabled').checked, true);
  assert.equal(p.element('site-enabled').disabled, false);
  assert.equal(p.element('detail').textContent, text()('saveSiteFailed'));
  assert.deepEqual(p.sites(), []);
});

test('the popup shows the dimensions of each resolution limit and saves or clears the selected preset', async () => {
  const p = await popup({}, null);
  const select = p.element('skip-resolution');
  assert.equal(select.disabled, false);
  assert.equal(select.value, '2160'); // The default without a saved choice.
  assert.deepEqual(p.options.map(option => option.text), ['480p (854 × 480)', '720p (1280 × 720)',
    '1080p (1920 × 1080)', '1440p (2560 × 1440)', '2160p (3840 × 2160)', '4320p (7680 × 4320)']);
  select.value = '1080';
  select.dispatchEvent(new Event('change'));
  await settle();
  assert.equal(p.stored.skipResolution, 1080);
  const reopened = await popup(p.stored, null);
  assert.equal(reopened.element('skip-resolution').value, '1080');
  select.value = '0';
  select.dispatchEvent(new Event('change'));
  await settle();
  assert.equal(p.stored.skipResolution, 0);
});

test('a resolution limit above 4K, or no limit, shows a warning', async () => {
  const p = await popup({}, null);
  const select = p.element('skip-resolution'), warning = p.element('resolution-warning');
  const describedBy = warned => warned ? 'resolution-hint resolution-warning' : 'resolution-hint';
  assert.equal(select.value, '2160');
  assert.equal(warning.hidden, true);
  assert.equal(select['aria-describedby'], describedBy(false));
  for (const [value, warned] of [['4320', true], ['480', false], ['0', true], ['2160', false]]) {
    select.value = value;
    select.dispatchEvent(new Event('change'));
    assert.equal(warning.hidden, !warned, value + ' before saving');
    await settle();
    assert.equal(warning.hidden, !warned, value);
    assert.equal(select['aria-describedby'], describedBy(warned), value);
  }
  const noLimit = await popup({skipResolution: 0}, null);
  assert.equal(noLimit.element('skip-resolution').value, '0');
  assert.equal(noLimit.element('resolution-warning').hidden, false);
  assert.equal(text('ko')('resolutionWarning'), '4K를 초과하면 오류가 발생할 수 있습니다.');
});

test('model help marks the preference even when a different model is playing', async () => {
  const p = await popup({interpolationEnabled: true}, {kind: 'running', visible: true, modelName: 'Practical-RIFE v4.25'});
  const models = ['rife', 'vfg-small', 'vfg-high'];
  for (const interpolationEngine of [...models, 'unknown']) {
    await p.setPrefs({interpolationEngine});
    const selected = models.includes(interpolationEngine) ? interpolationEngine : 'rife';
    for (const id of models) {
      assert.equal(p.element('engine-' + id)['aria-current'], String(id === selected));
    }
    assert.equal(p.element('model').textContent, 'Practical-RIFE v4.25');
  }
});

test('output help marks the selected method and resolution help follows the confirmed pixel limit', async () => {
  for (const locale of ['ko', 'en']) {
    const t = text(locale);
    const p = await popup({}, null, locale);
    const methods = ['canvasVideo', 'lowLatency', 'compatibility'];
    for (const outputMode of methods) {
      await p.setPrefs({outputMode});
      for (const method of methods) {
        assert.equal(p.element('method-' + method)['aria-current'], String(method === outputMode));
      }
    }
    const limit = p.element('resolution-limit'), hint = p.element('resolution-hint');
    assert.equal(limit.textContent, t('resolutionPixels', 2160, '8,294,400'));
    await p.setPrefs({skipResolution: 1080});
    assert.equal(limit.textContent, t('resolutionPixels', 1080, '2,073,600'));
    assert.equal(hint.textContent, t('skipResolutionHint', 1920, 1080));
    const select = p.element('skip-resolution');
    p.failNextSave();
    select.value = '0';
    select.dispatchEvent(new Event('change'));
    await settle();
    assert.equal(limit.textContent, t('resolutionPixels', 1080, '2,073,600'));
    await p.setPrefs({skipResolution: 0});
    assert.equal(limit.textContent, t('noResolutionLimit'));
    assert.equal(hint.textContent, t('unlimitedResolutionHint'));
  }
});

test('playback details show source dimensions even when the resolution cutoff skips interpolation', async () => {
  const reason = text('ko')('originalResolutionLimit', 1080, 2560, 1920, 1080);
  const p = await popup({interpolationEnabled: true}, {kind: 'original', width: 1080, height: 2560, detail: reason}, 'ko');
  assert.equal(p.element('source-resolution').textContent, '1080 × 2560');
  assert.equal(p.element('detail').textContent, '1080 × 2560 영상은 1920 × 1080보다 화소 수가 많아 원본으로 재생합니다.');
  assert.equal(p.element('stats').hidden, true);
  await p.poll([]);
  await p.poll([]);
  assert.equal(p.element('source-resolution').textContent, '—');
});

test('the popup shows playback figures in the language of the browser', async () => {
  const state = {kind: 'running', detail: 'Playing.', site: 'example.test', visible: true, codec: 'avc1.42e02a', outputMode: 'compatibility',
    inputFps: 29.97, targetFps: 59.94, outputFps: 59.87, interpolationMs: 12.34, generated: 1234, lagMs: 95.4,
    backendName: 'WebGPU', precision: 'FP16'};
  const en = await popup({interpolationEnabled: true}, state);
  const shown = p => Object.fromEntries(['rate', 'actual', 'interpolation', 'generated', 'codec', 'delay'].map(id => [id, p.element(id).textContent]));
  assert.equal(en.element('stats').hidden, false);
  assert.equal(en.element('live-rates').hidden, false);
  assert.equal(en.element('backend').textContent, 'WebGPU · FP16');
  assert.equal(en.element('status-title').textContent, 'Interpolation active');
  assert.equal(en.element('detail').hidden, true);
  assert.equal(en.element('source-rate').textContent, '29.97');
  assert.equal(en.element('output-rate').textContent, '59.9');
  assert.deepEqual(shown(en), {rate: '29.97 → 59.94 fps', actual: '59.9 fps', interpolation: '12.3 ms/frame',
    generated: (1234).toLocaleString() + ' frames', codec: 'Compatibility · avc1.42e02a', delay: '95 ms'});
  const ko = await popup({interpolationEnabled: true}, {...state, outputMode: 'lowLatency', interpolationMs: null}, 'ko');
  const faster = await popup({interpolationEnabled: true}, {...state, playbackRate: 2, outputFps: 119.88});
  assert.equal(faster.element('rate').textContent, '29.97 → 119.88 fps · 2× speed');
  assert.equal(faster.element('actual').textContent, '119.9 fps');
  assert.equal(ko.element('status-title').textContent, '보간 적용 중');
  assert.deepEqual(shown(ko), {rate: '29.97 → 59.94 fps', actual: '59.9 fps', interpolation: '측정 중',
    generated: (1234).toLocaleString() + '장', codec: '프레임 직접 출력', delay: '95 ms'});
  for (const [locale, label] of [['en', 'GPU stream'], ['ko', 'GPU 스트림']]) {
    const canvas = await popup({interpolationEnabled: true}, {...state, outputMode: 'canvasVideo', codec: 'WebGPU'}, locale);
    assert.equal(canvas.element('codec').textContent, label);
  }
});

test('the output method keeps each choice the popup offers, and an unknown one returns to the GPU stream', async () => {
  const html = readFileSync(join(__dirname, '..', 'popup.html'), 'utf8');
  const choices = html.match(/<select id="output-mode"[\s\S]*?<\/select>/)[0];
  const values = [...choices.matchAll(/<option value="(\w+)"/g)].map(match => match[1]);
  assert.deepEqual(values, ['canvasVideo', 'lowLatency', 'compatibility']);
  const p = await popup({outputMode: 'compatibility'}, null);
  const select = p.element('output-mode');
  assert.equal(select.value, 'compatibility');
  assert.equal(p.element('settings-summary').textContent, 'RIFE · Compatibility');
  for (const value of values) {
    await p.setPrefs({outputMode: value});
    assert.equal(select.value, value);
  }
  // The removed canvas method, like any unknown one, returns to the GPU stream.
  await p.setPrefs({outputMode: 'canvas'});
  assert.equal(select.value, 'canvasVideo');
  select.value = 'compatibility';
  select.dispatchEvent(new Event('change'));
  await settle();
  assert.equal(p.stored.outputMode, 'compatibility');
  assert.equal(select.value, 'compatibility');
  await p.setPrefs({interpolationEngine: 'vfg-small', outputMode: 'lowLatency'});
  assert.equal(p.element('settings-summary').textContent, 'VFG Small · Direct frames');
});

test('the headline and live rates follow the visible output, including a yet-unmeasured rate', async () => {
  const state = {kind: 'running', visible: true, site: 'example.test', inputFps: 30, targetFps: 120};
  const p = await popup({interpolationEnabled: true}, state);
  assert.equal(p.element('status-card').dataset.state, 'active');
  assert.equal(p.element('output-rate').textContent, '—');
  const t = text();
  for (const [report, mode, title, detail] of [
    [{...state, visible: false}, 'original', 'Original playback', t('originalControlsShown')],
    [{kind: 'waiting', detail: t('playToStart')}, 'waiting', 'Waiting for playback', ''],
    [{kind: 'warming', detail: t('measuringRate')}, 'waiting', 'Preparing interpolation', t('measuringRate')],
    [{kind: 'original', detail: t('protectedVideo')}, 'original', 'Original playback', t('protectedVideo')],
    [{kind: 'error', detail: t('webgpuUnavailable')}, 'error', 'Interpolation error', t('webgpuUnavailable')]
  ]) {
    const testPopup = await popup({interpolationEnabled: true}, report);
    assert.equal(testPopup.element('live-rates').hidden, true);
    assert.equal(testPopup.element('status-card').dataset.state, mode);
    assert.equal(testPopup.element('status-title').textContent, title);
    assert.equal(testPopup.element('detail').textContent, detail);
  }
  const fallback = t('fallbackDirectUnsupported');
  await p.poll({...state, outputFallback: fallback});
  assert.equal(p.element('detail').hidden, false);
  assert.equal(p.element('detail').textContent, fallback);
});

test('polling idle frames does not re-announce an unchanged active player, and a paused player clears the readout', async () => {
  const waiting = {kind: 'waiting', detail: text()('playToStart')};
  const running = {kind: 'running', visible: true, inputFps: 24, outputFps: 47, targetFps: 48};
  const p = await popup({interpolationEnabled: true}, [waiting, running]);
  const title = p.element('status-title'), announcements = [title.textContent];
  Object.defineProperty(title, 'textContent', {
    get() { return announcements.at(-1); },
    set(value) { announcements.push(value); }
  });
  await p.poll([waiting, {...running, outputFps: 48}]);
  assert.deepEqual(announcements, ['Interpolation active']);
  assert.equal(p.element('output-rate').textContent, '48');
  await p.poll([waiting]);
  await p.poll([waiting]);
  assert.equal(p.element('live-rates').hidden, true);
  assert.deepEqual(announcements, ['Interpolation active', 'Waiting for playback']);
  await p.poll([]);
  await p.poll([]);
  assert.equal(p.element('detail').textContent, text()('noVideoPage'));
});

test('power asks for access before enabling, and discloses data use when access is needed', async () => {
  const p = await popup({interpolationEnabled: false}, null);
  assert.equal(p.element('data-use').hidden, false);
  assert.equal(p.element('enabled')['aria-describedby'], 'power-shortcut data-use');
  await p.toggle('enabled', true);
  // The note for the background script is there when Chrome asks, and gone after the answer.
  assert.deepEqual(p.requests, [{origins: ['https://*/*', 'http://*/*'], noted: true}]);
  assert.equal(p.stored.interpolationEnabled, true);
  assert(!('enableRequested' in p.session));
  await p.toggle('enabled', false);
  assert.equal(p.stored.interpolationEnabled, false);
  assert.equal(p.requests.length, 1);
  assert.equal(p.element('data-use').hidden, true);
  assert.equal(p.element('enabled')['aria-describedby'], 'power-shortcut');
  await p.revokeAccess();
  assert.equal(p.element('data-use').hidden, false);

  const refused = await popup({interpolationEnabled: false}, null, 'en', false);
  await refused.toggle('enabled', true);
  assert.equal(refused.stored.interpolationEnabled, false);
  assert.equal(refused.element('enabled').ariaChecked, 'false');
  assert.equal(refused.element('status-card').hidden, false);
  assert.match(refused.element('detail').textContent, /needs access to sites/);
  assert(!('enableRequested' in refused.session));

  // After access was lost, as in an update, the popup says why power is off.
  const lost = await popup({interpolationEnabled: false}, null, 'en', true, {accessLost: true});
  assert.match(lost.element('detail').textContent, /no longer has access to sites/);
});

test('power stays off during the permission prompt and ignores repeated activation', async () => {
  let allow;
  const grant = new Promise(resolve => { allow = resolve; });
  const p = await popup({interpolationEnabled: false}, null, 'en', grant);
  const power = p.element('enabled');
  power.dispatchEvent(new Event('click'));
  power.dispatchEvent(new Event('click'));
  assert.equal(power.ariaChecked, 'false');
  assert.equal(power.ariaDisabled, 'true');
  assert.equal(p.requests.length, 1);
  allow(true);
  await settle();
  assert.equal(power.ariaChecked, 'true');
  assert.equal(power.ariaDisabled, 'false');
});

test('FPS presets, custom values and cancel all track the last confirmed target', async () => {
  const p = await popup({}, null, 'ko');
  const click = async name => { p.element(name).dispatchEvent(new Event('click')); await settle(); };
  const input = p.element('target-fps');
  assert.equal(p.element('preset-auto')['aria-pressed'], 'true');
  await click('preset-120');
  assert.equal(p.stored.targetFps, 120);
  assert.equal(p.element('preset-120')['aria-pressed'], 'true');
  await click('edit-fps');
  assert.equal(input.value, '120');
  assert.equal(input.disabled, false);
  input.value = '75';
  await click('edit-fps');
  assert.equal(input.value, '120');
  assert.equal(p.stored.targetFps, 120);
  await click('edit-fps');
  input.value = '59.94';
  input.valueAsNumber = 59.94;
  input.dispatchEvent(new Event('input'));
  assert.equal(p.element('apply-fps').disabled, false);
  p.element('fps-setting').dispatchEvent(new Event('submit'));
  await settle();
  assert.equal(p.stored.targetFps, 59.94);
  assert.equal(p.element('custom-label').textContent, '59.94 fps');
  assert.equal(p.element('fps-controls').hidden, true);
  assert.equal(p.element('preset-120')['aria-pressed'], 'false');
  p.failNextSave();
  await click('preset-60');
  assert.equal(p.element('custom-label').textContent, '59.94 fps');
  assert.equal(p.element('fps-error').hidden, false);
  await click('preset-auto');
  assert.equal(p.stored.targetFps, 'auto');
  assert.equal(p.element('fps-error').hidden, true);
  await p.setPrefs({targetFps: 144});
  assert.equal(p.element('preset-144')['aria-pressed'], 'true');
});

test('the popup shows the assigned power key, including conflicts, and follows shortcut changes to power', async () => {
  const p = await popup({}, null);
  assert.equal(p.element('power-shortcut').textContent, 'Alt+Shift+V');
  p.element('edit-shortcuts').dispatchEvent(new Event('click'));
  assert.deepEqual(p.opened, ['chrome://extensions/shortcuts']);
  await p.setPrefs({interpolationEnabled: true});
  assert.equal(p.element('enabled').ariaChecked, 'true');
  await p.setPrefs({interpolationEnabled: false});
  assert.equal(p.element('enabled').ariaChecked, 'false');
  for (const shortcut of ['Ctrl+Shift+Y', '']) {
    const ko = await popup({}, null, 'ko', true, {}, {ok: true}, [{name: 'toggle-interpolation', shortcut}]);
    assert.equal(ko.element('power-shortcut').textContent, shortcut || text('ko')('shortcutUnset'));
    assert.equal(ko.element('stats-shortcut').textContent, text('ko')('shortcutUnset'));
    assert.equal(ko.element('power-shortcut').hidden, false);
  }
});

test('RIFE auto optimization defaults to on and preserves manual choices in both languages', async () => {
  const html = readFileSync(join(__dirname, '..', 'popup.html'), 'utf8');
  assert.match(html, /<input id="rife-auto-optimize"[^>]*role="switch" aria-labelledby="rife-auto-label" aria-describedby="rife-auto-hint" aria-controls="rife-manual"/);
  assert.match(html, /id="rife-auto-label" data-i18n="rifeAutoOptimize"/);
  assert.match(html, /id="rife-auto-hint" data-i18n="rifeAutoOptimizeHelp"/);
  assert.match(html, /<input id="rife-auto-optimize"[^>]* checked disabled>/);
  assert.match(html, /<div id="rife-manual" hidden>/);
  for (const locale of ['ko', 'en']) {
    const prefs = {rifePerFrameMotion: false, rifeOverlayProtection: true, rifeSceneDetection: false};
    const t = text(locale), p = await popup({...prefs}, null, locale);
    const mode = (view, auto, count = 1) => {
      const sw = view.element('rife-auto-optimize');
      assert.equal(sw.disabled, false);
      assert.equal(sw.checked, auto);
      assert.equal(view.element('rife-manual').hidden, auto);
      assert.equal(view.element('rife-auto-note').hidden, !auto);
      assert.equal(view.element('rife-summary').textContent, auto ? t('rifeAutoOptimize') : t('rifeSettingsCount', count, 3));
    };
    const fresh = await popup({}, null, locale);
    mode(fresh, true);
    assert.deepEqual(fresh.stored, {});
    mode(p, true);
    assert.deepEqual(p.stored, prefs);
    await p.toggle('rife-auto-optimize', false);
    mode(p, false);
    assert.deepEqual(p.stored, {...prefs, rifeAutoOptimize: false});
    mode(await popup(p.stored, null, locale), false);
    await p.toggle('rife-auto-optimize', true);
    mode(p, true);
    assert.deepEqual(p.stored, {...prefs, rifeAutoOptimize: true});
    const reopened = await popup(p.stored, null, locale);
    mode(reopened, true);
    reopened.failNextSave();
    await reopened.toggle('rife-auto-optimize', false);
    mode(reopened, true);
    assert.equal(reopened.element('fps-error').textContent, t('saveSettingsFailed'));
    assert.deepEqual(reopened.stored, {...prefs, rifeAutoOptimize: true});
    await reopened.setPrefs({rifeSceneDetection: true});
    mode(reopened, true);
    await reopened.toggle('rife-auto-optimize', false);
    mode(reopened, false, 2);
    assert.equal(reopened.element('rife-per-frame-motion').checked, false);
    assert.equal(reopened.element('rife-overlay-protection').checked, true);
    assert.equal(reopened.element('rife-scene-detection').checked, true);
    await reopened.setPrefs({rifeAutoOptimize: undefined});
    mode(reopened, true);
    await reopened.setPrefs({rifeAutoOptimize: false});
    mode(reopened, false, 2);
    await reopened.setPrefs({rifeAutoOptimize: true});
    mode(reopened, true);
  }
});

test('RIFE manual switches default to on and save independently of the selected model', async () => {
  const html = readFileSync(join(__dirname, '..', 'popup.html'), 'utf8');
  const panel = html.match(/<details name="panels" id="rife-panel">[\s\S]*?<\/details>/)[0];
  const options = [
    ['rifePerFrameMotion', 'rife-per-frame-motion'],
    ['rifeOverlayProtection', 'rife-overlay-protection'],
    ['rifeSceneDetection', 'rife-scene-detection']
  ];
  for (const [key, id] of options) {
    const input = panel.match(new RegExp('<input id="' + id + '"[^>]*>'))[0];
    assert.match(input, /type="checkbox" role="switch"/);
    const [, label, hint] = input.match(/aria-labelledby="([^"]+)" aria-describedby="([^"]+)"/);
    assert(panel.includes('id="' + label + '" data-i18n="' + key + '"'));
    assert(panel.includes('id="' + hint + '" data-i18n="' + key + 'Help"'));
    for (const locale of ['en', 'ko']) {
      const prefs = {interpolationEngine: 'vfg-small', rifeAutoOptimize: false};
      const p = await popup({...prefs}, null, locale);
      const sw = p.element(id), t = text(locale);
      assert(sw.checked && !sw.disabled);
      assert.equal(p.element('rife-summary').textContent, t('rifeSettingsCount', 3, 3));
      await p.toggle(id, false);
      assert.deepEqual(p.stored, {...prefs, [key]: false});
      assert.equal(p.element('rife-summary').textContent, t('rifeSettingsCount', 2, 3));
      const reopened = await popup(p.stored, null, locale);
      for (const [, other] of options) assert.equal(reopened.element(other).checked, other !== id);
      p.failNextSave();
      await p.toggle(id, true);
      assert(!sw.checked && !sw.disabled);
      assert.equal(p.element('fps-error').textContent, t('saveSettingsFailed'));
      await p.setPrefs({[key]: undefined});
      assert.equal(sw.checked, true);
      assert.equal(p.element('rife-summary').textContent, t('rifeSettingsCount', 3, 3));
    }
  }
});

test('the stats switch follows the stored setting, wherever it changes, and says which shortcut toggles it', async () => {
  const p = await popup({}, null);
  const toggle = p.element('stats-overlay'), hint = p.element('stats-shortcut');
  // It works without a video in the tab.
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, false);
  assert.equal(hint.hidden, false);
  assert.equal(hint.textContent, 'Ctrl+Shift+S');
  await p.toggle('stats-overlay', true);
  assert.equal(p.stored.statsOverlay, true);
  // The panel's close button or the shortcut changes it in a page.
  await p.setPrefs({statsOverlay: false});
  assert.equal(toggle.checked, false);
  await p.setPrefs({statsOverlay: true});
  assert.equal(toggle.checked, true);

  p.failNextSave();
  await p.toggle('stats-overlay', false);
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, false);
  assert.equal(p.stored.statsOverlay, true);
  assert.equal(p.element('fps-error').hidden, false);
  assert.equal(p.element('fps-error').textContent, text()('saveSettingsFailed'));

  const on = await popup({statsOverlay: true}, null, 'ko', true, {}, {ok: true}, [{name: 'toggle-stats', shortcut: 'Ctrl+Shift+Y'}]);
  assert.equal(on.element('stats-overlay').checked, true);
  assert.equal(on.element('stats-shortcut').textContent, 'Ctrl+Shift+Y');
  // Chrome leaves the shortcut empty when none is set, or when the suggested one was taken.
  for (const commands of [[{name: '_execute_action', shortcut: 'Alt+S'}, {name: 'toggle-stats', shortcut: ''}], []]) {
    const none = await popup({}, null, 'en', true, {}, {ok: true}, commands);
    assert.equal(none.element('stats-shortcut').textContent, text()('shortcutUnset'));
  }
});
