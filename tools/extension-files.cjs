'use strict';

// Packaging and localization tests use the same entry points. Keep the ZIP allowlist
// separate so a new reference cannot silently ship an unrelated file.
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const manifest = require('../manifest.json');
const read = file => readFileSync(join(__dirname, '..', file), 'utf8');

const uiPages = [manifest.action.default_popup, manifest.options_ui.page, 'models.html'];
function pageAssets(page) {
  const tags = read(page).matchAll(/<(?:script|link|img)\b[^>]*?\s(?:src|href)="([^"]+)"/g);
  return [...tags].map(match => match[1]);
}
const uiAssets = uiPages.flatMap(pageAssets);

// Include imports of the worker and the scripts it registers dynamically.
const worker = manifest.background.service_worker;
const workerScripts = [...read(worker).matchAll(/['"]\/?([\w/.-]+\.js)['"]/g)].map(match => match[1]);
const scripts = [...new Set([worker, ...workerScripts, ...uiAssets.filter(file => file.endsWith('.js'))])];

const required = new Set([
  'manifest.json', ...scripts, ...uiPages, ...uiAssets, ...Object.values(manifest.icons),
  `_locales/${manifest.default_locale}/messages.json`,
  ...manifest.web_accessible_resources.flatMap(entry => entry.resources)
]);

module.exports = {uiPages, pageAssets, scripts, required};

if (require.main === module) {
  const packaged = new Set(process.argv.slice(2));
  const missing = [...required].filter(file => !packaged.has(file));
  if (missing.length) {
    console.error('Not in the package: ' + missing.join(', '));
    process.exitCode = 1;
  }
}
