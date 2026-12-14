(() => {
  'use strict';
  // The background script adds these scripts to pages that are already open, and tells from
  // this mark which frames have them. An older registration may run before the background
  // has updated its script list. Leave that frame unmarked so the full list can run.
  if (globalThis.SmootherLoaded || !globalThis.SmootherResolution || !globalThis.SmootherVfgEngine) return;
  globalThis.SmootherLoaded = true;
  const t = SmootherText;

  let enabled = false;
  let targetPreference = 'auto';
  let alignFps = true;
  let outputMode = 'compatibility';
  let interpolationEngine = 'rife';
  const rifeDefaults = {rifeAutoOptimize: true, rifePerFrameMotion: true, rifeOverlayProtection: true, rifeSceneDetection: true};
  const rifeSettings = {...rifeDefaults};
  let vfgFallback = null;
  // The most frames per original that an overloaded GPU kept up with, for one video.
  let multipleCap = null;
  // The rate before a speed-up, such as a press-and-hold at 2×, and the overload steps taken
  // until then: what is lowered while the speed is up comes back as soon as the speed does.
  let speedUp = null;
  // A sped-up session whose display cannot show more frames than the original's, or that cannot
  // keep up, passes the originals through its output while engine and output stay ready. A hold
  // lasts seconds; someone who picks a speed from the menu for the rest of the video should not
  // pay for a capture and an overlay that add nothing, so after this long the original element plays.
  const passThroughGraceMs = 30000;
  // For about 0.4 s after a speed change Chromium selects frames unevenly and the callbacks can
  // miss a source frame or two. Such samples say nothing about the source's cadence or the GPU.
  const rateSettleMs = 600;
  // The end of that window. It belongs to the page, not to a session: a session that the speed
  // change itself restarted plays inside the same window.
  let settleUntil = -Infinity;
  let resolutionLimit;
  let disabledSites = new Set();
  let site;
  let session = null;
  let warm = null;
  let blockedView = null;
  let watched = null;
  let controls;
  let wakeEvents;
  let stalledSource = null;
  let lastFailure = null;
  let timer;
  let pageEvents;
  let state = {kind: 'off', detail: t('stateOff')};
  // The source last found to be HDR, which plays as the original.
  let hdrSource = null;
  // The stats panel, on request: kept across sessions, and updated twice a second while shown.
  let statsEnabled = false, statsPanel = null, statsVideo = null, statsTimer;

  // Keep the action current with the popup closed. Send only the changing playback
  // fields, never the page address, video URL or a per-frame stream of statistics.
  let toolbarPort, lastToolbar, toolbarQueued = false;
  // Chrome closes the port of a page entering the back/forward cache and reports that
  // to the worker as an error. Let go of it at pagehide, also when turned off, and keep
  // it closed through the visibilitychange that follows until the page is shown again.
  let pageAway = false, resumeToolbar = false;
  window.addEventListener('pagehide', () => {
    pageAway = true;
    resumeToolbar = lastToolbar !== undefined;
    releaseToolbar();
    syncStats();
  });
  window.addEventListener('pageshow', () => {
    pageAway = false;
    if (resumeToolbar) updateToolbar();
    resumeToolbar = false;
    syncStats();
  });
  function releaseToolbar() {
    // If the worker went to sleep, it can no longer observe this frame disconnecting.
    if (lastToolbar && !toolbarPort && window !== window.top && chrome.runtime?.id) {
      chrome.runtime.sendMessage({type: 'smoother-toolbar-removed'}).catch(() => {});
    }
    lastToolbar = undefined;
    try { toolbarPort?.disconnect(); } catch { /* The extension was reloaded. */ }
    toolbarPort = undefined;
  }
  // What keeps the output from covering the source, or '' where nothing does.
  function blockerText() {
    switch ((session?.view || blockedView)?.blockedBy) {
      case 'layout': return t('toolbarLayout');
      case 'captions': return t('toolbarCaptions');
      case 'fullscreen': return t('toolbarFullscreen');
      case 'pip': return t('pictureInPicture');
      case 'controls': return t('toolbarControls');
      default: return controls?.blocked ? t('toolbarControls') : '';
    }
  }
  function displayReason() {
    return blockerText() || t('originalControlsShown');
  }
  function publishToolbar() {
    toolbarQueued = false;
    if (!chrome.runtime?.id || pageAway) return;
    // One idle report per page is enough, even if the page has many empty frames.
    if (window !== window.top && !watched) return releaseToolbar();
    let {kind, detail} = state;
    if (kind === 'waiting' && !document.hidden) {
      if (!watched) detail = t('toolbarNoVideo');
      else if (watched.ended) detail = t('toolbarEnded');
      else if (watched.seeking) detail = t('toolbarSeeking');
      else if (watched.paused) detail = t('toolbarPaused');
      else if (watched === stalledSource) detail = t('waitingForSource');
    }
    const visible = kind === 'running' && session?.view?.visible === true;
    if ((kind === 'running' && !visible) || (kind === 'original' && detail === t('presentationBlocked'))) {
      detail = displayReason();
    }
    const info = {kind, detail, visible, disabled: !enabled,
      width: watched?.videoWidth, height: watched?.videoHeight,
      inputFps: visible ? session.inputFps : undefined, outputFps: visible ? session.outputFps : undefined};
    if (lastToolbar && Object.keys(info).every(key => info[key] === lastToolbar[key])) return;
    try {
      if (!toolbarPort) {
        const port = chrome.runtime.connect({name: 'smoother-toolbar'});
        toolbarPort = port;
        port.onDisconnect.addListener(() => {
          void chrome.runtime.lastError; // Set when Chrome closed the port.
          // A sleeping worker needs no keepalive. Reconnect on the next change.
          if (toolbarPort === port) toolbarPort = undefined;
        });
      }
      toolbarPort.postMessage(info);
      lastToolbar = info;
    } catch { releaseToolbar(); } // An extension reload can invalidate this frame.
  }
  function updateToolbar() {
    if (!toolbarQueued) {
      toolbarQueued = true;
      queueMicrotask(publishToolbar);
    }
  }

  // The popup asks for the full state. Nothing about it is written into the page.
  function report(kind, detail) {
    const changed = kind !== state.kind || detail !== state.detail;
    state = {kind, detail};
    updateToolbar();
    if (changed && statsVideo) updateStats();
  }

  // The stats panel sits over the session's video, or over the video last considered, to say
  // why nothing is interpolated. It never takes part in playback: any failure of it is ignored.
  // It looks for no video of its own, so a site turned off, which watches none, shows no panel.
  function statsTarget() {
    if (!statsEnabled || !enabled || pageAway || document.hidden || !chrome.runtime?.id) return null;
    // A session always plays the video watched.
    return watched;
  }
  function syncStats() {
    const video = statsTarget();
    if (!video) {
      clearTimeout(statsTimer);
      statsTimer = undefined;
      if (statsVideo) {
        statsVideo = null;
        try { statsPanel.hide(); } catch { /* The panel is optional. */ }
      }
      return;
    }
    if (!statsPanel) {
      try {
        statsPanel = globalThis.SmootherStatsOverlay?.create({document, window, text: t, onClose: closeStats}) || null;
      } catch { statsPanel = null; }
      if (!statsPanel) return;
    }
    if (statsVideo !== video) {
      statsVideo = video;
      try { statsPanel.show(video); } catch { /* The panel is optional. */ }
      updateStats();
    } else if (statsTimer === undefined) {
      updateStats();
    }
  }
  function updateStats() {
    clearTimeout(statsTimer);
    statsTimer = undefined;
    try { statsPanel.update(statsSnapshot(statsVideo)); } catch { /* The panel is optional. */ }
    if (!document.hidden) {
      statsTimer = setTimeout(() => { statsTimer = undefined; syncStats(); }, 500);
    }
  }
  function closeStats() {
    statsEnabled = false;
    syncStats();
    try { chrome.storage.local.set({statsOverlay: false}).catch(() => {}); } catch { /* Extension reloaded. */ }
  }
  // Values that need the page: read twice a second while the panel shows, never per frame.
  function statsSnapshot(video) {
    const view = session?.view || blockedView;
    // The size position() last measured, or the video's own box where nothing measures it.
    const box = (view && view.box) || video.getBoundingClientRect();
    const scale = window.devicePixelRatio || 1;
    const fullscreen = document.fullscreenElement;
    return {...snapshot(video),
      screen: !fullscreen ? 'window'
        : fullscreen === video || video.getRootNode().fullscreenElement === video ? 'video' : 'player',
      covering: session?.view?.visible === true, blocker: blockerText(),
      shownWidth: Math.round(box.width * scale), shownHeight: Math.round(box.height * scale)};
  }
  function reason(error) {
    if (error?.name === 'SecurityError') return t('frameUnreadable');
    return String(error?.message || error).slice(0, 240);
  }
  function sourceKey(source) {
    return JSON.stringify([location.pathname, new URLSearchParams(location.search).get('v'),
      source.currentSrc, source.videoWidth, source.videoHeight]);
  }
  // How playback ended for a video, kept until the video or a setting changes: an error, or
  // the original playing better. A failure that may pass, such as a lost GPU device, is tried
  // again after each of these delays.
  const retryDelays = [2000, 10000];
  const original = detail => Object.assign(Error(detail), {original: true});
  function conclude(job, kind, detail, {retry = false, resumeRate} = {}) {
    if (session !== job) return;
    const attempts = lastFailure?.retrying && sameSource(lastFailure, job) ? lastFailure.attempts : 0;
    lastFailure = {key: job.key, source: job.source, stream: job.stream, kind, detail, attempts, retrying: false, resumeRate,
      retryAt: retry && attempts < retryDelays.length ? performance.now() + retryDelays[attempts] : null};
    stop();
    reportOutcome();
  }
  function reportOutcome() {
    if (lastFailure.retryAt === null) report(lastFailure.kind, lastFailure.detail);
    else report('waiting', t('retrySoon', lastFailure.detail));
  }
  function fail(job, error) {
    // Frames that a page does not let us read stay unreadable, and a video or system the
    // engine or encoder cannot handle stays so.
    if (error?.vfgInference && job.retryWithRife(t('vfgFailed'))) return;
    conclude(job, error?.original ? 'original' : 'error', reason(error),
      {retry: !error?.original && !error?.permanent && error?.name !== 'SecurityError'});
  }
  function discardWarm() {
    if (!warm) return;
    clearTimeout(warm.timer);
    warm.ready?.then(engine => engine.close(), () => {});
    warm = null;
  }
  function sameSource(record, job) {
    return record?.source === job.source && record.key === job.key && record.stream === job.stream;
  }
  function takeWarm(job) {
    if (!warm) return null;
    if (!sameSource(warm, job)) { discardWarm(); return null; }
    const record = warm;
    warm = null;
    clearTimeout(record.timer);
    return record;
  }
  function stop(keepForResume = false) {
    // A paused or stalled video can change size while its engine is parked.
    const keepWarm = keepForResume && watched && !exceedsResolutionLimit(watched);
    if (!keepWarm) {
      blockedView?.close();
      blockedView = null;
    }
    const old = session;
    session = null;
    if (!keepWarm || old) discardWarm();
    if (old) {
      if (keepWarm && old.source === watched && old.view?.blockedSince != null) {
        blockedView = old.view;
        old.view = null;
        blockedView.hide();
      }
      const ready = old.close();
      if (keepWarm && (ready || old.cadence)) {
        const record = {ready, source: old.source, key: old.key, stream: old.stream, cadence: old.cadence};
        record.timer = setTimeout(() => { if (warm === record) discardWarm(); }, 5000);
        warm = record;
        ready?.catch(() => { if (warm === record) discardWarm(); });
      } else {
        ready?.then(engine => engine.close(), () => {});
      }
    }
  }
  function watch(source) {
    if (watched === source) return;
    vfgFallback = null;
    if (blockedView) stop();
    controls?.close();
    controls = null;
    wakeEvents?.abort();
    watched = source;
    stalledSource = null;
    if (source) {
      controls = NativeRifePresentation.watchControls(source, () => {
        const view = session?.view || blockedView;
        if (view) { view.refresh(); updateToolbar(); }
        else if (!session && !controls.blocked) check();
      });
      wakeEvents = new AbortController();
      // A quality change can also make a video eligible while no session is running.
      source.addEventListener('resize', check, {signal: wakeEvents.signal});
      // The active session handles its own rate changes. After a prolonged overload
      // there is no session, but the user can still release the speed-up.
      source.addEventListener('ratechange', () => {
        if (!session && source.playbackRate <= lastFailure?.resumeRate) check();
      }, {signal: wakeEvents.signal});
      for (const event of ['playing', 'seeked', 'loadeddata']) {
        source.addEventListener(event, () => {
          if (event === 'playing' || source.readyState >= 3) stalledSource = null;
          check();
        }, {signal: wakeEvents.signal});
      }
    }
    syncStats();
  }
  function validTarget(value) {
    return Number.isFinite(value) && value >= 1 && value <= 240 ? value : 'auto';
  }
  function exceedsResolutionLimit(source) {
    return resolutionLimit !== undefined && source.videoWidth * source.videoHeight > resolutionLimit.pixels;
  }
  function estimateInterval(samples) {
    // A single step from one constant rate to another yields one boundary;
    // recurring short/long frames yield several boundaries in the same window.
    const intervals = samples.map(({delta, count}) => delta / count);
    const sorted = [...intervals].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    const tolerance = Math.max(1100, median * 0.08);
    const typical = [];
    let outside = 0, boundaries = 0;
    for (const interval of intervals) {
      const within = Math.abs(interval - median) <= tolerance;
      if (!within) outside++;
      if (typical.length && within !== typical[typical.length - 1]) boundaries++;
      typical.push(within);
    }
    const variable = outside >= 2 && boundaries >= 3;
    let ceiling = Math.max(125000, 4 * median);
    if (variable) {
      // A VFR window may contain a one-off seek/stall as well as normal
      // slow frames. Only broaden the envelope when slow intervals recur.
      ceiling = Math.min(ceiling, sorted[sorted.length - 2] * 1.5);
    }
    let elapsed = 0, frames = 0;
    let longest = 0;
    samples.forEach(({delta, count}, i) => {
      if (variable ? intervals[i] > ceiling : !typical[i]) return;
      elapsed += delta; frames += count;
      longest = Math.max(longest, intervals[i]);
    });
    const intervalUs = elapsed / frames;
    const resolution = samples.every(({delta}) => delta % 1000 === 0) ? 1000 : 1;
    return {intervalUs, errorUs: resolution / frames, variable, settled: variable || outside <= 1,
      maxGapUs: Math.max(intervalUs * 1.65, longest * 1.25)};
  }

  // The display's refresh rate, measured from the timestamps of animation frames. They lie
  // on a grid of refreshes, give or take a millisecond or two, and a busy page skips some.
  // Find how many refreshes the timestamps span: one for each animation frame, or more where
  // that puts the timestamps much closer to a grid. Then fit a line through all of them.
  let refreshHz = null, refreshProbe = null, probedAt = -Infinity, slower = [];
  function refreshPeriod(times) {
    const last = times.length - 1, start = times[0];
    let period, least = Infinity;
    for (let refreshes = last; refreshes <= 4 * last; refreshes++) {
      const candidate = (times[last] - start) / refreshes;
      let error = 0;
      for (const time of times) {
        const n = (time - start) / candidate;
        error += (n - Math.round(n)) ** 2;
      }
      // A finer grid always lies closer to noisy timestamps, so it has to halve the error.
      if (error < least / 2) { least = error; period = candidate; }
    }
    let sn = 0, st = 0, snn = 0, snt = 0;
    for (const time of times) {
      const t = time - start, n = Math.round(t / period);
      sn += n; st += t; snn += n * n; snt += n * t;
    }
    return (times.length * snt - sn * st) / (times.length * snn - sn * sn);
  }
  function probeRefresh(now) {
    if ((targetPreference !== 'auto' && !statsEnabled && !rifeSettings.rifeAutoOptimize) ||
        refreshProbe !== null || now - probedAt < 5000 ||
        typeof requestAnimationFrame !== 'function') return;
    probedAt = now;
    let times = [];
    const step = time => {
      // Start over after a pause in rendering, as in a hidden tab.
      if (times.length && time - times[times.length - 1] > 250) times = [];
      times.push(time);
      if (times.length < 14 || time - times[0] < 300) { refreshProbe = requestAnimationFrame(step); return; }
      refreshProbe = null;
      let hz = 1000 / refreshPeriod(times);
      if (!(hz >= 20 && hz <= 500)) return;
      // Keep the first measurement of a display, so that playback does not follow measurement
      // noise. A page that for a while renders only every other refresh looks like a slower
      // display: follow a faster reading at once, and a slower one after three in a row.
      if (refreshHz && hz < refreshHz * 0.96) {
        slower.push(hz);
        if (slower.length < 3) return;
        hz = Math.max(...slower);
      } else if (refreshHz && hz <= refreshHz * 1.04) {
        slower = [];
        return;
      }
      slower = [];
      refreshHz = hz;
      if (targetPreference === 'auto' && session?.cadence) session.setCadence(session.cadence);
    };
    refreshProbe = requestAnimationFrame(step);
  }
  // The first rate of a session waits for a measurement in progress, though not for long:
  // animation frames may be throttled where video frames are not.
  function awaitingRefresh(job) {
    return targetPreference === 'auto' && refreshProbe !== null && !refreshHz &&
      performance.now() - job.created < 1000;
  }

  function rifeBatchSize(steps) {
    return (rifeSettings.rifeAutoOptimize || rifeSettings.rifePerFrameMotion) &&
      outputMode === 'canvasVideo' && steps >= 3 && steps <= 5
      ? steps - 1 : 1;
  }

  function needsLargerBatch(engine, steps) {
    const size = rifeBatchSize(steps), gpu = engine.gpu;
    return !engine.isVfg && gpu && size > gpu.batchSize && size !== gpu.requestedBatchSize;
  }

  function rateFor({intervalUs, errorUs, variable}, playbackRate, maxMultiple = Infinity) {
    const inputFps = 1e6 / intervalUs;
    const automatic = targetPreference === 'auto';
    let targetFps = automatic ? Math.min(240, inputFps * 2) : targetPreference;
    // The GPU could not keep up with more frames per original for this video.
    if (targetFps > inputFps * maxMultiple) targetFps = inputFps * maxMultiple;
    // A second of media passes in 1 / playbackRate seconds, in which the display shows this
    // many frames. Where that leaves no room for more frames than the original has, doubling
    // only makes frames that are dropped again, so play the original. The margin keeps
    // 60 fps on a 59.94 Hz display, or an imprecise measurement, from counting as room.
    // With room for some more frames the target stays double: following the display instead
    // would interpolate nearly every frame shown, which costs more than doubling does.
    const shown = automatic && refreshHz ? refreshHz / playbackRate : Infinity;
    const limited = shown <= inputFps * 1.08;
    if (limited) targetFps = inputFps;
    let steps = 0;
    const multiple = Math.max(1, Math.round(targetFps / inputFps));
    const aligned = multiple * inputFps;
    if (!variable && (automatic || alignFps) && aligned <= 240 &&
        Math.abs(intervalUs - multiple * 1e6 / targetFps) <= intervalUs * 0.002 + errorUs) {
      steps = multiple;
      targetFps = aligned;
    }
    const period = 1e6 / targetFps;
    const bypass = period >= intervalUs - errorUs - 1;
    const snapUs = Math.min(500, 0.025 * period, Math.max(2, (intervalUs - period) / 2));
    return {inputFps, targetFps, steps, bypass, snapUs, limited};
  }

  class Playback {
    constructor(source, key) {
      this.source = source;
      this.stream = source.srcObject;
      this.key = key;
      this.intervals = [];
      this.sampleCount = 0;
      this.disposed = false;
      this.abort = new AbortController();
      this.generated = 0;
      this.interpolationCount = 0;
      this.interpolationTotalMs = 0;
      this.sampledCount = 0;
      this.sampledTotalMs = 0;
      this.skipped = 0;
      this.behind = 0;
      this.shown = false;
      this.resumeDraws = 0;
      this.rate = source.playbackRate;
      this.rateSince = performance.now();
      this.passThrough = null;
      this.created = performance.now();
      this.callback = (_, meta) => this.onFrame(meta);
      // Cumulative CPU timings for the benchmark only. tests/benchmark-probe.js turns them on.
      this.profile = globalThis.SmootherProfiling === true
        ? {captures: 0, captureMs: 0, writes: 0, writeMs: 0, slotWaits: 0, slotWaitMs: 0} : null;
    }

    start() {
      // Media events from a player inside a shadow root need not reach the document.
      for (const event of ['pause', 'seeking', 'emptied', 'ended', 'waiting', 'loadstart']) {
        this.source.addEventListener(event, () => {
          if (session === this) {
            if (event === 'waiting') stalledSource = this.source;
            const reusable = ['pause', 'seeking', 'waiting'].includes(event);
            idle(t('waitingForSource'), 'waiting', reusable);
          }
        }, {signal: this.abort.signal});
      }
      this.source.addEventListener('ratechange', () => this.changeRate(), {signal: this.abort.signal});
      this.frameRequest = this.source.requestVideoFrameCallback(this.callback);
      probeRefresh(this.created);
      const cached = takeWarm(this);
      this.engineReady = cached?.ready;
      // Before the first rate, so that a cap lowered at a speed since dropped no longer applies.
      this.restoreSpeedUp(this.created);
      if (cached?.cadence && !awaitingRefresh(this)) this.setCadence(cached.cadence);
      else report('warming', t('measuringRate'));
    }

    measure(delta, count) {
      if (!(count > 0 && delta > 0 && delta < 2e6)) {
        this.intervals = [];
        this.stableSpan = null;
        return;
      }
      this.refineStableRate(delta, count);
      if (this.disposed) return;
      // Normalize by the compositor sequence delta before estimating cadence:
      // a missed callback is not evidence of a slower source.
      this.intervals.push({delta, count});
      if (this.intervals.length > 12) this.intervals.shift();
      this.sampleCount++;
      if (this.intervals.length < 7 || (this.cadence && (this.intervals.length < 12 || this.sampleCount % 4))) return;
      if (!this.cadence && awaitingRefresh(this)) return;
      const cadence = estimateInterval(this.intervals);
      if (this.cadence) {
        // A slower reading waits for a whole window of samples taken after it was first seen.
        const confirming = this.slowerSince != null && this.sampleCount - this.slowerSince >= this.intervals.length;
        if (!cadence.settled) {
          if (confirming) this.slowerSince = null;
          return;
        }
        if (this.cadence.variable === cadence.variable) {
          // Irregular intervals use a fixed time grid. Avoid chasing every
          // short-term fluctuation in the nominal encoder rate in auto mode.
          const threshold = cadence.variable ? 0.125 : 0.025;
          if (cadence.variable) this.cadence.maxGapUs = cadence.maxGapUs;
          if (Math.abs(cadence.intervalUs / this.cadence.intervalUs - 1) < threshold) {
            this.slowerSince = null;
            return;
          }
          if (cadence.variable && this.lastTimestamp - this.lastRateChange < 1e6) return;
        }
        // Chromium drops source frames before composition while a new output starts up, and the
        // presented count leaves them out: two such frames in a window of 12 read 120 fps as 110,
        // and variable. Dropped frames only ever look slower, and a burst is over within a window,
        // while a real change of cadence persists. So a slower reading, or a variable one where
        // the cadence is constant, counts only if it is still there one window later.
        if (cadence.intervalUs > this.cadence.intervalUs || (cadence.variable && !this.cadence.variable)) {
          if (this.slowerSince == null) {
            this.slowerSince = this.sampleCount;
            return;
          }
          if (!confirming) return;
        }
      }
      this.setCadence(cadence);
    }

    // Callbacks miss source frames that the display does not show, and the presented count leaves
    // those out, so samples taken there would misread the cadence, which is a property of the
    // file. The cadence known from before stays while a speed change settles, while originals pass
    // through, while the original plays because of the speed, and for a temporary speed-up. A
    // speed kept past the grace period counts as chosen, and is measured as any steady speed is.
    measuring(now) {
      if (now < settleUntil) return false;
      if (!this.cadence) return true;
      if (this.passThrough || (this.bypass && this.limited && this.rate > 1)) return false;
      return !(sameSource(speedUp, this) && this.rate > speedUp.rate && now - speedUp.since < passThroughGraceMs);
    }

    refineStableRate(delta, count) {
      const interval = delta / count;
      if (!this.cadence || this.cadence.variable ||
          Math.abs(interval - this.cadence.intervalUs) > Math.max(1100, this.cadence.intervalUs * 0.025)) {
        this.stableSpan = null;
        return;
      }
      // A short window starts playback quickly. A longer, stable span can
      // distinguish 59.94 from 60 even with millisecond-quantized source PTS.
      const span = this.stableSpan ??= {elapsed: 0, frames: 0, min: interval, max: interval, millis: true};
      span.elapsed += delta;
      span.frames += count;
      span.min = Math.min(span.min, interval);
      span.max = Math.max(span.max, interval);
      span.millis &&= delta % 1000 === 0;
      if (span.elapsed < 1e6 || span.frames < (span.millis ? 128 : 48)) return;
      this.stableSpan = null;
      const intervalUs = span.elapsed / span.frames;
      const errorUs = (span.millis ? 1000 : Math.max(1, span.max - span.min)) / span.frames;
      if (Math.abs(intervalUs - this.cadence.intervalUs) <= 0.05 && this.cadence.errorUs <= errorUs) return;
      this.setCadence({intervalUs, errorUs, variable: false, maxGapUs: 1.65 * intervalUs}, true);
    }

    // The page changed the speed, as a press-and-hold at 2× does and its release undoes. The
    // cadence is a property of the file in media time and stays; engine and output stay too.
    changeRate() {
      if (session !== this || this.disposed || this.source.playbackRate === this.rate) return;
      if (this.noteRate() && this.cadence) this.setCadence(this.cadence);
    }

    // Takes the source's new speed into the session's books, and is false where it ends the
    // session. It leaves the choice of output rate to setCadence.
    noteRate() {
      const rate = this.source.playbackRate;
      if (!(rate > 0) || !Number.isFinite(rate)) {
        idle(t('forwardOnly'));
        return false;
      }
      const from = this.rate, now = performance.now();
      // A speed kept for longer than a hold lasts was chosen, as from the speed menu: a rise
      // from it, such as a hold at 2× from 1.5×, is measured from there.
      const chosen = now - this.rateSince > passThroughGraceMs;
      this.rate = rate;
      this.rateSince = now;
      settleUntil = now + rateSettleMs;
      if (rate > from && (!sameSource(speedUp, this) || chosen)) {
        speedUp = {source: this.source, key: this.key, stream: this.stream, rate: from, since: now,
          levels: new WeakMap(), optimization: new WeakMap(), cap: multipleCap};
      }
      this.restoreSpeedUp(now);
      // The switch itself can cost a frame or two: judge the output afresh after it.
      this.behind = 0;
      this.strain = 0;
      this.slowSamples = this.healthyMs = 0;
      if (this.out) this.restartSample(now);
      return true;
    }

    // Back at or below the speed before a speed-up, also where it came down while no session
    // ran: undo at once what the higher speed cost, but not what was lowered before it.
    restoreSpeedUp(now) {
      if (!sameSource(speedUp, this) || this.rate > speedUp.rate) return;
      const {levels, optimization, cap} = speedUp;
      speedUp = null;
      multipleCap = cap;
      const lower = ({gpu}) => {
        if (this.disposed) return;
        const level = levels.get(gpu), prior = optimization.get(gpu);
        try {
          if (prior && gpu.optimizationLevel > prior.level) gpu.setOptimizationLevel(prior.level, prior.share);
          if (level === undefined || !(gpu.level > level)) return;
          gpu.setLevel(level);
          this.levelSince = now;
        } catch (error) {
          // Finish propagating the rate before retiring a failed device.
          queueMicrotask(() => fail(this, error));
        }
      };
      // A warm engine that a new session takes over is not yet its own.
      if (this.engine) lower(this.engine);
      else this.engineReady?.then(lower, () => {});
    }

    // The output converts media time at the new speed, keeping its queue and clock.
    followRate() {
      if (!this.out || this.outputRate === this.rate) return;
      this.outputRate = this.rate;
      this.out.setPlaybackRate(this.rate);
    }

    restartSample(now) {
      const stats = this.out.stats();
      this.sampleAt = now;
      this.lastTotal = stats.presented;
      this.sampledSequence = this.lastSequence;
      this.sampledSkipped = this.skipped;
      this.sampledSubmitted = stats.submitted;
      this.sampledDropped = stats.dropped;
      this.sampledRenderMs = this.frames?.stats().renderGpuMs ?? 0;
      this.relievedAt = now;
    }

    // Near the display rate on macOS, one video callback can cover several
    // presented frames. Recapturing just the last one loses the others. Let
    // the page present them while keeping the GPU stream and engine warm.
    beginPassThrough() {
      if (this.frames && this.out && !this.passThrough.overload && !this.passThrough.native &&
          navigator.userAgentData?.platform === 'macOS') {
        this.passThrough.native = true;
        this.cancelShowRequest();
        this.view.hide();
        this.shown = false;
        this.previous?.close();
        this.previous = null;
        this.pendingFrame?.close();
        this.pendingFrame = null;
        this.out.suspend();
      }
      report('original', this.passThrough.overload ? t('originalAtSpeed', this.rate)
        : t('originalDisplayLimitAtSpeed', Math.round(refreshHz), this.rate, this.inputFps.toFixed(2)));
    }

    setCadence(cadence, refinement = false) {
      this.slowerSince = null;
      const playbackRate = this.source.playbackRate;
      // A frame or a measurement can come before the ratechange event: take the change into the
      // books first, then carry on with the cadence given. Before the first rate nothing plays at
      // the old speed, so the session simply starts at the new one.
      if (playbackRate !== this.rate) {
        if (this.cadence || !(playbackRate > 0)) {
          if (!this.noteRate()) return;
        } else {
          this.rate = playbackRate;
          this.restoreSpeedUp(performance.now());
        }
      }
      const cap = sameSource(multipleCap, this) ? multipleCap.max : Infinity;
      const next = rateFor(cadence, playbackRate, cap);
      const first = !this.cadence;
      // Only a speed-up passes the originals through, and only in a session that interpolates.
      const overload = this.passThrough?.overload && sameSource(speedUp, this) && playbackRate > speedUp.rate;
      const passThrough = !first && !this.bypass &&
        (overload || (next.limited && next.bypass && !rateFor(cadence, 1, cap).bypass));
      if (passThrough) {
        this.cadence = cadence;
        if (!refinement) this.stableSpan = null;
        this.followRate();
        // Returning to the previous speed may end the overload on a slower monitor
        // where the original still fills every refresh.
        if (!this.passThrough || (this.passThrough.overload && !overload)) {
          this.passThrough = {since: performance.now(), overload: false};
          this.resetGrid = true;
        }
        this.beginPassThrough();
        return;
      }
      if (this.passThrough) {
        // Interpolate again from a fresh pair, with the same engine and output.
        const native = this.passThrough.native;
        this.passThrough = null;
        if (native) {
          this.outputStarted = this.lastPresentation = performance.now();
          this.restartSample(this.outputStarted);
          this.outputFps = this.interpolationMs = null;
          this.resumeDraws = this.out.stats().interpolatedDraws;
          this.watchForPresentation();
        }
        this.resetGrid = true;
        settleUntil = Math.max(settleUntil, performance.now() + rateSettleMs);
        if (this.shown) report('running', t('running'));
        else if (this.out) report('warming', t('waitingForOutput'));
      }
      const gridChanged = next.steps !== this.steps;
      this.cadence = cadence;
      this.lastRateChange = this.lastTimestamp;
      if (!refinement) this.stableSpan = null;
      // A fixed target can gain more intermediate times when the source changes
      // cadence, e.g. a 60 fps opening followed by 24 fps video at 120 fps.
      const growBatch = gridChanged && this.frames && needsLargerBatch(this.engine, next.steps);
      if (!first && (growBatch || this.bypass !== next.bypass ||
          (!refinement && !next.bypass && Math.abs(this.targetFps - next.targetFps) > this.targetFps * 0.002))) {
        // Restart the output clock and encoder on a new nominal output rate.
        // Take the engine back only after the previous epoch's inference drains.
        stop(true);
        check();
        return;
      }
      Object.assign(this, next);
      this.out?.setInputFps?.(next.inputFps);
      this.followRate();
      if (next.bypass) {
        this.engineReady?.then(engine => engine.close(), () => {});
        this.engineReady = null;
        const hz = Math.round(refreshHz), fps = next.inputFps.toFixed(2);
        report('original', !next.limited ? t('originalReachesTarget', fps, next.targetFps.toFixed(2))
          : playbackRate === 1 ? t('originalDisplayLimit', hz, fps)
            : t('originalDisplayLimitAtSpeed', hz, playbackRate, fps));
      } else if (first) {
        this.initialize().catch(error => fail(this, error));
      } else if (gridChanged) {
        // Fixed output rate, new source cadence. Start the next grid at an
        // original without disturbing an already submitted inference.
        this.resetGrid = true;
      }
    }

    onFrame(meta) {
      if (this.disposed) return;
      // The new size may already be visible before the media element dispatches resize.
      if (exceedsResolutionLimit(this.source)) return check();
      this.frameRequest = this.source.requestVideoFrameCallback(this.callback);
      const timestamp = Math.round(meta.mediaTime * 1e6);
      if (!Number.isFinite(timestamp)) return;
      const delta = timestamp - this.lastTimestamp;
      const count = meta.presentedFrames - this.lastSequence;
      this.lastSequence = meta.presentedFrames;
      this.lastTimestamp = timestamp;
      if (delta < 0) return idle(t('timeChanged'), 'waiting', true);
      if (this.measuring(performance.now())) this.measure(delta, count);
      if (this.disposed || !this.out || this.passThrough?.native || this.source.readyState < 2 ||
          this.source.seeking || this.source.paused) return;
      if (timestamp <= this.lastCapture) return;
      this.lastCapture = timestamp;
      try {
        const started = this.profile && performance.now();
        let frame;
        if (this.frames) {
          if (!this.passThrough) this.out.observeSource?.(timestamp);
          // Drawn once into a GPU ring texture. With every texture still in use the frame is
          // lost, and the gap restarts the output grid at the next one.
          frame = this.frames.capture(timestamp);
          if (!frame) return;
        } else {
          this.rgbContext.drawImage(this.source, 0, 0, this.rgbSurface.width, this.rgbSurface.height);
          frame = new VideoFrame(this.rgbSurface, {timestamp, alpha: 'discard'});
        }
        if (this.profile) {
          this.profile.captures++;
          this.profile.captureMs += performance.now() - started;
        }
        this.pendingFrame?.close();
        this.pendingFrame = frame;
        this.pendingSequence = meta.presentedFrames;
      } catch (error) {
        fail(this, error);
        return;
      }
      if (this.work) return;
      this.work = this.drain().catch(error => fail(this, error)).finally(() => {
        this.work = null;
      });
    }

    async initialize() {
      if (this.inputFps < 0.99) throw original(t('inputTooSlow'));
      const width = this.source.videoWidth, height = this.source.videoHeight;
      const probe = new VideoFrame(this.source, {timestamp: 0});
      try {
        if (['pq', 'hlg', 'smpte2084', 'arib-std-b67'].includes(probe.colorSpace.transfer)) {
          hdrSource = {source: this.source, key: this.key, stream: this.stream};
          throw original(t('hdrOriginal'));
        }
      } finally { probe.close(); }
      const selected = interpolationEngine;
      const useVfg = selected !== 'rife' && !sameSource(vfgFallback, this);
      report('warming', t('preparingModel', useVfg ? SmootherVfgEngine.nameFor(selected) : YTRifeEngine.modelName));
      const createEngine = async () => {
        if (useVfg) {
          try { return await SmootherVfgEngine.create(width, height, selected); }
          catch (error) {
            if (this.disposed) throw error;
            this.rememberFallback(error.code === 'missing' ? t('vfgMissing') :
              error.code === 'unsupported' ? t('vfgUnsupported') : error.code === 'size' ? t('vfgSize') : t('vfgFailed'));
            report('warming', t('preparingModel', YTRifeEngine.modelName));
          }
        }
        return YTRifeEngine.create(width, height, undefined, rifeBatchSize(this.steps), {
          ...(rifeSettings.rifeAutoOptimize && {autoOptimize: true}),
          perFrameMotion: rifeSettings.rifePerFrameMotion,
          overlayProtection: rifeSettings.rifeOverlayProtection,
          sceneDetection: rifeSettings.rifeSceneDetection
        });
      };
      this.engineReady = this.engineReady ? this.engineReady.then(engine => {
        if (this.disposed) return engine;
        // Raising the target can outgrow a warm engine. Reuse its serial fallback
        // if the device has already declined this exact request.
        const reallocate = needsLargerBatch(engine, this.steps);
        if (engine.reusable !== false && !reallocate) return engine;
        engine.close();
        return createEngine();
      }, error => {
        // The source may have paused while a VFG model was still loading.
        // Re-evaluate the failure in the active session so it can choose RIFE.
        if (this.disposed || !useVfg) throw error;
        return createEngine();
      }) : createEngine();
      const engine = await this.engineReady;
      if (this.disposed) return;
      this.engine = engine;
      this.timingBase = engine.timing?.() ?? null;
      // The GPU output draws on a hidden canvas, which the output <video> plays as a stream.
      const gpuOutput = outputMode === 'canvasVideo';
      this.view = NativeRifePresentation.create(this.source, resumeIfUncovered, controls,
        gpuOutput ? {canvas: true} : undefined);
      this.video = this.view.video;
      // GPU-resident frames: originals drawn once into a ring of textures, and interpolated
      // frames rendered there just before they are due.
      if (gpuOutput && engine.gpu && globalThis.SmootherGpuFrames) {
        try {
          this.frames = SmootherGpuFrames.create({engine, video: this.source, width, height});
        } catch { this.frames = null; } // The output then falls back to the encoder.
      }
      const playbackRate = this.rate;
      const out = await YTRifeNativeOutput.create({
        video: this.video, canvas: this.view.canvas, frames: this.frames, sourceVideo: this.source, outputMode,
        width, height, fps: this.targetFps, inputFps: this.inputFps, playbackRate,
        onError: error => fail(this, error), signal: this.abort.signal
      });
      if (this.disposed) { out.close(); return; }
      this.out = out;
      out.setInputFps?.(this.inputFps);
      // The speed may have changed while the output was starting.
      this.outputRate = playbackRate;
      this.followRate();
      const outputInfo = out.stats();
      this.outputMode = outputInfo.outputMode || 'compatibility';
      this.outputFallback = outputInfo.outputFallback;
      if (this.outputMode !== 'canvasVideo') {
        this.frames?.close();
        this.frames = null;
      }
      if (!this.frames) {
        // Both original and inferred frames must start with the same YUV-to-RGB
        // conversion. Canvas2D and GPU external images can select different
        // matrices on low-resolution BT.709 material, causing alternating hues.
        this.rgbSurface = new OffscreenCanvas(width, height);
        this.rgbContext = this.rgbSurface.getContext('2d', {alpha: false, colorSpace: 'srgb'});
        if (!this.rgbContext) throw Error(t('colorConversionFailed'));
      }
      if (this.outputMode === 'compatibility') this.video.playbackRate = this.outputRate;
      this.outputStarted = performance.now();
      this.lastPresentation = this.outputStarted;
      this.sampleAt = this.outputStarted;
      this.lastTotal = 0;
      this.sampledSequence = this.lastSequence;
      this.sampledSkipped = this.skipped;
      if (this.passThrough) this.beginPassThrough();
      else report('warming', t('waitingForOutput'));
      this.watchForPresentation();
    }

    async drain() {
      while (this.pendingFrame && !this.disposed) {
        const frame = this.pendingFrame;
        this.pendingFrame = null;
        await this.processFrame(frame, this.pendingSequence);
      }
    }

    rememberFallback(detail) {
      vfgFallback = {source: this.source, key: this.key, stream: this.stream, detail};
    }

    retryWithRife(detail) {
      if (session !== this || !this.engine?.isVfg) return false;
      this.rememberFallback(detail);
      stop();
      check();
      return true;
    }

    async writeIntermediate(previous, current, time, duration, times) {
      // In pass-through no new interpolation starts; one already running finishes.
      if (this.disposed || this.passThrough) return;
      if (!this.out.canWrite(time) && (!this.out.waitForSlot || !await this.waitForSlot(time))) return;
      if (this.disposed || this.passThrough) return;
      const fraction = (time - previous.timestamp) / (current.timestamp - previous.timestamp);
      if (this.frames) {
        // Renders when the output starts it, shortly before it is due.
        const frame = this.frames.interpolated(previous, current, time, fraction, times);
        try {
          if (!this.disposed && this.write(frame, time, duration)) this.generated++;
        } finally { frame.close(); }
        return;
      }
      const start = performance.now();
      let frame;
      try { frame = await this.engine.interpolate(previous, current, time, fraction); }
      catch (error) {
        if (this.retryWithRife(t('vfgFailed'))) return;
        throw error;
      }
      // An engine that hands over frames before their GPU work ends times that work itself.
      if (!this.timingBase) {
        this.interpolationTotalMs += performance.now() - start;
        this.interpolationCount++;
      }
      try {
        if (!this.disposed && this.write(frame, time, duration)) this.generated++;
      } finally { frame.close(); }
    }

    async waitForSlot(time) {
      if (!this.profile) return this.out.waitForSlot(time);
      const started = performance.now();
      try { return await this.out.waitForSlot(time); } finally {
        this.profile.slotWaits++;
        this.profile.slotWaitMs += performance.now() - started;
      }
    }

    write(frame, time, duration) {
      if (!this.profile) return this.out.write(frame, time, duration);
      const started = performance.now();
      try { return this.out.write(frame, time, duration); } finally {
        this.profile.writes++;
        this.profile.writeMs += performance.now() - started;
      }
    }

    async writeOriginal(frame, time, duration) {
      if (this.disposed || this.passThrough?.native) return;
      const out = this.out;
      if (out.waitForSlot && !out.canWrite(time) && !await this.waitForSlot(time)) return;
      if (!this.disposed && !this.passThrough?.native) this.write(frame, time, duration);
    }

    async processFrame(current, sequence) {
      const timestamp = current.timestamp;
      const previous = this.previous;
      this.previous = null;
      try {
        const period = 1e6 / this.targetFps;
        const delta = previous && timestamp - previous.timestamp;
        if (this.passThrough) {
          // Originals only, each shown until the next one, which at a speed the display cannot
          // keep up with is often a few source frames later: that is no fault of the pipeline.
          const interval = this.cadence.intervalUs;
          this.resetGrid = true;
          await this.writeOriginal(current, timestamp, Math.round(Math.min(Math.max(delta || 0, interval), 4 * interval)));
        } else if (!previous || this.resetGrid || sequence !== this.previousSequence + 1 || delta >= this.cadence.maxGapUs) {
          // Do not synthesize across missing source frames. Restart the grid at
          // the newest available original, without building a catch-up queue.
          if (previous && sequence > this.previousSequence + 1) this.skipped += sequence - this.previousSequence - 1;
          this.origin = timestamp;
          this.nextTick = 1;
          this.resetGrid = false;
          await this.writeOriginal(current, timestamp, Math.round(period));
        } else if (this.steps) {
          // Anchor each integer multiple to the real pair, including 29.97→59.94.
          const steps = this.steps;
          // Reproduce the exact rounded timestamps of the serial path. Keep the
          // plan with the pair, even if the queue rejects one of its frames.
          const times = this.frames && steps > 2 && this.engine.gpu.batchSize >= steps - 1
            ? Array.from({length: steps - 1}, (_, i) => Math.round(delta * (i + 1) / steps) / delta) : undefined;
          for (let i = 1; i < steps && !this.disposed; i++) {
            if (this.pendingFrame && this.pendingSequence > sequence + 1) break;
            const offset = Math.round(delta * i / steps);
            const duration = Math.round(delta * (i + 1) / steps) - offset;
            await this.writeIntermediate(previous, current, previous.timestamp + offset, duration, times);
          }
          await this.writeOriginal(current, timestamp, Math.round(period));
        } else {
          // Absolute ticks avoid accumulating rounding error on 23.976/59.94
          // fps and alternate, e.g., two and three output samples per 24→60 pair.
          const tolerance = this.snapUs;
          const lastTick = Math.floor((timestamp + tolerance - this.origin) / period);
          for (; this.nextTick <= lastTick && !this.disposed; this.nextTick++) {
            const time = this.origin + Math.round(this.nextTick * period);
            const duration = this.origin + Math.round((this.nextTick + 1) * period) - time;
            if (time >= timestamp - tolerance) {
              await this.writeOriginal(current, time, duration);
            } else if (time <= previous.timestamp + tolerance) {
              await this.writeOriginal(previous, time, duration);
            } else if (!this.pendingFrame || this.pendingSequence <= sequence + 1) {
              await this.writeIntermediate(previous, current, time, duration);
            }
          }
        }
        if (!this.disposed && !this.passThrough?.native) {
          this.previous = current;
          this.previousSequence = sequence;
        }
      } finally {
        previous?.close();
        if (current !== this.previous) current.close();
      }
    }

    watchForPresentation() {
      if (this.disposed || this.shown || this.showRequest != null || this.passThrough?.native) return;
      const observe = () => {
        this.showRequest = null;
        if (this.disposed) return;
        this.observePresentation(performance.now(), this.out.stats());
        this.watchForPresentation();
      };
      if (this.video.requestVideoFrameCallback) this.showRequest = this.video.requestVideoFrameCallback(observe);
    }

    cancelShowRequest() {
      if (this.showRequest != null) this.video.cancelVideoFrameCallback(this.showRequest);
      this.showRequest = null;
    }

    observePresentation(now, {presented: total, interpolatedDraws = this.generated}) {
      if (this.passThrough?.native || !(total > (this.observed || 0))) return;
      this.lastPresentation = now;
      this.observed = total;
      if (!this.shown && total >= 3 && interpolatedDraws > this.resumeDraws && this.video.readyState >= 2) {
        this.view.show();
        this.shown = true;
        this.cancelShowRequest();
        if (this.passThrough) this.beginPassThrough();
        else report('running', t('running'));
      }
    }

    monitor() {
      // The window may move to another display, also while the original plays.
      probeRefresh(performance.now());
      if (!this.out) return;
      this.view.position();
      const now = performance.now();
      if (this.passThrough?.native && now - this.passThrough.since <= passThroughGraceMs) return;
      // A single interaction can reveal the controls for 3.2 seconds. Only stop
      // producing output when the original stays in front beyond that interval.
      const view = this.view;
      if (view.blockedSince != null && now - view.blockedSince >= 3500) {
        stop(true);
        report('original', t('presentationBlocked'));
        return;
      }
      const stats = this.out.stats();
      const {presented: total, interpolatedDraws = this.generated} = stats;
      this.observePresentation(now, stats);
      if (now - this.sampleAt >= 1000) {
        // Frames on screen per second. A sample starts over at each speed change, so it spans one speed.
        this.outputFps = (total - this.lastTotal) * 1000 / (now - this.sampleAt);
        const totals = this.interpolationTotals();
        const count = totals.count - this.sampledCount;
        this.interpolationMs = count ? (totals.totalMs - this.sampledTotalMs) / count : null;
        this.sampledCount = totals.count;
        this.sampledTotalMs = totals.totalMs;
        // A sample that began while a speed change settled, or one of originals passed through,
        // says nothing about whether interpolation keeps up.
        const judge = !this.passThrough && this.sampleAt >= settleUntil;
        // Fewer frames on screen than the source presents, or source frames that the pipeline
        // never got to, look worse than the original does.
        const presented = this.lastSequence - this.sampledSequence;
        // A stream that only draws originals can keep up in total frames yet add
        // nothing but delay. Require several settled samples, as for missed frames.
        const noDraws = stats.interpolatedDraws !== undefined && interpolatedDraws === this.lastDraws;
        this.lastDraws = interpolatedDraws;
        const behind = judge && this.shown && view.blockedSince == null && presented > 0 &&
          (noDraws || total - this.lastTotal < 0.9 * presented || this.skipped - this.sampledSkipped > 0.1 * presented);
        this.behind = behind ? this.behind + 1 : 0;
        try {
          const adjusting = this.optimizeRife(now, stats, judge, behind, presented);
          if (this.frames) this.relieve(now, behind, judge && !adjusting);
        } catch (error) { fail(this, error); return; }
        if (this.disposed) return;
        this.sampledSequence = this.lastSequence;
        this.sampledSkipped = this.skipped;
        this.sampleAt = now;
        this.lastTotal = total;
      }
      // A retry that has played for a while succeeded: a later failure gets its own retries.
      if (lastFailure?.retrying && this.shown && now - this.outputStarted > 30000) lastFailure = null;
      if (this.shown && now - this.lastPresentation > 750) {
        this.view.hide();
        this.shown = false;
        report('warming', t('outputBuffering'));
        this.watchForPresentation();
      }
      const resumeRate = sameSource(speedUp, this) && this.rate > speedUp.rate ? speedUp.rate : undefined;
      if (this.passThrough && now - this.passThrough.since > passThroughGraceMs) {
        // The speed stayed up: as for a speed that is up from the start, the original element
        // plays, or, where the GPU could not keep up at this speed, the original for this video.
        if (this.passThrough.overload && resumeRate !== undefined) {
          conclude(this, 'original', t('originalAtSpeed', this.rate), {resumeRate});
        } else {
          // The next session takes the cadence and closes the engine at once. It starts after
          // the poll that called this one has set its timer, which it then replaces.
          stop(true);
          queueMicrotask(check);
        }
        return;
      }
      if (this.behind >= 3) {
        // Not keeping up at a speed that is up for now: pass the originals through until it comes down.
        if (resumeRate !== undefined) {
          this.behind = 0;
          this.passThrough = {since: now, overload: true};
          this.resetGrid = true;
          this.beginPassThrough();
          return;
        }
        if (this.retryWithRife(t('vfgOverloaded'))) return;
        conclude(this, 'original', t('originalFewerFrames'));
      } else if (!document.hidden && !this.source.paused && this.source.readyState >= 3 &&
          now - this.lastPresentation > 8000) {
        if (this.retryWithRife(t('vfgOverloaded'))) return;
        fail(this, Error(t('outputStalled')));
      } else if (interpolatedDraws <= this.resumeDraws && !this.passThrough && !this.source.paused && this.source.readyState >= 3 &&
          now >= settleUntil && now - this.outputStarted > 6000) {
        if (this.retryWithRife(t('vfgOverloaded'))) return;
        conclude(this, 'original', resumeRate === undefined ? t('originalTooSlow') : t('originalAtSpeed', this.rate), {resumeRate});
      }
    }

    // Compare actual output with what the display can show. The first render of
    // a batch includes inference for every time, so its cost alone is misleading.
    // While this controller can help, defer the flow/target reductions below.
    optimizeRife(now, stats, judge, behind, originals) {
      const gpu = this.engine?.gpu;
      if (!rifeSettings.rifeAutoOptimize || this.engine?.isVfg || !gpu?.setOptimizationLevel) return false;
      const share = this.targetFps > 2.001 * this.inputFps;
      // A change in source FPS can leave an existing stream with just one
      // intermediate. Keep the remaining adjustments but stop sharing motion.
      const previous = gpu.optimizationLevel;
      if (previous && gpu.shareMotion !== share) {
        gpu.setOptimizationLevel(!share && previous === 1 ? 0 : previous, share);
      }
      const level = gpu.optimizationLevel;
      const ready = this.sampleAt >= Math.min(stats.leadReadyAt ?? this.outputStarted + 1000, this.outputStarted + 4000);
      if (!judge || !this.shown || this.view.blockedSince != null || document.hidden || !(originals > 0) ||
          this.source.paused || this.source.seeking || this.source.readyState < 3 || (!ready && !behind)) {
        this.slowSamples = this.healthyMs = 0;
        return this.shown && !behind;
      }
      const target = Math.min(this.targetFps * this.rate, refreshHz || Infinity);
      const ratio = this.outputFps / target;
      // Keep scene-cut detection for small misses. Unlike the full-image
      // subtitle passes, it samples only a small grid.
      const slow = behind || ratio < (level >= 2 ? 0.92 : 0.98);
      this.slowSamples = slow ? (this.slowSamples || 0) + 1 : 0;
      this.healthyMs = !slow && ratio >= 0.99 ? (this.healthyMs || 0) + now - this.sampleAt : 0;
      let next = level;
      if (this.slowSamples >= 2 && level < 3) {
        next = level === 0 && !share ? 2 : level + 1;
      } else if (level && this.healthyMs >= 12000) {
        next = level === 2 && !share ? 0 : level - 1;
      }
      if (next !== level) {
        if (sameSource(speedUp, this) && this.rate > speedUp.rate && !speedUp.optimization.has(gpu)) {
          speedUp.optimization.set(gpu, {level, share: gpu.shareMotion});
        }
        gpu.setOptimizationLevel(next, share);
        this.slowSamples = this.healthyMs = this.behind = this.strain = 0;
        return true;
      }
      // Excess frames on a slower display do not signal a computing bottleneck.
      return slow ? level < 3 : this.targetFps * this.rate > target * 1.05;
    }

    // Frames that miss their refresh, or falling behind the source, call for less work. Where
    // the GPU is what falls short, flow is first estimated at a lower resolution; then, or at
    // once where the display or the page is what falls short, fewer frames are made per
    // original. After 20 seconds without strain, the flow resolution comes back up one step.
    relieve(now, behind, judge) {
      const stats = this.out.stats(), frames = this.frames.stats();
      const written = stats.submitted - (this.sampledSubmitted ?? 0);
      const missed = stats.dropped - (this.sampledDropped ?? 0);
      const renderMs = (frames.renderGpuMs ?? 0) - (this.sampledRenderMs ?? 0);
      const elapsed = now - (this.relievedAt ?? now - 1000);
      this.sampledSubmitted = stats.submitted;
      this.sampledDropped = stats.dropped;
      this.sampledRenderMs = frames.renderGpuMs ?? 0;
      this.relievedAt = now;
      if (!judge) return;
      // Busy for most of the time, or slower than a frame period per frame.
      const gpuBound = renderMs > 0.6 * elapsed || frames.costMs > 1000 / (this.targetFps * this.rate);
      // A short initial wait can lose frames on an idle GPU. Count those misses only
      // over full samples after the first timing estimate. Bound the grace period for
      // sparse sources, and keep reacting to real GPU pressure or lost originals.
      const calibrated = this.sampleAt >= Math.min(stats.leadReadyAt ?? -Infinity, this.outputStarted + 4000);
      const strained = behind || ((gpuBound || calibrated) && written > 0 && missed > 0.1 * written);
      this.strain = strained ? (this.strain || 0) + 1 : 0;
      const gpu = this.engine?.gpu;
      if (!gpu) return;
      this.levelSince ??= now;
      if (this.strain >= 2) {
        this.strain = 0;
        this.levelSince = now;
        if (gpuBound && gpu.level < gpu.levels - 1) {
          // A new engine can arrive mid-hold, including after a VFG load failure.
          // Remember its own level only when it actually has to lower the resolution.
          if (sameSource(speedUp, this) && this.rate > speedUp.rate && !speedUp.levels.has(gpu)) {
            speedUp.levels.set(gpu, gpu.level);
          }
          gpu.setLevel(gpu.level + 1);
          this.behind = 0;
          return;
        }
        const multiple = this.targetFps / this.inputFps;
        if (!this.engine.isVfg && multiple > 2.05) {
          multipleCap = {source: this.source, key: this.key, stream: this.stream, max: Math.max(2, Math.ceil(multiple) - 1)};
          this.behind = 0;
          this.setCadence(this.cadence);
          return;
        }
        // Nothing cheaper is left. Whether the original plays, or RIFE for a VFG model, is left to
        // the check of frames on screen against the source: missed refreshes alone, as while the
        // page starts up or the window changes, are no reason to give up interpolation.
      } else if (!strained && gpu.level > 0 && now - this.levelSince > 20000) {
        this.levelSince = now;
        gpu.setLevel(gpu.level - 1);
      }
    }

    // Interpolations of this session that finished, and their time from the call to the end of their work.
    interpolationTotals() {
      if (this.frames) return this.frames.timing();
      const timing = this.timingBase && this.engine?.timing?.();
      if (!timing) return {count: this.interpolationCount, totalMs: this.interpolationTotalMs};
      return {count: timing.count - this.timingBase.count, totalMs: timing.totalMs - this.timingBase.totalMs};
    }

    stats() {
      if (this.passThrough?.native) {
        return {inputFps: this.inputFps, playbackRate: this.rate, passThrough: 'speed', steps: 0};
      }
      // passThrough says why originals pass through the output: 'speed', 'overload' or null.
      const playback = {inputFps: this.inputFps, targetFps: this.passThrough ? this.inputFps : this.targetFps,
        ...(rifeSettings.rifeAutoOptimize && !this.engine?.isVfg && this.engine?.gpu && {
          rifeOptimizationLevel: this.engine.gpu.activeOptimizationLevel,
          rifeSharedMotion: this.engine.gpu.activeShareMotion}),
        playbackRate: this.rate, passThrough: this.passThrough ? (this.passThrough.overload ? 'overload' : 'speed') : null,
        requestedFps: targetPreference,
        requestedOutputMode: outputMode, outputMode: this.outputMode, outputFallback: this.outputFallback,
        engineFallback: sameSource(vfgFallback, this) ? vfgFallback.detail : null,
        modelName: this.engine?.modelName, backendName: this.engine?.backend, precision: this.engine?.precision,
        // Frames made per original on an aligned grid; 0 off the grid and while originals play.
        steps: this.passThrough || this.bypass ? 0 : this.steps ?? 0, skipped: this.skipped,
        modelWidth: this.engine?.modelWidth, modelHeight: this.engine?.modelHeight, flowLevels: this.engine?.gpu?.levels};
      if (!this.out) return playback;
      const stats = this.out.stats();
      const lagMs = this.outputMode !== 'compatibility' ? stats.lagMs : stats.firstTimestampUs == null ? null
        : Math.max(0, (this.source.currentTime - stats.firstTimestampUs / 1e6 - this.video.currentTime) * 1000);
      const totals = this.interpolationTotals();
      return {...playback, outputFps: this.outputFps, presented: stats.presented,
        interpolationMs: this.interpolationMs, interpolationCount: totals.count,
        interpolationTotalMs: totals.totalMs,
        generated: stats.interpolatedDraws ?? this.generated, codec: stats.codec, lagMs, leadMs: stats.leadMs, baseLeadMs: stats.baseLeadMs,
        lateMs: stats.lateMs, gpuFrames: this.frames?.stats(), flowLevel: this.engine?.gpu?.level,
        submitted: stats.submitted, dropped: stats.dropped, queue: stats.queue,
        ...(this.profile ? {profile: {...this.profile, engine: this.engine?.profile?.() ?? null}} : {})};
    }

    close() {
      this.disposed = true;
      this.abort.abort();
      this.pendingFrame?.close();
      this.pendingFrame = null;
      if (this.frameRequest != null) this.source.cancelVideoFrameCallback(this.frameRequest);
      this.cancelShowRequest();
      this.out?.close();
      this.frames?.close();
      this.frames = null;
      this.view?.close();
      this.previous?.close();
      this.previous = null;
      if (!this.engineReady) return null;
      return Promise.all([this.engineReady, this.work]).then(([engine]) => {
        engine.resetInputs();
        return engine;
      });
    }
  }

  function idle(detail, kind = 'waiting', keepForResume = false) {
    stop(keepForResume);
    report(kind, detail);
  }
  function resumeIfUncovered() {
    // position() can notice the change inside reconcile(). Defer re-entry.
    if (blockedView) queueMicrotask(() => { if (blockedView?.blockedSince === null) check(); });
  }
  // The site in the address bar: a player in a frame belongs to the page that embeds it.
  function currentSite() {
    try {
      const ancestors = location.ancestorOrigins;
      if (ancestors?.length) return new URL(ancestors[ancestors.length - 1]).hostname;
    } catch { /* An ancestor without a URL of its own, as in a sandboxed page. */ }
    return location.hostname;
  }
  function reconcile() {
    if (document.hidden) {
      watch(null);
      NativeRifeSites.disconnect({keepChoice: true});
      return idle(t('tabHidden'));
    }
    const source = NativeRifeSites.findVideo();
    watch(source);
    if (!source || source === stalledSource || source.paused || source.ended || source.seeking ||
        source.readyState < 2 || !source.videoWidth || !source.videoHeight) {
      const reusable = source && !source.ended && (blockedView || (session || warm)?.source === source);
      return idle(t('playToStart'), 'waiting', reusable);
    }
    if (NativeRifeSites.isAdVideo(source)) return idle(t('adPlaying'));
    if (source.mediaKeys) return idle(t('protectedVideo'), 'original');
    // A call, a camera or a game stream is live: frames held back for interpolation add delay.
    if (globalThis.MediaStream && source.srcObject instanceof MediaStream) {
      return idle(t('liveStream'), 'original');
    }
    if (source.playbackRate <= 0) return idle(t('forwardOnly'));
    const scope = source.getRootNode();
    if (document.pictureInPictureElement || scope.pictureInPictureElement) return idle(t('pictureInPicture'), 'original');
    if (exceedsResolutionLimit(source)) {
      return idle(t('originalResolutionLimit', source.videoWidth, source.videoHeight,
        resolutionLimit.width, resolutionLimit.height), 'original');
    }
    if (blockedView) {
      blockedView.position();
      if (blockedView.blockedSince !== null) return report('original', t('presentationBlocked'));
      // Restart the output clock at a fresh original. The parked engine, if
      // still warm, becomes reusable once its last inference has drained.
      blockedView.close();
      blockedView = null;
    }
    const key = sourceKey(source);
    if (source.playbackRate <= lastFailure?.resumeRate && sameSource(lastFailure, {source, key, stream: source.srcObject})) {
      lastFailure = null;
    }
    if (lastFailure && !lastFailure.retrying && sameSource(lastFailure, {source, key, stream: source.srcObject})) {
      if (lastFailure.retryAt === null || performance.now() < lastFailure.retryAt) {
        stop();
        return reportOutcome();
      }
      lastFailure.retrying = true;
      lastFailure.attempts++;
    }
    if (session?.source === source && session.key === key && session.stream === source.srcObject) {
      session.monitor();
      updateToolbar();
      return;
    }
    if (session) stop();
    if (controls.blocked) return report('original', t('presentationBlocked'));
    const outputAvailable = (outputMode === 'lowLatency' && YTRifeNativeOutput.supportsDirect()) ||
      (outputMode === 'canvasVideo' && globalThis.NativeRifeCanvasOutput?.supported() === true) ||
      (globalThis.VideoEncoder && globalThis.MediaSource);
    if (!globalThis.VideoFrame || !navigator.gpu || !source.requestVideoFrameCallback || !outputAvailable) {
      return report('error', t(isSecureContext ? 'apiUnavailable' : 'insecureContext'));
    }
    session = new Playback(source, key);
    try { session.start(); } catch (error) { fail(session, error); }
  }

  function check() {
    clearTimeout(timer);
    if (!enabled) return;
    // watch(null) also hides the stats panel, which only ever shows over the video watched.
    if (!chrome.runtime?.id) { watch(null); stop(); NativeRifeSites.disconnect(); return; }
    if (disabledSites.has(site ??= currentSite())) {
      watch(null);
      stop();
      NativeRifeSites.disconnect();
      return report('off', t('siteOff'));
    }
    reconcile();
    if (!document.hidden) timer = setTimeout(check, session ? 300 : 850);
  }
  function watchPage() {
    pageEvents = new AbortController();
    const options = {signal: pageEvents.signal};
    document.addEventListener('yt-navigate-start', () => { lastFailure = null; idle(t('waitingForSource')); }, options);
    document.addEventListener('visibilitychange', check, options);
    window.addEventListener('pagehide', () => {
      clearTimeout(timer); watch(null); stop(); NativeRifeSites.disconnect();
    }, options);
    window.addEventListener('pageshow', check, options);
  }
  function isHdr(source) {
    return !!source && hdrSource?.source === source &&
      sameSource(hdrSource, {source, key: sourceKey(source), stream: source.srcObject});
  }
  // The state the popup and the stats panel show, with the session's statistics.
  function snapshot(video = watched) {
    return {...state, ...session?.stats(), refreshHz: refreshHz ?? undefined, hdr: isHdr(video),
      visible: session?.view?.visible, width: video?.videoWidth, height: video?.videoHeight,
      site: enabled ? site : undefined};
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type === 'rife-status') reply(snapshot());
    if (message?.type === 'smoother-toolbar-refresh' && sender.id === chrome.runtime.id && enabled) {
      if (!toolbarPort && lastToolbar) {
        lastToolbar = undefined;
        updateToolbar();
      }
      reply(true);
    }
    if (message?.type === 'rife-collect' && sender.id === chrome.runtime.id) {
      chrome.runtime.sendMessage({type: 'rife-frame', token: message.token, state: snapshot()}).catch(() => {});
      reply(true);
    }
  });
  const defaults = {interpolationEnabled: false, targetFps: 'auto', alignFps: true, outputMode: 'canvasVideo',
    interpolationEngine: 'rife', vfgRevision: null, skipResolution: SmootherResolution.defaultLimit, disabledSites: [],
    statsOverlay: false, ...rifeDefaults};
  function applySettings(prefs) {
    if ('statsOverlay' in prefs) {
      statsEnabled = prefs.statsOverlay === true;
      // Showing or hiding the stats panel leaves playback alone.
      if (Object.keys(prefs).length === 1) return syncStats();
    }
    if ('disabledSites' in prefs) {
      const sites = new Set(Array.isArray(prefs.disabledSites) ? prefs.disabledSites : []);
      // A change for another site leaves playback on this one alone.
      const same = Object.keys(prefs).length === 1 && site !== undefined && sites.has(site) === disabledSites.has(site);
      disabledSites = sites;
      if (same) return;
    }
    if ('interpolationEnabled' in prefs) enabled = prefs.interpolationEnabled === true;
    if ('targetFps' in prefs) targetPreference = validTarget(prefs.targetFps);
    if ('alignFps' in prefs) alignFps = prefs.alignFps !== false;
    if ('outputMode' in prefs) {
      outputMode = ['lowLatency', 'compatibility'].includes(prefs.outputMode) ? prefs.outputMode : 'canvasVideo';
    }
    const nextEngine = 'interpolationEngine' in prefs
      ? (['vfg-small', 'vfg-high'].includes(prefs.interpolationEngine) ? prefs.interpolationEngine : 'rife')
      : interpolationEngine;
    const engineChanged = nextEngine !== interpolationEngine || ('vfgRevision' in prefs && nextEngine !== 'rife');
    const wasAuto = rifeSettings.rifeAutoOptimize;
    let manualChanged = false;
    for (const key of Object.keys(rifeDefaults)) {
      if (!(key in prefs)) continue;
      const active = prefs[key] !== false;
      if (key !== 'rifeAutoOptimize' && rifeSettings[key] !== active) manualChanged = true;
      rifeSettings[key] = active;
    }
    const rifeChanged = wasAuto !== rifeSettings.rifeAutoOptimize || (!wasAuto && manualChanged);
    // A selected VFG model may have fallen back to RIFE during playback.
    const current = session || warm || lastFailure;
    const replaceRife = rifeChanged && (nextEngine === 'rife' ||
      (current && sameSource(vfgFallback, current)));
    if (!replaceRife && Object.keys(prefs).every(key => key in rifeDefaults)) return;
    const outputChanged = 'targetFps' in prefs || 'alignFps' in prefs || 'outputMode' in prefs;
    if (!enabled || engineChanged || replaceRife || outputChanged) {
      multipleCap = null;
      if (!enabled) speedUp = null;
      else if (speedUp) speedUp.cap = null;
    }
    if (engineChanged) {
      interpolationEngine = nextEngine;
      vfgFallback = null;
    }
    // Discard paused devices too. A RIFE settings change keeps the VFG fallback reason.
    if (engineChanged || replaceRife) stop();
    if ('skipResolution' in prefs) resolutionLimit = SmootherResolution.presetFor(prefs.skipResolution);
    lastFailure = null;
    if (!enabled) {
      if (pageEvents) {
        pageEvents.abort();
        pageEvents = null;
        clearTimeout(timer);
        watch(null);
        stop();
        NativeRifeSites.disconnect();
        report('off', t('stateOff'));
      }
      syncStats();
      return;
    }
    if (!pageEvents) watchPage();
    // Only changes to the output configuration need a fresh session if the source is still eligible.
    if (session && outputChanged) stop(true);
    check();
  }
  let startupChanges = {};
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const prefs = {};
    for (const key of Object.keys(defaults)) {
      if (changes[key]) prefs[key] = changes[key].newValue ?? defaults[key];
    }
    if (!Object.keys(prefs).length) return;
    if (startupChanges) Object.assign(startupChanges, prefs);
    else applySettings(prefs);
  });
  chrome.storage.local.get(defaults).then(prefs => {
    applySettings({...prefs, ...startupChanges});
    startupChanges = null;
  });
})();
