'use strict';

// Opt-in live playback. Use a fresh, muted browser and a temporary extension copy.
// node tests/youtube-ratechange.cjs <Chrome for Testing> <video ID> [manual|auto|shared] [seconds at 2x]
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {join, resolve, dirname, basename} = require('node:path');
const {tmpdir} = require('node:os');
const {setTimeout: wait} = require('node:timers/promises');

const [, , executablePath, id = 'Ar62gUwmjz4', mode = 'auto', hold = '12'] = process.argv;
const seconds = Number(hold);
assert(executablePath && /^[\w-]{11}$/.test(id) && ['manual', 'auto', 'shared'].includes(mode));
assert(Number.isInteger(seconds) && seconds >= 5 && seconds <= 120);
const url = 'https://www.youtube.com/watch?v=' + id;
const round = n => Number.isFinite(n) ? +n.toFixed(2) : null;

function segment(samples, rate) {
  const first = samples[0], last = samples.at(-1);
  const duration = (last.now - first.now) / 1000;
  const fps = (a, b) => (b.presented - a.presented) * 1000 / (b.now - a.now);
  const bins = samples.slice(1).map((s, i) => round(fps(samples[i], s)));
  const stable = bins.slice(1);
  const end = samples.at(-4);
  return {rate, seconds: round(duration), mediaSeconds: round(last.media - first.media),
    nominalFps: round(first.target * rate), outputFps: round(fps(first, last)),
    afterFirstSecondFps: round(fps(samples[1], last)), minAfterFirstSecondFps: Math.min(...stable),
    lastThreeSecondsFps: round(fps(end, last)), sourceDropped: last.sourceDropped - first.sourceDropped,
    dropped: last.dropped - first.dropped, missedOriginals: last.skipped - first.skipped,
    interpolatedDrawsPerSecond: round((last.generated - first.generated) / duration),
    oneSecondFps: bins, flowLevels: [...new Set(samples.map(s => s.flow))],
    optimizationLevels: [...new Set(samples.map(s => s.optimization))]};
}

async function main() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'smoother-yt-speed-')));
  const dir = join(root, 'extension');
  let browser;
  const samples = [], segments = [], errors = [];
  const report = {url, mode, requestedSeconds: seconds, target: 120, samples, segments, errors, complete: false};
  try {
    const skip = new Set(['.git', '.claude', 'tests', 'benchmarks', 'release', 'node_modules', 'local-models', 'docs']);
    fs.cpSync(resolve(__dirname, '..'), dir, {recursive: true, filter: path => !skip.has(basename(path))});
    const manifestPath = join(dir, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(manifestPath));
    manifest.host_permissions = manifest.optional_host_permissions;
    delete manifest.optional_host_permissions;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(join(dir, 'controller.html'), '<!doctype html><title>Smoother test controller</title>');
    browser = await chromium.launchPersistentContext('', {executablePath, headless: true, chromiumSandbox: true,
      viewport: {width: 3840, height: 2160}, ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--enable-gpu', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
        '--disable-extensions-except=' + dir, '--load-extension=' + dir]});
    report.browser = browser.browser().version();
    const ctl = browser.pages()[0];
    await ctl.goto('chrome://extensions-internals');
    const ext = JSON.parse(await ctl.locator('pre').innerText()).find(e =>
      e.path && resolve(e.path).toLowerCase() === dir.toLowerCase());
    assert(ext, 'Missing extension');
    await ctl.goto('chrome-extension://' + ext.id + '/controller.html');
    await ctl.evaluate(mode => chrome.storage.local.set({interpolationEnabled: true, targetFps: 120,
      alignFps: true, interpolationEngine: 'rife', outputMode: 'canvasVideo',
      // Exercise the extension default in auto mode. Manual comparisons opt out explicitly.
      ...(mode !== 'auto' && {rifeAutoOptimize: false, rifePerFrameMotion: mode !== 'shared'})}), mode);
    await ctl.waitForFunction(async () => (await chrome.scripting.getRegisteredContentScripts())
      .some(script => script.js?.includes('playback.js')));
    const page = await browser.newPage();
    page.on('pageerror', e => { if (e.stack?.includes(ext.id)) errors.push(e.message); });
    await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 40000});
    await page.bringToFront();
    const tab = await ctl.evaluate(async () => (await chrome.tabs.query({active: true, currentWindow: true}))[0].id);
    const player = page.locator('#movie_player'), video = player.locator('video.html5-main-video').first();
    await video.waitFor({state: 'attached', timeout: 15000});
    await video.evaluate(v => { v.muted = true; v.play().catch(() => {}); });
    await page.waitForFunction(() => !document.querySelector('.ad-showing,.ad-interrupting') &&
      document.querySelector('video.html5-main-video')?.currentTime > 0, null, {timeout: 65000});
    report.title = await page.title();
    await player.hover();
    await player.locator('.ytp-settings-button').click({timeout: 5000});
    const items = player.locator('.ytp-settings-menu .ytp-menuitem:visible');
    await items.filter({hasText: /화질|Quality/i}).last().click({timeout: 5000});
    const choice = items.filter({hasText: /^2160p/}).first();
    report.quality = (await choice.innerText({timeout: 5000})).replace(/\s+/g, ' ').trim();
    await choice.click();
    await player.locator('.ytp-fullscreen-button').click({timeout: 5000});
    await page.mouse.move(1, 1);
    // For a long hold give the normal player time to buffer before measuring.
    if (seconds > 20) {
      await page.waitForFunction(() => document.querySelector('video.html5-main-video')?.videoHeight === 2160);
      await video.evaluate(v => v.pause());
      await wait(6000);
      await video.evaluate(v => v.play());
    }
    await video.evaluate(v => {
      const ticks = window.smootherTicks = [];
      window.smootherWaits = 0;
      v.addEventListener('waiting', () => window.smootherWaits++);
      requestAnimationFrame(function step(t) { ticks.push(t); requestAnimationFrame(step); });
      const source = window.smootherSource = [];
      v.requestVideoFrameCallback(function frame(_, m) {
        if (v.videoHeight === 2160 && !v.closest('.ad-showing,.ad-interrupting')) {
          source.push([m.mediaTime, m.presentedFrames]);
        }
        if (source.length < 1000) v.requestVideoFrameCallback(frame);
      });
    });

    async function sample() {
      const [state, native] = await Promise.all([
        ctl.evaluate(tab => chrome.tabs.sendMessage(tab, {type: 'rife-status'}, {frameId: 0}).catch(() => null), tab),
        video.evaluate(v => {
          const box = v.getBoundingClientRect(), p = v.closest('#movie_player'), quality = v.getVideoPlaybackQuality();
          const ticks = window.smootherTicks.splice(0);
          const steps = ticks.slice(1).map((t, i) => t - ticks[i]).sort((a, b) => a - b);
          const host = document.querySelector('#yt-rife-output');
          return {now: performance.now(), media: v.currentTime, rate: v.playbackRate, videoId: p.getVideoData?.().video_id,
            ad: !!v.closest('.ad-showing,.ad-interrupting'), width: v.videoWidth, height: v.videoHeight,
            box: [Math.round(box.width), Math.round(box.height)], full: !!document.fullscreenElement,
            quality: p.getPlaybackQuality?.(), sourceDropped: quality.droppedVideoFrames, sourceTotal: quality.totalVideoFrames,
            waits: window.smootherWaits, waiting: v.paused || v.seeking || v.readyState < 3 || document.hidden,
            covered: !!host && getComputedStyle(host).opacity !== '0' && getComputedStyle(v).opacity === '0',
            medianRefreshMs: steps[Math.floor(steps.length / 2)],
            playerError: v.error?.message || document.querySelector('.ytp-error')?.innerText?.slice(0, 150) || undefined};
        })
      ]);
      const row = {...native, kind: state?.kind, mode: state?.outputMode,
        input: round(state?.inputFps), target: round(state?.targetFps), steps: state?.steps,
        generated: state?.generated, presented: state?.presented, dropped: state?.dropped, skipped: state?.skipped,
        model: state?.modelName, flow: state?.flowLevel, optimization: state?.rifeOptimizationLevel,
        sharedMotion: state?.rifeSharedMotion, refreshHz: round(state?.refreshHz),
        active: state?.visible && !state?.passThrough, lag: round(state?.lagMs), gpu: round(state?.interpolationMs)};
      if (row.playerError) throw Error(JSON.stringify(row));
      return row;
    }
    const eligible = s => s.videoId === id && !s.waiting && !s.ad && s.full && s.width === 3840 && s.height === 2160 &&
      s.kind === 'running' && s.covered && s.active && s.mode === 'canvasVideo' && s.input >= 23.95 &&
      s.input <= 24.05 && s.steps === 5 && s.target >= 119.7 && s.target <= 120.3;
    let start, readyAt;
    const timeout = Date.now() + 35000;
    do {
      await wait(250);
      start = await sample();
      readyAt = eligible(start) ? readyAt ?? Date.now() : null;
      if (Date.now() > timeout) throw Error('No steady 4K24 source: ' + JSON.stringify(start));
    } while (!readyAt || Date.now() - readyAt < 3000);
    report.sourceFps = await page.evaluate(() => {
      // Use consecutive source timestamps over two seconds, excluding dropped source frames.
      const points = window.smootherSource, estimates = [];
      for (let i = 48; i < points.length; i++) {
        const [t, n] = points[i], [t0, n0] = points[i - 48];
        if (n - n0 === 48 && t - t0 > 1.99 && t - t0 < 2.01) estimates.push(48 / (t - t0));
      }
      const median = estimates.sort((a, b) => a - b)[Math.floor(estimates.length / 2)];
      return median ? +median.toFixed(3) : null;
    });
    assert(report.sourceFps && Math.abs(report.sourceFps - 24) < 0.05, 'No independent 24 fps measurement');
    assert.equal(start.optimization != null, mode === 'auto', 'Unexpected automatic optimization state');
    report.start = start;
    console.error('Ready', report.title, JSON.stringify(start));
    for (const [rate, length] of [[1, 3], [2, seconds], [1, 4]]) {
      const first = await sample(), rows = [first];
      assert(eligible(first), JSON.stringify(first));
      await video.evaluate((v, rate) => { v.playbackRate = rate; }, rate);
      const began = performance.now();
      for (let n = 1; n <= length; n++) {
        await wait(Math.max(0, began + 1000 * n - performance.now()));
        const current = await sample(), previous = rows.at(-1);
        if (!eligible(current) || current.rate !== rate || current.presented <= previous.presented ||
            current.generated <= previous.generated || current.media <= previous.media || current.waits !== first.waits) {
          report.interruption = current;
          if (rows.length >= 4) report.partial = segment(rows, rate);
          throw Error('Interrupted: ' + JSON.stringify(current));
        }
        rows.push(current);
        samples.push(current);
      }
      const summary = segment(rows, rate);
      segments.push(summary);
      console.error(JSON.stringify(summary));
    }
    assert(!errors.length, JSON.stringify(errors));
    report.complete = true;
  } finally {
    await browser?.close();
    if (dirname(root) === fs.realpathSync(tmpdir())) fs.rmSync(root, {recursive: true, force: true});
    if (process.env.SMOOTHER_YOUTUBE_OUT) fs.writeFileSync(process.env.SMOOTHER_YOUTUBE_OUT, JSON.stringify(report, null, 2));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
