'use strict';

// node tests/ratechange.cjs <MP4 with an audio track> <Chrome for Testing executable> [extension dir]
//
// Press-and-hold 2x, as YouTube and Instagram offer it: the page sets video.playbackRate
// 1 -> 2 -> 1 from its own script, several times. Measures how much each change disturbs the
// picture with Smoother on: whether the session was torn down and rebuilt, how long the
// original showed instead of the overlay, how long until interpolated frames came back, the
// longest gap between picture updates, and how far the picture trailed the media clock.
//
// Needs playwright-core (RIFE_PLAYWRIGHT) and a Chrome for Testing build that loads unpacked
// extensions. The clip needs an audio track, which drives the media clock as on real sites, and
// enough length for the schedule: the script says how long if it is too short.
//
// The extension dir defaults to this checkout; pass a copy (e.g. a `git archive` of a commit)
// to measure another version. Its own files are never changed: the script measures a temporary
// copy with tests/ratechange-probe.js added before playback.js.
//
// SMOOTHER_BENCH_HEADED=1     visible full-screen window on the primary display (as benchmark.cjs).
// SMOOTHER_BENCH_MODES        output modes, comma-separated (default canvasVideo).
// SMOOTHER_BENCH_TARGET       target FPS (default auto, which is what decides whether 2x has room
//                             for interpolated frames on this display).
// SMOOTHER_RIFE_AUTO_OPTIMIZE=0  use the manual RIFE switches instead of the default automatic mode.
// SMOOTHER_RIFE_PER_FRAME_MOTION, SMOOTHER_RIFE_OVERLAY_PROTECTION, SMOOTHER_RIFE_SCENE_DETECTION
//                             setting any to 0 selects manual mode and disables that feature.
// SMOOTHER_RATECHANGE_REPEAT  runs per mode, each in a fresh browser (default 1).
// SMOOTHER_RATECHANGE_OUT     write the JSON there instead of stdout.
// SMOOTHER_RATECHANGE_RAW=1   include the probe's raw logs in the JSON.
// SMOOTHER_RATECHANGE_SCHEDULE  'holds' (default) or 'longhold' (36 s at 2x, then 8 s at 1x).
// SMOOTHER_RATECHANGE_CONSOLE_CHECK=1  after the measurement, make the page log a console.error and
//                             throw an uncaught exception, to show the console monitor catches both.
//
// Console errors and exceptions of every target (the page, with the extension's isolated world,
// and the service worker) are collected over the DevTools protocol and reported in `console`.
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const fs = require('node:fs');
const {createReadStream, statSync} = fs;
const {createServer} = require('node:http');
const {resolve, join, dirname, basename} = require('node:path');
const {tmpdir} = require('node:os');
const {setTimeout: delay} = require('node:timers/promises');
const {outputCounts, interpolating} = require('./ratechange-frames.cjs');

// ---------------------------------------------------------------------------------------------
// The schedule. Each step sets playbackRate (when it differs from the current rate) and holds
// it for `ms`. A step with the same rate as the one before just extends the hold.
const SETTLE_MS = 3000; // At 1x after the overlay first shows interpolated frames.
// SMOOTHER_RATECHANGE_SCHEDULE picks one by name (default 'holds'). A change takes the group of
// the step that makes it; the summary keeps the 'burst' toggles apart from the holds.
const SCHEDULES = {
  holds: [
    {rate: 2, ms: 400, label: 'hold 400'}, {rate: 1, ms: 3000},
    {rate: 2, ms: 1000, label: 'hold 1000'}, {rate: 1, ms: 3000},
    {rate: 2, ms: 3000, label: 'hold 3000'}, {rate: 1, ms: 3000},
    {rate: 2, ms: 8000, label: 'hold 8000'}, {rate: 1, ms: 3000},
    {rate: 2, ms: 600, label: 'burst 1', group: 'burst'}, {rate: 1, ms: 600, group: 'burst'},
    {rate: 2, ms: 600, label: 'burst 2', group: 'burst'}, {rate: 1, ms: 600, group: 'burst'},
    {rate: 2, ms: 600, label: 'burst 3', group: 'burst'}, {rate: 1, ms: 600, group: 'burst'},
    {rate: 2, ms: 600, label: 'burst 4', group: 'burst'}, {rate: 1, ms: 4000, label: 'final 1x', group: 'burst'}
  ],
  // Longer than playback.js's 30 s grace for a speed-up that passes the originals through.
  longhold: [{rate: 2, ms: 36000, label: 'hold 36000'}, {rate: 1, ms: 8000, label: 'release'}]
};
const scheduleName = process.env.SMOOTHER_RATECHANGE_SCHEDULE || 'holds';
const SCHEDULE = SCHEDULES[scheduleName];
if (!SCHEDULE) throw Error('SMOOTHER_RATECHANGE_SCHEDULE must be one of ' + Object.keys(SCHEDULES).join(', ') + '.');
const AFTER_MS = 1000;        // Window after a change for the hitch, cut at the next change.
const REBUILD_MS = 1500;      // Window after a change in which a teardown or new engine counts as its doing.
const LAG_BEFORE_MS = 500;    // Lag before a change: the median over this window.
const LAG_AFTER = [800, 1200]; // Lag after a change: the median over this window, cut at the next change.
const START_TIMEOUT_MS = 30000;
// ---------------------------------------------------------------------------------------------

const [file, executablePath, comparison] = process.argv.slice(2);
if (!file || !executablePath) throw Error('Expected an MP4 file and a Chrome for Testing executable.');
const extension = resolve(comparison || resolve(__dirname, '..'));
const size = statSync(file).size;
const headed = process.env.SMOOTHER_BENCH_HEADED === '1';
const target = process.env.SMOOTHER_BENCH_TARGET ? Number(process.env.SMOOTHER_BENCH_TARGET) : 'auto';
if (target !== 'auto' && !(target >= 1 && target <= 240)) throw Error('SMOOTHER_BENCH_TARGET must be between 1 and 240.');
const modes = (process.env.SMOOTHER_BENCH_MODES || 'canvasVideo').split(',').map(mode => mode.trim()).filter(Boolean);
const rifeSettings = {
  rifePerFrameMotion: process.env.SMOOTHER_RIFE_PER_FRAME_MOTION !== '0',
  rifeOverlayProtection: process.env.SMOOTHER_RIFE_OVERLAY_PROTECTION !== '0',
  rifeSceneDetection: process.env.SMOOTHER_RIFE_SCENE_DETECTION !== '0'
};
rifeSettings.rifeAutoOptimize = process.env.SMOOTHER_RIFE_AUTO_OPTIMIZE !== '0' && Object.values(rifeSettings).every(Boolean);
const repeat = Math.max(1, Number(process.env.SMOOTHER_RATECHANGE_REPEAT || 1));
const raw = process.env.SMOOTHER_RATECHANGE_RAW === '1';
const neededSeconds = (SETTLE_MS + SCHEDULE.reduce((sum, step) => sum + step.ms * step.rate, 0)) / 1000 + 12;

const server = createServer((req, res) => {
  if (req.url !== '/clip.mp4') {
    res.writeHead(200, {'Content-Type': 'text/html'});
    // Not muted: the audio track drives the media clock, as on a real site.
    res.end(headed
      ? '<!doctype html><title>Smoother rate change</title><style>html,body{margin:0;background:#000;overflow:hidden}' +
        'video{width:100vw;height:100vh;display:block}</style><video playsinline preload="auto" src="/clip.mp4"></video>'
      : '<!doctype html><title>Smoother rate change</title><video width="640" playsinline preload="auto" src="/clip.mp4"></video>');
    return;
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
  if (start > end || start >= size) { res.writeHead(416); res.end(); return; }
  res.writeHead(range ? 206 : 200, {
    'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
    ...(range ? {'Content-Range': `bytes ${start}-${end}/${size}`} : {})
  });
  const stream = createReadStream(file, {start, end});
  res.on('close', () => stream.destroy());
  stream.pipe(res);
});

// A copy of the extension with the probe loaded just before playback.js (as benchmark.cjs does).
function prepare(source, parent, name) {
  const dir = join(parent, name);
  fs.cpSync(resolve(source), dir, {recursive: true, filter: path => {
    const skip = ['.git', 'node_modules', '__pycache__', 'tests', 'benchmarks', 'release', 'local-models'];
    return !skip.includes(basename(path));
  }});
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const scripts = manifest.content_scripts?.find(entry => entry.js?.includes('playback.js'))?.js;
  if (scripts) {
    scripts.splice(scripts.indexOf('playback.js'), 0, 'ratechange-probe.js');
  } else {
    // The background script adds the scripts to pages once the user grants access to sites.
    // No test can answer Chrome's question, so this copy has the access from the start.
    manifest.host_permissions = manifest.optional_host_permissions;
    delete manifest.optional_host_permissions;
    const background = join(dir, 'background.js'), code = fs.readFileSync(background, 'utf8');
    if (!code.includes("'playback.js'")) throw Error('Expected the background script to name playback.js.');
    // Finish the worker's sweep of restored tabs before navigating, so the probe loads once.
    fs.writeFileSync(background, code.replace("'playback.js'", "'ratechange-probe.js', 'playback.js'") + `
      chrome.runtime.onMessage.addListener((message, sender, reply) => {
        if (message?.type !== 'smoother-ratechange-ready') return;
        Promise.resolve(typeof pending === 'undefined' ? null : pending).then(() => reply(true));
        return true;
      });`);
  }
  // Use the same counter deltas for the browser's startup check and the report.
  const probe = fs.readFileSync(join(__dirname, 'ratechange-probe.js'), 'utf8');
  fs.writeFileSync(join(dir, 'ratechange-probe.js'), `((outputCounts) => {\n${probe}\n})(${outputCounts});\n`);
  fs.writeFileSync(join(dir, 'probe-controller.html'), '<!doctype html><title>Smoother rate change</title>');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return {dir, staticScripts: !!scripts};
}

const median = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const round = (value, digits = 1) => Number.isFinite(value) ? +value.toFixed(digits) : null;

// Errors and warnings of every page, worker and service worker, also those Playwright does not
// relay: exceptions in the extension's isolated world and Chrome's own "Unchecked
// runtime.lastError" lines. A second DevTools client next to Playwright's pipe.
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
    world: contexts.get(sessionId + ':' + contextId) ?? null, text: String(text).slice(0, 2000), url: url ?? null});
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
  return {entries, sessions, close: () => ws.close()};
}

async function trial(mode, ext, index, temp) {
  const profile = fs.mkdtempSync(join(temp, 'profile-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath, headless: !headed, viewport: headed ? null : {width: 1024, height: 768}, chromiumSandbox: true,
    ignoreDefaultArgs: ['--disable-extensions', ...(headed ? ['--force-color-profile=srgb'] : [])],
    args: ['--enable-gpu', '--autoplay-policy=no-user-gesture-required',
      ...(headed ? ['--window-position=0,0', '--start-fullscreen'] : []),
      '--disable-extensions-except=' + ext.dir, '--load-extension=' + ext.dir, '--remote-debugging-port=0']
  });
  let consoleLog = null;
  try {
    consoleLog = await watchConsole(profile).catch(error => ({entries: [{level: 'warning', kind: 'monitor',
      target: 'ratechange.cjs', text: 'Console monitor unavailable: ' + error.message}], close() {}}));
    const page = ctx.pages()[0], ctl = await ctx.newPage();
    let id;
    for (let attempt = 0; attempt < 20 && !id; attempt++) {
      if (attempt) await delay(250);
      await ctl.goto('chrome://extensions-internals');
      const installed = JSON.parse(await ctl.locator('pre').innerText());
      id = installed.find(e => e.path && resolve(e.path).toLowerCase() === ext.dir.toLowerCase())?.id;
    }
    if (!id) throw Error('Test extension did not load.');
    await ctl.goto('chrome-extension://' + id + '/probe-controller.html');
    await ctl.evaluate(([outputMode, targetFps, settings]) => chrome.storage.local.set({
      interpolationEnabled: true, targetFps, alignFps: true, outputMode, interpolationEngine: 'rife', ...settings
    }), [mode, target, rifeSettings]);
    await ctl.waitForFunction(async () => !chrome.scripting || (await chrome.scripting.getRegisteredContentScripts()).length > 0);
    if (!ext.staticScripts) await ctl.evaluate(() => chrome.runtime.sendMessage({type: 'smoother-ratechange-ready'}));
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.bringToFront();
    const tabId = await ctl.evaluate(async () => (await chrome.tabs.query({active: true, currentWindow: true}))[0].id);
    const message = type => ctl.evaluate(({id, type}) => chrome.tabs.sendMessage(id, {type}, {frameId: 0}), {id: tabId, type});
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    const pageNow = () => Date.now() - timeOrigin;
    const video = page.locator('video').first();
    await video.evaluate(async v => { await v.play(); });
    const clip = await video.evaluate(v => ({duration: v.duration, width: v.videoWidth, height: v.videoHeight, muted: v.muted}));
    if (!(clip.duration >= neededSeconds)) throw Error(`The schedule needs a clip of at least ${neededSeconds.toFixed(0)} s.`);

    // Start: the overlay shows interpolated frames, then settles: SETTLE_MS of showing them
    // without a break and without a new session (at HEAD the first cadence and refresh
    // readings can restart it once or twice).
    const started = Date.now();
    let summary, startupMs = null, steadySince = null;
    for (;;) {
      summary = await message('smoother-ratechange-summary').catch(() => null);
      const showing = summary?.overlayVisible && interpolating(summary.lastSecond, 11);
      if (showing) startupMs ??= Date.now() - started;
      steadySince = showing ? steadySince ?? Date.now() : null;
      if (showing && Date.now() - steadySince >= SETTLE_MS && (summary.sinceLastBuildMs ?? Infinity) >= SETTLE_MS) break;
      if (Date.now() - started > START_TIMEOUT_MS) {
        throw Error('Smoother did not settle on interpolated frames: ' + JSON.stringify({summary, status: await message('rife-status')}));
      }
      await delay(100);
    }

    // The schedule runs in the page, so that each change lands where the page's own timer puts it.
    const statuses = [];
    let running = true;
    const poll = (async () => {
      while (running) {
        const status = await message('rife-status').catch(() => null);
        if (status) statuses.push({t: pageNow(), status});
        await delay(250);
      }
    })();
    const changes = await page.evaluate(async schedule => {
      const v = document.querySelector('video:not([data-native-rife-output])'), log = [];
      for (const step of schedule) {
        if (v.playbackRate !== step.rate) {
          const from = v.playbackRate, t = performance.now();
          v.playbackRate = step.rate;
          log.push({t, from, to: step.rate, label: step.label || null, group: step.group || 'hold', mediaTime: v.currentTime});
        }
        await new Promise(done => setTimeout(done, step.ms));
      }
      return log;
    }, SCHEDULE);
    const end = pageNow();
    running = false;
    await poll;
    const finalStatus = await message('rife-status');
    const probe = await message('smoother-ratechange-log');
    // Outside the measured window: a known error and exception the monitor has to report.
    if (process.env.SMOOTHER_RATECHANGE_CONSOLE_CHECK === '1') {
      await page.evaluate(() => {
        console.error('ratechange-console-check: deliberate console.error');
        setTimeout(() => { throw Error('ratechange-console-check: deliberate uncaught exception'); });
      });
      await delay(1000);
    }
    // Leave chrome://extensions-internals noise out; keep the time in the page's clock.
    const consoleEntries = consoleLog.entries.map(({wall, ...entry}) => ({t: round(wall - timeOrigin), ...entry}));
    const env = {chrome: ctx.browser().version(), headless: !headed, mode, targetPreference: target, startupMs, timeOrigin,
      console: consoleEntries,
      consoleTargets: [...(consoleLog.sessions?.values() ?? [])].map(info => info.type + ' ' + info.url.slice(0, 80))};
    return analyse({env, clip, changes, statuses, finalStatus, probe, end, index});
  } finally { consoleLog?.close(); await ctx.close(); }
}

// Everything below works on the probe's logs, in the page's performance.now() milliseconds.
function analyse({env, clip, changes, statuses, finalStatus, probe, end, index}) {
  const events = probe.events;
  const refreshes = events.filter(e => e.type === 'refresh').map(e => e.hz);
  const refreshHz = median(refreshes);
  const firstRunning = statuses.find(s => s.status.inputFps)?.status || finalStatus;
  const fps = firstRunning.inputFps ?? null;
  // Smoother's rule (playback.js rateFor, target auto): interpolate while the display shows more
  // than 1.08 frames per original at this speed; otherwise play the original.
  const interpolates = rate => target !== 'auto' || !refreshHz || !fps ? null : refreshHz / rate > fps * 1.08;
  const expectedPeriod = rate => {
    if (!fps || !refreshHz) return null;
    const mediaTarget = target === 'auto' ? Math.min(240, fps * 2) : target;
    const wall = interpolates(rate) === false ? fps * rate : mediaTarget * rate;
    return 1000 / Math.min(refreshHz, wall);
  };

  // Overlay intervals from the DOM: [from, to, visible].
  const overlayEvents = events.filter(e => e.type === 'overlay');
  const visibleAt = t => {
    let visible = false;
    for (const e of overlayEvents) { if (e.t > t) break; visible = e.visible; }
    return visible;
  };
  // Picture updates: frames of whichever element is on screen, and each switch between them.
  // Where callbacks were skipped (presentedFrames jumped by k) the k frames share the span.
  const updates = [];
  const addFrames = (rows, keep) => {
    let previous = null;
    for (const row of rows) {
      const [now, , , presented] = row;
      if (keep(row) && visibleAt(now) === keep.overlay) {
        const k = previous && Number.isFinite(presented) && Number.isFinite(previous[3]) ? presented - previous[3] : 1;
        if (k > 1 && previous && visibleAt(previous[0]) === keep.overlay) {
          for (let i = 1; i < k; i++) updates.push(previous[0] + (now - previous[0]) * i / k);
        }
        updates.push(now);
      }
      previous = row;
    }
  };
  const sourceKeep = () => true; sourceKeep.overlay = false;
  addFrames(probe.sourceFrames, sourceKeep);
  const byOutput = new Map();
  for (const row of probe.outputFrames) {
    if (!byOutput.has(row[6])) byOutput.set(row[6], []);
    byOutput.get(row[6]).push(row);
  }
  for (const rows of byOutput.values()) { const keep = () => true; keep.overlay = true; addFrames(rows, keep); }
  for (const e of overlayEvents) updates.push(e.t);
  updates.sort((a, b) => a - b);

  const visibleGenerated = probe.outputFrames.filter(row => row[4] && visibleAt(row[0])).map(row => row[0]);
  const pictureLag = (from, to) => {
    const lags = [];
    for (const row of probe.sourceFrames) if (row[0] >= from && row[0] < to && !visibleAt(row[0])) lags.push(row[5]);
    for (const row of probe.outputFrames) if (row[0] >= from && row[0] < to && visibleAt(row[0])) lags.push(row[5]);
    return round(median(lags));
  };
  const between = (type, from, to) => events.filter(e => e.type === type && e.t >= from && e.t < to);
  const samples = probe.outputSamples || [];
  const statusAt = time => statuses.filter(s => s.t <= time).at(-1)?.status ?? null;

  const perChange = changes.map((change, i) => {
    const t = change.t, next = changes[i + 1]?.t ?? end;
    const windowEnd = Math.min(t + AFTER_MS, next);
    // Hitch: the longest gap between picture updates, counting from the last one before the change.
    const before = updates.filter(u => u < t).at(-1);
    const inside = updates.filter(u => u >= t && u < windowEnd);
    const points = [...(before !== undefined ? [before] : []), ...inside, windowEnd];
    let hitch = 0, hitchAt = null;
    for (let k = 1; k < points.length; k++) {
      if (points[k] - points[k - 1] > hitch) { hitch = points[k] - points[k - 1]; hitchAt = points[k - 1]; }
    }
    // Overlay: hidden time until the next change, and when it covered the original again.
    let hiddenMs = 0, firstHidden = null, reshown = null;
    let state = visibleAt(t), cursor = t;
    const transitions = overlayEvents.filter(e => e.t >= t && e.t < next);
    if (!state) firstHidden = t;
    for (const e of [...transitions, {t: next, visible: state}]) {
      if (!state) hiddenMs += e.t - cursor;
      if (e.t < next) {
        if (!e.visible && firstHidden === null) firstHidden = e.t;
        if (e.visible && firstHidden !== null && reshown === null) reshown = e.t;
      }
      state = e.visible; cursor = e.t;
    }
    const firstGenerated = visibleGenerated.find(g => g >= t && g < next);
    const lastGeneratedBefore = visibleGenerated.filter(g => g < t).at(-1);
    let lagAfterFrom = t + LAG_AFTER[0], lagAfterTo = Math.min(t + LAG_AFTER[1], next);
    if (lagAfterFrom >= lagAfterTo) { lagAfterFrom = Math.max(t, next - 300); lagAfterTo = next; }
    const period = expectedPeriod(change.to);
    const lagBefore = pictureLag(t - LAG_BEFORE_MS, t), lagAfter = pictureLag(lagAfterFrom, lagAfterTo);
    const until = Math.min(next, t + REBUILD_MS);
    const torn = {
      viewsClosed: between('view-close', t, until).length, viewsCreated: between('view-create', t, until).length,
      outputsClosed: between('output-close', t, until).length, outputsCreated: between('output-create', t, until).length,
      enginesCreated: between('engine-create', t, until).length, enginesClosed: between('engine-close', t, until).length,
      devicesRequested: between('device-request', t, until).length,
      sessionListens: between('session-listen', t, until).length,
      states: between('state', t, until).map(e => e.kind + (e.visible ? '+visible' : '')),
      // The whole hold, also after REBUILD_MS.
      holdViewsCreated: between('view-create', t, next).length, holdEnginesCreated: between('engine-create', t, next).length
    };
    // A session that passes the originals through keeps its view and output and reports
    // 'original': only a closed view or output, a new session or a 'waiting' state count.
    const rebuilt = torn.viewsClosed > 0 || torn.outputsClosed > 0 || torn.sessionListens > 0 ||
      torn.states.some(kind => kind.startsWith('waiting'));
    const firstOf = (type, from, to) => events.find(e => e.type === type && e.t >= from && e.t < to);
    const since = e => e ? round(e.t - t) : null;
    // The output's own counters: the wait it keeps (lead) and the frames it dropped.
    const sampleAt = time => { let found = null; for (const row of samples) { if (row[0] > time) break; found = row; } return found; };
    const lead = time => time < next ? round(sampleAt(time)?.[2], 1) : null;
    const dropWindowEnd = Math.min(next, t + REBUILD_MS);
    let droppedAfter = 0;
    for (const id of new Set(samples.filter(row => row[0] >= t && row[0] < dropWindowEnd).map(row => row[1]))) {
      const own = samples.filter(row => row[1] === id);
      const start = own.filter(row => row[0] < t).at(-1) ?? own.find(row => row[0] >= t);
      const stop = own.filter(row => row[0] < dropWindowEnd).at(-1);
      if (start && stop) droppedAfter += (stop[3] ?? 0) - (start[3] ?? 0);
    }
    // Presented output frames in the same window: steps of the media timestamp shown. A step of
    // more than 1.5 nominal frames skipped a frame; a step of zero or less repeated one.
    const nominalUs = statusAt(t + 600)?.targetFps ? 1e6 / statusAt(t + 600).targetFps : null;
    const shown = probe.outputFrames.filter(row => row[0] >= t && row[0] < dropWindowEnd && visibleAt(row[0]));
    let skipped = 0, repeated = 0, skippedFrames = 0;
    for (let k = 1; k < shown.length; k++) {
      if (shown[k][6] !== shown[k - 1][6] || shown[k][3] - shown[k - 1][3] !== 1) continue;
      const step = shown[k][2] - shown[k - 1][2];
      if (step <= 0) repeated++;
      else if (nominalUs && step > 1.5 * nominalUs) { skipped++; skippedFrames += Math.round(step / nominalUs) - 1; }
    }
    const pass = statuses.find(s => s.t >= t && s.t < next && s.status.passThrough);
    const passBefore = statusAt(t - 1)?.passThrough;
    const cleared = passBefore ? statuses.find(s => s.t >= t && s.t < next && !s.status.passThrough) : undefined;
    const original = events.find(e => e.type === 'state' && e.t >= t && e.t < next && e.kind === 'original');
    return {
      group: change.group,
      index: i, label: change.label, from: change.from, to: change.to, atMs: round(t), mediaTime: round(change.mediaTime, 3),
      holdMs: round(next - t), interpolatesAtNewRate: interpolates(change.to),
      sessionRebuilt: rebuilt, engineRebuilt: torn.enginesCreated > 0 || torn.devicesRequested > 0, ...torn,
      overlayVisibleAtChange: visibleAt(t),
      overlayHiddenMs: round(hiddenMs), overlayHiddenFromMs: firstHidden === null ? null : round(firstHidden - t),
      overlayReshownAfterMs: reshown === null ? null : round(reshown - t),
      firstGeneratedAfterMs: firstGenerated === undefined ? null : round(firstGenerated - t),
      generatedGapMs: firstGenerated === undefined || lastGeneratedBefore === undefined ? null : round(firstGenerated - lastGeneratedBefore),
      hitchMs: round(hitch), hitchAtMs: hitchAt === null ? null : round(hitchAt - t), hitchWindowMs: round(windowEnd - t),
      expectedPeriodMs: round(period, 2), hitchPeriods: period ? round(hitch / period, 2) : null,
      // Lag in media milliseconds (source clock minus the media time of the frame on screen), and
      // the same in wall-clock milliseconds at the rate then playing.
      lagBeforeMs: lagBefore, lagAfterMs: lagAfter,
      lagBeforeWallMs: round(lagBefore / change.from), lagAfterWallMs: round(lagAfter / change.to),
      lagAfterWindowMs: [round(lagAfterFrom - t), round(lagAfterTo - t)],
      leadAt0Ms: lead(t + 1), leadAfter50Ms: lead(t + 50), leadAfter100Ms: lead(t + 100),
      minQueue300Ms: (() => { const q = samples.filter(row => row[0] >= t && row[0] < Math.min(next, t + 300)).map(row => row[5]).filter(Number.isFinite); return q.length ? Math.min(...q) : null; })(),
      // Two originals written in a row where interpolated frames come between them.
      originalsInARow1500Ms: (() => {
        const w = probe.writes.filter(row => row[0] >= t && row[0] < dropWindowEnd);
        let n = 0; for (let k = 1; k < w.length; k++) if (w[k][2] === w[k - 1][2] && !w[k][1] && !w[k - 1][1]) n++;
        return n;
      })(),
      leadBeforeMs: lead(t - 1), leadAfter200Ms: lead(t + 200), leadAfter2000Ms: lead(t + 2000), leadAtEndOfHoldMs: lead(next - 1),
      outputDroppedIn1500Ms: droppedAfter, outputRateCalls: between('output-rate', t, until).length,
      shownSkips1500Ms: skipped, shownSkippedFrames1500Ms: skippedFrames, shownRepeats1500Ms: repeated, shownFrames1500Ms: shown.length,
      // Pass-through, from the polled state (every 250 ms) and the toolbar report (exact).
      passThroughAfterMs: pass ? round(pass.t - t) : null, passThroughKind: pass?.status.passThrough ?? null,
      passThroughClearedAfterMs: cleared ? round(cleared.t - t) : null, toolbarOriginalAfterMs: since(original),
      firstViewCloseAfterMs: since(firstOf('view-close', t, next)), firstEngineCloseAfterMs: since(firstOf('engine-close', t, next)),
      firstEngineCreateAfterMs: since(firstOf('engine-create', t, next))
    };
  });

  // Segments between changes: what reached the screen.
  const bounds = [changes[0].t - SETTLE_MS, ...changes.map(c => c.t), end];
  const segments = bounds.slice(0, -1).map((from, i) => {
    const to = bounds[i + 1], seconds = (to - from) / 1000;
    const rate = i === 0 ? changes[0].from : changes[i - 1].to;
    const output = outputCounts(probe.outputFrames, samples, from, to);
    const written = probe.writes.filter(row => row[0] >= from && row[0] < to);
    let overlayMs = 0, state = visibleAt(from), cursor = from;
    for (const e of [...overlayEvents.filter(e => e.t >= from && e.t < to), {t: to, visible: state}]) {
      if (state) overlayMs += e.t - cursor;
      state = e.visible; cursor = e.t;
    }
    return {rate, fromMs: round(from), seconds: round(seconds, 2),
      pictureFps: round(updates.filter(u => u >= from && u < to).length / seconds),
      outputFps: round(output.presented / seconds),
      outputCallbackFps: round(output.callbacks / seconds),
      // Keep the old generatedFps field for comparisons. It counts tagged callbacks
      // only and cannot identify the frames that reached composition between them.
      generatedFps: round(output.tagged / seconds),
      generatedDrawnFps: output.interpolatedDraws === null ? null : round(output.interpolatedDraws / seconds),
      writtenFps: round(written.length / seconds), generatedWrittenFps: round(written.filter(row => row[1]).length / seconds),
      overlayShare: round(overlayMs / (to - from), 3),
      expectedFps: expectedPeriod(rate) ? round(1000 / expectedPeriod(rate)) : null};
  });

  const count = type => events.filter(e => e.type === type).length;
  const outputs = probe.outputs;
  const sum = key => outputs.reduce((total, o) => total + (o.stats?.[key] ?? 0), 0);
  const lastTwoSeconds = outputCounts(probe.outputFrames, samples, end - 2000, end, visibleAt);
  const result = {
    // The display as the page saw it: a refresh measured every 5 s from animation frames. Steady means
    // at least three readings, all within 1 % of their median; anything else makes timings incomparable.
    run: index, env: {...env, console: undefined, refreshHz: round(refreshHz, 2), refreshReadings: refreshes.map(hz => round(hz, 1)),
      refreshSteady: refreshes.length >= 3 && refreshes.every(hz => Math.abs(hz / refreshHz - 1) <= 0.01),
      clip: {...clip, fps: round(fps, 3)}, outputMode: finalStatus.outputMode ?? firstRunning.outputMode ?? null,
      model: firstRunning.modelName ?? null, hooks: probe.hooks},
    schedule: {name: scheduleName, settleMs: SETTLE_MS, steps: SCHEDULE},
    changes: perChange, segments,
    totals: {
      sessionRebuilds: perChange.filter(c => c.sessionRebuilt).length,
      engineRebuilds: perChange.filter(c => c.engineRebuilt).length,
      viewsCreated: count('view-create'), outputsCreated: count('output-create'),
      enginesCreated: count('engine-create'), enginesClosed: count('engine-close'),
      devicesRequested: count('device-request'), sessionListens: count('session-listen'),
      outputSubmitted: sum('submitted'), outputDropped: sum('dropped'),
      sourceDropped: probe.sourceQuality?.dropped ?? null, sourceTotal: probe.sourceQuality?.total ?? null,
      gpuFramesSkipped: finalStatus.gpuFrames?.skipped ?? null,
      flowLevelsSeen: [...new Set(statuses.map(s => s.status.flowLevel).filter(v => v !== undefined))],
      passThroughPolls: statuses.filter(s => s.status.passThrough).length,
      probeErrors: events.filter(e => e.type === 'error' || e.type === 'rejection')
    },
    console: env.console,
    final: {kind: finalStatus.kind, detail: finalStatus.detail, visible: finalStatus.visible ?? null,
      // Keep the legacy field as tagged callbacks so older reports stay comparable.
      interpolating: interpolating(lastTwoSeconds), generatedFramesLast2s: lastTwoSeconds.tagged,
      generatedDrawsLast2s: lastTwoSeconds.interpolatedDraws,
      targetFps: round(finalStatus.targetFps, 2), outputFps: round(finalStatus.outputFps), flowLevel: finalStatus.flowLevel ?? null,
      firstFlowLevel: firstRunning.flowLevel ?? null, lateMs: round(finalStatus.lateMs, 2)},
    statusTimeline: compressStatuses(statuses)
  };
  if (raw) result.raw = probe;
  return result;
}

// The polled popup state, one row per change of kind, visibility, target or flow level.
function compressStatuses(statuses) {
  const rows = [];
  for (const {t, status} of statuses) {
    const row = {t: round(t), kind: status.kind, visible: status.visible ?? null, targetFps: round(status.targetFps, 2),
      flowLevel: status.flowLevel ?? null, passThrough: status.passThrough ?? null, playbackRate: status.playbackRate ?? null,
      leadMs: round(status.leadMs), inputFps: round(status.inputFps, 2), detail: status.detail};
    const last = rows.at(-1);
    if (!last || ['kind', 'visible', 'targetFps', 'inputFps', 'flowLevel', 'passThrough', 'playbackRate'].some(key => last[key] !== row[key])) rows.push(row);
  }
  return rows;
}

function stats(values) {
  const list = values.filter(Number.isFinite);
  return list.length ? {median: round(median(list)), max: round(Math.max(...list)), n: list.length} : null;
}
function summarise(runs) {
  const kinds = {};
  for (const run of runs) {
    for (const change of run.changes) {
      const key = change.from + '->' + change.to + (change.group === 'burst' ? ' burst' : '');
      (kinds[key] ??= []).push(change);
    }
  }
  return Object.fromEntries(Object.entries(kinds).map(([key, list]) => [key, {
    changes: list.length, rebuilt: list.filter(c => c.sessionRebuilt).length,
    engineRebuilt: list.filter(c => c.engineRebuilt).length,
    overlayHiddenMs: stats(list.map(c => c.overlayHiddenMs)),
    overlayReshownAfterMs: stats(list.map(c => c.overlayReshownAfterMs)),
    firstGeneratedAfterMs: stats(list.map(c => c.firstGeneratedAfterMs)),
    noGeneratedBeforeNextChange: list.filter(c => c.firstGeneratedAfterMs === null).length,
    hitchMs: stats(list.map(c => c.hitchMs)), hitchPeriods: stats(list.map(c => c.hitchPeriods)),
    lagBeforeMs: stats(list.map(c => c.lagBeforeMs)), lagAfterMs: stats(list.map(c => c.lagAfterMs)),
    lagBeforeWallMs: stats(list.map(c => c.lagBeforeWallMs)), lagAfterWallMs: stats(list.map(c => c.lagAfterWallMs)),
    outputDroppedIn1500Ms: stats(list.map(c => c.outputDroppedIn1500Ms)),
    shownSkippedFrames1500Ms: stats(list.map(c => c.shownSkippedFrames1500Ms)), shownRepeats1500Ms: stats(list.map(c => c.shownRepeats1500Ms)),
    leadBeforeMs: stats(list.map(c => c.leadBeforeMs)), leadAfter200Ms: stats(list.map(c => c.leadAfter200Ms)),
    leadAfter2000Ms: stats(list.map(c => c.leadAfter2000Ms)),
    passThroughAfterMs: stats(list.map(c => c.passThroughAfterMs)), passThroughClearedAfterMs: stats(list.map(c => c.passThroughClearedAfterMs)),
    toolbarOriginalAfterMs: stats(list.map(c => c.toolbarOriginalAfterMs))
  }]));
}

function printRun(run) {
  const e = run.env;
  if (!e.refreshSteady) console.error(`\nWARNING: the display refresh was not steady (${e.refreshReadings.join(', ')} Hz): timings are not comparable with other runs.`);
  console.error(`\n[${e.mode} run ${run.run}] Chrome ${e.chrome}, ${e.headless ? 'headless' : 'headed'}, refresh ${e.refreshHz} Hz${e.refreshSteady ? '' : ' (NOT STEADY)'}, ` +
    `clip ${e.clip.width}x${e.clip.height} @ ${e.clip.fps} fps, output ${e.outputMode}, startup ${e.startupMs} ms`);
  const pad = (value, width) => String(value ?? '-').padStart(width);
  console.error('  change       label      interp  rebuilt engine  hidden  reshown  1st-gen  hitch(ms/periods)  lag before/after');
  for (const c of run.changes) {
    console.error('  ' + `${c.from}->${c.to}`.padEnd(6) + pad(c.label ?? '', 16) + pad(c.interpolatesAtNewRate ? 'yes' : 'no', 7) +
      pad(c.sessionRebuilt ? 'yes' : 'no', 9) + pad(c.engineRebuilt ? 'yes' : 'no', 7) + pad(c.overlayHiddenMs, 8) +
      pad(c.overlayReshownAfterMs, 9) + pad(c.firstGeneratedAfterMs, 9) + pad(c.hitchMs, 9) + '/' + String(c.hitchPeriods ?? '-').padEnd(8) +
      pad(c.lagBeforeMs, 8) + ' /' + pad(c.lagAfterMs, 6));
  }
  const t = run.totals, f = run.final;
  console.error(`  segments (rate: picture fps / output fps / output callbacks per second / interpolated draws per second / overlay share): ` +
    run.segments.map(s => `${s.rate}x ${s.pictureFps}/${s.outputFps}/${s.outputCallbackFps}/${s.generatedDrawnFps ?? '-'}/${s.overlayShare}`).join(', '));
  console.error(`  totals: session rebuilds ${t.sessionRebuilds}, engine rebuilds ${t.engineRebuilds}, outputs ${t.outputsCreated}, ` +
    `engines ${t.enginesCreated}, devices ${t.devicesRequested}, output dropped ${t.outputDropped}/${t.outputSubmitted}, ` +
    `source dropped ${t.sourceDropped}/${t.sourceTotal}`);
  console.error(`  final: ${f.kind} (${f.detail}), interpolating ${f.interpolating}, flow level ${f.firstFlowLevel} -> ${f.flowLevel}` +
    ` (seen ${t.flowLevelsSeen.join(',')}), pass-through polls ${t.passThroughPolls}`);
  const errors = (run.console || []).filter(entry => entry.level === 'error');
  console.error(`  console: ${errors.length} errors, ${(run.console || []).length - errors.length} warnings; probe errors ${t.probeErrors.length}`);
  for (const entry of errors.slice(0, 5)) console.error('    ' + entry.target + ': ' + entry.text.slice(0, 200));
}

async function main() {
  const temp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'smoother-ratechange-')));
  try {
    const ext = prepare(extension, temp, 'extension');
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const runs = [];
    for (let i = 0; i < repeat; i++) {
      for (const mode of modes) {
        const run = await trial(mode, ext, i + 1, temp);
        printRun(run);
        runs.push(run);
      }
    }
    const output = {clip: resolve(file), extension, headless: !headed, targetPreference: target, modes, rifeSettings,
      summary: Object.fromEntries(modes.map(mode => [mode, summarise(runs.filter(r => r.env.mode === mode))])), runs};
    const text = JSON.stringify(output, null, 2);
    if (process.env.SMOOTHER_RATECHANGE_OUT) fs.writeFileSync(process.env.SMOOTHER_RATECHANGE_OUT, text);
    else console.log(text);
  } finally {
    if (server.listening) server.close();
    if (dirname(temp) === fs.realpathSync(tmpdir())) fs.rmSync(temp, {recursive: true, force: true});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
