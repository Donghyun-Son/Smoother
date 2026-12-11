// Feed source-timestamped frames to a live video track. The source <video>
// remains the audio clock; a generated track otherwise presents frame bursts
// as fast as its producer can write them.
(() => {
  'use strict';
  const t = SmootherText;

  function supported() {
    return typeof MediaStreamTrackGenerator === 'function' &&
      typeof MediaStream === 'function' && typeof VideoFrame === 'function';
  }

  // The queue and the pacing that the live outputs share: the video track here and the page
  // canvas in canvas-output.js. Each output only puts a due frame on screen. deliver(frame,
  // timing) does that, and may return a promise: until it settles, the frame still counts
  // against the queue. timing.refreshTime is the fitted time of the animation frame that the
  // frame goes out at, or null for a timer, and timing.refreshMs the fitted refresh period.
  // The frames that the core accepts are its own, and it closes each one, shown or not.
  // release() frees what the output holds once the core has closed.
  //
  // An output that queues something other than VideoFrames passes adopt(image, timestamp,
  // duration), which returns the core's own reference, and its own capacity. prepare(frame)
  // starts work that a queued frame needs before it can be shown, at prepareAheadMs() before
  // it is due and, at the latest, when it is shown; the GPU output renders interpolated frames
  // there. readyMs(image) is how long after it is written a frame is ready, and baseLead(input,
  // output) the shortest wait, in milliseconds per frame period.
  function createPaced({sourceVideo, width, height, fps, inputFps, playbackRate = 1, signal, onError, deliver, release,
    tooLargeMessage, adopt, capacity: fixedCapacity, prepare, prepareAheadMs, readyMs, baseLead}) {
    // Limit retained GPU surfaces by both frame count and approximate RGBA size.
    const capacity = fixedCapacity ?? Math.min(24, Math.floor(96 * 1024 * 1024 / (width * height * 4)));
    if (capacity < 1) throw Error(tooLargeMessage);
    const frames = [];
    // The next original has to arrive before the intermediate frames can be
    // produced. Re-evaluate this delay on sustained changes of source cadence,
    // and lengthen it while frames are ready later than it allows.
    let leadMs = 45, baseLeadMs = 45, maxLeadMs = 45, inputPeriodMs = 1000 / 30;
    let slowest = [], slowestNow = -Infinity, intervalEnd = -Infinity, secondEnd = null;
    let levelNow = -Infinity, levelBefore = -Infinity, levelSince = -Infinity;
    let started = null, leadSettled = 0;
    let timer = null, animation = null;
    let refreshMs = 1000 / 60, lastRefresh = -Infinity, grid = null, consecutive = false;
    const intervals = [];
    let clockOffset = null, clockAverage = 0, clockRecent = 0, clockReadings = 0, clockTime = -Infinity;
    let stalled = false;
    let wakeProducer = null;
    let closed = false, writing = false, lastAccepted = -Infinity;
    let submitted = 0, dropped = 0;

    function close() {
      if (closed) return;
      closed = true;
      wakeProducer?.();
      signal?.removeEventListener('abort', close);
      unschedule();
      for (const frame of frames) frame.close();
      frames.length = 0;
      release?.();
    }
    function fail(error) {
      if (closed) return;
      close();
      onError?.(error);
    }
    function dueInMs(timestampUs, sourceMs = sourceVideo.currentTime * 1000) {
      return leadMs + (timestampUs / 1000 - sourceMs) / playbackRate;
    }
    // The track shows whichever frame is newest when the display refreshes, so
    // the write time decides the refresh. A timer write lands on either side of
    // a refresh by a millisecond of jitter. While due times are close to a
    // refresh, which 59.94 FPS output on a 60 Hz display passes every 17 s for
    // a few seconds, frames then alternate between showing twice and not at
    // all. In a visible page each refresh instead writes the frame due by then.
    function refreshSynced() {
      return typeof requestAnimationFrame === 'function' && globalThis.document?.visibilityState === 'visible';
    }
    function unschedule() {
      clearTimeout(timer);
      timer = null;
      if (animation !== null) cancelAnimationFrame(animation);
      animation = null;
    }
    function pump() {
      if (closed || writing || timer !== null || !frames.length) return;
      if (refreshSynced() && !stalled) {
        // Look at every refresh while frames wait, which also keeps track of
        // the refresh timing. Animation frames may stop, as in a page being
        // hidden. If none arrives within two refreshes, write from timers
        // until one does.
        if (animation !== null) return;
        consecutive = performance.now() - lastRefresh < refreshMs;
        animation = requestAnimationFrame(onRefresh);
        timer = setTimeout(() => {
          timer = null;
          stalled = true;
          pump();
        }, 2 * refreshMs);
        return;
      }
      const sourceMs = clockNow();
      const delay = dueInMs(frames[0].timestamp, sourceMs);
      if (delay > 1) {
        prepareDue(sourceMs);
        // Without refreshes, wake in time to prepare the next frame as well as to show it.
        const ahead = prepare ? Math.max(0, delay - (prepareAheadMs?.() ?? 0)) : delay;
        timer = setTimeout(() => { timer = null; pump(); }, Math.max(1, Math.min(ahead || delay, 250)));
        return;
      }
      // Notice when animation frames resume.
      if (stalled && animation === null && refreshSynced()) {
        consecutive = false;
        animation = requestAnimationFrame(onRefresh);
      }
      writeDue(sourceMs);
    }
    function onRefresh(refreshTime) {
      clearTimeout(timer);
      animation = timer = null;
      stalled = false;
      if (closed) return;
      const time = refreshGrid(refreshTime);
      if (writing || !frames.length) return pump();
      // Show each frame from the refresh that falls closest to its due time.
      const sourceMs = refreshClock(time);
      if (dueInMs(frames[0].timestamp, sourceMs) <= refreshMs / 2) writeDue(sourceMs, refreshMs / 2, time);
      else pump();
      // After this refresh's frame went out: start the work of the frames due soon, so that it
      // runs between two presents rather than ahead of one.
      prepareDue(sourceMs);
    }
    function prepareDue(sourceMs = clockNow()) {
      if (!prepare || closed) return;
      const ahead = prepareAheadMs?.() ?? 0;
      for (const frame of frames) {
        if (dueInMs(frame.timestamp, sourceMs) > ahead) break;
        startPrepare(frame);
      }
    }
    function startPrepare(frame) {
      if (frame.preparing !== undefined) return frame.preparing;
      try {
        frame.preparing = prepare(frame) ?? null;
      } catch (error) {
        frame.preparing = null;
        fail(error);
      }
      return frame.preparing;
    }
    // Animation frame timestamps are refresh times give or take a millisecond
    // or two, which near a frame boundary would again alternate between
    // repeated and skipped frames. Fit a regular grid of refreshes to them by
    // least squares, and decide at the fitted times.
    function refreshGrid(time) {
      const interval = time - lastRefresh;
      lastRefresh = time;
      // Callbacks asked for within a refresh of the last one are mostly one
      // refresh apart. When the queue runs empty, as while frames come late,
      // the next callback is asked for later and comes several refreshes on:
      // that distance would pass for a refresh several times as long.
      if (consecutive && interval > 3 && interval < 100) {
        intervals.push(interval);
        if (intervals.length > 15) intervals.shift();
      }
      const typical = [...intervals].sort((a, b) => a - b)[intervals.length >> 1];
      if (grid && intervals.length >= 8 && Math.abs(typical - refreshMs) > refreshMs / 4) grid = null;
      if (grid) {
        const t = time - grid.start, n = Math.round((t - grid.phase) / refreshMs);
        if (Math.abs(t - grid.phase - n * refreshMs) < refreshMs / 4) {
          grid.misses = 0;
          if (grid.count >= 4096) for (const key of ['count', 'sn', 'st', 'snn', 'snt']) grid[key] /= 2;
          grid.count++;
          grid.sn += n;
          grid.st += t;
          grid.snn += n * n;
          grid.snt += n * t;
          const spread = grid.count * grid.snn - grid.sn * grid.sn;
          // Until the fit spans enough refreshes, noise would dominate its slope.
          if (n >= 30 && spread > 0) refreshMs = (grid.count * grid.snt - grid.sn * grid.st) / spread;
          grid.phase = (grid.st - refreshMs * grid.sn) / grid.count;
          return grid.start + grid.phase + n * refreshMs;
        }
        if (++grid.misses < 3) return time;
      }
      // Start over, as after a change of refresh rate.
      if (intervals.length) refreshMs = typical;
      grid = {start: time, phase: 0, count: 1, sn: 0, st: 0, snn: 0, snt: 0, misses: 0};
      return time;
    }
    // The source position at a refresh. A media clock that audio drives wobbles
    // around the system clock: in Chromium on Windows it runs ahead in small
    // steps and then stands still for up to 10 ms, 6 to 12 times a second, so
    // that readings lie up to 6 ms to either side, and further in media time
    // when playing faster. Half a refresh of a 240 Hz display is 2 ms. Average
    // the readings over two seconds, which leaves a fraction of a millisecond
    // of the wobble, and move the clock only in steps of a millisecond. When
    // the clock itself jumps, the readings of the last quarter second leave
    // that average together: start over from them.
    function refreshClock(refreshTime) {
      // Read both clocks at callback time. Apply their offset at the refresh below.
      const offset = sourceVideo.currentTime * 1000 - performance.now() * playbackRate;
      const elapsed = refreshTime - clockTime;
      clockTime = refreshTime;
      // Also start over after a pause in the refreshes, as in a page that was hidden.
      if (!(elapsed < 1000) || Math.abs(clockRecent - clockAverage) > 5 * playbackRate) clockReadings = 0;
      clockReadings++;
      // The first readings count equally: one alone can be 5 ms off, and would
      // otherwise weigh on the average for seconds.
      const weight = span => Math.max(1 / clockReadings, Math.min(1, elapsed / span));
      clockAverage += (offset - clockAverage) * weight(2000);
      clockRecent += (offset - clockRecent) * weight(250);
      if (clockOffset === null || Math.abs(clockAverage - clockOffset) > playbackRate) clockOffset = clockAverage;
      return clockOffset + refreshTime * playbackRate;
    }
    // The source position between refreshes, as when a busy page delays an
    // animation frame and a timer writes the frame. The average holds for a
    // while; without refreshes, as in a hidden page, only a reading is current.
    function clockNow() {
      const now = performance.now();
      return now - clockTime < 1000 ? clockOffset + now * playbackRate : sourceVideo.currentTime * 1000;
    }
    function writeDue(sourceMs, toleranceMs = 0, refreshTime = null) {
      // Only the newest frame due on this timer tick or refresh can be shown.
      while (frames.length > 1 && dueInMs(frames[1].timestamp, sourceMs) <= toleranceMs) {
        frames.shift().close();
        dropped++;
      }
      const frame = frames.shift();
      if (dueInMs(frame.timestamp, sourceMs) < -framePeriodMs) {
        frame.close();
        dropped++;
        wakeProducer?.();
        pump();
        return;
      }
      writing = true;
      let pending;
      try {
        // A frame whose work has not started yet starts it now, late as it is.
        const preparing = prepare ? startPrepare(frame) : null;
        pending = typeof preparing?.then === 'function'
          ? preparing.then(() => closed ? undefined : deliver(frame, {refreshTime, refreshMs}))
          : deliver(frame, {refreshTime, refreshMs});
      } catch (error) {
        fail(error);
        return delivered(frame);
      }
      // An output that shows the frame at once, as a canvas does, is ready for the next one.
      if (typeof pending?.then !== 'function') return delivered(frame);
      (async () => {
        try {
          await pending;
        } catch (error) {
          fail(error);
        } finally {
          delivered(frame);
        }
      })();
    }
    function delivered(frame) {
      frame.close();
      writing = false;
      wakeProducer?.();
      pump();
    }
    const framePeriodMs = 1000 / (fps * playbackRate);
    function canWrite(timestampUs) {
      return !closed && frames.length + Number(writing) < capacity &&
        (timestampUs === undefined || (timestampUs > lastAccepted && dueInMs(timestampUs) >= -framePeriodMs));
    }
    // With a high target/input ratio an entire source pair may exceed the safe
    // surface budget. Let the serial producer wait for one free surface, up to
    // its presentation deadline. No VideoFrame is allocated for a waiting tick.
    function waitForSlot(timestampUs) {
      if (canWrite(timestampUs)) return Promise.resolve(true);
      if (closed || wakeProducer || !(timestampUs > lastAccepted && dueInMs(timestampUs) > 0)) return Promise.resolve(false);
      return new Promise(resolve => {
        let timeout;
        function finish(available) {
          clearTimeout(timeout);
          wakeProducer = null;
          resolve(available);
        }
        // Called when a surface may have come free or the deadline may have moved,
        // as on a new input rate. A queue that is still full keeps the wait going.
        wakeProducer = () => {
          clearTimeout(timeout);
          const remaining = dueInMs(timestampUs);
          if (closed || !(remaining >= 0)) finish(false);
          else if (canWrite(timestampUs)) finish(true);
          else timeout = setTimeout(() => finish(false), Math.ceil(remaining));
        };
        wakeProducer();
      });
    }
    function setInputFps(rate) {
      if (closed || !Number.isFinite(rate) || rate <= 0) return;
      inputPeriodMs = 1000 / (rate * playbackRate);
      // Allow up to two output intervals of scheduling jitter. At 30→60 this
      // gives a 65 ms budget; fast sources still use the 45 ms floor. Slow
      // sources always need at least one full input interval for the next pair.
      const base = baseLead ? baseLead(inputPeriodMs, framePeriodMs)
        : Math.max(45, inputPeriodMs + 8, Math.min(65, inputPeriodMs + 2 * framePeriodMs));
      // Frames of another cadence are ready at other times: measure again.
      if (Math.abs(base - baseLeadMs) > 2) {
        slowest = [];
        slowestNow = levelNow = levelBefore = -Infinity;
        leadMs = base;
      }
      baseLeadMs = base;
      maxLeadMs = base + inputPeriodMs;
      leadMs = Math.min(maxLeadMs, Math.max(baseLeadMs, leadMs));
      wakeProducer?.();
      unschedule();
      pump();
    }
    // The wait also has to cover how long after its place in the source a
    // frame is ready here: the next original has to be presented, captured and
    // interpolated first. Chromium presents a source frame some time before or
    // after its place on the media clock, a time that drifts through a whole
    // frame interval in about half a minute, and a slower GPU takes tens of
    // milliseconds over the rest. A frame also has to be here half a refresh
    // before it is due, to go out at the refresh nearest that time. With the
    // fixed wait alone, intermediate frames then come a few milliseconds too
    // late for seconds on end and show a refresh late or not at all, unevenly
    // between the originals. Wait for as long as frames kept taking at some
    // time in the last half minute to minute, never less than the fixed wait,
    // and at most one input interval more: frames later than that are lost
    // either way.
    function settleLead(timestampUs, image) {
      const now = performance.now();
      started ??= now;
      // Starting up delays the first frames by more than playback does later.
      if (now - started < 2000) return;
      const late = (clockNow() - timestampUs / 1000) / playbackRate + (readyMs?.(image) ?? 0);
      const margin = (refreshSynced() && !stalled ? refreshMs / 2 : 0) + 4;
      if (!(late + margin <= maxLeadMs + framePeriodMs)) return;
      // The slowest frame of each input interval is the first intermediate
      // frame after an original. A hitch delays those of a few intervals, a
      // few times a minute, and waiting for them all would add 10 ms for good.
      // Take what a fifth of the intervals of a second exceed.
      if (now >= intervalEnd) {
        if (slowestNow > -Infinity) slowest.push(slowestNow);
        slowestNow = -Infinity;
        intervalEnd = now + 0.75 * inputPeriodMs;
      }
      slowestNow = Math.max(slowestNow, late);
      secondEnd ??= now + 1000;
      if (now >= secondEnd && slowest.length >= 8) {
        if (now - levelSince > 30000) {
          levelBefore = levelNow;
          levelNow = -Infinity;
          levelSince = now;
        }
        slowest.sort((a, b) => a - b);
        levelNow = Math.max(levelNow, slowest[Math.floor(slowest.length * 0.8)]);
        slowest = [];
        secondEnd = now + 1000;
      }
      const wanted = Math.max(levelNow, levelBefore) + margin;
      // Lengthen at once. Shorten by a millisecond a second, so that the
      // frames give way one refresh at a time, seconds apart.
      leadMs = Math.max(baseLeadMs, Math.min(maxLeadMs, wanted), leadMs - Math.max(0, now - leadSettled) / 1000);
      leadSettled = now;
    }
    function write(image, timestampUs, durationUs = 1e6 / fps) {
      const ts = Math.round(timestampUs), duration = Math.round(durationUs);
      const valid = Number.isSafeInteger(ts) && Number.isSafeInteger(duration) && duration > 0;
      // A frame that comes too late to be accepted says so as well.
      if (valid && !closed && ts > lastAccepted) settleLead(ts, image);
      if (!valid || !canWrite(ts)) { dropped++; return false; }
      try {
        frames.push(adopt ? adopt(image, ts, duration) : new VideoFrame(image, {timestamp: ts, duration, alpha: 'discard'}));
        lastAccepted = ts;
        submitted++;
        pump();
        prepareDue();
        return true;
      } catch (error) { fail(error); return false; }
    }
    setInputFps(inputFps);
    signal?.addEventListener('abort', close, {once: true});
    return {
      canWrite, write, close, fail, setInputFps, waitForSlot,
      get closed() { return closed; },
      stats: () => ({submitted, dropped, queue: frames.length, leadMs, baseLeadMs, lateMs: Math.max(levelNow, levelBefore)})
    };
  }

  function create({video, sourceVideo, width, height, fps, inputFps, playbackRate = 1, signal, onError}) {
    signal?.throwIfAborted();
    if (!supported() || !sourceVideo || !(playbackRate > 0)) {
      throw Error(t('directUnavailable'));
    }

    // The core checks the surface budget before the track exists.
    let track, writer, stream, callback;
    const issued = [];
    let presented = 0, lagMs = null;
    let firstIssued = null, sourceClockVerified;
    const paced = createPaced({sourceVideo, width, height, fps, inputFps, playbackRate, signal, onError,
      deliver, release, tooLargeMessage: t('directFrameTooLarge')});
    const fail = paced.fail;

    function release() {
      video.removeEventListener('error', mediaError);
      if (callback != null) video.cancelVideoFrameCallback(callback);
      issued.length = 0;
      if (writer) writer.abort().catch(() => {}).finally(() => writer.releaseLock());
      track?.stop();
      if (stream && video.srcObject === stream) {
        video.pause();
        video.srcObject = null;
      }
    }
    function mediaError() {
      fail(new Error(video.error?.message || t('directPlaybackError')));
    }
    function deliver(frame) {
      if (sourceClockVerified !== false) {
        firstIssued ??= frame.timestamp;
        issued.push(frame.timestamp);
        if (issued.length > 64) issued.shift();
      }
      return writer.write(frame);
    }
    function onPresented(_, meta) {
      if (paced.closed) return;
      presented = meta.presentedFrames;
      callback = video.requestVideoFrameCallback(onPresented);
      if (sourceClockVerified === false) return;
      // Establish the clock origin once. A rebased timestamp can later equal
      // an older submitted source PTS, so a per-frame membership test alone
      // would turn an unrelated clock into a plausible but incorrect delay.
      const pts = Math.round(meta.mediaTime * 1e6);
      const known = issued.includes(pts);
      if (sourceClockVerified === undefined && firstIssued !== null) {
        // If the first callback was delayed, a time starting at zero cannot
        // exceed the entire span submitted to the track. An overlap is
        // ambiguous; leave lag unavailable for this output session.
        const span = issued[issued.length - 1] - firstIssued;
        sourceClockVerified = known && (pts > span || (pts === firstIssued && issued.length === 1));
      }
      lagMs = sourceClockVerified && known ? Math.max(0, (sourceVideo.currentTime - meta.mediaTime) * 1000 +
        (meta.expectedDisplayTime - performance.now()) * playbackRate) : null;
    }
    try {
      track = new MediaStreamTrackGenerator({kind: 'video'});
      writer = track.writable.getWriter();
      // WritableStream rejects closed as well as write() on track failures.
      writer.closed.catch(fail);
      stream = new MediaStream([track]);
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      video.defaultPlaybackRate = video.playbackRate = 1;
      video.addEventListener('error', mediaError);
      callback = video.requestVideoFrameCallback(onPresented);
      // A live stream needs its first frame before play() can resolve.
      video.play().catch(fail);
    } catch (error) { paced.close(); throw error; }
    function stats() {
      return {outputMode: 'lowLatency', outputFallback: null, codec: 'MediaStreamTrackGenerator',
        ...paced.stats(), presented, lagMs};
    }
    const {canWrite, write, close, setInputFps, waitForSlot} = paced;
    return {canWrite, write, close, stats, setInputFps, waitForSlot};
  }

  globalThis.NativeRifeDirectOutput = Object.freeze({supported, create, createPaced});
})();
