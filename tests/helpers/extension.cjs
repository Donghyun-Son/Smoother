'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const {basename, join, resolve} = require('node:path');

const root = resolve(__dirname, '../..');
const skip = new Set(['tests', 'benchmarks', 'tools', 'docs', 'node_modules', '__pycache__', 'release', 'local-models']);

// Benchmarks can compare the checkout with an older unpacked extension.
function backgroundPath(dir) {
  const current = join(dir, 'background/main.js');
  return fs.existsSync(current) ? current : join(dir, 'background.js');
}

function copyExtension(dir, {source = root, grantAccess = true} = {}) {
  source = resolve(source);
  fs.cpSync(source, dir, {recursive: true, filter: path =>
    path === source || (!basename(path).startsWith('.') && !skip.has(basename(path)))});
  const path = join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(path, 'utf8'));
  // Headless Chrome cannot answer the permission prompt. Grant access only in the test copy.
  if (grantAccess && manifest.optional_host_permissions) {
    manifest.host_permissions = manifest.optional_host_permissions;
    delete manifest.optional_host_permissions;
    fs.writeFileSync(path, JSON.stringify(manifest));
  }
  return manifest;
}

function preparePlaybackProbe(source, dir, probe) {
  const manifest = copyExtension(dir, {source});
  const playback = file => file === 'content/playback.js' || file === 'playback.js';
  const scripts = manifest.content_scripts?.find(entry => entry.js?.some(playback))?.js;
  if (scripts) {
    // Before dynamic registration, the list lived directly in the manifest.
    scripts.splice(scripts.findIndex(playback), 0, probe);
    fs.writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  } else {
    const background = backgroundPath(dir);
    const code = fs.readFileSync(background, 'utf8');
    const entry = /'(?:content\/)?playback\.js'/;
    assert(entry.test(code), 'Expected the background script to name playback.js.');
    // Wait for the sweep of restored tabs before navigating, so the probe loads once.
    fs.writeFileSync(background, code.replace(entry, `'${probe}', $&`) + `
      chrome.runtime.onMessage.addListener((message, sender, reply) => {
        if (message?.type !== 'smoother-probe-ready') return;
        Promise.resolve(typeof pending === 'undefined' ? null : pending).then(() => reply(true));
        return true;
      });`);
  }
  fs.writeFileSync(join(dir, 'probe-controller.html'), '<!doctype html><title>Smoother probe</title>');
  return {dir, staticScripts: !!scripts};
}

async function waitForPlaybackScripts(controller, extension) {
  if (extension.staticScripts) return;
  await controller.waitForFunction(async () => (await chrome.scripting.getRegisteredContentScripts()).length > 0);
  await controller.evaluate(() => chrome.runtime.sendMessage({type: 'smoother-probe-ready'}));
}

// Load the production scripts followed by the VFG probe on the loopback page only.
function prepareVfgProbe(dir, probe) {
  const manifest = copyExtension(dir, {grantAccess: false});
  const background = fs.readFileSync(backgroundPath(dir), 'utf8');
  const list = /const scripts = \[([^\]]+)\]/.exec(background)?.[1];
  const js = [...(list || '').matchAll(/'([^']+\.js)'/g)].map(m => m[1]);
  assert(js.includes('engine/vfg.js') && js.includes('content/playback.js'), 'Missing VFG content scripts');
  manifest.content_scripts = [{matches: ['http://127.0.0.1/*'], js: [...js, probe], run_at: 'document_idle'}];
  fs.writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
}

module.exports = {backgroundPath, copyExtension, preparePlaybackProbe, waitForPlaybackScripts, prepareVfgProbe};
