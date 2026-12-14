'use strict';

// node tests/stats.cjs <MP4 with an audio track> <Chrome for Testing executable> <output dir> [extension dir]
//
// Checks the stats panel (stats-overlay.js) in real headless Chromium: that it shows on top of the
// video windowed, with a wrapper <div> fullscreen (b), with a custom element fullscreen whose open
// (b2) or closed (b3) shadow root holds the video, and with the <video> itself fullscreen (c); where
// the panel's host lives and whether its close button takes clicks; that its rows say what playback
// does and keep changing; that showing, toggling, moving and closing it leave interpolation alone;
// a speed at which originals pass through, a resolution above the limit, a site turned off, the
// shortcut command, the popup switch, console errors and a page with a strict style-src policy.
// Writes stats-<run>.json and PNG screenshots into the output dir and prints a summary of the checks.
//
// SMOOTHER_STATS_RUNS  runs, comma-separated (default full,ko,csp):
//   full  every check, English UI.
//   ko    the panel text in Korean (--lang=ko), windowed and with the video fullscreen.
//   csp   windowed, the page served with Content-Security-Policy: style-src 'none'.
//   quick    (a), (b), (c) and documentElement fullscreen (r) with 4 s holds, the × per case, row
//            wrapping, the command guard, interpolation off/on and the console; English.
//   koquick  (a) windowed in Korean: rows, wrapping, Delay wording.
// SMOOTHER_STATS_PASSES  how many times the 8x pass-through case runs (default 5).
//
// Headless (no window on the user's screen). The clip should be colourful (testsrc2): the
// screenshot check compares the panel's spot with and without the panel.
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const fs = require('node:fs');
const zlib = require('node:zlib');
const {createServer} = require('node:http');
const {resolve, join, basename} = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');

const [file, executablePath, outDir, comparison] = process.argv.slice(2);
if (!file || !executablePath || !outDir) throw Error('Expected an MP4 file, a Chrome for Testing executable and an output dir.');
const extension = resolve(comparison || resolve(__dirname, '..'));
fs.mkdirSync(outDir, {recursive: true});
const size = fs.statSync(file).size;
const runs = (process.env.SMOOTHER_STATS_RUNS || 'full,ko,csp').split(',').map(s => s.trim()).filter(Boolean);
const PASSES = Math.max(1, Number(process.env.SMOOTHER_STATS_PASSES || 5));
const HOLD_MS = 8000;
const statsKey = process.platform === 'darwin' ? 'Meta+Shift+S' : 'Control+Shift+S';

// --- pages --------------------------------------------------------------------------------------
// window.__video is the page's video wherever it lives (a closed shadow root included), and
// window.__events what reached it and the document.
const pageScript = `
window.__events = [];
const log = (type, extra) => window.__events.push({type, t: performance.now(), ...extra});
const name = e => e ? e.tagName + (e.id ? '#' + e.id : '') : null;
function watchVideo(v) {
  window.__video = v;
  for (const type of ['pause', 'play', 'seeking', 'seeked', 'click', 'pointerdown', 'pointerup', 'mousedown', 'pointerenter', 'pointermove', 'pointerover'])
    v.addEventListener(type, () => log('video-' + type));
}
document.addEventListener('click', e => log('doc-click-capture', {target: name(e.target)}), true);
document.addEventListener('click', e => log('doc-click-bubble', {target: name(e.target)}));
document.addEventListener('pointerdown', e => log('doc-pointerdown-bubble', {target: name(e.target)}));
document.addEventListener('keydown', e => log('doc-keydown', {key: e.key, alt: e.altKey, shift: e.shiftKey}));
document.addEventListener('securitypolicyviolation', e => log('csp', {directive: e.violatedDirective, blocked: e.blockedURI, sample: e.sample, source: e.sourceFile, line: e.lineNumber}));
const fsButton = (id, target) => document.getElementById(id)?.addEventListener('click', () => target().requestFullscreen().catch(e => log('fs-error', {m: String(e)})));
class XPlayer extends HTMLElement {
  constructor() {
    super();
    const root = this.attachShadow({mode: this.getAttribute('mode') === 'closed' ? 'closed' : 'open'});
    root.innerHTML = '<style>:host{display:block;position:relative;width:640px;margin:60px 0 0 80px;background:#000}' +
      ' video{display:block;width:100%} :host(:fullscreen){width:100vw;height:100vh;margin:0}' +
      ' :host(:fullscreen) video{height:100%}</style><video playsinline preload="auto" src="/clip.mp4"></video>';
    watchVideo(root.querySelector('video'));
  }
}
customElements.define('x-player', XPlayer);
if (document.getElementById('v')) watchVideo(document.getElementById('v'));
fsButton('fs-wrap', () => document.getElementById('wrap'));
fsButton('fs-video', () => document.getElementById('v'));
fsButton('fs-player', () => document.getElementById('player'));
fsButton('fs-root', () => document.documentElement);
document.getElementById('exit-wrap')?.addEventListener('click', () => document.exitFullscreen());
`;
const pageHtml = csp => '<!doctype html><title>Smoother stats</title>' +
  (csp ? '' : '<style>body{margin:0;background:#222;color:#ccc;font:14px sans-serif} #wrap{position:relative;width:640px;margin:60px 0 0 80px} ' +
    '#wrap video{width:640px;display:block} #exit-wrap{position:absolute;right:4px;bottom:4px} ' +
    '#wrap:fullscreen{width:100vw;height:100vh;margin:0;background:#000} #wrap:fullscreen video{width:100%;height:100%}</style>') +
  '<div id="wrap"><video id="v" width="640" playsinline preload="auto" src="/clip.mp4"></video><button id="exit-wrap">Exit</button></div>' +
  '<p><button id="fs-wrap">Fullscreen wrapper</button> <button id="fs-video">Fullscreen video</button> <button id="fs-root">Fullscreen page</button></p>' +
  '<script src="/page.js"></script>';
const playerHtml = mode => '<!doctype html><title>Smoother stats player</title><style>body{margin:0;background:#222;color:#ccc}</style>' +
  `<script src="/page.js" defer></script><x-player id="player" mode="${mode}"></x-player><p><button id="fs-player">Fullscreen player</button></p>`;

let cspMode = false, partial = null;
const server = createServer((req, res) => {
  if (req.url === '/page.js') { res.writeHead(200, {'Content-Type': 'text/javascript'}); res.end(pageScript); return; }
  if (req.url === '/player-open' || req.url === '/player-closed') {
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end(playerHtml(req.url === '/player-open' ? 'open' : 'closed'));
    return;
  }
  if (req.url !== '/clip.mp4') {
    res.writeHead(200, {'Content-Type': 'text/html', ...(cspMode ? {'Content-Security-Policy': "style-src 'none'"} : {})});
    res.end(pageHtml(cspMode));
    return;
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
  if (start > end || start >= size) { res.writeHead(416); res.end(); return; }
  res.writeHead(range ? 206 : 200, {'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
    ...(range ? {'Content-Range': `bytes ${start}-${end}/${size}`} : {})});
  const stream = fs.createReadStream(file, {start, end});
  res.on('close', () => stream.destroy());
  stream.pipe(res);
});

// --- extension copy -----------------------------------------------------------------------------
function prepare(source, parent) {
  const dir = join(parent, 'extension');
  fs.cpSync(source, dir, {recursive: true, filter: path => !['.git', 'node_modules', '__pycache__', 'tests', 'benchmarks', 'release'].includes(basename(path))});
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = manifest.optional_host_permissions;
  delete manifest.optional_host_permissions;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  // Test hooks in the copy only: keep the command listeners so the worker can call them, and
  // answer once the worker has registered the page scripts.
  const background = join(dir, 'background.js');
  fs.writeFileSync(background, `
    globalThis.__commandListeners = [];
    { const add = chrome.commands.onCommand.addListener.bind(chrome.commands.onCommand);
      chrome.commands.onCommand.addListener = fn => { globalThis.__commandListeners.push(fn); return add(fn); }; }
    globalThis.__commandEvents = [];
    chrome.commands.onCommand.addListener(c => globalThis.__commandEvents.push({c, t: Date.now()}));
  ` + fs.readFileSync(background, 'utf8') + `
    chrome.runtime.onMessage.addListener((message, sender, reply) => {
      if (message?.type !== 'smoother-stats-ready') return;
      Promise.resolve(typeof pending === 'undefined' ? null : pending).then(() => reply(true));
      return true;
    });`);
  fs.writeFileSync(join(dir, 'probe-controller.html'), '<!doctype html><title>Smoother stats controller</title>');
  return dir;
}

// --- console monitor (as tests/ratechange.cjs) --------------------------------------------------
async function watchConsole(profile) {
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await delay(100);
  const [port, path] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
  const ws = new WebSocket('ws://127.0.0.1:' + port + path);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  const entries = [], attached = new Set(), sessions = new Map(), contexts = new Map();
  let id = 0;
  const send = (method, params = {}, sessionId) => ws.send(JSON.stringify({id: ++id, method, params, ...(sessionId ? {sessionId} : {})}));
  const add = (sessionId, level, kind, text, url, contextId) => entries.push({wall: Date.now(), level, kind,
    target: sessions.get(sessionId)?.type + ' ' + (sessions.get(sessionId)?.url || '').slice(0, 80),
    world: contexts.get(sessionId + ':' + contextId) ?? null, text: String(text).slice(0, 1000), url: url ?? null});
  ws.onmessage = ({data}) => {
    const m = JSON.parse(data), p = m.params;
    if (m.method === 'Target.targetCreated' || m.method === 'Target.targetInfoChanged') {
      const info = p.targetInfo;
      if (['page', 'service_worker', 'worker'].includes(info.type) && !attached.has(info.targetId)) {
        attached.add(info.targetId);
        send('Target.attachToTarget', {targetId: info.targetId, flatten: true});
      }
    } else if (m.method === 'Target.attachedToTarget') {
      sessions.set(p.sessionId, p.targetInfo);
      for (const method of ['Runtime.enable', 'Log.enable']) send(method, {}, p.sessionId);
    } else if (m.method === 'Runtime.executionContextCreated') {
      const c = p.context;
      contexts.set(m.sessionId + ':' + c.id, (c.auxData?.type || 'default') + (c.name ? ' ' + c.name : '') + ' ' + c.origin);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails;
      add(m.sessionId, 'error', 'exception', d.exception?.description || d.text, d.url, d.executionContextId);
    } else if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(p.type)) {
      add(m.sessionId, p.type === 'warning' ? 'warning' : 'error', 'console',
        p.args.map(a => a.value ?? a.description ?? a.type).join(' '), p.stackTrace?.callFrames?.[0]?.url, p.executionContextId);
    } else if (m.method === 'Log.entryAdded' && ['error', 'warning'].includes(p.entry.level)) {
      add(m.sessionId, p.entry.level, 'log ' + p.entry.source, p.entry.text, p.entry.url);
    }
  };
  send('Target.setDiscoverTargets', {discover: true});
  return {entries, close: () => ws.close()};
}

// --- PNG (8-bit RGB/RGBA, non-interlaced, as Chromium writes them) -----------------------------
function decodePng(buffer) {
  let pos = 8, width, height, colorType, idat = [];
  while (pos < buffer.length) {
    const length = buffer.readUInt32BE(pos), type = buffer.toString('ascii', pos + 4, pos + 8);
    const data = buffer.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    pos += 12 + length;
  }
  const bpp = colorType === 6 ? 4 : 3, stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat)), out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0, b = y ? out[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
      let value = line[x];
      if (filter === 1) value += a; else if (filter === 2) value += b; else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[y * stride + x] = value & 255;
    }
  }
  return {width, height, bpp, data: out};
}
// Share of pixels that look like the panel: dark grey or light text, unsaturated.
function regionStats(png) {
  let dark = 0, grey = 0, sum = 0, n = 0;
  for (let i = 0; i < png.data.length; i += png.bpp) {
    const r = png.data[i], g = png.data[i + 1], b = png.data[i + 2];
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b, sat = Math.max(r, g, b) - Math.min(r, g, b);
    sum += l; n++;
    if (l < 60) dark++;
    if (sat < 30) grey++;
  }
  return {meanLuma: +(sum / n).toFixed(1), darkShare: +(dark / n).toFixed(3), greyShare: +(grey / n).toFixed(3)};
}

// --- helpers ------------------------------------------------------------------------------------
const round = (value, digits = 1) => Number.isFinite(value) ? +value.toFixed(digits) : null;
const checks = [];
function check(name, pass, observed) {
  checks.push({name, pass: !!pass, observed});
  console.error(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(observed).slice(0, 400)}`);
  return !!pass;
}
const note = (name, observed) => { checks.push({name, pass: null, observed}); console.error(`NOTE  ${name}  ${JSON.stringify(observed).slice(0, 400)}`); };


// In the page's main world: the panel (found through open shadow roots), the video, the output
// host, where the panel lives, and what a click at the close button would hit.
function readPanel() {
  const find = (root, selector) => {
    const direct = root.querySelector(selector);
    if (direct) return direct;
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { const f = find(el.shadowRoot, selector); if (f) return f; }
    return null;
  };
  const all = (root, selector, list = []) => {
    list.push(...root.querySelectorAll(selector));
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) all(el.shadowRoot, selector, list);
    return list;
  };
  const label = e => !e ? null : e === document.documentElement ? 'documentElement'
    : e instanceof ShadowRoot ? 'shadowRoot(' + e.host.localName + (e.host.id ? '#' + e.host.id : '') + ')'
      : e.localName + (e.id ? '#' + e.id : '');
  const host = find(document, '[data-smoother-stats]');
  const video = window.__video;
  const vr = video.getBoundingClientRect();
  const outputs = all(document, '[data-native-rife-output]').filter(e => e.tagName !== 'VIDEO' && e.tagName !== 'CANVAS');
  const out = outputs.map(e => { let open = null; try { open = e.matches(':popover-open'); } catch {}
    const r = e.getBoundingClientRect(); return {tag: e.tagName, popover: e.getAttribute('popover'), open, opacity: getComputedStyle(e).opacity,
      rect: [r.left, r.top, r.width, r.height].map(Math.round)}; });
  const fsEl = document.fullscreenElement;
  const base = {fullscreen: label(fsEl), video: [vr.left, vr.top, vr.width, vr.height].map(Math.round),
    videoPaused: video.paused, videoTime: +video.currentTime.toFixed(2), videoRate: video.playbackRate, outputs: out,
    viewport: [innerWidth, innerHeight], hostCount: all(document, '[data-smoother-stats]').length};
  if (!host) return {...base, present: false};
  const root = host.shadowRoot, r = host.getBoundingClientRect();
  const close = root.querySelector('.close'), cr = close.getBoundingClientRect();
  const closeShown = cr.width > 0 && cr.height > 0;
  // The close button's centre, or where it would be: 13 px in from the panel's top-right corner.
  const cx = closeShown ? cr.left + cr.width / 2 : r.right - 13, cy = closeShown ? cr.top + cr.height / 2 : r.top + 13;
  const hostRoot = host.getRootNode();
  const hit = (hostRoot.elementFromPoint ? hostRoot : document).elementFromPoint(cx, cy);
  const docHit = document.elementFromPoint(cx, cy);
  let open = null; try { open = host.matches(':popover-open'); } catch {}
  const panel = root.querySelector('.panel'), ps = getComputedStyle(panel);
  const parent = host.parentNode;
  const rows = [...root.querySelectorAll('.row')].filter(row => !row.hidden)
    .map(row => [row.querySelector('dt').textContent, row.querySelector('dd').textContent.replace(/\u00a0/g, ' '), row.querySelector('dd').getAttribute('data-state') || '']);
  // Rendered lines per row, and segments (split at NBSP · space) whose characters sit on more than one line.
  const wrap = {};
  for (const r of root.querySelectorAll('.row')) {
    if (r.hidden) continue;
    const dd = r.querySelector('dd'), node = dd.firstChild;
    if (!node || node.nodeType !== 3) continue;
    const textValue = node.data, range = document.createRange(), tops = [];
    for (let i = 0; i < textValue.length; i++) {
      range.setStart(node, i); range.setEnd(node, i + 1);
      const rect = range.getClientRects()[0];
      tops.push(rect && !/\s/.test(textValue[i]) ? Math.round(rect.top) : null);
    }
    const segments = [];
    let start = 0;
    for (const m of textValue.matchAll(/\u00a0· /g)) { segments.push([start, m.index]); start = m.index + m[0].length; }
    segments.push([start, textValue.length]);
    const split = segments.filter(([a, b]) => new Set(tops.slice(a, b).filter(v => v !== null)).size > 1)
      .map(([a, b]) => textValue.slice(a, b).replace(/\u00a0/g, ' '));
    // Where a new line starts: the character before it should be an ordinary space.
    const breaks = [];
    let lastTop = null;
    for (let i = 0; i < textValue.length; i++) {
      if (tops[i] === null) continue;
      if (lastTop !== null && tops[i] !== lastTop) breaks.push({at: i, before: textValue.slice(Math.max(0, i - 3), i), after: textValue.slice(i, i + 3), atSpace: textValue[i - 1] === ' '});
      lastTop = tops[i];
    }
    wrap[r.querySelector('dt').textContent] = {lines: new Set(tops.filter(v => v !== null)).size, split,
      nbspInside: /\d\u00a0/.test(textValue), separators: segments.length - 1, breaks,
      overflow: dd.scrollWidth > dd.clientWidth, scrollWidth: dd.scrollWidth, clientWidth: dd.clientWidth};
  }
  return {...base, present: true, connected: host.isConnected, open, rect: [r.left, r.top, r.width, r.height].map(Math.round),
    visibility: getComputedStyle(host).visibility, parent: label(parent),
    parentIsFullscreen: !!fsEl && (parent === fsEl || (parent instanceof ShadowRoot && parent.host === fsEl)),
    closeHiddenAttr: close.hidden, closeDisplay: getComputedStyle(close).display, closeShown, close: [Math.round(cx), Math.round(cy)],
    hitIsHost: hit === host, hit: label(hit), docHit: label(docHit),
    styled: {background: ps.backgroundColor, fontSize: ps.fontSize, color: ps.color, adopted: root.adoptedStyleSheets.length},
    panelRect: (() => { const q = panel.getBoundingClientRect(); return [q.left, q.top, q.right, q.bottom].map(Math.round); })(),
    title: root.querySelector('.title').textContent, closeLabel: close.getAttribute('aria-label'), rows, wrap};
}
const rowsText = panel => panel?.present ? [panel.title, ...panel.rows.map(([k, v, s]) => `${k}: ${v}${s ? '  [' + s + ']' : ''}`)].join('\n') : '(no panel)';
const row = (panel, index) => panel?.rows?.[index]?.[1];

async function trial(runName, ext, temp) {
  cspMode = runName === 'csp';
  const lang = runName.startsWith('ko') ? 'ko' : 'en-US';
  const profile = fs.mkdtempSync(join(temp, 'profile-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath, headless: true, viewport: null, chromiumSandbox: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-gpu', '--autoplay-policy=no-user-gesture-required', '--window-size=1280,800', '--lang=' + lang,
      '--disable-extensions-except=' + ext, '--load-extension=' + ext, '--remote-debugging-port=0']
  });
  const result = partial = {run: runName, chrome: ctx.browser()?.version() ?? null, requestedLang: lang, dumps: {}, measures: {}, shots: [], topLayer: {}};
  let consoleLog = null;
  const t0 = Date.now();
  try {
    consoleLog = await watchConsole(profile).catch(error => ({entries: [{level: 'warning', kind: 'monitor', text: 'Console monitor unavailable: ' + error.message}], close() {}}));
    const page = ctx.pages()[0], ctl = await ctx.newPage();
    let id;
    for (let attempt = 0; attempt < 20 && !id; attempt++) {
      if (attempt) await delay(250);
      await ctl.goto('chrome://extensions-internals');
      const installed = JSON.parse(await ctl.locator('pre').innerText());
      id = installed.find(e => e.path && resolve(e.path).toLowerCase() === ext.toLowerCase())?.id;
    }
    if (!id) throw Error('Test extension did not load.');
    result.extensionId = id;
    await ctl.goto('chrome-extension://' + id + '/probe-controller.html');
    result.lang = await ctl.evaluate(() => chrome.i18n.getUILanguage());
    await ctl.evaluate(() => chrome.storage.local.set({interpolationEnabled: true, targetFps: 'auto', alignFps: true,
      outputMode: 'canvasVideo', interpolationEngine: 'rife', statsOverlay: false, disabledSites: [], skipResolution: 2160}));
    await ctl.waitForFunction(async () => (await chrome.scripting.getRegisteredContentScripts()).length > 0);
    await ctl.evaluate(() => chrome.runtime.sendMessage({type: 'smoother-stats-ready'}));
    const origin = 'http://127.0.0.1:' + server.address().port;
    await page.goto(origin + '/');
    await page.bringToFront();
    const tabId = await ctl.evaluate(async () => (await chrome.tabs.query({})).find(tab => tab.url?.startsWith('http://127.0.0.1:')).id);
    const status = () => ctl.evaluate(({id}) => chrome.tabs.sendMessage(id, {type: 'rife-status'}, {frameId: 0}), {id: tabId}).catch(() => null);
    const setStats = on => ctl.evaluate(on => chrome.storage.local.set({statsOverlay: on}), on);
    const store = values => ctl.evaluate(values => chrome.storage.local.set(values), values);
    const getStored = () => ctl.evaluate(() => chrome.storage.local.get('statsOverlay')).then(s => s.statsOverlay);
    const panel = () => page.evaluate(readPanel);
    const events = () => page.evaluate(() => window.__events.splice(0));
    const exitFullscreen = () => page.evaluate(() => document.fullscreenElement && document.exitFullscreen());
    const play = () => page.evaluate(() => window.__video.play());

    // Running, covering and generating for 3 s in a row.
    async function steady(label, ms = 40000) {
      let since = null, last = null;
      for (const start = Date.now(); ;) {
        const s = last = await status();
        const ok = s?.kind === 'running' && s.visible === true && s.generated > 0;
        since = ok ? since ?? Date.now() : null;
        if (since && Date.now() - since > 3000) return {ms: Date.now() - start, status: pick(s)};
        if (Date.now() - start > ms) throw Error(label + ': interpolation did not start: ' + JSON.stringify(pick(last)));
        await delay(200);
      }
    }
    await play();
    result.startup = await steady('startup');

    // Polls rife-status every 250 ms for `ms`, running `during` meanwhile. Returns what playback did.
    async function hold(ms, during) {
      const samples = [];
      let polling = true;
      const poll = (async () => {
        while (polling) { const s = await status(); if (s) samples.push({t: Date.now(), s}); await delay(250); }
      })();
      const started = Date.now();
      let extra;
      try { extra = during ? await during() : undefined; } finally {
        const left = ms - (Date.now() - started);
        if (left > 0) await delay(left);
        polling = false;
        await poll;
      }
      return {...summarise(samples), extra};
    }
    function summarise(samples) {
      if (samples.length < 2) return {samples: samples.length};
      const first = samples[0], last = samples.at(-1), seconds = (last.t - first.t) / 1000;
      const kinds = [...new Set(samples.map(x => x.s.kind + (x.s.visible ? '+visible' : '-hidden')))];
      let generatedMonotonic = true, restarted = false;
      for (let i = 1; i < samples.length; i++) {
        if (!(samples[i].s.generated >= samples[i - 1].s.generated)) generatedMonotonic = false;
        if (samples[i].s.presented < samples[i - 1].s.presented) restarted = true;
      }
      const d = key => (last.s[key] ?? 0) - (first.s[key] ?? 0);
      const notVisible = samples.filter(x => !(x.s.kind === 'running' && x.s.visible === true));
      return {notVisibleSamples: notVisible.length, lastNotVisibleAtMs: notVisible.length ? notVisible.at(-1).t - first.t : null,
        notVisibleDetails: [...new Set(notVisible.map(x => x.s.kind + ': ' + x.s.detail))], samples: samples.length, seconds: round(seconds, 2), kinds,
        allRunningVisible: samples.every(x => x.s.kind === 'running' && x.s.visible === true),
        warming: samples.some(x => x.s.kind === 'warming'), generatedMonotonic, restarted,
        presentedFps: round(d('presented') / seconds), generatedFps: round(d('generated') / seconds),
        submittedFps: round(d('submitted') / seconds), dropped: d('dropped'), skipped: d('skipped'),
        gpuSkipped: (last.s.gpuFrames?.skipped ?? 0) - (first.s.gpuFrames?.skipped ?? 0),
        reportedOutputFps: round(last.s.outputFps), targetFps: round(last.s.targetFps, 2), inputFps: round(last.s.inputFps, 2),
        refreshHz: round(last.s.refreshHz, 1), flowLevel: last.s.flowLevel, generatedEnd: last.s.generated, presentedEnd: last.s.presented};
    }
    const steadyHold = m => m.allRunningVisible && !m.restarted && m.generatedMonotonic && !m.warming;
    async function waitPanel(want, ms = 3000) {
      for (const start = Date.now(); Date.now() - start < ms;) {
        const p = await panel();
        if (want ? p.present && p.open && p.rows.length > 3 : !p.present) return p;
        await delay(100);
      }
      return panel();
    }
    // ms until rife-status says running and covering again (as after native controls showed).
    async function untilVisible(ms = 10000) {
      const start = Date.now(), seen = [];
      while (Date.now() - start < ms) {
        const s = await status();
        if (s && !seen.includes(s.kind + ': ' + s.detail)) seen.push(s.kind + ': ' + s.detail);
        if (s?.kind === 'running' && s.visible === true) return {ms: Date.now() - start, seen};
        await delay(100);
      }
      return {ms: null, seen};
    }
    // Check 1: placement and the close button for one panel read. closeExpected: 'clickable' | 'hidden'.
    function judgePlacement(label, p, {parent, closeExpected = 'clickable'} = {}) {
      const v = p.video, r = p.rect || [];
      const inside = p.present && r[0] >= v[0] - 1 && r[1] >= v[1] - 1 && r[0] + r[2] <= v[0] + v[2] + 1 && r[1] + r[3] <= v[1] + v[3] + 1;
      const nearTopLeft = p.present && r[0] - v[0] >= 0 && r[0] - v[0] <= 16 && r[1] - v[1] >= 0 && r[1] - v[1] <= 16;
      check(`${label}: panel open, sized, visible, over the video's top-left`,
        p.present && p.open && r[2] > 0 && r[3] > 0 && inside && nearTopLeft && p.visibility === 'visible',
        {open: p.open, rect: p.rect, video: p.video, offset: p.present ? [r[0] - v[0], r[1] - v[1]] : null, visibility: p.visibility, fullscreen: p.fullscreen});
      if (parent) check(`${label}: host lives in ${parent}`, p.parent === parent, {parent: p.parent, parentIsFullscreen: p.parentIsFullscreen, fullscreen: p.fullscreen});
      if (closeExpected === 'clickable') {
        check(`${label}: × rendered and hit-tests to the host`, p.present && p.closeShown && !p.closeHiddenAttr && p.hitIsHost,
          {closeShown: p.closeShown, hiddenAttr: p.closeHiddenAttr, close: p.close, hit: p.hit, docHit: p.docHit});
      } else {
        check(`${label}: × not rendered (hidden attribute, display none)`, p.present && !p.closeShown && p.closeHiddenAttr && p.closeDisplay === 'none',
          {closeShown: p.closeShown, hiddenAttr: p.closeHiddenAttr, display: p.closeDisplay, hitThere: p.hit});
      }
    }
    const texts = await ctl.evaluate(() => Object.fromEntries(['language', 'statsDelay', 'effectActive', 'effectOriginal', 'statsScreenWindow', 'statsScreenPlayer',
      'statsScreenVideo', 'statsPictureInterpolated', 'statsPictureOriginal', 'statsPassThrough'].map(k => [k, chrome.i18n.getMessage(k)])));
    // Chrome on macOS can use the system language even when passed --lang.
    // Check the actual bundle's wording, including when it falls back to English.
    const delayPattern = texts.language === 'ko' ? /^소리보다 \d[\d,]* ms 늦음 · 출력 대기 \d[\d,]* ms$/
      : /^\d[\d,]* ms behind audio · \d[\d,]* ms held for pacing$/;
    // Check 2: rows say interpolated, the right screen, plausible rates, and the new Resolution/Delay wording.
    function judgeRows(label, p, screenWord) {
      recordLagLead(label, p);
      check(`${label}: rows say interpolated (Status, Screen, Picture)`,
        row(p, 0) === texts.effectActive && row(p, 1) === screenWord && row(p, 2) === texts.statsPictureInterpolated && p.rows[2][2] === 'on',
        {status: row(p, 0), screen: row(p, 1), picture: row(p, 2)});
      const rate = row(p, 3) || '', m = /([\d.,]+) → ([\d.,]+) fps/.exec(rate);
      const inFps = m ? Number(m[1].replace(/,/g, '')) : NaN, outFps = m ? Number(m[2].replace(/,/g, '')) : NaN;
      const target = Number((/(?:target|목표)\D*([\d.,]+)/i.exec(rate) || [])[1]?.replace(/,/g, ''));
      check(`${label}: frame-rate row plausible (input ~30, output within 15 % of target)`,
        Math.abs(inFps - 30) < 1 && target > 30 && Math.abs(outFps - target) / target < 0.15, {rate, inFps, outFps, target});
      const all = p.rows.map(r => r[1]).join(' | ');
      const delayRow = p.rows.find(r => r[0] === texts.statsDelay)?.[1] ?? '';
      check(`${label}: no SDR or late counter, delay shows audio lag and pacing in ${texts.language}`,
        !/\bSDR\b/.test(all) && !/\blate\b|늦음 \d/.test(all) && delayPattern.test(delayRow),
        {delay: delayRow, resolution: p.rows.find(r => /×/.test(r[1]) && /\d+ × \d+/.test(r[1]))?.[1]});
    }
    const lagLead = [];
    function recordLagLead(label, p) {
      const delayRow = p.rows?.at(-1)?.[1] || '';
      const nums = [...delayRow.matchAll(/(\d[\d,]*) ms/g)].map(m => Number(m[1].replace(/,/g, '')));
      if (nums.length === 2) lagLead.push({label, lag: nums[0], lead: nums[1]});
    }
    async function live(label) {
      const a = await panel(); await delay(2000); const b = await panel();
      const changed = a.rows.filter((r, i) => b.rows[i] && b.rows[i][1] !== r[1]).map(r => r[0]);
      check(`${label}: panel values change between two reads 2 s apart`, changed.length >= 2, {changed});
      recordLagLead(label, a); recordLagLead(label, b);
      return b;
    }
    async function shot(name, clip) {
      const path = join(outDir, `${runName}-${name}.png`);
      const buffer = await page.screenshot({path, ...(clip ? {clip} : {})});
      if (!clip) result.shots.push(path);
      return buffer;
    }
    // The panel's spot with the panel and without it.
    async function coverEvidence(label) {
      const p = await panel();
      const [x, y, w, h] = p.rect;
      const clip = {x: x + 2, y: y + 2, width: Math.max(4, w - 4), height: Math.max(4, h - 4)};
      const on = regionStats(decodePng(await shot(label + '-panel-region-on', clip)));
      await setStats(false); await waitPanel(false);
      const off = regionStats(decodePng(await shot(label + '-panel-region-off', clip)));
      await setStats(true); await waitPanel(true);
      check(`${label}: screenshot shows the panel above the picture (dark share at the panel's spot, on vs off)`,
        on.darkShare > 0.6 && off.darkShare < 0.3, {on, off, clip});
    }
    async function topLayer() {
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send('DOM.enable');
        await cdp.send('DOM.getDocument', {depth: 0});
        const {nodeIds} = await cdp.send('DOM.getTopLayerElements');
        const order = [];
        for (const nodeId of nodeIds) {
          const {node} = await cdp.send('DOM.describeNode', {nodeId});
          const attrs = {}; for (let i = 0; i < (node.attributes || []).length; i += 2) attrs[node.attributes[i]] = node.attributes[i + 1];
          order.push(node.nodeName.toLowerCase() + ('data-smoother-stats' in attrs ? '[data-smoother-stats]' : '') +
            ('data-native-rife-output' in attrs ? '[data-native-rife-output]' : '') + (attrs.id ? '#' + attrs.id : ''));
        }
        return order;
      } catch (error) { return ['error: ' + error.message]; } finally { await cdp.detach().catch(() => {}); }
    }
    function judgeTop(label, order) {
      const stats = order.findIndex(x => x.includes('data-smoother-stats')), out = order.findIndex(x => x.includes('data-native-rife-output'));
      check(`${label}: CDP top layer: stats host is last (topmost), above the output popover`, stats >= 0 && stats === order.length - 1 && (out < 0 || stats > out), order);
    }
    // A real mouse click at the close button's centre; what reached the page and what it did.
    async function clickClose(label, {expectClose}) {
      await events();
      const before = await panel();
      const h = await hold(3000, async () => { await page.mouse.click(before.close[0], before.close[1]); await delay(800); });
      const after = await panel(), stored = await getStored(), ev = await events();
      // pointerover/enter/move on the video follow from the panel going away under a still mouse.
      const reached = ev.filter(e => /^video-|doc-click-bubble|doc-pointerdown-bubble/.test(e.type) && !/video-(play|seeked|pointerover|pointerenter|pointermove)$/.test(e.type));
      if (expectClose) {
        check(`${label}: real click on × closes the panel and stores statsOverlay=false`, !after.present && stored === false, {present: after.present, stored, at: before.close, hit: before.hit});
        check(`${label}: the click does not reach the video or bubble to the page; no pause`, reached.length === 0 && !after.videoPaused && after.videoTime > before.videoTime,
          {events: ev.map(e => e.type + (e.target ? ' ' + e.target : '')), pausedAfter: after.videoPaused, time: [before.videoTime, after.videoTime]});
        check(`${label}: interpolation undisturbed by the click`, steadyHold(h), pickHold(h));
      }
      return {before, after, stored, events: ev.map(e => e.type + (e.target ? ' ' + e.target : '')), hold: pickHold(h)};
    }

    // ============================ quick / koquick ======================================================
    function judgeWrap(label, p) {
      const w = p.wrap || {};
      const rows = Object.entries(w).filter(([, v]) => v.separators > 0);
      check(`${label}: no segment split across lines (rows with separators)`, rows.length > 0 && rows.every(([, v]) => v.split.length === 0),
        Object.fromEntries(rows.map(([k, v]) => [k, {lines: v.lines, split: v.split, nbspInside: v.nbspInside}])));
    }
    async function quickHold(label, during) {
      const h = await hold(4000, during);
      check(`${label}: running+covering through a 4 s hold`, steadyHold(h), pickHold(h));
      return h;
    }
    if (runName === 'koquick') {
      await setStats(true); await waitPanel(true); await delay(3000);
      await quickHold('[ko] (a) windowed', async () => {
        const p = await panel();
        judgePlacement('[ko] (a) windowed', p, {parent: 'documentElement'});
        judgeRows('[ko] (a) windowed', p, texts.statsScreenWindow);
        judgeWrap('[ko] (a) windowed', p);
        const delayRow = p.rows.at(-1)?.[1] || '';
        check('[ko] Delay row: "소리보다 N ms 늦음 · 출력 대기 N ms", no "그중"', /^소리보다 \d+ ms 늦음 · 출력 대기 \d+ ms$/.test(delayRow), {delay: delayRow});
        result.dumps['a-windowed'] = rowsText(p);
        result.dumps['a-wrap'] = p.wrap;
        await shot('a-windowed');
      });
      // A long reason sentence: the resolution limit.
      await store({skipResolution: 480});
      await delay(3000);
      {
        const p = await panel();
        const st = Object.values(p.wrap)[0];
        const [l, t, w, h] = p.rect;
        check('[ko] long Status reason: wraps only at spaces, no overflow of dd or panel',
          st && st.lines > 1 && st.breaks.every(b => b.atSpace) && !Object.values(p.wrap).some(v => v.overflow) && p.panelRect[2] <= l + w + 1,
          {status: row(p, 0), lines: st?.lines, breaks: st?.breaks, overflowRows: Object.entries(p.wrap).filter(([, v]) => v.overflow).map(([k, v]) => [k, v.scrollWidth, v.clientWidth]),
            panelRight: p.panelRect[2], hostRight: l + w});
        result.dumps['original-resolution-limit'] = rowsText(p);
        await shot('original-resolution-limit');
      }
      await store({skipResolution: 2160});
      return finish();
    }
    if (runName === 'quick') {
      // (a)
      await setStats(true); await waitPanel(true); await delay(3000);
      await quickHold('(a) windowed', async () => {
        const p = await panel();
        judgePlacement('(a) windowed', p, {parent: 'documentElement'});
        judgeRows('(a) windowed', p, texts.statsScreenWindow);
        judgeWrap('(a) windowed', p);
        result.dumps['a-windowed'] = rowsText(p);
        result.dumps['a-wrap'] = p.wrap;
      });
      await clickClose('(a) windowed', {expectClose: true});
      // (b)
      await setStats(true); await waitPanel(true);
      await page.click('#fs-wrap'); await delay(1500);
      await quickHold('(b) wrapper fullscreen', async () => {
        const p = await panel();
        judgePlacement('(b) wrapper fullscreen', p, {parent: 'div#wrap'});
        judgeRows('(b) wrapper fullscreen', p, texts.statsScreenPlayer);
        result.dumps['b-wrapper-fullscreen'] = rowsText(p);
        await shot('b-wrapper-fullscreen');
      });
      await clickClose('(b) wrapper fullscreen', {expectClose: true});
      await exitFullscreen(); await delay(1500);
      // (c)
      await setStats(true); await waitPanel(true);
      await page.click('#fs-video');
      await untilVisible(); await delay(3500); await untilVisible();
      await quickHold('(c) video fullscreen', async () => {
        // The player's controls can disappear just before untilVisible returns.
        // The overlay samples that change on its next 500 ms update.
        let p = await panel();
        if (row(p, 0) === texts.effectOriginal) { await delay(600); p = await panel(); }
        judgePlacement('(c) video fullscreen', p, {parent: 'documentElement', closeExpected: 'hidden'});
        judgeRows('(c) video fullscreen', p, texts.statsScreenVideo);
        judgeTop('(c) video fullscreen', await topLayer());
        result.dumps['c-video-fullscreen'] = rowsText(p);
      });
      await exitFullscreen(); await delay(1500);
      // (r) the root element fullscreen
      await page.click('#fs-root'); await delay(1500);
      await quickHold('(r) documentElement fullscreen', async () => {
        const p = await panel();
        check('(r) fullscreen element is documentElement', p.fullscreen === 'documentElement', {fullscreen: p.fullscreen});
        judgePlacement('(r) documentElement fullscreen', p, {parent: 'documentElement'});
        judgeRows('(r) documentElement fullscreen', p, texts.statsScreenPlayer);
        result.dumps['r-root-fullscreen'] = rowsText(p);
        await shot('r-root-fullscreen');
      });
      await clickClose('(r) documentElement fullscreen', {expectClose: true});
      await exitFullscreen(); await delay(1000);
      // Command guard.
      const worker = ctx.serviceWorkers().find(w => w.url().includes(id)) || await ctx.waitForEvent('serviceworker');
      const fire = () => worker.evaluate(() => Promise.all(globalThis.__commandListeners.map(fn => fn('toggle-stats'))));
      await setStats(false); await waitPanel(false); await delay(400);
      await fire(); const on = await waitPanel(true); const s1 = await getStored();
      await delay(400);
      await fire(); const off = await waitPanel(false); const s2 = await getStored();
      check('command: on then off, calls > 250 ms apart', on.present && s1 === true && !off.present && s2 === false, {s1, s2, on: on.present, off: off.present});
      await delay(400);
      await worker.evaluate(async () => {
        const first = globalThis.__commandListeners.map(fn => fn('toggle-stats'));
        await new Promise(done => setTimeout(done, 2));
        const second = globalThis.__commandListeners.map(fn => fn('toggle-stats'));
        await Promise.all([...first, ...second]);
      });
      await delay(300);
      const s3 = await getStored(), p3 = await waitPanel(true);
      check('command: two calls 2 ms apart flip the setting exactly once', s3 === true && p3.present, {stored: s3, present: p3.present});
      await delay(400);
      await worker.evaluate(() => globalThis.__commandEvents.splice(0));
      await page.bringToFront();
      const before = await getStored();
      await page.keyboard.press(statsKey);
      await delay(1000);
      const after = await getStored(), cmdEvents = await worker.evaluate(() => globalThis.__commandEvents.splice(0));
      note(`CDP key ${statsKey}: onCommand events and resulting state`, {events: cmdEvents.length, before, after});
      // Invoke Chrome's registered callback directly. Synthesized page keys don't reliably
      // reach browser commands, even when a keyboard shortcut is assigned.
      const bindings = await worker.evaluate(() => chrome.commands.getAll());
      const power = bindings.find(c => c.name === 'toggle-interpolation');
      const stats = bindings.find(c => c.name === 'toggle-stats');
      check('Chrome assigned both commands distinct shortcuts', !!power?.shortcut && !!stats?.shortcut &&
        power.shortcut !== stats.shortcut, bindings);
      const togglePower = () => worker.evaluate(() =>
        Promise.all(globalThis.__commandListeners.map(fn => fn('toggle-interpolation'))));
      await togglePower();
      await ctl.waitForFunction(async () => !(await chrome.scripting.getRegisteredContentScripts()).length);
      await delay(500);
      const stopped = await status();
      check('interpolation command stops playback processing without changing the stats switch',
        stopped?.kind === 'off' && await getStored() === after, pick(stopped));
      await togglePower();
      const resumed = await steady('interpolation command');
      check('interpolation command resumes processing on the same video', await getStored() === after, resumed);
      return finish();
    }

    // ============================ ko / csp: short runs =================================================
    if (runName === 'ko' || runName === 'csp') {
      await setStats(true);
      await waitPanel(true);
      await delay(4000);
      const p = await panel();
      judgePlacement(`[${runName}] (a) windowed`, p, {parent: 'documentElement'});
      judgeRows(`[${runName}] (a) windowed`, p, texts.statsScreenWindow);
      result.dumps['a-windowed'] = rowsText(await live(`[${runName}] (a) windowed`));
      await shot('a-windowed');
      if (runName === 'csp') {
        const s = (await panel()).styled;
        check('[csp] panel styled under style-src \'none\' (dark background, 11px)', /rgba\(16, 16, 16/.test(s.background) && s.fontSize === '11px', s);
        const csp = (await events()).filter(e => e.type === 'csp');
        check('[csp] no securitypolicyviolation events in the page', csp.length === 0, csp);
      }
      if (runName === 'ko') {
        await page.click('#fs-wrap');
        await delay(3000);
        const pb = await panel();
        judgePlacement('[ko] (b) wrapper fullscreen', pb, {parent: 'div#wrap'});
        judgeRows('[ko] (b) wrapper fullscreen', pb, texts.statsScreenPlayer);
        result.dumps['b-wrapper-fullscreen'] = rowsText(pb);
        await exitFullscreen(); await delay(1500);
        await page.click('#fs-video');
        result.measures.koVisibleAfterFullscreen = await untilVisible();
        await delay(1000);
        const pc = await panel();
        judgePlacement('[ko] (c) video fullscreen', pc, {parent: 'documentElement', closeExpected: 'hidden'});
        judgeRows('[ko] (c) video fullscreen', pc, texts.statsScreenVideo);
        result.dumps['c-video-fullscreen'] = rowsText(pc);
        await shot('c-video-fullscreen');
        await exitFullscreen(); await delay(1000);
      }
      return finish();
    }

    // ============================ (a) windowed, A/B ===================================================
    const offA1 = await hold(HOLD_MS);
    await setStats(true);
    const onA1 = await hold(HOLD_MS, async () => {
      await waitPanel(true); await delay(1000);
      const p = await panel();
      judgePlacement('(a) windowed', p, {parent: 'documentElement'});
      judgeRows('(a) windowed', p, texts.statsScreenWindow);
      result.dumps['a-windowed'] = rowsText(await live('(a) windowed'));
      await shot('a-windowed');
    });
    await setStats(false);
    const offA2 = await hold(HOLD_MS);
    await setStats(true);
    const onA2 = await hold(HOLD_MS);
    result.measures.a = {offA1, onA1, offA2, onA2};
    for (const [k, m] of Object.entries(result.measures.a)) check(`(a) hold ${k}: running+visible whole hold, no restart`, steadyHold(m), pickHold(m));

    // ============================ toggling =============================================================
    const toggles = await hold(7000, async () => {
      for (let i = 0; i < 10; i++) { await setStats(i % 2 === 0 ? false : true); await delay(600); }
    });
    check('toggling 10x in 6 s: running+visible, generated keeps counting, no warming, no restart',
      steadyHold(toggles) && toggles.generatedFps > 10, pickHold(toggles));

    // ============================ (b) wrapper <div> fullscreen =======================================
    await setStats(true); await waitPanel(true);
    await page.click('#fs-wrap');
    const b1 = await hold(HOLD_MS + 1000, async () => {
      await delay(1500);
      const p = await panel();
      judgePlacement('(b) wrapper fullscreen, panel on before', p, {parent: 'div#wrap'});
      check('(b) panel on before: host parent is the fullscreen element', p.parentIsFullscreen, {parent: p.parent, fullscreen: p.fullscreen});
      judgeRows('(b) wrapper fullscreen, panel on before', p, texts.statsScreenPlayer);
      result.dumps['b-wrapper-fullscreen'] = rowsText(await live('(b) wrapper fullscreen'));
      result.topLayer.b = await topLayer();
      judgeTop('(b) panel on before', result.topLayer.b);
      await shot('b-wrapper-fullscreen');
      await coverEvidence('b');
    });
    check('(b) panel on before: interpolation undisturbed over the hold', steadyHold(b1), pickHold(b1));
    // Leave fullscreen with the panel open.
    await page.click('#exit-wrap');
    await delay(1500);
    {
      const p = await panel();
      judgePlacement('(b) after leaving fullscreen with the panel open', p, {parent: 'documentElement'});
      judgeRows('(b) after leaving fullscreen with the panel open', p, texts.statsScreenWindow);
    }
    // Panel turned on only in fullscreen; then closed with a real click on ×.
    await setStats(false); await waitPanel(false);
    await page.click('#fs-wrap');
    await delay(2000);
    await setStats(true);
    const b2 = await hold(HOLD_MS, async () => {
      await waitPanel(true); await delay(1000);
      const p = await panel();
      judgePlacement('(b) wrapper fullscreen, panel on after entering', p, {parent: 'div#wrap'});
      judgeRows('(b) wrapper fullscreen, panel on after entering', p, texts.statsScreenPlayer);
    });
    check('(b) panel on after: interpolation undisturbed over the hold', steadyHold(b2), pickHold(b2));
    result.measures.closeB = await clickClose('(b) wrapper fullscreen', {expectClose: true});
    await exitFullscreen(); await delay(1500);
    // After leaving, × works windowed (Playwright's own click, which checks what receives it).
    await setStats(true); await waitPanel(true);
    {
      await events();
      const before = await panel();
      await page.locator('[data-smoother-stats] .close').click({timeout: 5000});
      await delay(600);
      const after = await panel(), ev = await events();
      check('(a) windowed after fullscreen: Playwright click on × closes, stores false, nothing reaches the video',
        !after.present && (await getStored()) === false && !ev.some(e => /^video-(pointerdown|click|pause)|doc-click-bubble/.test(e.type)) && !after.videoPaused,
        {present: after.present, events: ev.map(e => e.type + (e.target ? ' ' + e.target : '')), parentBefore: before.parent});
    }

    // Moving the host into and out of the player: enter/leave cycles with the panel on vs off.
    async function fsCycles() {
      return hold(13000, async () => {
        for (let i = 0; i < 2; i++) {
          await page.click('#fs-wrap'); await delay(3000);
          await page.click('#exit-wrap'); await delay(3000);
        }
      });
    }
    const cycles = {};
    for (const [key, on] of [['off1', false], ['on1', true], ['off2', false], ['on2', true]]) {
      await setStats(on); await waitPanel(on);
      await delay(1000);
      cycles[key] = await fsCycles();
      const parents = await panel();
      check(`(b) enter/leave x2 with the panel ${on ? 'on' : 'off'} (${key}): running+visible, no restart, no drops/skips`,
        steadyHold(cycles[key]) && cycles[key].dropped === 0 && cycles[key].skipped === 0 && cycles[key].gpuSkipped === 0,
        {...pickHold(cycles[key]), panelParentAtEnd: parents.parent ?? null});
    }
    result.measures.fsCycles = cycles;

    // ============================ (c) the <video> itself fullscreen ==================================
    await setStats(true); await waitPanel(true);
    const clickC1 = Date.now();
    await page.click('#fs-video');
    const c1 = await hold(HOLD_MS + 1000, async () => {
      const vis = await untilVisible();
      result.measures.cVisibleAfterEnter_panelOn = {...vis, sinceClickMs: Date.now() - clickC1};
      await delay(500);
      const p = await panel();
      judgePlacement('(c) video fullscreen, panel on before', p, {parent: 'documentElement', closeExpected: 'hidden'});
      judgeRows('(c) video fullscreen, panel on before', p, texts.statsScreenVideo);
      result.dumps['c-video-fullscreen'] = rowsText(await live('(c) video fullscreen'));
      result.topLayer.c = await topLayer();
      judgeTop('(c) panel on before', result.topLayer.c);
      await shot('c-video-fullscreen');
      await coverEvidence('c');
      result.dumps['c-outputs'] = (await panel()).outputs;
    });
    check('(c) panel on before: stays running (no restart/warming); uncovered spans listed', !c1.restarted && c1.generatedMonotonic && !c1.warming && c1.kinds.every(k => k.startsWith('running')), pickHold(c1));
    const cOff1 = await (async () => { await setStats(false); return hold(HOLD_MS); })();
    const cOn1 = await (async () => { await setStats(true); return hold(HOLD_MS); })();
    const cOff2 = await (async () => { await setStats(false); return hold(HOLD_MS); })();
    const cOn2 = await (async () => { await setStats(true); return hold(HOLD_MS); })();
    result.measures.c = {c1, cOff1, cOn1, cOff2, cOn2};
    for (const [k, m] of Object.entries({cOff1, cOn1, cOff2, cOn2})) check(`(c) hold ${k}: running+visible whole hold, no restart`, steadyHold(m), pickHold(m));
    {
      await waitPanel(true); await delay(800);
      const p = await panel();
      judgePlacement('(c) after off/on toggles in fullscreen', p, {parent: 'documentElement', closeExpected: 'hidden'});
      result.topLayer.cAfterToggles = await topLayer();
      judgeTop('(c) after off/on toggles', result.topLayer.cAfterToggles);
    }
    // A click where × used to be: with the panel on and off it must do the same (a click on the video).
    {
      const spot = (await panel()).close;
      const clickAt = async () => {
        await untilVisible(); await delay(3500); // Past the controls window of the last click.
        await events();
        const before = await panel();
        await page.mouse.click(spot[0], spot[1]);
        await delay(800);
        const after = await panel(), ev = await events();
        await play();
        return {types: ev.map(e => e.type + (e.target ? ' ' + e.target : '')), pausedAfter: after.videoPaused, panelStill: after.present,
          pausedBefore: before.videoPaused};
      };
      const withPanel = await clickAt();
      await setStats(false); await waitPanel(false);
      const without = await clickAt();
      const norm = list => list.filter(t => !/pointerenter|pointerover|pointermove/.test(t)).join(',');
      check('(c) click at the former × spot: same events and effect with the panel on as with it off',
        norm(withPanel.types) === norm(without.types) && withPanel.pausedAfter === without.pausedAfter && withPanel.panelStill,
        {spot, withPanel, without});
      result.measures.cClickAtSpot = {spot, withPanel, without};
      await setStats(true); await waitPanel(true);
    }
    // The command closes and reopens the panel while still fullscreen.
    {
      const worker = ctx.serviceWorkers().find(w => w.url().includes(id)) || await ctx.waitForEvent('serviceworker');
      await worker.evaluate(() => Promise.all(globalThis.__commandListeners.map(fn => fn('toggle-stats'))));
      const off = await waitPanel(false), storedOff = await getStored();
      await delay(300); // Allow the 250 ms duplicate-command guard to expire.
      await worker.evaluate(() => Promise.all(globalThis.__commandListeners.map(fn => fn('toggle-stats'))));
      const on = await waitPanel(true), storedOn = await getStored();
      await delay(800);
      const order = await topLayer();
      check('(c) command closes the panel in video fullscreen', !off.present && storedOff === false && off.fullscreen === 'video#v', {present: off.present, stored: storedOff, fullscreen: off.fullscreen});
      check('(c) command reopens it in video fullscreen, topmost, × hidden', on.present && on.open && storedOn === true && on.fullscreen === 'video#v' &&
        order.at(-1)?.includes('data-smoother-stats') && !on.closeShown, {present: on.present, open: on.open, stored: storedOn, order, closeShown: on.closeShown});
    }
    await exitFullscreen(); await delay(3500);
    {
      const p = await panel();
      judgePlacement('(c) after leaving fullscreen with the panel open', p, {parent: 'documentElement'});
      judgeRows('(c) after leaving fullscreen with the panel open', p, texts.statsScreenWindow);
    }
    // Panel turned on only in video fullscreen.
    await setStats(false); await waitPanel(false);
    await page.click('#fs-video');
    result.measures.cVisibleAfterEnter_panelOff = await untilVisible();
    await setStats(true);
    const c2 = await hold(HOLD_MS, async () => {
      await waitPanel(true);
      await untilVisible(); await delay(500);
      const p = await panel();
      judgePlacement('(c) video fullscreen, panel on after entering', p, {parent: 'documentElement', closeExpected: 'hidden'});
      judgeRows('(c) video fullscreen, panel on after entering', p, texts.statsScreenVideo);
      result.topLayer.c2 = await topLayer();
      judgeTop('(c) panel on after entering', result.topLayer.c2);
    });
    check('(c) panel on after: stays running (no restart/warming); uncovered spans listed', !c2.restarted && c2.generatedMonotonic && !c2.warming && c2.kinds.every(k => k.startsWith('running')), pickHold(c2));
    note('(c) entering video fullscreen by a click: time until the output covers again (native controls window)',
      {panelOn: result.measures.cVisibleAfterEnter_panelOn, panelOff: result.measures.cVisibleAfterEnter_panelOff});
    await exitFullscreen(); await delay(1500);

    // ============================ pass-through at 8x, PASSES times ===================================
    const combos = {};
    const bad = [];
    // Each pass starts near the clip's start: 8x eats 48 s of media per pass.
    const rewind = async label => {
      await page.evaluate(() => { window.__video.playbackRate = 1; window.__video.currentTime = 5; return window.__video.play(); });
      return steady(label, 40000);
    };
    for (let pass = 1; pass <= PASSES; pass++) {
      await rewind('before 8x pass ' + pass);
      await setStats(true); await waitPanel(true);
      await page.evaluate(() => { window.__video.playbackRate = 8; });
      for (const start = Date.now(); Date.now() - start < 6000;) {
        const [s, p] = [await status(), await panel()];
        if (s && p.present) {
          const key = `kind=${s.kind} passThrough=${s.passThrough ?? null} visible=${s.visible ?? null} | Picture: ${row(p, 2)}`;
          combos[key] = (combos[key] || 0) + 1;
          if (row(p, 2) === texts.statsPictureInterpolated && (s.kind !== 'running' || s.passThrough)) bad.push({pass, key, status: row(p, 0)});
        }
        await delay(400);
      }
      if (pass === 1) { result.dumps['original-rate8'] = rowsText(await panel()); await shot('original-rate8'); }
      const ended = await page.evaluate(() => window.__video.ended);
      await page.evaluate(() => { window.__video.playbackRate = 1; });
      try { await steady('after 8x', 30000); } catch (error) { note(`pass ${pass}: did not come back to interpolation`, {ended, error: String(error.message)}); }
    }
    result.measures.passThroughCombos = combos;
    check(`8x pass-through, ${PASSES} passes: Picture never says Interpolated while kind is not running or passThrough is set`, bad.length === 0, {combos, bad: bad.slice(0, 5)});
    const passKey = Object.keys(combos).find(k => /passThrough=(speed|overload)/.test(k));
    check('8x: the pass-through state was seen at least once, with Picture Original + pass-through wording',
      !!passKey && Object.keys(combos).filter(k => /passThrough=(speed|overload)/.test(k)).every(k => k.includes(texts.statsPictureOriginal) && k.includes(texts.statsPassThrough)),
      Object.keys(combos));

    // ============================ resolution above the limit =========================================
    await rewind('before the resolution limit');
    await store({skipResolution: 480});
    await delay(3000);
    {
      const p = await panel(), s = pick(await status());
      result.dumps['original-resolution-limit'] = rowsText(p);
      check('original above the resolution limit: Status/Picture original with a reason, panel visible',
        p.present && p.open && (row(p, 0) || '').startsWith(texts.effectOriginal + ' · ') && (row(p, 2) || '').startsWith(texts.statsPictureOriginal),
        {status: row(p, 0), picture: row(p, 2), rifeStatus: s});
    }
    await store({skipResolution: 2160});
    await steady('after the resolution limit', 30000);

    // ============================ a site turned off ==================================================
    await setStats(true); await waitPanel(true);
    await rewind('before turning the site off');
    await store({disabledSites: ['127.0.0.1']});
    await delay(3000);
    {
      const p = await panel(), s = pick(await status());
      check('site turned off with statsOverlay on: no [data-smoother-stats] element anywhere', !p.present && p.hostCount === 0,
        {present: p.present, hostCount: p.hostCount, status: s && {kind: s.kind, detail: s.detail}});
      // Toggling the setting while off does not bring it back either.
      await setStats(false); await delay(500); await setStats(true); await delay(1500);
      const p2 = await panel();
      check('site turned off: toggling statsOverlay off/on still shows nothing', !p2.present && p2.hostCount === 0, {hostCount: p2.hostCount});
    }
    await store({disabledSites: []});
    {
      const back = await waitPanel(true, 10000);
      const st = await steady('after turning the site back on', 40000).catch(error => ({error: error.message}));
      check('site turned back on: the panel comes back and interpolation resumes', back.present && back.open && !st.error, {present: back.present, steady: st});
    }

    // ============================ popup =============================================================
    await setStats(false); await waitPanel(false);
    await ctl.evaluate(id => chrome.windows.create({url: 'chrome-extension://' + id + '/popup.html', type: 'normal', width: 420, height: 700}), id);
    let popup;
    for (let i = 0; i < 100 && !popup; i++) { popup = ctx.pages().find(p => p.url().includes('/popup.html')); if (!popup) await delay(100); }
    if (!popup) throw Error('popup.html window did not appear');
    await popup.waitForLoadState();
    await popup.waitForFunction(() => !document.getElementById('stats-overlay').disabled && !document.getElementById('stats-shortcut').hidden);
    const shortcut = await popup.evaluate(async () => (await chrome.commands.getAll()).find(c => c.name === 'toggle-stats')?.shortcut);
    const sw = () => popup.evaluate(() => ({checked: document.getElementById('stats-overlay').checked,
      hint: document.getElementById('stats-shortcut').textContent, hintHidden: document.getElementById('stats-shortcut').hidden}));
    const popupInitial = await sw();
    check('popup: switch reflects storage (off)', popupInitial.checked === false, popupInitial);
    check('popup: hint shows the assigned shortcut', !!shortcut && !popupInitial.hintHidden && popupInitial.hint === shortcut, {...popupInitial, shortcut});
    await popup.evaluate(() => { document.getElementById('diagnostics-panel').open = true; });
    await popup.click('#stats-overlay');
    await delay(300);
    {
      const stored = await getStored(), p = await waitPanel(true);
      check('popup: clicking the switch stores true and shows the panel in the video tab', stored === true && p.present && p.open, {stored, present: p.present});
    }
    await popup.screenshot({path: join(outDir, `${runName}-popup.png`), fullPage: true});
    result.shots.push(join(outDir, `${runName}-popup.png`));
    await page.locator('[data-smoother-stats] .close').click();
    await delay(500);
    const popupAfterClose = await sw();
    check('popup: × in the video tab unchecks the switch', popupAfterClose.checked === false && (await getStored()) === false, popupAfterClose);
    await popup.click('#stats-overlay'); await delay(300);
    const onAgain = await waitPanel(true);
    await popup.click('#stats-overlay'); await delay(300);
    const offAgain = await waitPanel(false);
    check('popup: switch on then off shows then hides the panel', onAgain.present && !offAgain.present, {on: onAgain.present, off: offAgain.present});
    await popup.close();

    // ============================ shortcut ==========================================================
    {
      const worker = ctx.serviceWorkers().find(w => w.url().includes(id)) || await ctx.waitForEvent('serviceworker');
      const commands = await worker.evaluate(() => chrome.commands.getAll());
      const cmd = commands.find(c => c.name === 'toggle-stats');
      check('commands.getAll lists toggle-stats with a shortcut', !!cmd && !!cmd.shortcut, cmd);
      await page.bringToFront();
      await events();
      const before = await getStored();
      await page.keyboard.press(statsKey);
      await delay(1000);
      const after = await getStored(), cmdEvents = await worker.evaluate(() => globalThis.__commandEvents.splice(0));
      note(`CDP key ${statsKey} (windowed) delivered as an extension command?`, {delivered: cmdEvents.length > 0 || after !== before, commandEvents: cmdEvents,
        pageKeys: (await events()).filter(e => e.type === 'doc-keydown').map(e => e.key)});
      if (after !== before) await setStats(before);
      await worker.evaluate(() => Promise.all(globalThis.__commandListeners.map(fn => fn('toggle-stats'))));
      const on = await waitPanel(true);
      await delay(300);
      await worker.evaluate(() => Promise.all(globalThis.__commandListeners.map(fn => fn('toggle-stats'))));
      const off = await waitPanel(false);
      await worker.evaluate(() => Promise.all(globalThis.__commandListeners.map(fn => fn('other-command'))));
      check('plumbing (windowed): toggle-stats on, toggle-stats off, other names ignored', on.present && !off.present && (await getStored()) === false, {on: on.present, off: off.present});
    }

    // ============================ (b2) custom element, OPEN shadow root, fullscreen =================
    async function customPlayer(mode, label) {
      await setStats(false);
      await page.goto(origin + '/player-' + mode);
      await page.waitForFunction(() => !!window.__video);
      await play();
      const st = await steady(label + ' startup', 40000).catch(error => ({error: error.message}));
      check(`${label}: interpolation starts on the video inside the ${mode} shadow root`, !st.error, st);
      if (st.error) return;
      await setStats(true);
      await waitPanel(true);
      await delay(1500);
      judgePlacement(`${label} windowed`, await panel(), {parent: 'documentElement'});
      await page.click('#fs-player');
      const h = await hold(HOLD_MS, async () => {
        await delay(2000);
        const p = await panel();
        result.measures[label] = {parent: p.parent, parentIsFullscreen: p.parentIsFullscreen, fullscreen: p.fullscreen, closeShown: p.closeShown,
          hiddenAttr: p.closeHiddenAttr, hit: p.hit, docHit: p.docHit, rect: p.rect, visibility: p.visibility, open: p.open};
        if (mode === 'open') {
          judgePlacement(`${label} fullscreen`, p, {parent: 'shadowRoot(x-player#player)'});
        } else {
          judgePlacement(`${label} fullscreen`, p, {parent: 'documentElement', closeExpected: 'hidden'});
        }
        judgeRows(`${label} fullscreen`, p, texts.statsScreenPlayer);
        result.dumps[label] = rowsText(p);
        result.topLayer[label] = await topLayer();
        await shot(label + '-fullscreen');
        await coverEvidence(label);
      });
      check(`${label}: interpolation runs and covers over the fullscreen hold`, steadyHold(h), pickHold(h));
      if (mode === 'open') await clickClose(label + ' fullscreen', {expectClose: true});
      await exitFullscreen(); await delay(1500);
      if (mode === 'open') {
        await setStats(true);
        const p = await waitPanel(true);
        await delay(800);
        judgePlacement(`${label} after leaving fullscreen`, await panel(), {parent: 'documentElement'});
      }
    }
    await customPlayer('open', '(b2) open shadow root');
    await customPlayer('closed', '(b3) closed shadow root');

    result.finalStatus = pick(await status());
    return finish();

    function finish() {
      const entries = consoleLog.entries.filter(e => !/extensions-internals/.test(e.target));
      result.console = entries.map(({wall, ...e}) => ({t: round((wall - t0) / 1000, 1), ...e}));
      const errors = entries.filter(e => e.level === 'error');
      if (lagLead.length) note(`[${runName}] Delay row: reads where "held for pacing" (lead) exceeds "behind audio" (lag)`,
        {over: lagLead.filter(x => x.lead > x.lag), reads: lagLead.length});
      check(`[${runName}] console: no errors in page, isolated world or service worker`, errors.length === 0,
        {errors: errors.length, warnings: entries.length - errors.length, first: entries.slice(0, 5).map(e => e.level + ' ' + e.target + ': ' + e.text.slice(0, 200))});
      return result;
    }
  } finally { consoleLog?.close(); await ctx.close(); }
}

function pick(s) {
  if (!s) return s;
  const {kind, detail, visible, inputFps, outputFps, targetFps, generated, presented, dropped, skipped, playbackRate, passThrough, outputMode, refreshHz} = s;
  return {kind, detail, visible, inputFps: round(inputFps, 2), outputFps: round(outputFps), targetFps: round(targetFps, 2), generated, presented, dropped, skipped, playbackRate, passThrough, outputMode, refreshHz: round(refreshHz, 1)};
}
function pickHold(m) {
  const {seconds, kinds, notVisibleSamples, lastNotVisibleAtMs, notVisibleDetails, allRunningVisible, warming, generatedMonotonic, restarted, presentedFps, generatedFps, dropped, skipped, gpuSkipped, reportedOutputFps, targetFps, refreshHz} = m;
  return {seconds, kinds, notVisibleSamples, lastNotVisibleAtMs, notVisibleDetails, allRunningVisible, warming, generatedMonotonic, restarted, presentedFps, generatedFps, dropped, skipped, gpuSkipped, reportedOutputFps, targetFps, refreshHz};
}

async function main() {
  const temp = fs.realpathSync(fs.mkdtempSync(join(resolve(outDir), 'tmp-')));
  try {
    const ext = prepare(extension, temp);
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const results = [];
    for (const name of runs) {
      console.error(`\n=== run ${name} ===`);
      const before = checks.length;
      partial = null;
      try { results.push(await trial(name, ext, temp)); }
      catch (error) { check(`[${name}] run completed`, false, {error: String(error.stack || error).slice(0, 1500)}); results.push({...partial, run: name, error: String(error.stack || error)}); }
      fs.writeFileSync(join(outDir, `stats-${name}.json`), JSON.stringify({...results.at(-1), checks: checks.slice(before)}, null, 2));
    }
    const failed = checks.filter(c => c.pass === false);
    console.error(`\n${checks.filter(c => c.pass).length} passed, ${failed.length} failed, ${checks.filter(c => c.pass === null).length} notes.`);
    for (const r of results) for (const [k, v] of Object.entries(r.dumps || {})) console.error(`\n--- ${r.run} ${k} ---\n${typeof v === 'string' ? v : JSON.stringify(v)}`);
    if (failed.length) process.exitCode = 1;
  } finally {
    if (server.listening) server.close();
    fs.rmSync(temp, {recursive: true, force: true});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
