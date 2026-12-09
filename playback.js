(() => {
  'use strict';

  let enabled = false;
  let targetPreference = 'auto';
  let alignFps = true;
  let outputMode = 'compatibility';
  let disabledSites = new Set();
  let site;
  let session = null;
  let warm = null;
  let watched = null;
  let wakeEvents;
  let stalledSource = null;
  let lastFailure = null;
  let timer;
  let pageEvents;
  let state = {kind: 'off', detail: '자동 적용이 꺼져 있습니다.'};

  // The popup asks for the state. Nothing about it is written into the page.
  function report(kind, detail) {
    state = {kind, detail};
  }
  function reason(error) {
    if (error?.name === 'SecurityError') return '이 영상은 사이트의 교차 출처 정책 또는 콘텐츠 보호로 프레임을 읽을 수 없어 원본으로 재생합니다.';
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
  function conclude(job, kind, detail, retry = false) {
    if (session !== job) return;
    const attempts = lastFailure?.retrying && sameSource(lastFailure, job) ? lastFailure.attempts : 0;
    lastFailure = {key: job.key, source: job.source, stream: job.stream, kind, detail, attempts, retrying: false,
      retryAt: retry && attempts < retryDelays.length ? performance.now() + retryDelays[attempts] : null};
    stop();
    reportOutcome();
  }
  function reportOutcome() {
    if (lastFailure.retryAt === null) report(lastFailure.kind, lastFailure.detail);
    else report('waiting', lastFailure.detail + ' 잠시 후 다시 시도합니다.');
  }
  function fail(job, error) {
    // Frames that a page does not let us read stay unreadable.
    conclude(job, error?.original ? 'original' : 'error', reason(error),
      !error?.original && error?.name !== 'SecurityError');
  }
  function discardWarm() {
    if (!warm) return;
    clearTimeout(warm.timer);
    warm.ready?.then(engine => engine.close(), () => {});
    warm = null;
  }
  function sameSource(record, job) {
    return record.source === job.source && record.key === job.key && record.stream === job.stream;
  }
  function takeWarm(job) {
    if (!warm) return null;
    if (!sameSource(warm, job)) { discardWarm(); return null; }
    const record = warm;
    warm = null;
    clearTimeout(record.timer);
    return record;
  }
  function stop(keepWarm = false) {
    const old = session;
    session = null;
    if (!keepWarm || old) discardWarm();
    if (old) {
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
    wakeEvents?.abort();
    watched = source;
    stalledSource = null;
    if (source) {
      wakeEvents = new AbortController();
      for (const event of ['playing', 'seeked', 'loadeddata']) {
        source.addEventListener(event, () => {
          if (event === 'playing' || source.readyState >= 3) stalledSource = null;
          check();
        }, {signal: wakeEvents.signal});
      }
    }
  }
  function validTarget(value) {
    return Number.isFinite(value) && value >= 1 && value <= 240 ? value : 'auto';
  }
  function estimateInterval(samples) {
    // A single step from one constant rate to another yields one boundary;
    // recurring short/long frames yield several boundaries in the same window.
    const intervals = samples.map(({delta, count}) => delta / count);
    const sorted = [...intervals].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    const typical = intervals.map(interval => Math.abs(interval - median) <= Math.max(1100, median * 0.08));
    const outside = typical.filter(value => !value).length;
    const boundaries = typical.filter((value, i) => i > 0 && value !== typical[i - 1]).length;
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
    if (targetPreference !== 'auto' || refreshProbe !== null || now - probedAt < 5000 ||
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
      if (session?.cadence) session.setCadence(session.cadence);
    };
    refreshProbe = requestAnimationFrame(step);
  }
  // The first rate of a session waits for a measurement in progress, though not for long:
  // animation frames may be throttled where video frames are not.
  function awaitingRefresh(job) {
    return targetPreference === 'auto' && refreshProbe !== null && !refreshHz &&
      performance.now() - job.created < 1000;
  }

  function rateFor({intervalUs, errorUs, variable}, playbackRate) {
    const inputFps = 1e6 / intervalUs;
    const automatic = targetPreference === 'auto';
    let targetFps = automatic ? Math.min(240, inputFps * 2) : targetPreference;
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
      this.processing = false;
      this.abort = new AbortController();
      this.generated = 0;
      this.interpolationCount = 0;
      this.interpolationTotalMs = 0;
      this.sampledCount = 0;
      this.sampledTotalMs = 0;
      this.skipped = 0;
      this.behind = 0;
      this.shown = false;
      this.created = this.lastPresentation = performance.now();
      this.callback = (_, meta) => this.onFrame(meta);
    }

    start() {
      // Media events from a player inside a shadow root need not reach the document.
      for (const event of ['pause', 'seeking', 'emptied', 'ended', 'ratechange', 'waiting', 'resize', 'loadstart']) {
        this.source.addEventListener(event, () => {
          if (session === this) {
            if (event === 'waiting') stalledSource = this.source;
            const reusable = ['pause', 'seeking', 'waiting', 'ratechange'].includes(event);
            idle('원본 영상의 재생을 기다리는 중입니다.', 'waiting', reusable);
          }
        }, {signal: this.abort.signal});
      }
      this.frameRequest = this.source.requestVideoFrameCallback(this.callback);
      probeRefresh(this.created);
      const cached = takeWarm(this);
      this.engineReady = cached?.ready;
      if (cached?.cadence && !awaitingRefresh(this)) this.setCadence(cached.cadence);
      else report('warming', '원본 영상의 프레임률을 측정하는 중입니다.');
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
        if (!cadence.settled) return;
        if (this.cadence.variable === cadence.variable) {
          // Irregular intervals use a fixed time grid. Avoid chasing every
          // short-term fluctuation in the nominal encoder rate in auto mode.
          const threshold = cadence.variable ? 0.125 : 0.025;
          if (cadence.variable) this.cadence.maxGapUs = cadence.maxGapUs;
          if (Math.abs(cadence.intervalUs / this.cadence.intervalUs - 1) < threshold) return;
          if (cadence.variable && this.lastTimestamp - this.lastRateChange < 1e6) return;
        }
      }
      this.setCadence(cadence);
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
      this.setCadence({intervalUs, errorUs, variable: false, settled: true, maxGapUs: 1.65 * intervalUs}, true);
    }

    setCadence(cadence, refinement = false) {
      const playbackRate = this.source.playbackRate;
      const next = rateFor(cadence, playbackRate);
      const first = !this.cadence;
      const gridChanged = next.steps !== this.steps;
      this.cadence = cadence;
      this.lastRateChange = this.lastTimestamp;
      if (!refinement) this.stableSpan = null;
      if (!first && (this.bypass !== next.bypass ||
          (!refinement && !next.bypass && Math.abs(this.targetFps - next.targetFps) > this.targetFps * 0.002))) {
        // Restart the output clock and encoder on a new nominal output rate.
        // Take the engine back only after the previous epoch's inference drains.
        stop(true);
        check();
        return;
      }
      Object.assign(this, next);
      this.out?.setInputFps?.(next.inputFps);
      if (next.bypass) {
        this.engineReady?.then(engine => engine.close(), () => {});
        this.engineReady = null;
        report('original', next.limited
          ? '화면 주사율 ' + Math.round(refreshHz) + ' Hz로는 ' + (playbackRate === 1 ? '' : playbackRate + '배속 ') +
            '원본 ' + next.inputFps.toFixed(2) + ' fps보다 많은 프레임을 표시할 수 없어 원본을 재생합니다.'
          : '원본 ' + next.inputFps.toFixed(2) + ' fps가 목표 ' +
            next.targetFps.toFixed(2) + ' fps에 도달해 원본을 재생합니다.');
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
      this.frameRequest = this.source.requestVideoFrameCallback(this.callback);
      const timestamp = Math.round(meta.mediaTime * 1e6);
      if (!Number.isFinite(timestamp)) return;
      const delta = timestamp - this.lastTimestamp;
      const count = meta.presentedFrames - this.lastSequence;
      this.lastSequence = meta.presentedFrames;
      this.lastTimestamp = timestamp;
      if (delta < 0) return idle('영상 시간이 변경되어 원본을 표시합니다.', 'waiting', true);
      this.measure(delta, count);
      if (this.disposed || !this.out || !this.engine || this.source.readyState < 2) return;
      if (this.source.seeking || this.source.paused || this.disposed) return;
      if (timestamp <= this.lastCapture) return;
      this.lastCapture = timestamp;
      try {
        this.rgbContext.drawImage(this.source, 0, 0, this.rgbSurface.width, this.rgbSurface.height);
        const frame = new VideoFrame(this.rgbSurface, {timestamp, alpha: 'discard'});
        this.pendingFrame?.close();
        this.pendingFrame = frame;
        this.pendingSequence = meta.presentedFrames;
      } catch (error) {
        fail(this, error);
        return;
      }
      if (this.processing) return;
      this.processing = true;
      this.work = this.drain().catch(error => fail(this, error)).finally(() => {
        this.processing = false;
      });
    }

    async initialize() {
      if (this.inputFps < 0.99) throw original('약 1 fps 미만의 입력은 원본으로 재생합니다.');
      const width = this.source.videoWidth, height = this.source.videoHeight;
      const probe = new VideoFrame(this.source, {timestamp: 0});
      try {
        if (['pq', 'hlg', 'smpte2084', 'arib-std-b67'].includes(probe.colorSpace.transfer)) {
          throw original('HDR 영상은 보간하지 않고 원본으로 재생합니다.');
        }
      } finally { probe.close(); }
      // Both original and inferred frames must start with the same YUV-to-RGB
      // conversion. Canvas2D and GPU external images can select different
      // matrices on low-resolution BT.709 material, causing alternating hues.
      this.rgbSurface = new OffscreenCanvas(width, height);
      this.rgbContext = this.rgbSurface.getContext('2d', {alpha: false, colorSpace: 'srgb'});
      if (!this.rgbContext) throw Error('SDR 프레임의 색상을 변환할 수 없습니다.');
      report('warming', 'GPU에 ' + YTRifeEngine.modelName + ' 모델을 준비하는 중입니다.');
      const createEngine = () => YTRifeEngine.create(width, height);
      this.engineReady = this.engineReady ? this.engineReady.then(engine => {
        if (engine.reusable !== false || this.disposed) return engine;
        engine.close();
        return createEngine();
      }) : createEngine();
      const engine = await this.engineReady;
      if (this.disposed) return;
      this.engine = engine;
      this.view = NativeRifePresentation.create(this.source);
      this.video = this.view.video;
      const out = await YTRifeNativeOutput.create({
        video: this.video, sourceVideo: this.source, outputMode, width, height,
        fps: this.targetFps, inputFps: this.inputFps, playbackRate: this.source.playbackRate,
        onError: error => fail(this, error), signal: this.abort.signal
      });
      if (this.disposed) { out.close(); return; }
      this.out = out;
      out.setInputFps?.(this.inputFps);
      const outputInfo = out.stats();
      this.outputMode = outputInfo.outputMode || 'compatibility';
      this.outputFallback = outputInfo.outputFallback;
      if (this.outputMode === 'compatibility') this.video.playbackRate = this.source.playbackRate;
      this.lastPresentation = performance.now();
      this.outputStarted = this.lastPresentation;
      this.sampleAt = performance.now();
      this.lastTotal = 0;
      this.sampledSequence = this.lastSequence;
      this.sampledSkipped = this.skipped;
      report('warming', '기본 플레이어에서 보간 결과의 재생을 기다리는 중입니다.');
      this.watchForPresentation();
    }

    async drain() {
      while (this.pendingFrame && !this.disposed) {
        const frame = this.pendingFrame;
        this.pendingFrame = null;
        await this.processFrame(frame, this.pendingSequence);
      }
    }

    async writeIntermediate(previous, current, time, duration) {
      if (this.disposed) return;
      if (!this.out.canWrite(time) && (!this.out.waitForSlot || !await this.out.waitForSlot(time))) return;
      if (this.disposed) return;
      const fraction = (time - previous.timestamp) / (current.timestamp - previous.timestamp);
      const start = performance.now();
      const frame = await this.engine.interpolate(previous, current, time, fraction);
      this.interpolationTotalMs += performance.now() - start;
      this.interpolationCount++;
      try {
        if (!this.disposed && this.out.write(frame, time, duration)) this.generated++;
      } finally { frame.close(); }
    }

    async writeOriginal(frame, time, duration) {
      if (this.disposed) return;
      const out = this.out;
      if (out.waitForSlot && !out.canWrite(time) && !await out.waitForSlot(time)) return;
      if (!this.disposed) out.write(frame, time, duration);
    }

    async processFrame(current, sequence) {
      const timestamp = current.timestamp;
      const previous = this.previous;
      this.previous = null;
      try {
        const period = 1e6 / this.targetFps;
        const delta = previous && timestamp - previous.timestamp;
        if (!previous || this.resetGrid || sequence !== this.previousSequence + 1 || delta >= this.cadence.maxGapUs) {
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
          for (let i = 1; i < steps && !this.disposed; i++) {
            if (this.pendingFrame && this.pendingSequence > sequence + 1) break;
            const offset = Math.round(delta * i / steps);
            const duration = Math.round(delta * (i + 1) / steps) - offset;
            await this.writeIntermediate(previous, current, previous.timestamp + offset, duration);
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
        if (!this.disposed) {
          this.previous = current;
          this.previousSequence = sequence;
        }
      } finally {
        previous?.close();
        if (current !== this.previous) current.close();
      }
    }

    watchForPresentation() {
      if (this.disposed || this.shown || this.showRequest != null || !this.video.requestVideoFrameCallback) return;
      this.showRequest = this.video.requestVideoFrameCallback(() => {
        this.showRequest = null;
        if (this.disposed) return;
        this.observePresentation(performance.now(), this.out.stats().presented);
        this.watchForPresentation();
      });
    }

    cancelShowRequest() {
      if (this.showRequest != null) this.video.cancelVideoFrameCallback(this.showRequest);
      this.showRequest = null;
    }

    observePresentation(now, total) {
      if (!(total > (this.observed || 0))) return;
      this.lastPresentation = now;
      this.observed = total;
      if (!this.shown && total >= 3 && this.generated > 0 && this.video.readyState >= 2) {
        this.view.show();
        this.shown = true;
        this.cancelShowRequest();
        report('running', 'RIFE 보간 영상을 브라우저 기본 플레이어로 재생 중입니다.');
      }
    }

    monitor() {
      // The window may move to another display, also while the original plays.
      probeRefresh(performance.now());
      if (!this.out) return;
      this.view.position();
      const now = performance.now();
      const total = this.out.stats().presented;
      this.observePresentation(now, total);
      if (now - this.sampleAt >= 1000) {
        this.outputFps = (total - this.lastTotal) * 1000 / (now - this.sampleAt);
        const count = this.interpolationCount - this.sampledCount;
        this.interpolationMs = count ? (this.interpolationTotalMs - this.sampledTotalMs) / count : null;
        this.sampledCount = this.interpolationCount;
        this.sampledTotalMs = this.interpolationTotalMs;
        // Fewer frames on screen than the source presents, or source frames that the pipeline
        // never got to, look worse than the original does.
        const presented = this.lastSequence - this.sampledSequence;
        const behind = this.shown && presented > 0 &&
          (total - this.lastTotal < 0.9 * presented || this.skipped - this.sampledSkipped > 0.1 * presented);
        this.behind = behind ? this.behind + 1 : 0;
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
        report('warming', '출력이 버퍼링되어 원본을 표시 중입니다.');
        this.watchForPresentation();
      }
      const retryHint = ' 영상 화질이나 목표 FPS를 낮추면 다시 시도합니다.';
      if (this.behind >= 3) {
        conclude(this, 'original', '보간 영상이 원본보다 적은 프레임으로 표시되어 원본을 재생합니다.' + retryHint);
      } else if (!document.hidden && !this.source.paused && this.source.readyState >= 3 &&
          now - this.lastPresentation > 8000) {
        fail(this, Error('기본 동영상 출력이 진행되지 않아 원본으로 복귀했습니다. 팝업에서 껐다 켜면 다시 시도합니다.'));
      } else if (!this.generated && !this.source.paused && this.source.readyState >= 3 && now - this.outputStarted > 6000) {
        conclude(this, 'original', '연속된 두 프레임을 시간 안에 보간할 수 없어 원본을 재생합니다.' + retryHint);
      }
    }

    stats() {
      const playback = {inputFps: this.inputFps, targetFps: this.targetFps, requestedFps: targetPreference,
        requestedOutputMode: outputMode, outputMode: this.outputMode, outputFallback: this.outputFallback,
        modelName: this.engine?.modelName, backendName: this.engine?.backend, precision: this.engine?.precision};
      if (!this.out) return playback;
      const stats = this.out.stats();
      const lagMs = this.outputMode === 'lowLatency' ? stats.lagMs : stats.firstTimestampUs == null ? null
        : Math.max(0, (this.source.currentTime - stats.firstTimestampUs / 1e6 - this.video.currentTime) * 1000);
      return {...playback, outputFps: this.outputFps, presented: stats.presented,
        interpolationMs: this.interpolationMs, interpolationCount: this.interpolationCount,
        interpolationTotalMs: this.interpolationTotalMs,
        generated: this.generated, codec: stats.codec, lagMs};
    }

    close() {
      this.disposed = true;
      this.abort.abort();
      this.pendingFrame?.close();
      this.pendingFrame = null;
      if (this.frameRequest != null) this.source.cancelVideoFrameCallback(this.frameRequest);
      this.cancelShowRequest();
      this.out?.close();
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

  function idle(detail, kind = 'waiting', keepWarm = false) {
    stop(keepWarm);
    report(kind, detail);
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
    if (document.hidden) { watch(null); return idle('탭을 다시 표시하면 보간을 재개합니다.'); }
    const source = NativeRifeSites.findVideo();
    watch(source);
    if (!source || source === stalledSource || source.paused || source.ended || source.seeking ||
        source.readyState < 2 || !source.videoWidth) {
      const reusable = source && !source.ended && (session || warm)?.source === source;
      return idle('영상을 재생하면 보간을 시작합니다.', 'waiting', reusable);
    }
    if (NativeRifeSites.isAdVideo(source)) return idle('광고가 끝나면 보간을 시작합니다.');
    if (source.mediaKeys) return idle('보호된 영상은 기본 재생을 유지합니다.', 'original');
    // A call, a camera or a game stream is live: frames held back for interpolation add delay.
    if (globalThis.MediaStream && source.srcObject instanceof MediaStream) {
      return idle('실시간 스트림은 지연이 늘지 않도록 원본으로 재생합니다.', 'original');
    }
    if (source.playbackRate <= 0) return idle('정방향 재생에서 보간을 시작합니다.');
    const scope = source.getRootNode();
    if (document.pictureInPictureElement || scope.pictureInPictureElement) return idle('PIP 창에서는 원본을 재생합니다.', 'original');
    const key = sourceKey(source);
    if (lastFailure && !lastFailure.retrying && sameSource(lastFailure, {source, key, stream: source.srcObject})) {
      if (lastFailure.retryAt === null || performance.now() < lastFailure.retryAt) {
        stop();
        return reportOutcome();
      }
      lastFailure.retrying = true;
      lastFailure.attempts++;
    }
    if (session?.source === source && session.key === key && session.stream === source.srcObject) { session.monitor(); return; }
    if (session) stop();
    if (!globalThis.VideoFrame || !navigator.gpu || !source.requestVideoFrameCallback ||
        ((outputMode !== 'lowLatency' || !YTRifeNativeOutput.supportsDirect()) &&
          (!globalThis.VideoEncoder || !globalThis.MediaSource))) {
      return report('error', isSecureContext ? 'WebGPU 또는 선택한 출력 방식에 필요한 동영상 API를 사용할 수 없습니다. 브라우저 그래픽 가속과 사이트 권한을 확인해 주세요.' : '보안 컨텍스트가 필요한 기능입니다. 같은 영상의 HTTPS 페이지에서 다시 시도하세요.');
    }
    session = new Playback(source, key);
    try { session.start(); } catch (error) { fail(session, error); }
  }

  function check() {
    clearTimeout(timer);
    if (!enabled) return;
    if (!chrome.runtime?.id) { watch(null); stop(); NativeRifeSites.disconnect(); return; }
    if (disabledSites.has(site ??= currentSite())) {
      watch(null);
      stop();
      NativeRifeSites.disconnect();
      return report('off', '이 사이트에서는 자동 적용을 껐습니다.');
    }
    reconcile();
    if (!document.hidden) timer = setTimeout(check, session ? 300 : 850);
  }
  function watchPage() {
    pageEvents = new AbortController();
    const options = {signal: pageEvents.signal};
    document.addEventListener('yt-navigate-start', () => { lastFailure = null; stop(); }, options);
    document.addEventListener('visibilitychange', check, options);
    window.addEventListener('pagehide', () => { clearTimeout(timer); watch(null); stop(); NativeRifeSites.disconnect(); }, options);
    window.addEventListener('pageshow', check, options);
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    const snapshot = () => ({...state, ...session?.stats(),
      visible: session?.view?.visible, width: session?.source.videoWidth, height: session?.source.videoHeight,
      site: enabled ? site : undefined});
    if (message?.type === 'rife-status') reply(snapshot());
    if (message?.type === 'rife-collect' && sender.id === chrome.runtime.id) {
      chrome.runtime.sendMessage({type: 'rife-frame', token: message.token, state: snapshot()}).catch(() => {});
      reply(true);
    }
  });
  const defaults = {interpolationEnabled: false, targetFps: 'auto', alignFps: true, outputMode: 'compatibility',
    disabledSites: []};
  function applySettings(prefs) {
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
    if ('outputMode' in prefs) outputMode = prefs.outputMode === 'lowLatency' ? 'lowLatency' : 'compatibility';
    lastFailure = null;
    if (!enabled) {
      if (pageEvents) {
        pageEvents.abort();
        pageEvents = null;
        clearTimeout(timer);
        watch(null);
        stop();
        NativeRifeSites.disconnect();
        report('off', '자동 적용이 꺼져 있습니다.');
      }
      return;
    }
    if (!pageEvents) watchPage();
    if (session) stop(true);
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
