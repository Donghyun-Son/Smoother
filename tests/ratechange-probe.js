// Loaded only by the temporary extension of tests/ratechange.cjs, just before playback.js.
// Records, with performance.now() timestamps (the page's own clock), what a viewer of the page
// would see while the page changes playbackRate: when the overlay covers the original, every
// frame each <video> presents, which presented output frames were interpolated, and when the
// extension builds or closes its views, outputs, GPU frames, engines and GPU devices. Every hook
// is optional: a missing global is reported in `hooks` instead of breaking the page.
(() => {
  'use strict';
  // Engines and playback keep stage timings while this is set. Pages never set it.
  globalThis.SmootherProfiling = true;
  // A registered script and the repair pass for open tabs can both load this file.
  if (globalThis.SmootherRatechangeProbe) {
    Object.assign(globalThis, globalThis.SmootherRatechangeProbe.globals);
    return;
  }
  const clock = () => performance.now();
  const limit = 250000;
  const events = [];
  // [now, expectedDisplayTime, mediaTimeUs, presentedFrames, playbackRate, lagMs, currentTimeMs]
  const sourceFrames = [];
  // [now, expectedDisplayTime, ptsUs, presentedFrames, generated tag 0/1, lagMs, outputId]
  // For the canvas the PTS is an estimate. Frames without callbacks have no tag.
  const outputFrames = [];
  // [now, generated 0/1, outputId, ptsUs]: frames the output accepted from playback.
  const writes = [];
  // [now, outputId, leadMs, dropped, submitted, queue, presented, interpolatedDraws]: output counters,
  // read every few animation frames.
  const outputSamples = [];
  const hooks = {};
  const log = (type, data) => { if (events.length < limit) events.push({t: clock(), type, ...data}); };
  const ids = new WeakMap();
  let nextId = 0;
  const idOf = object => { if (!ids.has(object)) ids.set(object, ++nextId); return ids.get(object); };
  const pageVideo = () => document.querySelector('video:not([data-native-rife-output])');
  const outputs = new Map();

  // Interpolated frames, as playback hands them to the output.
  const generated = new WeakSet();

  if (globalThis.SmootherGpuFrames?.create) {
    const original = globalThis.SmootherGpuFrames;
    globalThis.SmootherGpuFrames = {...original, create(...args) {
      const frames = original.create(...args), id = idOf(frames);
      log('frames-create', {id});
      return Object.create(frames, {
        interpolated: {value(...a) { const handle = frames.interpolated(...a); generated.add(handle); return handle; }},
        close: {value() { log('frames-close', {id}); return frames.close(); }}
      });
    }};
    hooks.gpuFrames = true;
  }

  function wrapEngine(engine, kind) {
    const id = idOf(engine);
    log('engine-ready', {id, kind, model: engine?.modelName});
    return Object.create(engine, {
      interpolate: {value: typeof engine.interpolate === 'function' ? async (...a) => {
        const frame = await engine.interpolate(...a);
        if (frame && typeof frame === 'object') generated.add(frame);
        return frame;
      } : engine.interpolate},
      close: {value() { log('engine-close', {id, kind}); return engine.close(); }}
    });
  }
  for (const [name, kind] of [['YTRifeEngine', 'rife'], ['SmootherVfgEngine', 'vfg']]) {
    const original = globalThis[name];
    if (!original?.create) continue;
    globalThis[name] = {...original, async create(...args) {
      log('engine-create', {kind});
      try { return wrapEngine(await original.create(...args), kind); }
      catch (error) { log('engine-failed', {kind, message: String(error?.message || error)}); throw error; }
    }};
    hooks[name] = true;
  }
  // A new GPU device is the expensive part of rebuilding an engine. Only calls from this
  // extension's isolated world reach this prototype.
  if (globalThis.GPUAdapter?.prototype?.requestDevice) {
    const request = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = function (...args) { log('device-request', {}); return request.apply(this, args); };
    hooks.requestDevice = true;
  }

  if (globalThis.NativeRifePresentation?.create) {
    const presentation = globalThis.NativeRifePresentation;
    globalThis.NativeRifePresentation = {...presentation, create(...args) {
      const view = presentation.create(...args), id = idOf(view);
      log('view-create', {id});
      const call = (name, fn) => ({value(...a) { const result = fn.apply(view, a); log('view-' + name, {id, visible: view.visible}); return result; }});
      return Object.create(view, {show: call('show', view.show), hide: call('hide', view.hide), close: call('close', view.close)});
    }};
    hooks.presentation = true;
  }

  if (globalThis.YTRifeNativeOutput?.create) {
    const original = globalThis.YTRifeNativeOutput;
    globalThis.YTRifeNativeOutput = {...original, async create(options) {
      let shown = null;
      const outer = options?.onPresented;
      const out = await original.create({...options, onPresented: info => { shown?.(info); return outer?.(info); }});
      const id = idOf(out), stats = () => { try { return out.stats(); } catch { return null; } };
      const mode = stats()?.outputMode || 'compatibility';
      const source = options.sourceVideo || pageVideo();
      const state = {id, mode, written: 0, generatedWritten: 0, closed: false, stats};
      outputs.set(id, state);
      log('output-create', {id, mode, fps: options.fps, inputFps: options.inputFps, playbackRate: options.playbackRate});
      const tagged = new Set(), order = [];
      let firstTimestamp = null;
      const record = (now, expected, pts, presented) => {
        if (state.closed || outputFrames.length >= limit) return;
        const lag = Number.isFinite(pts) && Number.isFinite(expected)
          ? source.currentTime * 1000 + (expected - now) * source.playbackRate - pts / 1000 : null;
        outputFrames.push([now, expected, pts, presented, tagged.has(pts) ? 1 : 0, lag, id]);
      };
      if (mode === 'canvasVideo') {
        shown = ({pts, now, expectedDisplayTime, presented}) => record(now, expectedDisplayTime, pts, presented);
      } else if (options.video?.requestVideoFrameCallback) {
        // The generated track keeps each written timestamp; MSE counts from the first one.
        const step = (now, meta) => {
          if (state.closed) return;
          const pts = Math.round(meta.mediaTime * 1e6) + (mode === 'lowLatency' ? 0 : firstTimestamp ?? 0);
          record(now, meta.expectedDisplayTime, pts, meta.presentedFrames);
          options.video.requestVideoFrameCallback(step);
        };
        options.video.requestVideoFrameCallback(step);
      }
      return Object.create(out, {
        write: {value(image, time, duration) {
          const accepted = out.write(image, time, duration);
          if (accepted) {
            firstTimestamp ??= time;
            state.written++;
            const isGenerated = generated.has(image);
            if (writes.length < limit) writes.push([clock(), isGenerated ? 1 : 0, id, Math.round(time)]);
            if (isGenerated) {
              state.generatedWritten++;
              tagged.add(Math.round(time));
              order.push(Math.round(time));
              if (order.length > 4096) tagged.delete(order.shift());
            }
          }
          return accepted;
        }},
        // Added with in-place rate changes; absent at older versions.
        ...(typeof out.setPlaybackRate === 'function' ? {setPlaybackRate: {value(rate, ...a) {
          log('output-rate', {id, rate});
          return out.setPlaybackRate(rate, ...a);
        }}} : {}),
        close: {value(...a) {
          if (!state.closed) {
            state.final = stats();
            state.closed = true;
            log('output-close', {id, written: state.written, generatedWritten: state.generatedWritten, stats: state.final});
          }
          return out.close(...a);
        }}
      });
    }};
    hooks.output = true;
  }

  // What the extension reports to its toolbar button: the state the popup would show.
  try {
    const runtime = chrome.runtime, connect = runtime.connect;
    runtime.connect = function (...args) {
      const port = connect.apply(runtime, args);
      if (args.find(arg => arg && typeof arg === 'object')?.name === 'smoother-toolbar') {
        const post = port.postMessage;
        port.postMessage = message => {
          log('state', {kind: message?.kind, detail: message?.detail, visible: message?.visible,
            inputFps: message?.inputFps, outputFps: message?.outputFps});
          return post.call(port, message);
        };
      }
      return port;
    };
    hooks.toolbarState = runtime.connect !== connect;
  } catch { hooks.toolbarState = false; }

  // Heuristic: at HEAD each playback session listens for 'emptied' on its source video.
  try {
    const listen = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, ...rest) {
      if (type === 'emptied' && this instanceof HTMLMediaElement && !this.hasAttribute('data-native-rife-output')) {
        log('session-listen', {});
      }
      return listen.call(this, type, ...rest);
    };
    hooks.sessionListen = true;
  } catch { hooks.sessionListen = false; }

  // Errors that reach this world's global handlers (the DevTools log in ratechange.cjs sees the rest).
  window.addEventListener('error', event => log('error', {message: String(event.message), source: event.filename,
    line: event.lineno}));
  window.addEventListener('unhandledrejection', event => log('rejection',
    {message: String(event.reason?.stack || event.reason?.message || event.reason)}));

  // What is on screen, from the DOM alone: the overlay covers the original while a host of
  // the presentation is in the document with a non-zero opacity.
  let overlay = {visible: false, host: null};
  function readOverlay() {
    let visible = false, host = null;
    for (const element of document.querySelectorAll('[data-native-rife-output]')) {
      if (!element.isConnected || element.tagName === 'VIDEO' || element.tagName === 'CANVAS') continue;
      host = idOf(element);
      if (Number(getComputedStyle(element).opacity) > 0) visible = true;
    }
    const source = pageVideo();
    const sourceOpacity = source ? Number(getComputedStyle(source).opacity) : null;
    if (visible !== overlay.visible || host !== overlay.host) {
      log('overlay', {visible, host, sourceOpacity});
      overlay = {visible, host};
    }
  }
  new MutationObserver(readOverlay).observe(document.documentElement,
    {subtree: true, childList: true, attributes: true, attributeFilter: ['style']});

  // Every frame the page's own video presents, whether or not it is covered.
  let watchedSource = null;
  function watchSource(video) {
    watchedSource = video;
    const step = (now, meta) => {
      if (watchedSource !== video) return;
      if (sourceFrames.length < limit) {
        sourceFrames.push([now, meta.expectedDisplayTime, Math.round(meta.mediaTime * 1e6), meta.presentedFrames,
          video.playbackRate, video.currentTime * 1000 + (meta.expectedDisplayTime - now) * video.playbackRate - meta.mediaTime * 1000,
          video.currentTime * 1000]);
      }
      video.requestVideoFrameCallback(step);
    };
    video.requestVideoFrameCallback(step);
  }

  // The display's refresh rate, by playback.js's method (animation frames on a grid of refreshes).
  function refreshPeriod(times) {
    const last = times.length - 1, start = times[0];
    let period, least = Infinity;
    for (let refreshes = last; refreshes <= 4 * last; refreshes++) {
      const candidate = (times[last] - start) / refreshes;
      let error = 0;
      for (const time of times) { const n = (time - start) / candidate; error += (n - Math.round(n)) ** 2; }
      if (error < least / 2) { least = error; period = candidate; }
    }
    let sn = 0, st = 0, snn = 0, snt = 0;
    for (const time of times) { const t = time - start, n = Math.round(t / period); sn += n; st += t; snn += n * n; snt += n * t; }
    return (times.length * snt - sn * st) / (times.length * snn - sn * sn);
  }
  let rafTimes = [], lastRefresh = -Infinity, frames = 0;
  function frame(time) {
    const video = pageVideo();
    if (video && video !== watchedSource && video.requestVideoFrameCallback) watchSource(video);
    readOverlay();
    if (++frames % 4 === 0 && outputSamples.length < limit) {
      for (const state of outputs.values()) {
        if (state.closed) continue;
        const stats = state.stats();
        if (stats) outputSamples.push([time, state.id, stats.leadMs ?? null, stats.dropped ?? null, stats.submitted ?? null,
          stats.queue ?? null, stats.presented ?? null, stats.interpolatedDraws ?? null]);
      }
    }
    if (time - lastRefresh > 5000) {
      if (rafTimes.length && time - rafTimes.at(-1) > 250) rafTimes = [];
      rafTimes.push(time);
      if (rafTimes.length >= 14 && time - rafTimes[0] >= 300) {
        const hz = 1000 / refreshPeriod(rafTimes);
        if (hz >= 20 && hz <= 500) log('refresh', {hz});
        rafTimes = [];
        lastRefresh = time;
      }
    }
    requestAnimationFrame(frame);
  }
  if (window === window.top) requestAnimationFrame(frame);

  function outputTotals() {
    const list = [];
    for (const state of outputs.values()) {
      list.push({id: state.id, mode: state.mode, written: state.written, generatedWritten: state.generatedWritten,
        closed: state.closed, stats: state.closed ? state.final : state.stats()});
    }
    return list;
  }
  chrome.runtime.onMessage.addListener((message, _, reply) => {
    if (message?.type === 'smoother-ratechange-summary') {
      const now = clock();
      const recent = outputFrames.filter(row => row[4] && row[0] > now - 1000).length;
      const built = events.filter(e => ['view-create', 'output-create', 'session-listen'].includes(e.type)).at(-1);
      reply({now, overlayVisible: overlay.visible, generatedLastSecond: recent, sourceFrames: sourceFrames.length,
        sinceLastBuildMs: built ? now - built.t : null,
        outputFrames: outputFrames.length, hooks});
    }
    if (message?.type === 'smoother-ratechange-log') {
      const source = pageVideo(), quality = source?.getVideoPlaybackQuality?.();
      reply({now: clock(), hooks, events, sourceFrames, outputFrames, writes, outputSamples, outputs: outputTotals(),
        sourceQuality: quality && {total: quality.totalVideoFrames, dropped: quality.droppedVideoFrames}});
    }
  });
  globalThis.SmootherRatechangeProbe = {globals: {
    SmootherGpuFrames: globalThis.SmootherGpuFrames, YTRifeEngine: globalThis.YTRifeEngine,
    SmootherVfgEngine: globalThis.SmootherVfgEngine, NativeRifePresentation: globalThis.NativeRifePresentation,
    YTRifeNativeOutput: globalThis.YTRifeNativeOutput}};
})();
