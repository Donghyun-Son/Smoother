'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {text} = require('./helpers/text.cjs');

const read = file => readFileSync(join(__dirname, '..', file), 'utf8');
const resolution = read('shared/resolution.js');
const cadence = read('content/cadence.js');
const presentation = read('content/presentation.js');
const playback = read('content/playback.js');
const settle = () => new Promise(resolve => setImmediate(resolve));

// Drive the actual content script through frame callbacks and storage changes.
// The GPU and encoder doubles record which media timestamps reach each stage.
// With a display, animation frames and the clock advance only through refresh() and advance().
// The stats panel is a double that records its calls, unless {statsPanel: false} leaves it out.
async function player(targetFps, preferences = {}, optedIn = true, display = null, ancestors = null,
  {statsPanel = true} = {}) {
  const writes = [], inferences = [], frames = [], engines = [], outputs = [], views = [], reports = [], gpuFrames = [];
  const panels = [], stored = [];
  const timers = new Map(), animations = new Map();
  let clock = 0, animationId = 0;
  let callback, storageListener, messageListener, frameNumber = 0;
  let pressure = false, gpuWait, presented = null;
  const faults = {};
  let searches = 0, urlReads = 0, disconnects = 0, openPorts = 0;
  const document = Object.assign(new EventTarget(), {hidden: false});
  const pageUrl = new URL('https://example.test/player');
  if (ancestors) pageUrl.ancestorOrigins = ancestors;
  class MediaStream {}
  const source = Object.assign(new EventTarget(), {
    videoWidth: 64, videoHeight: 64, playbackRate: 1, readyState: 4,
    ownerDocument: document, getRootNode: () => document,
    getBoundingClientRect: () => ({top: 0, bottom: 360, width: 640, height: 360}),
    requestVideoFrameCallback(fn) { callback = fn; return frameNumber; },
    cancelVideoFrameCallback() { callback = null; }
  });
  let found = source;
  class Frame {
    constructor(_, {timestamp}) { this.timestamp = timestamp; this.colorSpace = {transfer: faults.transfer}; frames.push(this); }
    close() { assert(!this.closed, 'frame closed twice'); this.closed = true; }
  }
  const context = {
    get location() { urlReads++; return pageUrl; }, URLSearchParams, AbortController, SmootherText: text(),
    performance: display ? {now: () => clock} : performance,
    ...(display && {
      requestAnimationFrame(fn) { animations.set(++animationId, fn); return animationId; },
      cancelAnimationFrame(id) { animations.delete(id); }
    }),
    document, window: new EventTarget(), queueMicrotask,
    setTimeout(fn, ms) { const id = {}; timers.set(id, {fn, ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    VideoFrame: Frame, VideoEncoder: class {}, MediaSource: class {}, MediaStream, URL,
    OffscreenCanvas: class { getContext() { return {drawImage() { if (faults.draw) throw faults.draw; }}; } },
    navigator: {gpu: {}, userAgentData: {platform: display?.platform}},
    chrome: {
      runtime: {id: 'extension', onMessage: {addListener(fn) { messageListener = fn; }},
        connect({name}) {
          assert.equal(name, 'smoother-toolbar');
          let onDisconnect, open = true;
          openPorts++;
          return {
            postMessage(info) { assert(open); reports.push(structuredClone(info)); },
            onDisconnect: {addListener(fn) { onDisconnect = fn; }},
            disconnect() { if (open) { open = false; openPorts--; } onDisconnect(); }
          };
        }},
      storage: {local: {async get(defaults) {
        return {...defaults, ...(optedIn ? {interpolationEnabled: true} : {}), targetFps, ...preferences};
      }, async set(values) { stored.push(values); }},
        onChanged: {addListener(fn) { storageListener = fn; }}}
    },
    NativeRifeSites: {findVideo() { searches++; return found; }, isAdVideo: () => false, disconnect() { disconnects++; }},
    NativeRifeCanvasOutput: {supported: () => true},
    ...(statsPanel && {SmootherStatsOverlay: {create(options) {
      const panel = {options, calls: [], updates: [], shown: null,
        show(video) { this.calls.push('show'); this.shown = video; },
        update(snapshot) { this.calls.push('update'); this.updates.push(snapshot); },
        hide() { this.calls.push('hide'); this.shown = null; }};
      panels.push(panel);
      return panel;
    }}}),
    // GPU-resident frames: handles stand for ring textures and for renders the output starts.
    SmootherGpuFrames: {create(options) {
      const handle = (timestamp, extra = {}) => ({timestamp, closed: false, ...extra,
        retain(ts) { return handle(ts, extra); },
        close() { assert(!this.closed, 'handle closed twice'); this.closed = true; }});
      const state = {options, captures: [], mids: [], closed: false, device: {},
        capture(ts) { const h = handle(ts); this.captures.push(h); return h; },
        interpolated(a, b, ts, fraction, times) {
          assert(!a.closed && !b.closed);
          options.engine.gpu.beginPair?.();
          const h = handle(ts, {fraction, times, prepare() {}});
          this.mids.push(h);
          return h;
        },
        timing() { return {count: this.mids.length, totalMs: this.mids.length * 2}; },
        // faults.renderMs: the GPU time each render takes, which tells a busy GPU from a slow display.
        stats() {
          return {captured: this.captures.length, costMs: faults.renderMs ?? 2,
            renderGpuMs: this.mids.length * (faults.renderMs ?? 2)};
        },
        close() { this.closed = true; }};
      gpuFrames.push(state);
      return state;
    }},
    YTRifeNativeOutput: {supportsDirect: () => true, create: async options => {
      outputs.push(options);
      if (faults.outputWait) await faults.outputWait;
      let firstTimestampUs = null;
      // A canvas output that cannot start, or has no GPU frames, falls back to the encoder, as native-output.js does.
      const mode = ['canvas', 'canvasVideo'].includes(options.outputMode) && (faults.canvasFallback || !options.frames)
        ? 'compatibility' : options.outputMode;
      return {
        canWrite: () => !pressure,
        suspend() { options.suspends = (options.suspends ?? 0) + 1; },
        setInputFps(fps) { options.measuredFps = fps; },
        // The speeds the output was switched to after it started, kept on its options.
        setPlaybackRate(rate) { (options.rates ??= []).push(rate); },
        resize(width, height) { options.shownSize = [width, height]; },
        stats: () => ({outputMode: mode, presented: presented ?? writes.length, submitted: writes.length,
          interpolatedDraws: faults.interpolatedDraws,
          leadReadyAt: faults.leadReadyAt,
          dropped: faults.dropped ?? 0,
          ...(['lowLatency', 'canvas', 'canvasVideo'].includes(mode) ? {lagMs: 20, queue: 2} : {firstTimestampUs})}),
        close() {},
        write(frame, time, duration) {
          assert(!frame.closed);
          if (pressure) return false;
          firstTimestampUs ??= time;
          writes.push({time, duration});
          return true;
        }
      };
    }},
    SmootherVfgEngine: {
      nameFor: id => id === 'vfg-small' ? 'VFG Small' : 'VFG High',
      async create(w, h, id) {
        faults.vfgCreates = (faults.vfgCreates || 0) + 1;
        if (faults.vfgWait) await faults.vfgWait;
        if (faults.vfgStart) throw faults.vfgStart;
        const engine = await context.YTRifeEngine.create(w, h);
        // VFG has a single fixed level and no level getter.
        if (engine.gpu) engine.gpu = {levels: 1, setLevel(level) {
          if (level !== 0) throw RangeError('VFG has a single flow level');
        }};
        const interpolate = engine.interpolate;
        return Object.assign(engine, {isVfg: true, modelName: this.nameFor(id), async interpolate(...args) {
          if (faults.vfgRun) throw faults.vfgRun;
          return interpolate.apply(this, args);
        }});
      }
    },
    YTRifeEngine: {modelName: 'Practical-RIFE v4.25', async create(width, height, model, batchSize = 1, options) {
      assert.deepEqual([width, height, model], [source.videoWidth, source.videoHeight, undefined]);
      faults.creates = (faults.creates ?? 0) + 1;
      if (faults.create) throw faults.create;
      const engine = {
        backend: 'WebGPU', modelName: this.modelName, reusable: true, resets: 0,
        options: structuredClone(options),
        ...(faults.gpu && {modelWidth: 64, modelHeight: 32,
          gpu: {level: 0, levels: 3, requestedBatchSize: batchSize, batchSize: batchSize > (faults.batchLimit ?? Infinity) ? 1 : batchSize,
            optimizationLevel: 0, activeOptimizationLevel: 0, shareMotion: false, activeShareMotion: false,
            setOptimizationLevel(level, share) {
              assert(options.autoOptimize);
              this.optimizationLevel = level;
              this.shareMotion = level > 0 && share;
            },
            beginPair() {
              this.activeOptimizationLevel = this.optimizationLevel;
              this.activeShareMotion = this.shareMotion;
            },
            setLevel(level) { this.level = level; return true; }}}),
        async interpolate(a, b, time, fraction) {
          assert(!this.closed && !this.busy && !a.closed && !b.closed && fraction > 0 && fraction < 1);
          engine.gpu?.beginPair?.();
          if (faults.inference) throw faults.inference;
          this.busy = true;
          inferences.push(fraction);
          if (gpuWait) await gpuWait;
          assert(!a.closed && !b.closed && !this.closed);
          this.busy = false;
          return new Frame(null, {timestamp: time});
        },
        resetInputs() { assert(!this.busy); this.resets++; },
        close() { assert(!this.busy && !this.closed); this.closed = true; }
      };
      engines.push(engine);
      return engine;
    }}
  };
  context.window.top = ancestors?.length ? {} : context.window;
  runInNewContext(resolution, context);
  runInNewContext(cadence, context);
  // Exercise the source's real pointer listeners; only the rendered overlay is a double.
  runInNewContext(presentation, context);
  context.NativeRifePresentation = {...context.NativeRifePresentation, create(_, onAvailable, controls, options) {
    let covered = false;
    const view = {
      ...(options?.canvas && {canvas: {}}),
      video: {
        readyState: 2, probe: null,
        requestVideoFrameCallback(fn) { this.probe = fn; return 1; },
        cancelVideoFrameCallback() { this.probe = null; }
      },
      blockedSince: null,
      refresh() {
        if (covered || controls.blocked) this.blockedSince ??= clock;
        else if (this.blockedSince !== null) { this.blockedSince = null; onAvailable(); }
      },
      block() { covered = true; this.refresh(); },
      uncover() { covered = false; this.refresh(); },
      get visible() { return this.shown && this.blockedSince === null; },
      show() { this.shown = true; }, hide() { this.shown = false; }, position() {}, close() { this.closed = true; }
    };
    view.refresh();
    views.push(view);
    return view;
  }};
  runInNewContext(playback, context);
  await settle();
  return {
    writes, inferences, frames, engines, outputs, views, source, display, MediaStream, reports, gpuFrames,
    panels, stored, document, window: context.window,
    // The video discovery finds, or null for none.
    setVideo(video) { found = video; },
    // The extension was reloaded or removed: this script's context is gone.
    invalidate() { delete context.chrome.runtime.id; },
    // Run the stats panel's half-second timer, and say whether one was waiting.
    statsTick() {
      const entry = [...timers].find(([, timer]) => timer.ms === 500);
      if (entry) { timers.delete(entry[0]); entry[1].fn(); }
      return !!entry;
    },
    setHidden(hidden) { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')); },
    // Leave for or return from the back/forward cache, in the order Chrome fires the events.
    async leave() { context.window.dispatchEvent(new Event('pagehide')); this.setHidden(true); await settle(); },
    async back() { this.setHidden(false); context.window.dispatchEvent(new Event('pageshow')); await settle(); },
    get disconnects() { return disconnects; },
    get openPorts() { return openPorts; },
    // Set draw, inference or transfer to make frame capture or the engine fail, or the source HDR.
    faults,
    // The number of frames the output has shown, where it is not every frame written.
    present(count) { presented = count; },
    activity() { return {searches, urlReads}; },
    // Run animation frames at the display's refresh rate until none is requested.
    refresh({jitter = () => 0, skip = () => false} = {}) {
      for (let n = 0; animations.size && n < 500; n++) {
        clock += 1000 / display.hz;
        if (skip(n)) continue;
        const callbacks = [...animations.values()];
        animations.clear();
        for (const fn of callbacks) fn(clock + jitter());
      }
      assert.equal(animations.size, 0, 'the refresh measurement should finish');
    },
    advance(ms) { clock += ms; },
    // The output <video> presents a frame: its frame callback runs once.
    reveal() {
      const video = outputs.at(-1)?.video, probe = video?.probe;
      if (video) video.probe = null;
      probe?.();
    },
    frame(us, count = 1) {
      source.currentTime = us / 1e6;
      frameNumber += count;
      callback?.(0, {mediaTime: us / 1e6, presentedFrames: frameNumber});
    },
    event(name, properties) { source.dispatchEvent(Object.assign(new Event(name), properties)); },
    poll() {
      const entry = [...timers].find(([, timer]) => timer.ms === 300 || timer.ms === 850);
      if (entry) { timers.delete(entry[0]); entry[1].fn(); }
    },
    expireWarm() { for (const [id, timer] of timers) if (timer.ms === 5000) { timers.delete(id); timer.fn(); } },
    change(key, value) { storageListener({[key]: {newValue: value}}, 'local'); },
    status() { let result; messageListener({type: 'rife-status'}, {}, state => { result = state; }); return result; },
    setPressure(value) { pressure = value; },
    holdInference() {
      let release;
      gpuWait = new Promise(resolve => { release = resolve; });
      return () => { gpuWait = null; release(); };
    }
  };
}

test('a stale script list without cadence leaves the frame available for reinjection', () => {
  const context = {SmootherVfgEngine: {}};
  runInNewContext(resolution, context);
  runInNewContext(playback, context);
  assert.equal(context.SmootherLoaded, undefined);
});

test('video discovery requires opt-in, including when a legacy install had automatic playback enabled', async () => {
  const p = await player(60, {enabled: true}, false);
  assert.deepEqual(p.reports, []);
  p.change('targetFps', 48);
  p.change('enabled', true);
  p.poll();
  assert.equal(p.status().kind, 'off');
  assert.deepEqual(p.activity(), {searches: 0, urlReads: 0});
  p.change('interpolationEnabled', true);
  for (let i = 0; i < 24; i++) { p.frame(Math.round(i * 1e6 / 24)); await settle(); }
  assert(p.activity().searches > 0 && p.activity().urlReads > 0);
  assert(p.inferences.length > 0);
  assert(Math.abs(p.status().targetFps - 48) < .001);
  p.change('interpolationEnabled', false);
  const stopped = p.activity();
  p.event('playing');
  p.poll();
  assert.equal(p.status().kind, 'off');
  assert.deepEqual(p.activity(), stopped);
  assert(p.frames.every(frame => frame.closed));
});

test('fixed and automatic targets follow the media clock over many source intervals', async () => {
  for (const [fps, target] of [[24, 60], [24000 / 1001, 59.94], [30, 'auto'], [30, 75.5], [24, 240]]) {
    const p = await player(target);
    for (let i = 0; i <= 248; i++) { p.frame(Math.round(i * 1e6 / fps)); await settle(); }
    const period = 1e6 / (target === 'auto' ? 2 * fps : target);
    assert(p.inferences.length > 0);
    for (const [i, {time, duration}] of p.writes.entries()) {
      assert(Math.abs(time - p.writes[0].time - i * period) <= 1.5);
      assert(Math.abs(duration - period) <= 1.5);
    }
    assert.equal(p.writes.length, Math.round(240 * (1e6 / period) / fps) + 1);
    if (fps === 24 && target === 60) {
      assert.deepEqual(p.inferences.slice(0, 4).map(f => Math.round(f * 10) / 10), [.4, .8, .2, .6]);
    }
    p.change('interpolationEnabled', false);
    assert(p.frames.every(frame => frame.closed));
  }
});

test('same or lower target keeps the source, including millisecond-quantized video', async () => {
  for (const target of [30, 60]) {
    const p = await player(target);
    for (let i = 0; i < 12; i++) { p.frame(1000 * Math.round(i * 1000 / 60)); await settle(); }
    assert.equal(p.status().kind, 'original');
    assert.equal(p.engines.length, 0);
  }
});

test('only source pixel counts above the selected resolution skip interpolation', async () => {
  const cases = [
    // Reference dimensions, source dimensions, and whether interpolation should be skipped.
    [1920, 1080, 1920, 1080, false],
    [1920, 1080, 1080, 1920, false],
    [1920, 1080, 1440, 1440, false],
    [1920, 1080, 1439, 1441, false], // One pixel below the reference area.
    [1920, 1080, 1080, 1921, true],
    [1920, 1080, 2560, 900, true],
    [854, 480, 854, 480, false],
    [854, 480, 855, 480, true],
  ];
  for (const [limitWidth, limitHeight, width, height, skip] of cases) {
    const p = await player(60, {skipResolution: limitHeight}, false);
    Object.assign(p.source, {videoWidth: width, videoHeight: height});
    p.change('interpolationEnabled', true);
    for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
    assert.equal(p.status().width, width);
    assert.equal(p.status().height, height);
    if (skip) {
      assert.equal(p.status().kind, 'original');
      assert.equal(p.status().detail, text()('originalResolutionLimit', width, height, limitWidth, limitHeight));
      assert.equal(p.frames.length, 0);
      assert.equal(p.engines.length, 0);
      assert.equal(p.outputs.length, 0);
    } else {
      assert(p.inferences.length > 0);
    }
  }
});

test('without a saved limit, interpolation stops above 3840 × 2160, and a saved 0 means no limit', async () => {
  for (const [preferences, width, height, skip] of [
    [{}, 3840, 2160, false], [{}, 2160, 3840, false], [{}, 4096, 2160, true], [{skipResolution: 0}, 4096, 2160, false]
  ]) {
    const p = await player(60, preferences, false);
    Object.assign(p.source, {videoWidth: width, videoHeight: height});
    p.change('interpolationEnabled', true);
    for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
    if (skip) assert.equal(p.status().detail, text()('originalResolutionLimit', width, height, 3840, 2160));
    else assert(p.inferences.length > 0, `${width} × ${height}`);
  }
});

test('source resizes and cutoff changes switch between interpolation and the original during playback', async () => {
  const p = await player(60, {skipResolution: 1440}, false);
  let n = 0;
  const feed = async count => {
    for (let i = 0; i < count; i++) { p.frame(Math.round(n++ * 1e6 / 30)); await settle(); }
  };
  Object.assign(p.source, {videoWidth: 0, videoHeight: 0, readyState: 0});
  p.change('interpolationEnabled', true);
  assert.equal(p.status().kind, 'waiting');
  Object.assign(p.source, {videoWidth: 1280, videoHeight: 720, readyState: 4});
  p.event('loadeddata');
  await feed(20);
  assert(p.inferences.length > 0);
  p.change('skipResolution', 720);
  assert(!p.outputs[0].signal.aborted);

  const release = p.holdInference();
  await feed(2);
  assert(p.engines[0].busy);
  const written = p.writes.length;
  Object.assign(p.source, {videoWidth: 1920, videoHeight: 1080});
  await feed(1); // A new-size frame can arrive before the resize event.
  assert.equal(p.status().kind, 'original');
  p.event('resize');
  assert(p.outputs[0].signal.aborted);
  release(); await settle();
  assert.equal(p.writes.length, written);
  assert(p.engines[0].closed && p.frames.every(frame => frame.closed));
  const captures = p.frames.length;
  p.poll(); await feed(20);
  assert.equal(p.frames.length, captures);

  Object.assign(p.source, {videoWidth: 1280, videoHeight: 720});
  p.event('resize'); await feed(20);
  assert(p.writes.length > written);
  p.change('skipResolution', 480);
  assert.equal(p.status().kind, 'original');
  assert(p.outputs[1].signal.aborted);
  const before = p.inferences.length;
  await feed(20);
  assert.equal(p.inferences.length, before);
  p.change('skipResolution', undefined); // Removing the saved limit restores the default.
  await feed(20);
  assert(p.inferences.length > before);
});

test('crossing the resolution limit releases the GPU and keeps stationary native controls visible', async () => {
  for (const previous of ['active', 'parked', 'paused']) {
    const p = await player(60, {skipResolution: 720}, false, {hz: 60});
    let n = 0;
    const feed = async count => {
      for (let i = 0; i < count; i++) { p.frame(Math.round(n++ * 1e6 / 30)); await settle(); }
    };
    Object.assign(p.source, {videoWidth: 1280, videoHeight: 720, controls: true});
    p.change('interpolationEnabled', true);
    await feed(24); p.poll();
    const view = p.views[0];
    p.event('pointermove', {pointerType: 'mouse', clientY: 350});
    assert.notEqual(view.blockedSince, null);
    if (previous === 'parked') { p.advance(3600); p.poll(); }
    if (previous === 'paused') { p.source.paused = true; p.event('pause'); }
    assert.equal(p.outputs[0].signal.aborted, previous !== 'active');
    assert(!p.engines[0].closed);

    Object.assign(p.source, {videoWidth: 1920, videoHeight: 1080});
    p.event('resize'); await settle();
    assert(p.outputs[0].signal.aborted && p.engines[0].closed);
    assert(view.closed);
    assert(p.frames.every(frame => frame.closed));
    if (p.source.paused) { p.source.paused = false; p.event('playing'); }
    assert.equal(p.status().kind, 'original');
    p.poll();

    Object.assign(p.source, {videoWidth: 1280, videoHeight: 720});
    p.event('resize'); await feed(24); p.poll();
    assert.equal(p.status().detail, text()('presentationBlocked'));
    assert.equal(p.outputs.length, 1);
    assert.equal(p.engines.length, 1);
    p.event('pointerleave'); await settle();
    await feed(24); p.poll();
    assert.equal(p.status().kind, 'running');
    assert.equal(p.outputs.length, 2);
  }
});

test('pointer entry and exit during excluded playback apply when the source becomes eligible', async () => {
  for (const startsExcluded of [true, false]) {
    const p = await player(60, {skipResolution: 720}, false, {hz: 60});
    let n = 0;
    const feed = async count => {
      for (let i = 0; i < count; i++) { p.frame(Math.round(n++ * 1e6 / 30)); await settle(); }
    };
    const resize = (width, height) => {
      Object.assign(p.source, {videoWidth: width, videoHeight: height});
      p.event('resize');
    };
    p.source.controls = true;
    if (startsExcluded) resize(1920, 1080);
    else resize(1280, 720);
    p.change('interpolationEnabled', true);
    await feed(20); p.poll();
    const initialOutputs = startsExcluded ? 0 : 1;
    assert.equal(p.outputs.length, initialOutputs);
    if (!startsExcluded) resize(1920, 1080);
    assert.equal(p.status().kind, 'original');
    p.event('pointerenter', {pointerType: 'mouse', clientY: 350});
    p.advance(4000); p.poll();

    resize(1280, 720); await feed(20); p.poll();
    assert.equal(p.status().detail, text()('presentationBlocked'));
    assert.equal(p.views.length, initialOutputs);
    assert.equal(p.engines.length, initialOutputs);

    resize(1920, 1080);
    p.event('pointerleave'); await settle();
    await feed(20); p.poll();
    assert.equal(p.outputs.length, initialOutputs);
    resize(1280, 720); await feed(20); p.poll();
    assert.equal(p.outputs.length, initialOutputs + 1);
    assert.equal(p.status().kind, 'running');
  }
});

test('long stable spans refine fractional FPS without repeatedly restarting the output', async () => {
  const aligned = await player(60);
  for (let i = 0; i < 420; i++) {
    aligned.frame(1000 * Math.round(i * 1000 / (30000 / 1001)));
    await settle();
  }
  assert(Math.abs(aligned.status().inputFps - 30000 / 1001) < .008);
  assert(Math.abs(aligned.status().targetFps - 60000 / 1001) < .016);
  assert.equal(aligned.outputs.length, 1);
  assert.equal(aligned.inferences.length, 411);

  const strict = await player(60, {alignFps: false});
  let time = 0;
  const feed = async fps => {
    for (let i = 0; i < 380; i++) {
      time += 1000 / fps;
      strict.frame(1000 * Math.round(time));
      await settle();
    }
  };
  await feed(60);
  assert.equal(strict.engines.length, 0);
  await feed(60000 / 1001);
  assert(strict.inferences.length > 0);
  assert.equal(strict.status().targetFps, 60);
  assert.equal(strict.outputs.length, 1);
  await feed(60);
  assert.equal(strict.status().kind, 'original');
  assert.equal(strict.outputs.length, 1);
});

test('legacy model preferences are ignored at startup and during playback', async () => {
  const p = await player(48, {rifeModel: '4.9'});
  const feed = async start => {
    for (let i = start; i < start + 18; i++) {
      p.frame(Math.round(i * 1e6 / 24));
      await settle();
    }
  };
  await feed(0);
  const first = p.status();
  assert.equal(first.modelName, 'Practical-RIFE v4.25');
  assert(first.interpolationCount > 0 && first.interpolationTotalMs > 0);
  p.change('rifeModel', undefined);
  await feed(18);
  const next = p.status();
  assert.equal(next.modelName, first.modelName);
  assert(next.interpolationCount > first.interpolationCount);
  assert.equal(p.engines.length, 1);
  assert(!p.engines[0].closed);
  assert.equal(p.outputs.length, 1);
});

test('manual RIFE options replace active and parked devices and removal restores the defaults', async () => {
  const {p, feed} = await gpuPlayer({rifeAutoOptimize: false, rifeOverlayProtection: false, rifeSceneDetection: false}, 24);
  const first = p.engines[0];
  assert.deepEqual(first.options, {perFrameMotion: true, overlayProtection: false, sceneDetection: false});
  assert.equal(first.gpu.batchSize, 4);
  p.change('rifeOverlayProtection', false);
  assert.equal(p.outputs.length, 1);
  p.change('rifePerFrameMotion', false);
  await feed();
  assert(first.closed);
  const second = p.engines[1];
  assert.deepEqual(second.options, {perFrameMotion: false, overlayProtection: false, sceneDetection: false});
  assert.equal(second.gpu.batchSize, 1);
  assert(p.gpuFrames[1].mids.length > 0 && p.gpuFrames[1].mids.every(mid => mid.times === undefined));

  p.source.paused = true; p.event('pause'); await settle();
  assert(!second.closed);
  p.change('rifePerFrameMotion', undefined); await settle();
  assert(second.closed);
  p.change('rifeOverlayProtection', undefined);
  p.source.paused = false; p.event('playing'); await feed();
  assert.deepEqual(p.engines[2].options, {perFrameMotion: true, overlayProtection: true, sceneDetection: false});
  assert.equal(p.engines[2].gpu.batchSize, 4);
  p.change('rifeSceneDetection', undefined); await feed();
  assert(p.engines[2].closed);
  assert.equal(p.engines[3].gpu.batchSize, 4);
  assert.deepEqual(p.engines[3].options, {perFrameMotion: true, overlayProtection: true, sceneDetection: true});
});

test('manual RIFE changes leave VFG running and apply to the fallback without retrying VFG', async () => {
  const {p, feed} = await gpuPlayer({interpolationEngine: 'vfg-small', rifeAutoOptimize: false}, 24);
  p.change('rifeOverlayProtection', false);
  await feed();
  assert.equal(p.engines.length, 1);
  assert(p.engines[0].isVfg && !p.engines[0].closed);
  p.outputs[0].onError(Object.assign(Error('model failed'), {vfgInference: true}));
  await feed();
  assert.deepEqual(p.engines[1].options, {perFrameMotion: true, overlayProtection: false, sceneDetection: true});
  p.change('rifeSceneDetection', false);
  await feed();
  assert(p.engines[1].closed);
  assert.deepEqual(p.engines[2].options, {perFrameMotion: true, overlayProtection: false, sceneDetection: false});
  assert.equal(p.faults.vfgCreates, 1);
  assert.equal(p.status().engineFallback, text()('vfgFailed'));
});

test('switching VFG engines, replacing weights while paused and returning to RIFE discard old devices', async () => {
  const p = await player(60, {interpolationEngine: 'vfg-small', alignFps: false});
  let n = 0;
  async function feed() {
    for (let i = 0; i < 20; i++) { p.frame(Math.round(n++ * 1e6 / 24)); await settle(); }
    p.poll();
  }
  await feed();
  assert.equal(p.status().modelName, 'VFG Small');
  assert(p.inferences.some(t => Math.abs(t - 0.4) < 0.001));
  p.change('interpolationEngine', 'vfg-high');
  await feed();
  assert.equal(p.status().modelName, 'VFG High');
  assert(p.engines[0].closed);
  p.source.paused = true; p.event('pause'); await settle();
  p.change('vfgRevision', 'new-weights'); await settle();
  assert(p.engines[1].closed);
  p.source.paused = false; p.event('playing'); p.poll();
  await feed();
  assert.equal(p.faults.vfgCreates, 3);
  p.change('interpolationEngine', 'rife');
  await feed();
  assert(p.engines[2].closed);
  assert.equal(p.status().modelName, 'Practical-RIFE v4.25');
  assert.equal(p.status().engineFallback, null);
  p.change('vfgRevision', 'irrelevant');
  await feed();
  assert.equal(p.engines.length, 4);
});

test('VFG load and inference failures switch to RIFE once, then retry on model replacement', async () => {
  for (const [code, key] of [['missing', 'vfgMissing'], ['size', 'vfgSize'], ['unsupported', 'vfgUnsupported'],
    ['other', 'vfgFailed'], ['runtime', 'vfgFailed']]) {
    const p = await player(60, {interpolationEngine: 'vfg-high'});
    const error = Object.assign(Error('simulated'), {code});
    if (code === 'runtime') p.faults.vfgRun = error;
    else p.faults.vfgStart = error;
    let n = 0;
    async function feed() {
      for (let i = 0; i < 25; i++) { p.frame(Math.round(n++ * 1e6 / 30)); await settle(); }
      p.poll();
    }
    await feed();
    assert.equal(p.status().modelName, 'Practical-RIFE v4.25', code);
    assert.equal(p.status().engineFallback, text()(key));
    assert.equal(p.status().kind, 'running');
    assert.equal(p.faults.vfgCreates, 1);
    if (code === 'runtime') assert(p.engines[0].closed);
    p.faults.vfgRun = p.faults.vfgStart = null;
    p.change('vfgRevision', 'replacement');
    await feed();
    assert.equal(p.status().modelName, 'VFG High');
    assert.equal(p.status().engineFallback, null);
    assert.equal(p.faults.vfgCreates, 2);
    p.change('interpolationEnabled', false);
    await settle();
    assert(p.frames.every(frame => frame.closed));
  }
});

test('an interrupted VFG load can still fall back after a quick pause and resume', async () => {
  const p = await player(60, {interpolationEngine: 'vfg-small'});
  let release;
  p.faults.vfgWait = new Promise(done => { release = done; });
  p.faults.vfgStart = Object.assign(Error('no weights'), {code: 'missing'});
  for (let n = 0; n < 18; n++) { p.frame(Math.round(n * 1e6 / 30)); await settle(); }
  assert.equal(p.faults.vfgCreates, 1);
  p.source.paused = true; p.event('pause');
  p.source.paused = false; p.event('playing'); p.poll();
  release(); await settle();
  for (let n = 18; n < 40; n++) { p.frame(Math.round(n * 1e6 / 30)); await settle(); }
  p.poll();
  assert.equal(p.status().modelName, 'Practical-RIFE v4.25');
  assert.equal(p.status().engineFallback, text()('vfgMissing'));
  assert.equal(p.status().kind, 'running');
});

test('gaps, encoder pressure, pending frames and a live target change', async () => {
  const p = await player(60);
  const feed = i => p.frame(Math.round(i * 1e6 / 24));
  for (let i = 0; i < 10; i++) { feed(i); await settle(); }
  const count = p.inferences.length;
  feed(15); await settle();
  assert.equal(p.inferences.length, count);
  p.setPressure(true); feed(16); await settle(); p.setPressure(false);
  assert.equal(p.inferences.length, count);

  const release = p.holdInference();
  for (let i = 17; i <= 50; i++) feed(i);
  assert.equal(p.inferences.length, count + 1);
  assert.equal(p.frames.filter(frame => !frame.closed).length, 3); // Active pair and newest pending input.
  const emitted = p.writes.length;
  p.change('targetFps', 120); release(); await settle();
  assert.equal(p.writes.length, emitted);
  assert(!p.engines[0].closed && p.frames.every(frame => frame.closed));

  for (let i = 51; i <= 80; i++) { feed(i); await settle(); }
  assert(Math.abs(p.status().targetFps - 120) < .01);
  assert(p.writes.length > emitted);
  assert.equal(p.engines.length, 1);
});

test('near-integer alignment snaps fractional rates; strict mode retains its output clock', async () => {
  const feed = async (p, fps) => {
    for (let n = 0; n < 721; n++) { p.frame(Math.round(n * 1e6 / fps)); await settle(); }
  };
  const ntsc = 30000 / 1001;
  const aligned = await player(60);
  await feed(aligned, ntsc);
  assert(Math.abs(aligned.status().targetFps - 2 * ntsc) < .001);
  assert(aligned.inferences.every(t => Math.abs(t - 0.5) < .0001));
  const strict = await player(60, {alignFps: false});
  await feed(strict, ntsc);
  assert.equal(strict.status().targetFps, 60);
  assert(strict.inferences.length > aligned.inferences.length * 1.9);

  const nearSource = await player(60);
  await feed(nearSource, 2 * ntsc);
  assert.equal(nearSource.status().kind, 'original');
  assert.equal(nearSource.engines.length, 0);
});

test('sustained VFR transitions enter and leave original bypass and retarget auto output', async () => {
  for (const target of [60, 'auto', 120]) {
    const p = await player(target);
    let time = 0;
    const feed = async fps => {
      for (let i = 0; i < 40; i++) { time += 1e6 / fps; p.frame(Math.round(time)); await settle(); }
    };
    await feed(60);
    if (target === 60) assert.equal(p.status().kind, 'original');
    const firstCount = p.inferences.length;
    await feed(24);
    assert(Math.abs(p.status().inputFps - 24) < .001);
    assert(Math.abs(p.status().targetFps - (target === 'auto' ? 48 : target)) < .001);
    assert(p.inferences.length > firstCount);
    const slowCount = p.inferences.length;
    await feed(60);
    if (target === 60) {
      assert.equal(p.status().kind, 'original');
      const stopped = p.inferences.length;
      await feed(60);
      assert.equal(p.inferences.length, stopped);
    } else {
      assert(Math.abs(p.status().targetFps - 120) < .001);
      assert(p.inferences.length > slowCount);
      assert.equal(p.engines.length, 1);
    }
    p.change('interpolationEnabled', false);
    await settle();
    assert(p.frames.every(f => f.closed));
  }
});

test('skipped compositor callbacks do not masquerade as a slower source', async () => {
  const p = await player(120);
  let time = 0;
  for (let i = 0; i < 20; i++) { time += 1e6 / 60; p.frame(Math.round(time)); await settle(); }
  const n = p.inferences.length;
  for (let i = 0; i < 16; i++) { time += 2e6 / 60; p.frame(Math.round(time), 2); await settle(); }
  assert(Math.abs(p.status().inputFps - 60) < .001);
  assert.equal(p.inferences.length, n);
  assert.equal(p.outputs.length, 1);
});

test('interleaved VFR leaves original bypass and uses an evenly spaced fixed timeline', async () => {
  const p = await player(60, {outputMode: 'lowLatency'});
  let us = 0;
  const feed = async fps => {
    us += 1e6 / fps; p.frame(Math.round(us)); await settle();
  };
  for (let i = 0; i < 25; i++) await feed(60);
  assert.equal(p.status().kind, 'original');
  for (let i = 0; i < 54; i++) await feed(i % 2 ? 60 : 24);
  const start = p.writes.length, generated = p.inferences.length;
  for (let i = 0; i < 120; i++) await feed(i % 2 ? 60 : 24);
  assert.equal(p.outputs.length, 1);
  assert.equal(p.engines.length, 1);
  assert(Math.abs(p.outputs[0].measuredFps - 2 / (1 / 24 + 1 / 60)) < .001);
  const writes = p.writes.slice(start);
  assert.equal(writes.length, 210);
  assert(p.inferences.length > generated);
  for (let i = 1; i < writes.length; i++) {
    assert(Math.abs(writes[i].time - writes[i - 1].time - 1e6 / 60) <= 1);
  }
});

test('loss of a parked device and a replaced media stream both invalidate warm reuse', async () => {
  const p = await player(60);
  const feed = async (from, count) => {
    for (let n = from; n < from + count; n++) { p.frame(Math.round(n * 1e6 / 30)); await settle(); }
  };
  await feed(0, 20);
  p.source.paused = true; p.event('pause');
  p.engines[0].reusable = false;
  p.source.paused = false; p.event('playing'); await settle();
  await feed(20, 3);
  assert(p.engines[0].closed && p.engines.length === 2);
  p.source.paused = true; p.event('pause');
  p.source.srcObject = {};
  p.source.paused = false; p.event('playing');
  await feed(0, 15);
  assert(p.engines[1].closed && p.engines.length === 3);
  p.source.paused = true; p.event('pause');
  p.change('interpolationEnabled', false); await settle();
  assert(p.engines[2].closed);
});

test('the VFR gap envelope follows recurring slow frames even when the mean rate is unchanged', async () => {
  const p = await player(60);
  let time = 0;
  const feed = async (delta, count = 1) => { time += delta; p.frame(time, count); await settle(); };
  for (let i = 0; i < 80; i++) await feed(i % 2 ? 30000 : 60000);
  for (let i = 0; i < 32; i++) await feed(i % 2 ? 10000 : 80000);
  const start = p.writes.length;
  for (let i = 0; i < 120; i++) await feed(i % 2 ? 10000 : 80000);
  assert.equal(p.writes.length - start, 324);
  assert.equal(p.outputs.length, 1);
  const n = p.inferences.length;
  await feed(300000);
  await feed(80000, 2);
  assert.equal(p.inferences.length, n);
});

test('compatibility lag uses the original media clock and the output playhead', async () => {
  const p = await player(60);
  for (let n = 0; n < 24; n++) { p.frame(5e6 + Math.round(n * 1e6 / 30)); await settle(); }
  const firstTime = p.writes[0].time / 1e6;
  p.source.currentTime = firstTime + 0.25;
  p.views[0].video.currentTime = 0.125;
  assert(Math.abs(p.status().lagMs - 125) < 1e-6);
  p.views[0].video.currentTime = 0.3;
  assert.equal(p.status().lagMs, 0);
});

test('warm pause, seek and output switch reuse weights; idle expiry releases them', async () => {
  const p = await player(60);
  const feed = async (from, count) => {
    for (let n = from; n < from + count; n++) { p.frame(Math.round(n * 1e6 / 30)); await settle(); }
  };
  await feed(0, 25);
  p.source.paused = true; p.event('pause');
  await settle();
  assert(!p.engines[0].closed);
  assert(p.frames.every(f => f.closed));
  p.source.paused = false; p.event('playing');
  await settle();
  await feed(900, 2);
  assert.equal(p.status().interpolationCount, 1);
  p.source.seeking = true; p.event('seeking');
  p.source.seeking = false; p.event('seeked');
  await settle();
  await feed(0, 2);
  assert.equal(p.status().interpolationCount, 1);
  p.change('outputMode', 'lowLatency');
  await settle();
  assert.equal(p.status().outputMode, 'lowLatency');
  assert.equal(p.status().lagMs, 20);
  assert.equal(p.engines.length, 1);
  p.source.paused = true; p.event('pause'); p.expireWarm();
  await settle();
  assert(p.engines[0].closed);
  p.source.paused = false; p.event('playing');
  await feed(60, 20);
  assert.equal(p.engines.length, 2);
});

test('polling a stalled source leaves its engine parked until media resumes', async () => {
  const p = await player(60);
  for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  p.source.readyState = 2;
  p.event('waiting'); p.poll(); p.poll();
  await settle();
  assert.equal(p.status().kind, 'waiting');
  assert.equal(p.outputs.length, 1);
  p.source.readyState = 4;
  p.event('playing'); await settle();
  assert.equal(p.outputs.length, 2);
  assert.equal(p.engines.length, 1);
});

test('the first presented frames reveal output before the monitor timer and disarm the probe', async () => {
  const p = await player(60);
  for (let i = 0; i < 15; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert.equal(p.status().kind, 'warming');
  const video = p.outputs[0].video;
  const probe = video.probe;
  video.probe = null;
  probe();
  assert.equal(p.status().kind, 'running');
  assert.equal(video.probe, null);
  p.source.paused = true; p.event('pause');
  p.source.paused = false; p.event('playing'); await settle();
  const resumed = p.outputs[1].video;
  assert.equal(typeof resumed.probe, 'function');
  p.change('interpolationEnabled', false);
  assert.equal(resumed.probe, null);
});

test('a briefly covered output stays warm; sustained cover drains work and resumes on a fresh pair', async () => {
  const p = await player(60, {}, true, {hz: 60});
  let n = 0;
  const feed = async count => {
    for (let i = 0; i < count; i++) { p.frame(Math.round(n++ * 1e6 / 30)); await settle(); }
  };
  await feed(24);
  p.poll();
  const view = p.views[0];
  view.block();
  p.advance(3200);
  await feed(2); p.poll();
  view.uncover(); await settle();
  assert.equal(p.outputs.length, 1);
  assert(!p.outputs[0].signal.aborted);

  view.block();
  const finish = p.holdInference();
  await feed(2);
  const before = p.writes.length;
  p.advance(3600); p.poll();
  assert.equal(p.status().kind, 'original');
  assert(p.outputs[0].signal.aborted && !view.closed);
  const captures = p.frames.length;
  await feed(12); p.poll();
  assert.equal(p.frames.length, captures);
  assert.equal(p.writes.length, before);
  view.uncover(); await settle();
  assert(view.closed);
  assert.equal(p.outputs.length, 1, 'new output waits for the previous inference');
  finish(); await settle();
  assert.equal(p.outputs.length, 2);
  assert.equal(p.engines.length, 1);
  assert.equal(p.writes.length, before);
  const first = Math.round(n * 1e6 / 30), next = Math.round((n + 1) * 1e6 / 30);
  await feed(2);
  assert.deepEqual(p.writes.slice(before).map(frame => frame.time), [first, first + Math.round((next - first) / 2), next]);
  p.change('interpolationEnabled', false); await settle();
  assert(p.frames.every(frame => frame.closed));
});

test('a stationary pointer keeps output parked through pause, seek and warm engine expiry', async () => {
  const p = await player(60, {}, true, {hz: 60});
  p.source.controls = true;
  for (let n = 0; n < 20; n++) { p.frame(Math.round(n * 1e6 / 30)); await settle(); }
  const view = p.views[0];
  p.event('pointerenter', {pointerType: 'mouse', clientY: 350});
  for (const [key, event, resume] of [['paused', 'pause', 'playing'], ['seeking', 'seeking', 'seeked']]) {
    p.source[key] = true; p.event(event);
    p.advance(1000); p.poll();
    assert.equal(p.status().kind, 'waiting');
    p.expireWarm(); await settle();
    p.poll();
    assert(p.engines[0].closed && !view.closed);
    p.source[key] = false; p.event(resume);
    assert.equal(p.status().kind, 'original');
    assert.equal(p.outputs.length, 1);
  }
  p.event('pointerleave'); await settle();
  for (let n = 40; n < 60; n++) { p.frame(Math.round(n * 1e6 / 30)); await settle(); }
  p.poll();
  assert(view.closed);
  assert.equal(p.engines.length, 2);
  assert.equal(p.status().kind, 'running');
});

test('hiding the tab disconnects discovery, releases a blocked view, and rediscovers on return', async () => {
  const p = await player(60, {}, true, {hz: 60});
  p.source.controls = true;
  for (let n = 0; n < 20; n++) { p.frame(Math.round(n * 1e6 / 30)); await settle(); }
  const view = p.views[0];
  p.event('pointermove', {pointerType: 'mouse', clientY: 350}); p.advance(3600); p.poll();
  p.setHidden(true);
  assert.equal(p.disconnects, 1);
  assert(view.closed);
  const activity = p.activity();
  p.poll(); p.event('pointerleave'); await settle();
  assert.deepEqual(p.activity(), activity);
  assert(p.engines[0].closed);
  p.setHidden(false);
  for (let n = 20; n < 40; n++) { p.frame(Math.round(n * 1e6 / 30)); await settle(); }
  p.poll();
  assert(p.activity().searches > activity.searches);
  assert.equal(p.engines.length, 2);
  assert.equal(p.status().kind, 'running');
});

test('the automatic target plays the original where the display has no room for more frames', async () => {
  const play = async ({hz, fps, target = 'auto', playbackRate = 1}) => {
    const p = await player(target, {}, true, {hz});
    p.source.playbackRate = playbackRate;
    p.refresh();
    for (let i = 0; i < 60; i++) { p.frame(Math.round(i * 1e6 / fps)); await settle(); }
    return p;
  };
  const ntsc = 60000 / 1001;
  // No room for more frames: the original plays and no engine starts.
  for (const [setup, reason] of [
    [{hz: 60, fps: 60}, /^A 60 Hz display cannot show more frames than the original's 60\.00 fps, /],
    [{hz: 60, fps: ntsc}, /^A 60 Hz display /],
    [{hz: ntsc, fps: 60}, /^A 60 Hz display /],
    [{hz: 60, fps: 30, playbackRate: 2}, /^A 60 Hz display .* the original's 30\.00 fps at 2× speed/],
    [{hz: 120, fps: 60, playbackRate: 2}, /^A 120 Hz display .* at 2× speed/]
  ]) {
    const p = await play(setup);
    assert.equal(p.status().kind, 'original');
    assert.match(p.status().detail, reason);
    assert.equal(p.engines.length, 0);
  }
  // Room for double the rate, or for some more frames: double, as without a measurement.
  for (const setup of [{hz: 60, fps: 30}, {hz: ntsc, fps: 30}, {hz: 60, fps: 24}, {hz: 120, fps: 60},
    {hz: 120, fps: 30, playbackRate: 2}, {hz: 60, fps: 24, playbackRate: 1.25},
    {hz: 60, fps: 30, playbackRate: 1.25}, {hz: 75, fps: 60}, {hz: 60, fps: 50}]) {
    const p = await play(setup);
    assert(Math.abs(p.status().targetFps - 2 * setup.fps) < .01);
    assert(p.inferences.length > 0 && p.inferences.every(t => Math.abs(t - .5) < .0001));
  }
  // A target the user set is not adjusted.
  const fixed = await play({hz: 60, fps: 60, target: 120});
  assert(Math.abs(fixed.status().targetFps - 120) < .01);
  assert(fixed.inferences.length > 0);
});

test('the GPU stream draws on the view\'s hidden canvas and appears once its <video> presents frames', async () => {
  const p = await player(60, {}, true, {hz: 120});
  p.faults.gpu = true;
  for (let i = 0; i < 15; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  const view = p.views.at(-1), options = p.outputs[0];
  // The GPU stream is the default.
  assert.equal(options.outputMode, 'canvasVideo');
  assert.equal(options.canvas, view.canvas);
  assert.equal(p.status().outputMode, 'canvasVideo');
  assert.equal(p.status().lagMs, 20);
  assert.equal(p.status().kind, 'warming');
  // The <video> plays the stream, so its own frame callback shows when output begins.
  const probe = options.video.probe;
  options.video.probe = null;
  probe();
  assert.equal(p.status().kind, 'running');
  assert(view.shown);

  // Where the stream cannot start, compatibility output plays in the same <video>.
  const fallback = await player(60, {}, true, {hz: 120});
  fallback.faults.gpu = true;
  fallback.faults.canvasFallback = true;
  for (let i = 0; i < 15; i++) { fallback.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert.equal(fallback.status().outputMode, 'compatibility');
  assert.equal(fallback.gpuFrames[0].closed, true);
  assert.equal(typeof fallback.outputs[0].video.probe, 'function');

  // Other modes never make a canvas, and the removed canvas method plays the GPU stream.
  const plain = await player(60, {outputMode: 'lowLatency'});
  for (let i = 0; i < 15; i++) { plain.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert.equal(plain.views.at(-1).canvas, undefined);
  assert.equal(plain.outputs[0].canvas, undefined);
  const old = await player(60, {outputMode: 'canvas'}, true, {hz: 120});
  old.faults.gpu = true;
  for (let i = 0; i < 15; i++) { old.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert.equal(old.outputs[0].outputMode, 'canvasVideo');
});

test('a GPU engine captures each frame into the ring once and leaves interpolation to the output', async () => {
  const p = await player(60, {}, true, {hz: 120});
  p.faults.gpu = true;
  for (let i = 0; i < 15; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  const gpu = p.gpuFrames[0];
  assert.equal(p.outputs[0].frames, gpu);
  assert(gpu.captures.length >= 4, String(gpu.captures.length));
  // The VideoFrame path never ran: no frame but the HDR check was made, and nothing was inferred.
  assert.equal(p.frames.length, 1);
  assert(p.frames[0].closed);
  assert.equal(p.inferences.length, 0);
  assert(gpu.mids.length > 0 && gpu.mids.every(mid => mid.fraction > 0 && mid.fraction < 1));
  // Playback closes what it made once written; the output keeps its own references.
  assert(gpu.mids.every(mid => mid.closed));
  p.change('interpolationEnabled', false);
  assert(gpu.closed);
});

test('3× to 5× GPU interpolation shares exact microsecond-rounded times only within each source pair', async () => {
  for (const steps of [3, 4, 5]) {
    const p = await player(24 * steps);
    p.faults.gpu = true;
    for (let i = 0; i < 24; i++) {
      if (i === 16) { p.source.playbackRate = 2; p.event('ratechange'); }
      p.frame(Math.round(i * 1e6 / 24)); await settle();
    }
    assert.equal(p.engines.length, 1);
    assert.equal(p.engines[0].gpu.batchSize, steps - 1);
    const {captures, mids} = p.gpuFrames[0];
    assert(captures.length > 8);
    assert.equal(mids.length, (steps - 1) * (captures.length - 1));
    for (let i = 1; i < captures.length; i++) {
      const start = captures[i - 1].timestamp, delta = captures[i].timestamp - start;
      const first = (i - 1) * (steps - 1), plan = mids[first].times;
      const offsets = Array.from({length: steps - 1}, (_, j) => Math.round(delta * (j + 1) / steps));
      assert.notEqual(plan, mids[first - 1]?.times);
      assert.deepEqual([...plan], offsets.map(offset => offset / delta));
      offsets.forEach((offset, j) => {
        const mid = mids[first + j];
        assert.equal(mid.times, plan);
        assert.equal(mid.timestamp, start + offset);
        assert.equal(mid.fraction, plan[j]);
      });
    }
  }
});

test('an unaligned GPU output grid uses individual times without a batch plan', async () => {
  const p = await player(84);
  p.faults.gpu = true;
  for (let i = 0; i < 24; i++) { p.frame(Math.round(i * 1e6 / 24)); await settle(); }
  assert.equal(p.status().steps, 0);
  assert.equal(p.engines[0].gpu.requestedBatchSize, 1);
  const {mids} = p.gpuFrames[0];
  assert(mids.length > 0 && mids.every(mid => mid.times === undefined));
});

test('raising auto to 120 upgrades a warm RIFE engine once, even when the device needs serial inference', async () => {
  for (const limit of [1, 4]) {
    const p = await player('auto', {}, true, {hz: 240});
    p.faults.gpu = true;
    p.faults.batchLimit = limit;
    p.refresh();
    let n = 0;
    const feed = async () => {
      for (let i = 0; i < 24; i++) { p.frame(Math.round(n++ * 1e6 / 24)); await settle(); }
    };
    await feed();
    assert.equal(p.engines[0].gpu.requestedBatchSize, 1);
    p.change('targetFps', 120);
    await feed();
    assert(p.engines[0].closed);
    assert.equal(p.engines[1].gpu.requestedBatchSize, 4);
    assert.equal(p.engines[1].gpu.batchSize, limit);
    assert.equal(p.gpuFrames[1].mids[0].times?.length, limit === 1 ? undefined : 4);
    p.source.paused = true; p.event('pause'); await settle();
    p.source.paused = false; p.event('playing'); await feed();
    assert.equal(p.engines.length, 2);
    assert.equal(p.status().steps, 5);
  }
});

test('a 60 → 24 fps source change at fixed 120 obtains the larger batch only once', async () => {
  const p = await player(120);
  p.faults.gpu = true;
  let us = 0;
  for (const fps of [60, 24]) {
    for (let i = 0; i < 100; i++) {
      us += 1e6 / fps;
      p.frame(Math.round(us));
      await settle();
    }
  }
  assert.deepEqual(p.engines.map(engine => engine.gpu.batchSize), [1, 4]);
  assert(p.engines[0].closed);
  assert.equal(p.status().steps, 5);
  assert.equal(p.gpuFrames.at(-1).mids.at(-1).times.length, 4);
});

test('an overloaded GPU lowers the flow resolution, then the multiple', async () => {
  const p = await player(120, {rifeAutoOptimize: false}, true, {hz: 240});
  p.faults.gpu = true;
  p.faults.renderMs = 40;
  let us = 0;
  const feed = async count => {
    for (let i = 0; i < count; i++) { us += 1e6 / 30; p.frame(Math.round(us)); await settle(); }
  };
  await feed(20);
  p.reveal();
  assert.equal(p.status().kind, 'running');
  const engine = p.engines[0];
  // Frames that miss their refresh: the output drops far more than a tenth of what it was given.
  const strain = async () => {
    p.faults.dropped = (p.faults.dropped ?? 0) + 1000;
    p.advance(1001);
    await feed(30);
    p.poll();
  };
  await strain(); await strain();
  assert.equal(engine.gpu.level, 1);
  await strain(); await strain();
  assert.equal(engine.gpu.level, 2);
  await strain(); await strain();
  // 4× becomes 3× in a fresh session for this video.
  assert(Math.abs(p.status().targetFps - 90) < 0.1, String(p.status().targetFps));
});

test('frames missed with an idle GPU make fewer frames per original without lowering the flow resolution', async () => {
  const p = await player(120, {rifeAutoOptimize: false}, true, {hz: 240});
  p.faults.gpu = true;
  p.faults.renderMs = 1;
  let us = 0;
  const feed = async count => {
    for (let i = 0; i < count; i++) { us += 1e6 / 30; p.frame(Math.round(us)); await settle(); }
  };
  await feed(20);
  p.reveal();
  const engine = p.engines[0];
  for (let i = 0; i < 2; i++) {
    p.faults.dropped = (p.faults.dropped ?? 0) + 1000;
    p.advance(1001);
    await feed(30);
    p.poll();
  }
  assert.equal(engine.gpu.level, 0);
  assert(Math.abs(p.status().targetFps - 90) < 0.1, String(p.status().targetFps));
});

test('missed refreshes at 2x with nothing cheaper left do not end interpolation by themselves', async () => {
  const p = await player(60, {}, true, {hz: 240});
  p.faults.gpu = true;
  p.faults.renderMs = 1;
  let us = 0;
  const feed = async count => {
    for (let i = 0; i < count; i++) { us += 1e6 / 30; p.frame(Math.round(us)); await settle(); }
  };
  await feed(20);
  p.reveal();
  for (let i = 0; i < 4; i++) {
    p.faults.dropped = (p.faults.dropped ?? 0) + 1000;
    p.advance(1001);
    await feed(30);
    p.poll();
  }
  assert.equal(p.status().kind, 'running');
  assert(Math.abs(p.status().targetFps - 60) < 0.1);
});

test('the first rate waits for the refresh measurement, but not for long', async () => {
  const feed = async (p, from, count) => {
    for (let i = from; i < from + count; i++) { p.frame(Math.round(i * 1e6 / 60)); await settle(); }
  };
  const p = await player('auto', {}, true, {hz: 60});
  await feed(p, 0, 20);
  assert.equal(p.status().kind, 'warming');
  p.refresh();
  await feed(p, 20, 2);
  assert.equal(p.status().kind, 'original');
  assert.equal(p.engines.length, 0);

  // Animation frames that do not arrive must not hold up playback.
  const late = await player('auto', {}, true, {hz: 60});
  await feed(late, 0, 20);
  assert.equal(late.engines.length, 0);
  late.advance(1000);
  await feed(late, 20, 20);
  assert(Math.abs(late.status().targetFps - 120) < .01);
  assert(late.inferences.length > 0);
  late.refresh();
  await settle();
  assert.equal(late.status().kind, 'original');
  assert(late.engines.length === 1 && late.engines[0].closed);
  assert(late.frames.every(frame => frame.closed));
});

test('another display retargets playback, a slower one only when the measurement repeats', async () => {
  const p = await player('auto', {}, true, {hz: 60});
  let n = 0;
  const feed = async count => {
    for (let i = 0; i < count; i++) { p.frame(Math.round(n++ * 1e6 / 60)); await settle(); }
  };
  const measure = () => { p.advance(5000); p.poll(); p.refresh(); };
  p.refresh();
  await feed(20);
  assert.equal(p.status().kind, 'original');
  p.display.hz = 120;
  measure();
  await feed(30);
  assert(Math.abs(p.status().targetFps - 120) < .01);
  assert(p.inferences.length > 0);
  p.display.hz = 60;
  for (let i = 0; i < 2; i++) { measure(); await feed(4); }
  assert(Math.abs(p.status().targetFps - 120) < .01);
  assert.equal(p.outputs.length, 1);
  measure();
  await settle();
  assert.equal(p.status().kind, 'original');
  assert(p.engines.length === 1 && p.engines[0].closed);
});

test('the refresh measurement tolerates timestamp jitter and skipped animation frames', async () => {
  let seed = 11;
  const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  for (const [hz, jitterMs] of [[60, 2], [120, 1], [144, 1]]) {
    for (const fps of [hz, hz / 2]) {
      const p = await player('auto', {}, true, {hz});
      p.refresh({jitter: () => (2 * random() - 1) * jitterMs, skip: n => n % 4 === 2});
      for (let i = 0; i < 40; i++) { p.frame(Math.round(i * 1e6 / fps)); await settle(); }
      if (fps === hz) {
        assert.equal(p.status().kind, 'original');
        assert.match(p.status().detail, new RegExp(`^A ${hz} Hz display `));
      } else {
        assert(Math.abs(p.status().targetFps - hz) < .01);
        assert(p.inferences.length > 0);
      }
    }
  }
});

// Play seconds of a 60 fps source on a fixed 120 fps target, sampling the output once a second.
async function monitored(prefs = {}) {
  const p = await player(120, prefs, true, {hz: 60});
  let n = 0;
  const feed = async (count, step = 1) => {
    for (let i = 0; i < count; i++) { p.frame(Math.round((n += step) * 1e6 / 60), step); await settle(); }
  };
  await feed(20);
  p.poll();
  assert.equal(p.status().kind, 'running');
  const second = async (step = 1) => { await feed(60 / step, step); p.advance(1000); p.poll(); };
  await second();
  return {p, feed, second};
}

test('sustained VFG overload tries RIFE before giving up on interpolation', async () => {
  const {p, second, feed} = await monitored({interpolationEngine: 'vfg-small'});
  let shown = p.writes.length;
  for (let i = 0; i < 3; i++) { p.present(shown += 40); await second(); }
  p.present(null);
  await feed(24);
  p.poll();
  assert(p.engines[0].closed);
  assert.equal(p.status().modelName, 'Practical-RIFE v4.25');
  assert.equal(p.status().engineFallback, text()('vfgOverloaded'));
  assert.equal(p.status().kind, 'running');
  assert.equal(p.faults.vfgCreates, 1);
});

test('the toolbar publishes measured visible output, never the target or a covered player', async () => {
  const {p, second} = await monitored();
  await settle();
  assert(p.reports.some(info => info.kind === 'running' && info.visible && info.outputFps == null));
  p.present(p.writes.length + 83);
  await second();
  await settle();
  const active = p.reports.at(-1);
  assert.equal(active.outputFps, 83);
  assert.equal(active.outputFps, p.status().outputFps);
  assert.equal(active.visible, true);
  assert.equal(active.kind, 'running');
  assert(!('site' in active || 'targetFps' in active));
  const count = p.reports.length;
  p.poll(); await settle();
  assert.equal(p.reports.length, count);
  p.source.controls = true;
  p.event('pointerenter', {pointerType: 'mouse', clientY: 350});
  await settle();
  assert.equal(p.reports.at(-1).visible, false);
  assert.equal(p.reports.at(-1).detail, text()('toolbarControls'));
  assert.equal(p.reports.at(-1).outputFps, undefined);
  p.event('pointerleave'); await settle();
  assert.equal(p.reports.at(-1).outputFps, 83);
  p.source.paused = true; p.event('pause'); await settle();
  assert.equal(p.reports.at(-1).detail, text()('toolbarPaused'));
  assert.equal(p.reports.at(-1).outputFps, undefined);
  p.setHidden(true); await settle();
  assert.equal(p.reports.at(-1).detail, text()('tabHidden'));
  p.change('interpolationEnabled', false); await settle();
  assert.equal(p.reports.at(-1).disabled, true);
});

test('a page kept in the back/forward cache holds no toolbar port, and reports again on return', async () => {
  // Chrome closes such a port itself and reports that to the worker as an error.
  const p = await player(60);
  for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert.equal(p.openPorts, 1);
  await p.leave();
  assert.equal(p.openPorts, 0);
  const count = p.reports.length;
  await p.back();
  assert.equal(p.openPorts, 1);
  assert(p.reports.length > count);
  assert.notEqual(p.reports.at(-1).detail, text()('tabHidden'));

  // Turned off, the page still shows that in the toolbar, and still lets go of its port.
  p.change('interpolationEnabled', false); await settle();
  assert.equal(p.reports.at(-1).disabled, true);
  await p.leave();
  assert.equal(p.openPorts, 0);
  await p.back();
  assert.equal(p.openPorts, 1);
  assert.equal(p.reports.at(-1).disabled, true);
});

test('unavailable video and resolution limits report their reasons without polling the popup', async () => {
  const p = await player(60, {skipResolution: 720});
  Object.assign(p.source, {videoWidth: 1920, videoHeight: 1080});
  p.event('resize'); await settle();
  const over = p.reports.at(-1);
  assert.equal(over.kind, 'original');
  assert.equal(over.detail, text()('originalResolutionLimit', 1920, 1080, 1280, 720));
  p.source.seeking = true; p.poll(); await settle();
  assert.equal(p.reports.at(-1).detail, text()('toolbarSeeking'));
  p.source.ended = true; p.poll(); await settle();
  assert.equal(p.reports.at(-1).detail, text()('toolbarEnded'));
});

test('playback returns to the original when fewer frames reach the screen than the source presents', async () => {
  const {p, feed, second} = await monitored();
  for (let i = 0; i < 4; i++) await second();
  assert.equal(p.status().kind, 'running');
  let shown = p.writes.length;
  for (let i = 0; i < 2; i++) { p.present(shown += 40); await second(); }
  assert.equal(p.status().kind, 'running');
  // A second that keeps up starts the count again.
  p.present(shown += 120); await second();
  for (let i = 0; i < 2; i++) { p.present(shown += 40); await second(); }
  assert.equal(p.status().kind, 'running');
  p.present(shown += 40); await second();
  assert.equal(p.status().kind, 'original');
  assert.match(p.status().detail, /fewer frames than the original/);
  await settle();
  assert(p.engines.length === 1 && p.engines[0].closed);
  assert(p.frames.every(frame => frame.closed));
  // The original stays until the video or a setting changes.
  p.advance(60000); p.poll(); await feed(20);
  assert.equal(p.status().kind, 'original');
  assert.equal(p.engines.length, 1);
  p.present(null);
  p.change('targetFps', 90);
  await feed(20);
  assert.equal(p.engines.length, 2);
  assert(Math.abs(p.status().targetFps - 90) < .01);
});

test('playback returns to the original when the pipeline misses source frames', async () => {
  const {p, second} = await monitored();
  let shown = p.writes.length;
  // Every other source frame never arrives, though all frames written are shown.
  for (let i = 0; i < 2; i++) { p.present(shown += 120); await second(2); }
  assert.equal(p.status().kind, 'running');
  p.present(shown += 120); await second(2);
  assert.equal(p.status().kind, 'original');
  await settle();
  assert(p.engines[0].closed);
});

test('a failure that may pass is retried twice, each time after a longer wait', async () => {
  const p = await player(60, {}, true, {hz: 60});
  let n = 0;
  const feed = async count => {
    for (let i = 0; i < count; i++) { p.frame(Math.round(n++ * 1e6 / 30)); await settle(); }
  };
  const failOnce = async () => {
    p.faults.inference = Error('The connection to the GPU was lost.');
    await feed(2);
    p.faults.inference = null;
  };
  await feed(20);
  assert(p.inferences.length > 0);
  await failOnce();
  assert.equal(p.status().kind, 'waiting');
  assert.equal(p.status().detail, 'The connection to the GPU was lost. Trying again shortly.');
  assert(p.engines[0].closed);
  p.advance(1900); p.poll(); await feed(20);
  assert.equal(p.engines.length, 1);
  p.advance(100); p.poll(); await feed(20);
  assert.equal(p.engines.length, 2);
  p.poll();
  assert.equal(p.status().kind, 'running');

  // The second retry waits longer, and a third failure stays.
  await failOnce();
  assert.equal(p.status().kind, 'waiting');
  p.advance(2000); p.poll(); await feed(20);
  assert.equal(p.engines.length, 2);
  p.advance(8000); p.poll(); await feed(20);
  assert.equal(p.engines.length, 3);
  await failOnce();
  assert.equal(p.status().kind, 'error');
  assert.equal(p.status().detail, 'The connection to the GPU was lost.');
  p.advance(60000); p.poll(); await feed(20);
  assert.equal(p.engines.length, 3);
  assert(p.engines.every(engine => engine.closed) && p.frames.every(frame => frame.closed));

  // A retry that played for a while succeeded: the next failure starts over.
  const q = await player(60, {}, true, {hz: 60});
  let m = 0;
  const play = async count => {
    for (let i = 0; i < count; i++) { q.frame(Math.round(m++ * 1e6 / 30)); await settle(); }
  };
  const lose = async () => { q.faults.inference = Error('lost'); await play(2); q.faults.inference = null; };
  await play(20); await lose();
  q.advance(2000); q.poll(); await play(20); q.poll();
  assert.equal(q.status().kind, 'running');
  await play(20); q.advance(30001); q.poll();
  await lose();
  q.advance(2000); q.poll(); await play(20);
  assert.equal(q.engines.length, 3);
});

test('a failure that trying again cannot change is shown at once and not retried', async () => {
  const p = await player(60, {}, true, {hz: 60});
  const feed = async () => {
    for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  };
  p.faults.create = Object.assign(Error('The video is larger than this GPU allows.'), {permanent: true});
  await feed();
  assert.equal(p.status().kind, 'error');
  assert.equal(p.status().detail, 'The video is larger than this GPU allows.');
  p.advance(60000); p.poll(); await feed();
  assert.equal(p.status().kind, 'error');
  assert.equal(p.faults.creates, 1);
});

test('frames that cannot be read and HDR video are not retried', async () => {
  const feed = async p => {
    for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  };
  const blocked = await player(60, {}, true, {hz: 60});
  blocked.faults.draw = Object.assign(Error('tainted'), {name: 'SecurityError'});
  await feed(blocked);
  assert.equal(blocked.status().kind, 'error');
  assert.match(blocked.status().detail, /cross-origin/);
  blocked.faults.draw = null;
  blocked.advance(60000); blocked.poll(); await feed(blocked);
  assert.equal(blocked.status().kind, 'error');
  assert(blocked.engines.length === 1 && blocked.engines[0].closed);

  const hdr = await player(60, {}, true, {hz: 60});
  hdr.faults.transfer = 'pq';
  await feed(hdr);
  assert.equal(hdr.status().kind, 'original');
  assert.match(hdr.status().detail, /HDR/);
  hdr.advance(60000); hdr.poll(); await feed(hdr);
  assert.equal(hdr.status().kind, 'original');
  assert.equal(hdr.engines.length, 0);
});

test('a site the user turned off is left alone, and other sites do not restart playback', async () => {
  const off = await player(60, {disabledSites: ['example.test']});
  off.poll();
  assert.equal(off.status().kind, 'off');
  assert.match(off.status().detail, /this site/);
  assert.equal(off.status().site, 'example.test');
  assert.equal(off.activity().searches, 0);
  off.change('disabledSites', []);
  for (let i = 0; i < 20; i++) { off.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert(off.activity().searches > 0 && off.inferences.length > 0);
  assert.equal(off.outputs.length, 1);
  off.change('disabledSites', ['other.test']);
  for (let i = 20; i < 24; i++) { off.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert.equal(off.outputs.length, 1);
  const searches = off.activity().searches;
  off.change('disabledSites', ['other.test', 'example.test']);
  off.poll(); await settle();
  assert.equal(off.status().kind, 'off');
  assert.equal(off.activity().searches, searches);
  assert(off.engines[0].closed && off.frames.every(frame => frame.closed));

  // A player in a frame belongs to the site of the page that embeds it.
  const embedded = await player(60, {disabledSites: ['top.test']}, true, null, ['https://middle.test', 'https://top.test']);
  assert.equal(embedded.status().kind, 'off');
  assert.equal(embedded.status().site, 'top.test');
  const elsewhere = await player(60, {disabledSites: ['example.test']}, true, null, ['https://top.test']);
  assert.equal(elsewhere.status().site, 'top.test');
  assert.notEqual(elsewhere.status().kind, 'off');

  // Without opt-in the page's address is not read at all.
  const idle = await player(60, {disabledSites: ['example.test']}, false);
  assert.equal(idle.status().site, undefined);
  assert.deepEqual(idle.activity(), {searches: 0, urlReads: 0});
});

test('a live stream plays the original', async () => {
  const p = await player(60);
  p.source.srcObject = new p.MediaStream();
  p.poll();
  for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert.equal(p.status().kind, 'original');
  assert.match(p.status().detail, /live stream/);
  assert.equal(p.engines.length, 0);
  p.source.srcObject = null;
  p.poll();
  for (let i = 20; i < 40; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert(p.inferences.length > 0);
});

// A 30 fps video interpolating on a measured display, for speed changes during playback, such
// as a press-and-hold at 2×. Each step of feed() is one source frame of media time.
async function speeding(hz, {gpu = false, platform, ...prefs} = {}) {
  const p = await player('auto', prefs, true, {hz, platform});
  p.faults.gpu = gpu;
  p.refresh();
  let n = 0;
  const feed = async (count, step = 1) => {
    for (let i = 0; i < count; i++) { p.frame(Math.round((n += step) * 1e6 / 30)); await settle(); }
  };
  const at = (k = 0) => Math.round((n + k) * 1e6 / 30);
  const speed = rate => { p.source.playbackRate = rate; p.event('ratechange'); };
  await feed(20);
  p.reveal();
  p.poll();
  assert.equal(p.status().kind, 'running');
  return {p, feed, speed, at};
}

test('a speed change the display has room for keeps the same engine, output and overlay', async () => {
  const {p, feed, speed} = await speeding(120);
  const view = p.views[0], creates = p.faults.creates;
  speed(2);
  speed(2); // The same speed again changes nothing.
  assert.deepEqual(p.outputs[0].rates, [2]);
  assert.equal(p.status().kind, 'running');
  assert.equal(p.status().playbackRate, 2);
  assert(Math.abs(p.status().targetFps - 60) < .01);
  const inferred = p.inferences.length;
  await feed(10);
  p.poll();
  assert(p.inferences.length >= inferred + 9);
  assert.equal(p.outputs.length, 1);
  assert.equal(p.engines.length, 1);
  assert.equal(p.faults.creates, creates);
  assert(view.shown && !view.closed && !p.outputs[0].signal.aborted);
  assert(!p.engines[0].closed);
});

test('a speed the display cannot show more frames at passes originals through, and release interpolates again', async () => {
  const {p, feed, speed, at} = await speeding(60);
  const view = p.views[0];
  speed(2);
  assert.deepEqual(p.outputs[0].rates, [2]);
  assert.equal(p.status().kind, 'original');
  assert.match(p.status().detail, /^A 60 Hz display .* the original's 30\.00 fps at 2× speed/);
  assert.equal(p.status().passThrough, 'speed');
  assert(Math.abs(p.status().targetFps - 30) < .01);
  const inferred = p.inferences.length, written = p.writes.length;
  // The callbacks see only some source frames at this speed: neither a fault nor a slower source.
  const from = at(1);
  await feed(6); await feed(6, 2);
  assert.equal(p.inferences.length, inferred);
  assert.equal(p.writes.length - written, 12);
  assert.equal(p.writes[written].time, from);
  assert(!p.engines[0].closed && view.shown && !view.closed);
  p.advance(1001); p.poll();
  assert.equal(p.status().kind, 'original');

  speed(1);
  assert.deepEqual(p.outputs[0].rates, [2, 1]);
  assert.equal(p.status().kind, 'running');
  assert.equal(p.status().passThrough, null);
  const before = p.writes.length, first = at(1), next = at(2);
  await feed(2);
  // A clean first pair: the original, then the frame between it and the next original.
  assert.deepEqual(p.writes.slice(before).map(write => write.time), [first, first + Math.round((next - first) / 2), next]);
  assert(p.inferences.length > inferred);
  p.advance(700);
  await feed(40);
  assert(Math.abs(p.status().inputFps - 30) < .001);
  assert.equal(p.outputs.length, 1);
  assert.equal(p.engines.length, 1);
  assert.equal(p.faults.creates, 1);
});

test('a display-limited Mac GPU stream lets the page present every original and resumes on a fresh draw', async () => {
  const {p, feed, speed, at} = await speeding(60, {gpu: true, platform: 'macOS'});
  const frames = p.gpuFrames[0], out = p.outputs[0], captured = frames.captures.length;
  const draws = p.faults.interpolatedDraws = frames.mids.length;
  const skipped = p.status().skipped;
  assert(p.status().visible);
  speed(2);
  assert.equal(out.suspends, 1);
  assert(frames.captures.every(frame => frame.closed));
  await feed(10, 2);
  p.advance(9000); p.poll();
  assert.equal(p.status().passThrough, 'speed');
  assert.equal(p.status().kind, 'original');
  assert.equal(p.status().visible, false);
  assert.equal(p.status().outputFps, undefined);
  assert.equal(p.status().lagMs, undefined);
  assert.equal(frames.captures.length, captured);
  assert(!p.engines[0].closed && !out.signal.aborted);

  speed(1);
  const start = at(1), end = at(2);
  await feed(1); p.reveal();
  assert(!p.status().visible, 'the last frame from before the hold must not reappear');
  assert.equal(frames.mids.length, draws);
  await feed(1);
  assert.equal(frames.mids.at(-1).timestamp, start + Math.round((end - start) / 2));
  p.faults.interpolatedDraws++;
  p.reveal(); // No monitor poll needed.
  assert(p.status().visible);
  assert.equal(p.status().skipped, skipped);
  assert.equal(p.status().kind, 'running');
  assert.equal(p.outputs.length, 1);
  assert.equal(p.engines.length, 1);
  assert.deepEqual(out.rates, [2, 1]);
});

test('a Mac speed hold that outlasts the grace period releases the suspended stream', async () => {
  const {p, feed, speed} = await speeding(60, {gpu: true, platform: 'macOS'});
  speed(2);
  p.advance(30001); p.poll(); await settle();
  assert(p.gpuFrames[0].closed && p.outputs[0].signal.aborted);
  assert(p.engines[0].closed);
  await feed(5);
  assert.equal(p.status().kind, 'original');
  speed(1); p.poll(); await feed(20); p.reveal();
  assert.equal(p.status().kind, 'running');
});

test('draws before a Mac speed hold cannot mask a stream that only draws originals on release', async () => {
  const {p, feed, speed} = await speeding(60, {gpu: true, platform: 'macOS'});
  p.faults.interpolatedDraws = p.gpuFrames[0].mids.length;
  speed(2);
  await feed(8);
  speed(1);
  for (let i = 0; i < 7; i++) {
    await feed(30);
    p.advance(1001); p.reveal(); p.poll();
    assert(!p.status().visible);
  }
  assert.equal(p.status().kind, 'original');
  assert.equal(p.status().detail, text()('originalTooSlow'));
});

test('a faster display, a direct track and non-Mac streams retain their existing speed paths', async () => {
  for (const [hz, platform, outputMode] of [[120, 'macOS', 'canvasVideo'], [60, 'macOS', 'lowLatency'],
    [60, 'Windows', 'canvasVideo']]) {
    const {p, feed, speed} = await speeding(hz, {gpu: true, platform, outputMode});
    const n = p.writes.length;
    speed(2); await feed(6);
    assert.equal(p.outputs[0].suspends, undefined);
    assert.equal(p.status().passThrough, hz === 120 ? null : 'speed');
    assert(p.status().visible && p.writes.length > n);
  }
});

test('quick speed flips neither rebuild playback nor count as strain', async () => {
  const {p, feed, speed} = await speeding(120, {gpu: true});
  // From here a strained second would lower the flow resolution of a busy GPU.
  p.faults.renderMs = 40;
  for (const rate of [2, 1, 2, 1, 2, 1]) {
    speed(rate);
    // Each switch costs frames on screen, as it may in the browser.
    p.faults.dropped = (p.faults.dropped ?? 0) + 1000;
    p.present(p.writes.length - 30);
    await feed(12);
    p.advance(400);
    p.poll();
  }
  p.present(null);
  for (let i = 0; i < 4; i++) { await feed(30); p.advance(1001); p.poll(); }
  assert.deepEqual(p.outputs[0].rates, [2, 1, 2, 1, 2, 1]);
  assert.equal(p.engines[0].gpu.level, 0);
  assert.equal(p.status().kind, 'running');
  assert.equal(p.outputs.length, 1);
  assert.equal(p.engines.length, 1);
  assert(!p.engines[0].closed);
});

test('a speed kept up past the grace period plays the original element, as when it starts at that speed', async () => {
  const {p, feed, speed} = await speeding(60);
  speed(2);
  await feed(10);
  p.advance(20000); p.poll();
  assert.equal(p.status().passThrough, 'speed');
  p.advance(10001); p.poll();
  assert(p.views[0].closed && p.outputs[0].signal.aborted);
  p.poll();
  await feed(4);
  await settle();
  assert.equal(p.status().kind, 'original');
  assert.match(p.status().detail, /at 2× speed/);
  assert(p.engines[0].closed);
  assert.equal(p.outputs.length, 1);
  // Back at 1×, playback starts again as it does today after a bypass.
  speed(1);
  p.poll();
  await feed(20);
  assert.equal(p.outputs.length, 2);
  assert(p.inferences.length > 0);
});

test('overload steps taken at a higher speed are undone on release, earlier ones kept', async () => {
  const p = await player(120, {rifeAutoOptimize: false}, true, {hz: 240});
  p.faults.gpu = true;
  p.faults.renderMs = 40;
  let us = 0;
  const feed = async count => {
    for (let i = 0; i < count; i++) { us += 1e6 / 30; p.frame(Math.round(us)); await settle(); }
  };
  const strain = async () => {
    p.faults.dropped = (p.faults.dropped ?? 0) + 1000;
    p.advance(1001);
    await feed(30);
    p.poll();
  };
  const speed = rate => { p.source.playbackRate = rate; p.event('ratechange'); };
  await feed(20);
  p.reveal();
  const engine = p.engines[0];
  await strain(); await strain();
  assert.equal(engine.gpu.level, 1);
  speed(2);
  await strain(); // This sample began as the speed changed and is not judged.
  assert.equal(engine.gpu.level, 1);
  await strain(); await strain();
  assert.equal(engine.gpu.level, 2);
  speed(1);
  assert.equal(engine.gpu.level, 1);
  assert.equal(p.outputs.length, 1);
  assert.equal(p.status().kind, 'running');
});

test('not keeping up at a higher speed passes originals through instead of giving up on the video', async () => {
  const {p, feed, second} = await monitored();
  const speed = rate => { p.source.playbackRate = rate; p.event('ratechange'); };
  // 1.5× from the speed menu, then a hold at 2×.
  speed(1.5);
  p.advance(31000);
  speed(2);
  await second(); // Settling after the change.
  let shown = p.writes.length;
  for (let i = 0; i < 3; i++) { p.present(shown += 40); await second(); }
  assert.equal(p.status().kind, 'original');
  assert.equal(p.status().detail, text()('originalAtSpeed', 2));
  assert.equal(p.status().passThrough, 'overload');
  assert(!p.engines[0].closed);
  p.present(null);
  const inferred = p.inferences.length;
  await feed(10);
  assert.equal(p.inferences.length, inferred);
  // The release restores the speed before the hold, not 1×.
  speed(1.5);
  assert.equal(p.status().kind, 'running');
  await feed(10);
  assert(p.inferences.length > inferred);
  assert.equal(p.outputs.length, 1);
  assert.equal(p.engines.length, 1);
  assert.deepEqual(p.outputs[0].rates, [1.5, 2, 1.5]);
});

test('a long overload gives the player back to the page only until the previous speed returns', async () => {
  const {p, feed, second} = await monitored();
  const speed = rate => { p.source.playbackRate = rate; p.event('ratechange'); };
  speed(1.5);
  p.advance(31000);
  speed(2);
  await second();
  let shown = p.writes.length;
  for (let i = 0; i < 3; i++) { p.present(shown += 40); await second(); }
  assert.equal(p.status().passThrough, 'overload');
  p.present(null);
  p.advance(30001); await second(); await settle();
  assert.equal(p.status().kind, 'original');
  assert(p.engines[0].closed);
  speed(1.75); p.poll(); await feed(20);
  assert.equal(p.engines.length, 1);
  speed(1.5);
  await feed(30); p.poll();
  assert.equal(p.status().kind, 'running');
  assert.equal(p.engines.length, 2);
  assert.equal(p.outputs[1].playbackRate, 1.5);
});

// Use the real speed listener, controller and timers. A burst of missed refreshes forces
// one overload adjustment after two settled samples.
async function gpuPlayer(prefs = {}, inputFps = 30) {
  const p = await player(120, prefs, true, {hz: 240});
  p.faults.gpu = true;
  p.faults.renderMs = 40;
  let n = 0;
  const feed = async (count = inputFps) => {
    for (let i = 0; i < count; i++) { p.frame(Math.round(++n * 1e6 / inputFps)); await settle(); }
  };
  const strain = async (missed = 1000) => {
    p.faults.dropped = (p.faults.dropped ?? 0) + missed;
    p.advance(1001); await feed(); p.poll();
  };
  const speed = rate => { p.source.playbackRate = rate; p.event('ratechange'); };
  await feed(); p.reveal();
  return {p, feed, strain, speed};
}

// Drive the compositor independently of writes. A late display can show fewer
// frames than the target even if the queue reports no dropped frames.
async function automaticRife({hz = 240, inputFps = 24, ...prefs} = {}) {
  const {p, feed, speed} = await gpuPlayer(prefs, inputFps);
  p.display.hz = hz;
  p.refresh();
  let shown = p.writes.length;
  const second = async fps => {
    p.advance(1001);
    await feed(inputFps * p.source.playbackRate);
    p.present(shown += fps);
    p.poll();
  };
  return {p, feed, speed, second, gpu: p.engines[0].gpu};
}

test('RIFE defaults to automatic, adapts after two settled 2× samples and restores quality on release', async () => {
  const {p, feed, speed, second, gpu} = await automaticRife();
  assert.equal(p.engines[0].options.autoOptimize, true);
  assert.equal(p.status().rifeOptimizationLevel, 0);
  assert(Math.abs(p.status().refreshHz - 240) < 0.01);
  speed(2);
  await second(155); // The change of rate is still settling.
  await second(155);
  assert.equal(gpu.optimizationLevel, 0);
  await second(155);
  assert.equal(gpu.optimizationLevel, 1);
  // The panel reflects the settings used to draw, not a pending request.
  assert.equal(p.status().rifeOptimizationLevel, 0);
  await feed(1);
  assert.equal(p.status().rifeOptimizationLevel, 1);
  assert.equal(p.status().rifeSharedMotion, true);
  speed(1);
  await feed(1);
  assert.equal(p.status().rifeOptimizationLevel, 0);
  assert.equal(p.status().rifeSharedMotion, false);
  assert.equal(p.outputs.length, 1);
  assert.equal(p.engines.length, 1);
  assert.equal(p.status().steps, 5);
});

test('automatic RIFE changes one stage at a time and recovers after twelve healthy seconds per stage', async () => {
  const {p, second, gpu} = await automaticRife();
  await second(120); // Initial lead measurement.
  for (const level of [1, 2, 3]) {
    await second(90);
    assert.equal(gpu.optimizationLevel, level - 1);
    await second(90);
    assert.equal(gpu.optimizationLevel, level);
    assert.equal(gpu.level, 0);
  }
  for (const level of [3, 2, 1]) {
    for (let i = 0; i < 11; i++) await second(120);
    assert.equal(gpu.optimizationLevel, level);
    await second(120);
    assert.equal(gpu.optimizationLevel, level - 1);
  }
  assert.equal(p.status().steps, 5);
  assert.deepEqual(p.stored, []);
});

test('releasing a speed hold undoes only the extra RIFE adjustments made at speed', async () => {
  const {p, feed, speed, second, gpu} = await automaticRife();
  await second(120); await second(90); await second(90);
  assert.equal(gpu.optimizationLevel, 1);
  speed(2);
  await second(150); await second(150); await second(150);
  assert.equal(gpu.optimizationLevel, 2);
  speed(1);
  await feed(1);
  assert.equal(p.status().rifeOptimizationLevel, 1);
  assert.equal(p.status().rifeSharedMotion, true);
});

test('a saturated slower display or an isolated dip does not lower RIFE quality', async () => {
  const {p, speed, second, gpu} = await automaticRife({hz: 120});
  speed(2);
  assert(Math.abs(p.status().refreshHz - 120) < 0.01);
  for (const fps of [120, 120, 120, 90, 120, 90, 120]) {
    p.faults.dropped = (p.faults.dropped || 0) + 120;
    await second(fps);
    assert.equal(gpu.optimizationLevel, 0);
    assert.equal(gpu.level, 0);
  }
  assert.equal(p.status().steps, 5);
});

test('opting out restores manual RIFE choices and removing the opt-out enables automatic mode again', async () => {
  const {p, feed} = await gpuPlayer({rifeAutoOptimize: false, rifePerFrameMotion: false, rifeSceneDetection: false}, 24);
  assert.equal(p.engines[0].gpu.batchSize, 1);
  assert.equal(p.status().rifeOptimizationLevel, undefined);
  p.change('rifeAutoOptimize', true);
  await feed();
  assert.equal(p.engines[1].options.autoOptimize, true);
  assert.equal(p.engines[1].gpu.batchSize, 4);
  p.change('rifeOverlayProtection', false);
  await feed();
  assert.equal(p.engines.length, 2);
  p.change('rifeAutoOptimize', false);
  await feed();
  assert.deepEqual(p.engines[2].options, {perFrameMotion: false, overlayProtection: false, sceneDetection: false});
  assert.equal(p.engines[2].gpu.batchSize, 1);
  assert.equal(p.status().rifeOptimizationLevel, undefined);
  p.change('rifeAutoOptimize', undefined);
  await feed();
  assert.equal(p.engines[3].options.autoOptimize, true);
  assert.equal(p.engines[3].gpu.batchSize, 4);
  assert.equal(p.status().rifeOptimizationLevel, 0);
  assert.deepEqual(p.stored, []);
});

test('automatic RIFE skips motion sharing for one intermediate and works on direct frames', async () => {
  const {p, second, gpu} = await automaticRife({inputFps: 60, outputMode: 'lowLatency'});
  assert.equal(p.gpuFrames.length, 0);
  await second(120); await second(90); await second(90);
  assert.equal(gpu.optimizationLevel, 2);
  assert.equal(gpu.shareMotion, false);
  for (let i = 0; i < 12; i++) await second(120);
  assert.equal(gpu.optimizationLevel, 0);
});

test('automatic RIFE does not adjust or restart an active VFG engine', async () => {
  const {p, second} = await automaticRife({interpolationEngine: 'vfg-small'});
  await second(120); await second(80); await second(80);
  assert.equal(p.status().rifeOptimizationLevel, undefined);
  p.change('rifeAutoOptimize', false);
  await second(80);
  assert.equal(p.engines.length, 1);
  assert(p.engines[0].isVfg && !p.engines[0].closed);
});

test('24 → 120 fps waits for two full samples of misses after the first output timing estimate', async () => {
  const {p, strain} = await gpuPlayer({}, 24);
  p.faults.renderMs = 1;
  p.faults.leadReadyAt = Infinity;
  await strain(24); await strain(24);
  assert.equal(p.status().steps, 5);
  p.faults.leadReadyAt = 2500;
  await strain(24); // The third sample straddles the estimate.
  await strain(24);
  assert.equal(p.status().steps, 5);
  assert.equal(p.outputs.length, 1);
  await strain(24);
  assert.equal(p.status().steps, 4);
});

test('a missing timing estimate protects only the first four seconds from drop-driven reductions', async () => {
  const {p, strain} = await gpuPlayer({}, 24);
  p.faults.renderMs = 1;
  p.faults.leadReadyAt = Infinity;
  for (let i = 0; i < 5; i++) await strain(24);
  assert.equal(p.status().steps, 5);
  await strain(24);
  assert.equal(p.status().steps, 4);
});

test('a busy GPU still lowers flow resolution while the initial output wait is being measured', async () => {
  const {p, strain} = await gpuPlayer({rifeAutoOptimize: false}, 24);
  p.faults.leadReadyAt = Infinity;
  await strain(24); await strain(24);
  assert.equal(p.engines[0].gpu.level, 1);
  assert.equal(p.status().steps, 5);
});

test('output slower than the original still lowers the multiple during timing calibration', async () => {
  const {p, strain} = await gpuPlayer({rifeAutoOptimize: false}, 24);
  p.faults.renderMs = 1;
  p.faults.leadReadyAt = Infinity;
  await strain(0); // Establish the presentation count.
  let shown = p.writes.length;
  for (let i = 0; i < 2; i++) {
    p.present(shown += 12);
    await strain(0);
  }
  assert.equal(p.status().steps, 4);
});

test('a speed hold restores only the active engine’s own flow adjustments', async () => {
  const {p, feed, strain, speed} = await gpuPlayer({rifeAutoOptimize: false});
  await strain(); await strain();
  assert.equal(p.engines[0].gpu.level, 1);
  speed(2);
  p.change('interpolationEngine', 'vfg-small');
  p.advance(700); await feed(); p.reveal();
  assert.equal(p.status().modelName, 'VFG Small');
  speed(1);
  assert.deepEqual(p.outputs.at(-1).rates, [1]);
  speed(2);
  p.change('interpolationEngine', 'rife');
  p.advance(700); await feed(); p.reveal();
  await strain(); await strain();
  assert.equal(p.engines.at(-1).gpu.level, 1);
  speed(1);
  assert.equal(p.engines.at(-1).gpu.level, 0);
  assert.deepEqual(p.outputs.at(-1).rates, [1]);
});

test('a slower monitor can take over from an overload without losing the next speed change', async () => {
  const p = await player('auto', {}, true, {hz: 240});
  p.refresh();
  let n = 0;
  const feed = async () => {
    for (let i = 0; i < 45; i++) { p.frame(Math.round(++n * 1e6 / 45)); await settle(); }
    p.advance(1001); p.poll(); p.refresh();
  };
  const speed = rate => { p.source.playbackRate = rate; p.event('ratechange'); };
  await feed();
  speed(1.5); p.advance(31000);
  speed(2); await feed();
  let shown = p.writes.length;
  for (let i = 0; i < 3; i++) { p.present(shown += 25); await feed(); }
  assert.equal(p.status().passThrough, 'overload');
  p.present(null);
  p.display.hz = 60;
  for (let i = 0; i < 3; i++) { p.advance(5000); await feed(); }
  speed(1.5);
  assert.equal(p.status().passThrough, 'speed');
  p.advance(31000); await feed(); await settle();
  assert.equal(p.status().kind, 'original');
  speed(1); await feed(); await feed();
  assert.equal(p.status().kind, 'running');
});

test('a flow change failure does not interrupt rate propagation or the retry timer', async () => {
  const {p, strain, speed} = await gpuPlayer({rifeAutoOptimize: false});
  speed(2);
  await strain(); await strain(); await strain();
  assert.equal(p.engines[0].gpu.level, 1);
  p.engines[0].gpu.setLevel = () => { throw Error('device lost'); };
  speed(1);
  assert.deepEqual(p.outputs[0].rates, [2, 1]);
  await settle();
  const active = await gpuPlayer({rifeAutoOptimize: false});
  await active.strain();
  active.p.engines[0].gpu.setLevel = () => { throw Error('device lost'); };
  await active.strain();
  assert.equal(active.p.status().kind, 'waiting');
  assert.match(active.p.status().detail, /device lost/);
  active.p.advance(2000); active.p.poll(); await active.feed(); active.p.poll();
  assert.equal(active.p.status().kind, 'running');
  assert.equal(active.p.engines.length, 2);
});

test('a drop cap survives a pause but a new target, mode, engine or power cycle re-evaluates it', async () => {
  for (const [key, value] of [['targetFps', 180], ['outputMode', 'lowLatency'],
    ['interpolationEngine', 'vfg-small'], ['interpolationEnabled', false]]) {
    const {p, strain, feed, speed} = await gpuPlayer({rifeAutoOptimize: false});
    p.faults.renderMs = 1;
    await strain(); await strain(); await settle();
    assert(Math.abs(p.status().targetFps - 90) < .01);
    p.source.paused = true; p.event('pause'); await settle();
    p.source.paused = false; p.event('playing'); await settle(); await feed();
    assert(Math.abs(p.status().targetFps - 90) < .01);
    speed(2);
    p.change(key, value);
    if (key === 'interpolationEnabled') p.change(key, true);
    p.advance(700); await feed();
    speed(1); p.advance(700); await feed();
    assert(Math.abs(p.status().targetFps - (key === 'targetFps' ? 180 : 120)) < .01, key);
  }
});

test('only a deferred VFG inference error retries with RIFE and a stale error cannot stop it', async () => {
  const {p, feed} = await gpuPlayer({interpolationEngine: 'vfg-high'});
  const reject = p.outputs[0].onError;
  const failure = Object.assign(Error('model failed'), {vfgInference: true});
  reject(failure);
  await feed(); p.reveal();
  assert.equal(p.status().modelName, 'Practical-RIFE v4.25');
  assert.equal(p.status().engineFallback, text()('vfgFailed'));
  reject(failure);
  assert.equal(p.status().kind, 'running');
  assert.equal(p.faults.vfgCreates, 1);
  const other = await gpuPlayer({interpolationEngine: 'vfg-small'});
  other.p.outputs[0].onError(Error('stream failed'));
  assert.equal(other.p.status().kind, 'waiting');
  assert.match(other.p.status().detail, /stream failed/);
});

test('accepted interpolations do not cover the source until the canvas actually draws one', async () => {
  const p = await player(60, {}, true, {hz: 120});
  p.faults.gpu = true;
  p.faults.interpolatedDraws = 0;
  for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  p.reveal(); p.poll();
  assert(p.gpuFrames[0].mids.length > 0);
  assert.equal(p.status().kind, 'warming');
  assert.equal(p.status().generated, 0);
  p.faults.interpolatedDraws = 1;
  p.frame(666667); await settle(); p.reveal();
  assert.equal(p.status().kind, 'running');
  assert.equal(p.status().generated, 1);
});

test('a stream that stops drawing interpolations can recover after a short gap or a speed hold', async () => {
  for (const prefs of [{}, {rifeAutoOptimize: false}]) {
    const {p, feed, speed} = await speeding(240, {gpu: true, ...prefs});
    p.faults.interpolatedDraws = 10;
    const sample = async () => { await feed(30 * p.source.playbackRate); p.advance(1001); p.poll(); };
    speed(2);
    await sample(); // The rate is settling.
    await sample(); await sample();
    assert.equal(p.status().kind, 'running');
    p.faults.interpolatedDraws++;
    await sample();
    assert.equal(p.status().kind, 'running');
    if (prefs.rifeAutoOptimize !== false) {
      // One intermediate per pair. First skip overlay protection, then
      // scene detection, before measuring sustained failure at that level.
      assert.equal(p.status().rifeOptimizationLevel, 2);
      await sample(); await sample();
      assert.equal(p.engines[0].gpu.optimizationLevel, 3);
      assert.equal(p.status().passThrough, null);
    }
    await sample(); await sample(); await sample();
    assert.equal(p.status().passThrough, 'overload');
    speed(1);
    p.faults.interpolatedDraws++;
    await sample();
    assert.equal(p.status().kind, 'running');
    assert.equal(p.engines.length, 1);
  }
});

test('a hold before the first interpolation is drawn cannot permanently disable normal playback', async () => {
  for (const automatic of [false, true]) {
    const p = await player(automatic ? 'auto' : 60, {}, true, {hz: 60});
    p.faults.gpu = true;
    p.faults.interpolatedDraws = 0;
    p.refresh();
    let n = 0;
    const feed = async () => {
      for (let i = 0; i < 30; i++) { p.frame(Math.round(++n * 1e6 / 30)); await settle(); }
      p.advance(1001); p.poll();
    };
    await feed();
    p.source.playbackRate = 2; p.event('ratechange');
    for (let i = 0; i < 7; i++) await feed();
    assert.equal(p.status().kind, 'original');
    p.source.playbackRate = 1; p.event('ratechange'); p.poll();
    p.faults.interpolatedDraws = 1;
    await feed(); await feed();
    assert.equal(p.status().kind, 'running');
  }
});

test('a manual target still measures a changed display for the stats panel without retargeting', async () => {
  const {p, feed} = await speeding(240, {gpu: true});
  p.change('statsOverlay', true);
  p.change('targetFps', 120);
  await feed(10); p.reveal();
  const outputs = p.outputs.length;
  p.display.hz = 60;
  for (let i = 0; i < 3; i++) {
    p.advance(5100); await feed(30); p.poll(); p.refresh();
  }
  assert(Math.abs(p.status().refreshHz - 60) < .01);
  assert(Math.abs(p.status().targetFps - 120) < .01);
  assert.equal(p.outputs.length, outputs);
});

test('a speed change while the output starts reaches it once it exists', async () => {
  const p = await player('auto', {}, true, {hz: 120});
  p.refresh();
  let release;
  p.faults.outputWait = new Promise(resolve => { release = resolve; });
  for (let i = 0; i < 12; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert.equal(p.outputs.length, 1);
  assert.equal(p.outputs[0].playbackRate, 1);
  p.source.playbackRate = 2; p.event('ratechange');
  p.faults.outputWait = null;
  release(); await settle(); await settle();
  assert.deepEqual(p.outputs[0].rates, [2]);
  for (let i = 12; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert(p.inferences.length > 0);
});

test('a speed of zero or less, a pause and a seek still end the session', async () => {
  const {p, speed} = await speeding(120);
  speed(0);
  assert.equal(p.status().detail, text()('forwardOnly'));
  assert(p.views[0].closed && p.outputs[0].signal.aborted);
  await settle();
  assert(p.engines[0].closed);

  for (const [key, event] of [['paused', 'pause'], ['seeking', 'seeking']]) {
    const s = await speeding(120);
    s.speed(2);
    s.p.source[key] = true; s.p.event(event);
    assert(s.p.outputs[0].signal.aborted && s.p.views[0].closed);
    // A speed change after the teardown, as a new source resets it, reaches nothing.
    s.speed(1);
    assert.deepEqual(s.p.outputs[0].rates, [2]);
    assert.equal(s.p.status().kind, 'waiting');
  }
});

test('a speed that comes down while playback is parked restores the next session\'s overload steps', async () => {
  const p = await player(120, {rifeAutoOptimize: false}, true, {hz: 240});
  p.faults.gpu = true;
  p.faults.renderMs = 40;
  let us = 0;
  const feed = async count => {
    for (let i = 0; i < count; i++) { us += 1e6 / 30; p.frame(Math.round(us)); await settle(); }
  };
  const strain = async () => {
    p.faults.dropped = (p.faults.dropped ?? 0) + 1000;
    p.advance(1001);
    await feed(30);
    p.poll();
  };
  const speed = rate => { p.source.playbackRate = rate; p.event('ratechange'); };
  await feed(20);
  p.reveal();
  const engine = p.engines[0];
  speed(2);
  await strain(); await strain(); await strain();
  assert.equal(engine.gpu.level, 1);
  // Paused mid-hold, and released while no session runs.
  p.source.paused = true; p.event('pause'); await settle();
  speed(1);
  p.source.paused = false; p.event('playing'); await settle();
  await feed(10);
  assert.equal(p.outputs.length, 2);
  assert.equal(p.engines.length, 1);
  assert.equal(engine.gpu.level, 0);
  // No record is left over: a level lowered at 1× is kept through the next hold and release.
  p.reveal();
  await strain(); await strain();
  assert.equal(engine.gpu.level, 1);
  speed(2);
  speed(1);
  assert.equal(engine.gpu.level, 1);
});

test('after the grace period at a speed whose frames the callbacks skip, the original holds until release', async () => {
  const {p, feed, speed} = await speeding(60);
  speed(2);
  // From here the callbacks see every other source frame and count it as one: read alone, the
  // source would be 15 fps, which at 2× would no longer look limited on a 60 Hz display.
  await feed(20, 2);
  p.advance(30001); p.poll(); await settle();
  assert(p.views[0].closed && p.outputs[0].signal.aborted);
  assert(p.engines[0].closed);
  for (let i = 0; i < 5; i++) { await feed(30, 2); p.advance(1001); p.poll(); await settle(); }
  assert.equal(p.status().kind, 'original');
  assert.match(p.status().detail, /the original's 30\.00 fps at 2× speed/);
  assert.equal(p.engines.length, 1);
  assert.equal(p.outputs.length, 1);
  assert.equal(p.views.length, 1);

  // The release restarts once, with the cadence from before the speed-up. Samples in the window
  // after the change, here again every other frame, do not restart it again.
  speed(1);
  await settle();
  assert.equal(p.outputs.length, 2);
  await feed(12, 2);
  p.advance(700);
  await feed(40);
  p.poll();
  assert.equal(p.outputs.length, 2);
  assert.equal(p.engines.length, 2);
  assert(Math.abs(p.status().inputFps - 30) < .001);
  assert(Math.abs(p.status().targetFps - 60) < .01);
});

test('a temporary speed-up keeps the cadence measured before it; a speed kept past the grace period is measured', async () => {
  const {p, feed, speed} = await speeding(120);
  speed(2);
  p.advance(700);
  // Callbacks that see every other source frame, as Chromium may deliver them at a higher speed.
  await feed(40, 2);
  p.poll();
  assert.equal(p.outputs.length, 1);
  assert.equal(p.engines.length, 1);
  assert(Math.abs(p.status().inputFps - 30) < .001);
  assert.equal(p.status().kind, 'running');
  // Past the grace period the speed counts as chosen: a source that now really is 15 fps retargets.
  p.advance(30001);
  await feed(40, 2);
  assert(Math.abs(p.status().inputFps - 15) < .001);
  assert(Math.abs(p.status().targetFps - 30) < .01);
});

// A source whose callbacks the test steps one at a time, with media steps in source intervals.
async function stepped(fps) {
  const p = await player('auto');
  let us = 0;
  const step = async (intervals = 1, rate = fps) => { us += intervals * 1e6 / rate; p.frame(Math.round(us)); await settle(); };
  for (let i = 0; i < 40; i++) await step();
  assert.equal(p.outputs.length, 1);
  assert(Math.abs(p.status().inputFps - fps) < .01);
  // The number of callbacks at another rate until playback retargets, or null.
  const until = async (rate, limit = 80) => {
    const outputs = p.outputs.length;
    for (let i = 1; i <= limit; i++) {
      await step(1, rate);
      if (p.outputs.length > outputs) return i;
    }
    return null;
  };
  return {p, step, until};
}

test('a burst of source frames dropped before composition does not retarget playback', async () => {
  const {p, step} = await stepped(120);
  // Chromium drops frames while a new output starts up: long media steps, each counted as one frame.
  for (const intervals of [2, 1, 3, 1, 2, 1, 4]) await step(intervals);
  for (let i = 0; i < 40; i++) await step();
  assert.equal(p.outputs.length, 1);
  assert.equal(p.engines.length, 1);
  assert(Math.abs(p.status().inputFps - 120) < .01);
  assert(Math.abs(p.status().targetFps - 240) < .01);
});

test('a slower cadence retargets once it persists for a window, a faster one at once', async () => {
  const slower = await stepped(120);
  const after = await slower.until(60);
  // Before the rule this took 13 callbacks; now one more window of 12 samples.
  assert(after >= 20 && after <= 28, String(after));
  for (let i = 0; i < 40; i++) await slower.step(1, 60);
  assert.equal(slower.p.outputs.length, 2);
  assert(Math.abs(slower.p.status().inputFps - 60) < .01);
  assert(Math.abs(slower.p.status().targetFps - 120) < .01);

  const faster = await stepped(60);
  const sooner = await faster.until(120);
  // As before the rule: a full window of the new rate, at the next 4-sample estimate step.
  assert(sooner !== null && sooner <= 13, String(sooner));
  assert(Math.abs(faster.p.status().inputFps - 120) < .01);
});

test('the stats panel is off by default and never made', async () => {
  const {p, second} = await monitored();
  await second();
  p.statsTick();
  assert.equal(p.panels.length, 0);
});

test('turning the stats panel on shows it over the watched video without restarting playback', async () => {
  const {p, second} = await monitored();
  const engine = p.engines[0], output = p.outputs[0], view = p.views.at(-1), before = p.status();
  p.change('statsOverlay', true);
  await settle();
  assert.equal(p.panels.length, 1);
  const panel = p.panels[0];
  assert.equal(panel.shown, p.source);
  assert.deepEqual(panel.calls, ['show', 'update']);
  assert.equal(typeof panel.options.text, 'function');
  // The same session plays on: no new engine, output or overlay, and the same state.
  assert.equal(p.engines.length, 1);
  assert.equal(p.outputs.length, 1);
  assert.equal(p.views.at(-1), view);
  assert(!engine.closed && !output.signal.aborted && !view.closed);
  assert.equal(p.status().kind, before.kind);
  assert.equal(p.status().detail, before.detail);
  await second();
  assert.equal(p.outputs.length, 1);

  // Off, then on again: the same panel hides and comes back, and playback is still undisturbed.
  p.change('statsOverlay', false);
  assert.equal(panel.calls.at(-1), 'hide');
  p.change('statsOverlay', true);
  assert.equal(p.panels.length, 1);
  assert.equal(panel.shown, p.source);
  assert(!output.signal.aborted && !engine.closed);

  // A setting that restarts the session leaves the panel where it is.
  const shows = panel.calls.filter(call => call === 'show').length;
  p.change('targetFps', 180);
  await second();
  assert(output.signal.aborted);
  assert.equal(p.outputs.length, 2);
  assert.equal(panel.calls.filter(call => call === 'show').length, shows);
  assert.equal(panel.shown, p.source);
});

test('stats arrive twice a second and when the state changes, and stop when hidden or turned off', async () => {
  const {p} = await monitored({statsOverlay: true});
  const panel = p.panels[0];
  let count = panel.updates.length;
  assert(count > 0);
  // The poll does not update the panel by itself; the half-second timer does.
  p.poll();
  assert.equal(panel.updates.length, count);
  assert(p.statsTick());
  assert.equal(panel.updates.length, ++count);
  assert.equal(panel.updates.at(-1).kind, 'running');
  // A new state is shown at once.
  p.source.paused = true;
  p.event('pause');
  assert.equal(panel.updates.length, ++count);
  assert.equal(panel.updates.at(-1).kind, 'waiting');
  // The poll then names what to do, and repeating that is no update.
  p.poll();
  assert.equal(panel.updates.at(-1).detail, text()('playToStart'));
  count = panel.updates.length;
  p.poll();
  assert.equal(panel.updates.length, count);

  p.setHidden(true);
  assert.equal(panel.calls.at(-1), 'hide');
  assert(!p.statsTick());
  p.setHidden(false);
  assert.equal(panel.shown, p.source);
  assert(p.statsTick());
  count = panel.updates.length;
  p.change('statsOverlay', false);
  assert.equal(panel.calls.at(-1), 'hide');
  assert(!p.statsTick());
  p.poll();
  assert.equal(panel.updates.length, count);
});

test('the panel\'s close button turns the setting off', async () => {
  const {p} = await monitored({statsOverlay: true});
  const panel = p.panels[0];
  panel.options.onClose();
  assert.equal(JSON.stringify(p.stored), '[{"statsOverlay":false}]');
  assert.equal(panel.calls.at(-1), 'hide');
  assert(!p.statsTick());
  p.change('statsOverlay', false);
  assert.equal(panel.calls.filter(call => call === 'hide').length, 1);
  assert.equal(p.status().kind, 'running');
});

test('the panel hides without a video, on leaving the page, and when the extension goes away', async () => {
  const {p} = await monitored({statsOverlay: true});
  const panel = p.panels[0];
  p.setVideo(null);
  p.poll();
  assert.equal(panel.calls.at(-1), 'hide');
  assert.equal(panel.shown, null);
  assert(!p.statsTick());
  p.setVideo(p.source);
  p.poll();
  assert.equal(panel.shown, p.source);

  await p.leave();
  assert.equal(panel.shown, null);
  assert(!p.statsTick());
  await p.back();
  assert.equal(panel.shown, p.source);

  p.invalidate();
  p.poll();
  assert.equal(panel.shown, null);
  assert(!p.statsTick());
  assert.equal(p.panels.length, 1);
});

test('the stats carry the multiple, the refresh rate, output counters and the size on screen', async () => {
  const p = await player('auto', {statsOverlay: true}, true, {hz: 120});
  p.faults.gpu = true;
  p.window.devicePixelRatio = 1.5;
  p.refresh();
  for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  p.reveal();
  p.poll();
  const status = p.status();
  assert.equal(status.kind, 'running');
  assert.equal(status.steps, 2);
  assert(Math.abs(status.refreshHz - 120) < 0.5, String(status.refreshHz));
  assert.equal(status.skipped, 0);
  assert.equal(status.submitted, p.writes.length);
  assert.equal(status.dropped, 0);
  assert.equal(status.queue, 2);
  assert.deepEqual([status.modelWidth, status.modelHeight, status.flowLevels, status.flowLevel], [64, 32, 3, 0]);
  assert.equal(status.hdr, false);

  const panel = p.panels[0];
  p.statsTick();
  let shown = panel.updates.at(-1);
  assert.equal(shown.steps, 2);
  assert.equal(shown.screen, 'window');
  assert.equal(shown.covering, true);
  assert.equal(shown.blocker, '');
  assert.deepEqual([shown.shownWidth, shown.shownHeight], [960, 540]);
  assert.deepEqual([shown.width, shown.height], [64, 64]);

  p.document.fullscreenElement = {};
  p.statsTick();
  assert.equal(panel.updates.at(-1).screen, 'player');
  p.document.fullscreenElement = p.source;
  p.statsTick();
  assert.equal(panel.updates.at(-1).screen, 'video');

  // The controls in front of the fullscreen video: the source shows, and the panel says why.
  p.event('pointermove', {pointerType: 'mouse', clientY: 350});
  p.statsTick();
  shown = panel.updates.at(-1);
  assert.equal(shown.covering, false);
  assert.equal(shown.blocker, text()('toolbarControls'));
});

test('without a session the panel still says why, over the video considered', async () => {
  const p = await player(60, {statsOverlay: true});
  p.source.mediaKeys = {};
  p.poll();
  const panel = p.panels[0];
  assert.equal(panel.shown, p.source);
  const shown = panel.updates.at(-1);
  assert.equal(shown.kind, 'original');
  assert.equal(shown.detail, text()('protectedVideo'));
  assert.deepEqual([shown.screen, shown.width, shown.height, shown.covering], ['window', 64, 64, false]);
  assert.equal(shown.steps, undefined);

  const hdr = await player(60, {statsOverlay: true}, true, {hz: 60});
  hdr.faults.transfer = 'pq';
  for (let i = 0; i < 20; i++) { hdr.frame(Math.round(i * 1e6 / 30)); await settle(); }
  assert.equal(hdr.panels[0].updates.at(-1).detail, text()('hdrOriginal'));
  assert.equal(hdr.panels[0].updates.at(-1).hdr, true);
  assert.equal(hdr.status().hdr, true);

  // Turned off altogether, nothing is searched for and no panel shows.
  const idle = await player(60, {statsOverlay: true}, false);
  assert.equal(idle.panels.length, 0);
  assert.deepEqual(idle.activity(), {searches: 0, urlReads: 0});
});

test('a site turned off runs nothing for the stats panel, and shows none', async () => {
  const off = await player(60, {disabledSites: ['example.test'], statsOverlay: true});
  off.poll();
  assert(!off.statsTick());
  off.change('statsOverlay', false);
  off.change('statsOverlay', true);
  off.poll();
  assert(!off.statsTick());
  assert.equal(off.status().kind, 'off');
  assert.equal(off.activity().searches, 0);
  assert.equal(off.panels.length, 0);
  assert.equal(off.outputs.length, 0);
});

test('turning the site off hides the stats panel, and turning it on shows it again', async () => {
  const {p} = await monitored({statsOverlay: true});
  const panel = p.panels[0];
  assert.equal(panel.shown, p.source);
  p.change('disabledSites', ['example.test']);
  assert.equal(panel.calls.at(-1), 'hide');
  assert.equal(panel.shown, null);
  assert(!p.statsTick());
  const searches = p.activity().searches;
  p.poll();
  assert.equal(p.activity().searches, searches);
  assert.equal(panel.shown, null);

  p.change('disabledSites', []);
  assert.equal(panel.shown, p.source);
  assert(p.statsTick());
  assert.equal(p.panels.length, 1);
});

test('playback runs as before where the stats panel script is missing', async () => {
  const p = await player(60, {statsOverlay: true}, true, null, null, {statsPanel: false});
  for (let i = 0; i < 20; i++) { p.frame(Math.round(i * 1e6 / 30)); await settle(); }
  p.poll();
  assert(p.inferences.length > 0);
  assert(!p.statsTick());
  p.change('statsOverlay', false);
  p.change('statsOverlay', true);
  p.poll();
  assert.equal(p.outputs.length, 1);
  assert(!p.statsTick());
});
