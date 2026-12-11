'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');

const root = join(__dirname, '..');
const read = file => readFileSync(join(root, file), 'utf8');
const locale = name => JSON.parse(read(`_locales/${name}/messages.json`));
const manifest = JSON.parse(read('manifest.json'));
// The background script names the scripts that run in pages.
const pageScripts = [...read('background.js').matchAll(/'([\w\/.-]+\.js)'/g)].map(match => match[1]);
const uiPages = [manifest.action.default_popup, manifest.options_ui.page, 'models.html'];
const uiScripts = uiPages.flatMap(page => [...read(page).matchAll(/<script[^>]* src="([^"]+)"/g)].map(match => match[1]));
const scripts = [...new Set([manifest.background.service_worker, 'background.js', ...uiScripts, ...pageScripts])];

test('both languages have the same messages with the same substitutions', () => {
  const en = locale('en'), ko = locale('ko');
  assert.equal(manifest.default_locale, 'en');
  assert.deepEqual(Object.keys(ko), Object.keys(en));
  const substitutions = message => [...new Set(message.match(/\$\d/g))].sort();
  for (const name of Object.keys(en)) {
    assert(en[name].message && ko[name].message, name);
    assert.deepEqual(substitutions(ko[name].message), substitutions(en[name].message), name);
  }
  // The store shows at most this much of the name and the description.
  for (const messages of [en, ko]) {
    assert(messages.extName.message.length <= 75);
    assert(messages.extDescription.message.length <= 132);
  }
});

test('every message the extension names exists, and every message is used', () => {
  const named = new Set();
  for (const match of JSON.stringify(manifest).matchAll(/__MSG_(\w+)__/g)) named.add(match[1]);
  for (const page of uiPages) {
    for (const match of read(page).matchAll(/data-i18n(?:-placeholder)?="(\w+)"/g)) named.add(match[1]);
  }
  for (const file of scripts) {
    const code = read(file);
    // Each t(…) call, to its closing parenthesis. Its string literals are message names.
    for (const call of code.matchAll(/\bt\(/g)) {
      let depth = 1, end = call.index + 2;
      while (depth) { depth += {'(': 1, ')': -1}[code[end++]] ?? 0; }
      for (const literal of code.slice(call.index, end).matchAll(/(['"])(\w+)\1/g)) named.add(literal[2]);
    }
  }
  const defined = Object.keys(locale('en'));
  assert.deepEqual([...named].filter(name => !defined.includes(name)), [], 'named in the code, not in _locales');
  assert.deepEqual(defined.filter(name => !named.has(name)), [], 'in _locales, not used by the code');
});

test('no interface text is left outside the message files', () => {
  for (const file of [...scripts, ...uiPages]) {
    const code = read(file).replace(/\/\/.*/g, '');
    assert(!/[가-힣]/.test(code), file);
  }
});

test('a message without the extension API falls back to its name', () => {
  const text = chrome => {
    const context = {chrome};
    context.globalThis = context;
    runInNewContext(read('messages.js'), context);
    return context.SmootherText;
  };
  const calls = [];
  const working = text({i18n: {getMessage(name, parts) { calls.push([name, [...parts]]); return 'translated'; }}});
  assert.equal(working('preparingModel', 'RIFE', 2), 'translated');
  assert.deepEqual(calls, [['preparingModel', ['RIFE', '2']]]);
  assert.equal(text({i18n: {getMessage: () => ''}})('stateOff'), 'stateOff');
  // An updated extension leaves its old scripts in open pages without an API.
  assert.equal(text({i18n: {getMessage() { throw Error('Extension context invalidated.'); }}})('stateOff'), 'stateOff');
  assert.equal(text(undefined)('stateOff'), 'stateOff');
});
