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
  // frame goes out at, or null for a timer, timing.refreshMs the fitted refresh period, and
  // timing.sourceMs the estimate of the source clock, in media milliseconds, that it went by.
  // The frames that the core accepts are its own, and it closes each one, shown or not.
  // release() frees what the output holds once the core has closed.
  //
  // An output that queues something other than VideoFrames passes adopt(image, timestamp,
  // duration), which returns the core's own reference, and its own capacity. prepare(frame)
  // starts work that a queued frame needs before it can be shown, at prepareAheadMs() before
  // it is due and, at the latest, when it is shown; the GPU output renders interpolated frames
  // there. readyMs(image) is how long after it is written a frame is ready, and baseLead(input,
  // output, sourceDelayMs) the shortest wait given those periods and the arrival delay, in ms.
  //
  // fps and inputFps count frames per second of media. The playback rate turns media time into
  // time on the system clock, and setPlaybackRate(rate) changes it while frames are queued: they
  // keep their media timestamps and come due as the source clock reaches them at the new pace.
  function createPaced({sourceVideo, width, height, fps, inputFps, playbackRate = 1, signal, onError, deliver, release,
    tooLargeMessage, adopt, capacity: fixedCapacity, prepare, prepareAheadMs, readyMs, baseLead}) {
    // Limit retained GPU surfaces by both frame count and approximate RGBA size.
    const capacity = fixedCapacity ?? Math.min(24, Math.floor(96 * 1024 * 1024 / (width * height * 4)));
    if (capacity < 1) throw Error(tooLargeMessage);
    const frames = [];
    let rate = playbackRate, inputRate = 30, cadenceSet = false;
    // The next original has to arrive before the intermediate frames can be
    // produced. Re-evaluate this delay on sustained changes of source cadence,
    // and lengthen it while frames are ready later than it allows.
    let leadMs = 45, baseLeadMs = 45, nominalLeadMs = 45, maxLeadMs = 45;
    let inputPeriodMs = 1000 / 30, framePeriodMs = 1000 / (fps * rate);
    let slowest = [], slowestNow = -Infinity, intervalEnd = -Infinity, secondEnd = null;
    let levelNow = -Infinity, levelBefore = -Infinity, levelSince = -Infinity;
    let started = null, leadSettled = 0, quietUntil = -Infinity, glide = null, rateChanged = -Infinity;
    const startupMs = 2000, initialDelays = [];
    let leadReadyAt = Infinity;
    // A change of rate that the source clock has not shown yet, and the last frame shown.
    let rateComing = null, shownTs = null;
    // The wait wanted before a change of rate held it to the limits of the new one.
    let held = null;
    let timer = null, animation = null;
    let refreshMs = 1000 / 60, lastRefresh = -Infinity, grid = null, consecutive = false;
    const intervals = [];
    let clockOffset = null, clockAverage = 0, clockRecent = 0, clockReadings = 0, clockTime = -Infinity;
    let stalled = false;
    let wakeProducer = null;
    let closed = false, writing = false, lastAccepted = -Infinity;
    let submitted = 0, dropped = 0;

    function clearQueue() {
      unschedule();
      for (const frame of frames) frame.close();
      frames.length = 0;
      wakeProducer?.();
    }
    // The page can take over during a speed hold. The next write must use its
    // current clock, even if playback returns before the next animation frame.
    function suspend() {
      clearQueue();
      // No more refreshes will come to pick up a pending speed change.
      if (rateComing) takeRate(rateComing.next, performance.now());
      clockTime = -Infinity;
      clockOffset = glide = shownTs = null;
    }
    function close() {
      if (closed) return;
      closed = true;
      signal?.removeEventListener('abort', close);
      clearQueue();
      release?.();
    }
    function fail(error) {
      if (closed) return;
      close();
      onError?.(error);
    }
    // By default, the clock that the frames go out by: the estimate while refreshes keep it, the
    // reading otherwise. Chromium's reading steps about 15 ms of media ahead when the rate changes,
    // a step that the estimate leaves out while the change is coming; judged by the reading, frames
    // that the source presents 30 to 40 ms of media after its clock passed them looked a frame
    // late and were refused, although they went out on time.
    function dueInMs(timestampUs, sourceMs = clockNow()) {
      const wait = lead(performance.now(), sourceMs);
      // How far the picture has to go, in media time.
      const ahead = timestampUs / 1000 - sourceMs + wait * rate;
      if (!glide) return ahead / rate;
      if (glide.picture !== undefined) {
        // The picture at its own pace, until the clock is the wait wanted ahead of it.
        const span = (leadMs - wait) * rate / (rate - glide.pace), during = glide.pace * span;
        return ahead <= during ? ahead / glide.pace : span + (ahead - during) / rate;
      }
      // While the wait moves, the picture goes at another pace, the old one: pace times the rate.
      const step = glide.from < leadMs ? glide.speed : -glide.speed, pace = 1 - step;
      const span = Math.abs(leadMs - wait) / glide.speed, during = rate * pace * span;
      return ahead <= during ? ahead / (rate * pace) : span + (ahead - during) / rate;
    }
    // The wait in effect. leadMs is the wait wanted; after a change of playback rate the picture
    // goes on at the old pace for a while and the wait moves to leadMs (see setPlaybackRate).
    function lead(now = performance.now(), sourceMs) {
      if (!glide) return leadMs;
      if (glide.picture !== undefined) {
        const wait = ((sourceMs ?? clockNow()) - glide.picture - glide.pace * Math.max(0, now - glide.at)) / rate;
        if (!(wait < leadMs)) glide = null;
        return Math.min(leadMs, wait);
      }
      const moved = Math.max(0, now - glide.at) * glide.speed;
      const value = glide.from < leadMs ? Math.min(leadMs, glide.from + moved) : Math.max(leadMs, glide.from - moved);
      if (value === leadMs) glide = null;
      return value;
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
      // Without refreshes no estimate of the clock waits for the change: take it now.
      if (rateComing && (!refreshSynced() || stalled)) takeRate(rateComing.next, rateComing.at);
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
      catchUp(sourceMs);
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
      catchUp(sourceMs);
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
        // A late frame may leave the queue without reaching writeDue. Observe failures
        // when preparation starts so the controller can still replace a failed model.
        frame.preparing?.catch(fail);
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
      const now = performance.now(), reading = sourceVideo.currentTime * 1000;
      let offset = reading - now * rate;
      const elapsed = refreshTime - clockTime;
      clockTime = refreshTime;
      if (rateComing) {
        // The clock leaves the old line in the direction of the new rate: by more than the wobble,
        // it has changed pace, as long ago as that distance takes at the difference of the rates.
        // Chromium's currentTime also reads about 15 ms of media further at once when the rate
        // changes, and then goes on at the old pace for 80 to 90 ms: a step, not the change of
        // pace. Count from the nearest that the readings have come to the old line since the
        // call, which takes that step in: taken for the change, it put the estimate 60 to 80 ms
        // of media ahead of the clock, and pulling it back held the picture after the source's
        // own skip.
        const change = rateComing.next - rate, ahead = (offset - clockOffset) * Math.sign(change);
        rateComing.floor = Math.min(rateComing.floor, ahead);
        const left = ahead - rateComing.floor;
        if (left > 8 * rate || now - rateComing.at > 300 || !(elapsed < 1000)) {
          takeRate(rateComing.next, Math.min(now, Math.max(rateComing.at - 50, now - left / Math.abs(change))));
          offset = reading - now * rate;
        }
      }
      // Also start over after a pause in the refreshes, as in a page that was hidden. The limits
      // count in media milliseconds per millisecond of the system clock, so that they stand for
      // the same distance on screen at any playback rate. While a change of rate is coming, the
      // readings leaving the average are that change, not a jump.
      if (!(elapsed < 1000) || (!rateComing && Math.abs(clockRecent - clockAverage) > 5 * rate)) clockReadings = 0;
      clockReadings++;
      // The first readings count equally: one alone can be 5 ms off, and would
      // otherwise weigh on the average for seconds.
      const weight = span => Math.max(1 / clockReadings, Math.min(1, elapsed / span));
      // After a change of playback rate the clock takes tens of milliseconds to reach its new
      // pace. Average over half the time since then, from 25 ms up, so that the readings taken
      // on the way weigh less and less: a reading's weight falls with the square of the time
      // since the change, so one taken 30 ms after it keeps a tenth of its weight at 100 ms.
      const since = Math.max(25, (refreshTime - rateChanged) / 2);
      clockAverage += (offset - clockAverage) * weight(Math.min(2000, since));
      clockRecent += (offset - clockRecent) * weight(Math.min(250, since));
      if (clockOffset === null || Math.abs(clockAverage - clockOffset) > rate) clockOffset = clockAverage;
      return clockOffset + refreshTime * rate;
    }
    // The source position between refreshes, as when a busy page delays an
    // animation frame and a timer writes the frame. The average holds for a
    // while; without refreshes, as in a hidden page, only a reading is current.
    function clockNow() {
      const now = performance.now();
      return now - clockTime < 1000 ? clockOffset + now * rate : sourceVideo.currentTime * 1000;
    }
    function writeDue(sourceMs, toleranceMs = 0, refreshTime = null) {
      // Only the newest frame due on this timer tick or refresh can be shown.
      while (frames.length > 1 && dueInMs(frames[1].timestamp, sourceMs) <= toleranceMs) {
        frames.shift().close();
        dropped++;
      }
      const frame = frames.shift();
      // A frame more than a frame late is past, unless this is the refresh nearest its due time:
      // the newest due then, it would show half a refresh late at most. At 120 FPS on a 60 Hz
      // display, as when a 60 FPS source passes through at 2x, frames come four output frames
      // apart and fall up to 8.3 ms before a refresh, which the frame period of 4.2 ms dropped.
      if (dueInMs(frame.timestamp, sourceMs) < -Math.max(framePeriodMs, toleranceMs)) {
        frame.close();
        dropped++;
        wakeProducer?.();
        pump();
        return;
      }
      writing = true;
      shownTs = frame.timestamp;
      let pending;
      try {
        // A frame whose work has not started yet starts it now, late as it is.
        const preparing = prepare ? startPrepare(frame) : null;
        if (closed) return delivered(frame);
        const timing = {refreshTime, refreshMs, sourceMs};
        pending = typeof preparing?.then === 'function'
          ? preparing.then(() => closed || shownTs === null ? undefined : deliver(frame, timing))
          : deliver(frame, timing);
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
    function canWrite(timestampUs) {
      return !closed && frames.length + Number(writing) < capacity &&
        (timestampUs === undefined || (timestampUs > lastAccepted && dueInMs(timestampUs) >= -framePeriodMs));
    }
    // At 4K the track holds three frames: just 12.5 ms at 120 FPS played at 2x. Playback
    // can finish one pair while the next original waits, but the following one replaces it.
    // If the producer is that far ahead while the queue is full, shorten the wait by at
    // most one input period at a time. Leave half an input period for scheduling jitter.
    // A source that already arrives late needs no cut. The canvas sets its own capacity.
    function fitQueue(remaining) {
      if (fixedCapacity != null || glide) return;
      // A write may land half a refresh after its deadline. Leave a quarter refresh of
      // slack in the fit so microsecond rounding cannot alternate sides of that boundary.
      const refresh = refreshSynced() && !stalled ? refreshMs : 0;
      if (leadMs + refresh / 2 <= capacity * framePeriodMs + 2 * inputPeriodMs) return;
      const queued = capacity * framePeriodMs - refresh / 4;
      const floor = Math.max(inputPeriodMs + 8, queued + 1.5 * inputPeriodMs);
      const excess = remaining - queued - inputPeriodMs;
      if (excess <= 0 || leadMs <= floor) return;
      leadMs = Math.max(floor, leadMs - Math.min(excess, inputPeriodMs));
      baseLeadMs = Math.min(baseLeadMs, leadMs);
      // The time spent waiting for a slot was part of the old lateness samples. Measure
      // again with the same upper limit so genuinely late arrivals can still lengthen it.
      slowest = [];
      slowestNow = levelNow = levelBefore = -Infinity;
    }
    // With a high target/input ratio an entire source pair may exceed the safe
    // surface budget. Let the serial producer wait for one free surface, up to
    // its presentation deadline. No VideoFrame is allocated for a waiting tick.
    function waitForSlot(timestampUs) {
      if (canWrite(timestampUs)) return Promise.resolve(true);
      if (closed || wakeProducer || !(timestampUs > lastAccepted)) return Promise.resolve(false);
      const remaining = dueInMs(timestampUs);
      if (!(remaining > 0)) {
        // With no frames left, a later source may miss every shortened deadline. No
        // write would reach settleLead to lengthen the wait. Restore the nominal wait
        // only if it can still show this frame, leaving stale frames and rate changes alone.
        if (!glide && !writing && !frames.length && leadMs < nominalLeadMs &&
            remaining + nominalLeadMs - leadMs >= -framePeriodMs) {
          leadMs = nominalLeadMs;
          return Promise.resolve(true);
        }
        return Promise.resolve(false);
      }
      fitQueue(remaining);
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
    // The shortest wait for the input and output periods on the system clock at this rate.
    function periods() {
      inputPeriodMs = 1000 / (inputRate * rate);
      framePeriodMs = 1000 / (fps * rate);
      // Allow up to two output intervals of scheduling jitter. At 30→60 this
      // gives a 65 ms budget; fast sources still use the 45 ms floor. Slow
      // sources always need at least one full input interval for the next pair.
      return baseLead ? baseLead(inputPeriodMs, framePeriodMs)
        : Math.max(45, inputPeriodMs + 8, Math.min(65, inputPeriodMs + 2 * framePeriodMs));
    }
    // cut: whether a wait longer than the new limits allow goes down to them at once. Without,
    // it shortens as slowly as settleLead lets any wait shorten.
    function limit(base, cut = true) {
      nominalLeadMs = baseLeadMs = base;
      maxLeadMs = base + inputPeriodMs;
      leadMs = Math.max(baseLeadMs, cut ? Math.min(maxLeadMs, leadMs) : leadMs);
      // Deadlines moved: a waiting producer and the next write go by the new ones.
      wakeProducer?.();
      unschedule();
      pump();
    }
    // The controller calls this at every change of playback rate too, with the cadence it had.
    // The GPU stream's shortest wait also follows the render time it measures, 34.7 ms with the
    // 8 ms assumed at first and 30.7 ms once 4 ms is measured, at 30 → 60 FPS. Compared with the
    // shortest wait of the last call, that drift looked like a new cadence: in Chromium the first
    // change of rate threw away a wait of 68 to 72 ms that late frames had asked for, and with the
    // 30.7 ms left the frames of the next 112 to 135 ms were refused as past due. So only a new
    // cadence that moves the shortest wait by more than 2 ms, at the render time of now, measures
    // again; the same cadence keeps the wait, and a shorter shortest wait does not cut it at once.
    function setInputFps(fpsIn) {
      if (closed || !Number.isFinite(fpsIn) || fpsIn <= 0) return;
      const first = !cadenceSet, before = first || fpsIn === inputRate ? null : periods();
      const sameTrackRate = !first && fixedCapacity == null && Math.abs(fpsIn / inputRate - 1) < 0.002;
      cadenceSet = true;
      inputRate = fpsIn;
      const base = periods();
      // A refinement of the same nominal rate must not undo fitQueue and block the producer again.
      if (sameTrackRate && baseLeadMs < nominalLeadMs) return;
      // Frames of another cadence are ready at other times: measure again.
      if (first || (before !== null && Math.abs(base - before) > 2)) {
        initialDelays.length = 0;
        slowest = [];
        slowestNow = levelNow = levelBefore = -Infinity;
        leadMs = base;
        limit(base);
      } else limit(base, before !== null);
    }
    // A new playback rate, as when a page plays at double speed while a key is held. Nothing is
    // flushed or rebuilt. Three things have to carry over without a jump on screen:
    //
    // The source clock. With audio, Chromium's media clock does not change pace when ratechange
    // comes. Measured in Chromium 156 against the line it settles on, it goes on at the old pace
    // for another 70 to 97 ms after 1x → 2x and 41 to 87 ms after 2x → 1x, and then catches up in
    // steps of about 20 ms of media. An estimate that took the new slope at the call ran 70 to 90 ms
    // of media ahead of the clock; pulled back to it, the picture stood still for 37 to 50 ms. So
    // the estimate keeps the old slope until the readings leave it towards the new rate by more
    // than the wobble, 8 ms of media per unit of the old rate, and then takes the new slope from
    // the time that the clock left the old one: as long ago as that distance takes at the
    // difference of the rates. The wobble puts that time up to 6 ms off, and the estimate as many
    // milliseconds of media times the old rate off the new line. Video without audio changes pace
    // at once, which the readings show within 8 ms at 1x → 2x. Without refreshes there is no
    // estimate, and the rate applies at once; with no sign of the change in 300 ms, it applies then.
    //
    // From that time the estimate reads the same just before and just after, from an offset
    // seeded for the new slope, and readings at the old slope are dropped. The seed counts as the
    // readings of 25 ms, six at 240 Hz, so that one wobbling reading moves the estimate by less
    // than a millisecond on screen, and refreshClock averages over a window that grows from 25 ms
    // with the time since the change: the estimate is within a millisecond of the new line 100 to
    // 150 ms later, moving by less than 2 ms a refresh on the way. Both of its averages use that
    // window for the first half second, so that they move together and the change does not count
    // as a jump of the clock.
    //
    // The picture. It shows the source as it was the wait ago, and does so across the change as
    // well: it goes on at the old pace for one wait after the clock changed, and then takes the new
    // one, as the source did. A frame needs the next original presented, captured and
    // interpolated, which takes time on the system clock, and an original comes the same time after
    // the source passed it at either pace. Taking the new pace at once would cut the time that
    // leaves by half going 1x → 2x: measured in Chromium, interpolated frames then came past due
    // and were refused, and the picture stood still for 46 to 63 ms. On the old pace for one wait,
    // the frames shown are the ones that were queued at that pace, while originals already come at
    // the new one, so that the queue fills going faster and empties at the pace it was filled going
    // slower. On a display that refreshes no faster than frames come at the old pace, that one wait
    // still skips the frames the old pace could not show: one or two at 60 Hz after 2x → 1x at 60 FPS.
    //
    // In terms of the wait: it starts where the picture is, at the old wait times old / new rate,
    // and moves towards the wait wanted by |new - old| / new milliseconds per millisecond, which
    // is what keeps the picture on the old pace. At 30 → 60 FPS the low-latency track waits 65 to
    // 98.3 ms at 1x, 45 to 61.7 ms at 2x and 45 to 67.2 ms at 1.5x: 1x → 2x goes from 32.5 to
    // 61.7 ms in 58 ms, 2x → 1x from 123.3 to 65 ms in 58 ms, 1.5x → 2x from 48.8 to 61.7 ms in
    // 52 ms, 2x → 1.5x from 82.2 to 61.7 ms in 62 ms. The GPU stream, with 8 ms of render time,
    // waits from 34.7 ms at 1x and from 30 ms at 1.5x and 2x, at most an input interval more; with
    // the 58.5 ms measured at 1x, 1x → 2x goes from 29.3 to 46.7 ms in 35 ms and back from 93.3 to
    // 58.5 ms in 35 ms. Where the limits make the wait wanted differ from the old one, the picture
    // takes the new pace a little sooner or later than one wait; and in the rare case that the
    // wait wanted lies on the other side of where the picture starts, as from 1x with more than
    // twice the longest wait at 2x, the wait moves there at the same speed and the picture runs
    // that much faster than the new pace. A second change before the first is through starts from
    // wherever the wait then is.
    //
    // The wait wanted. It is the old wait, or the one that the lateness of frames measured in the
    // last half minute to minute asks for if that is longer, inside the limits for the new rate.
    // The lateness is time on the system clock and holds at any rate. A wait of 53.4 ms at 1x is
    // held to 46.7 ms at 2x and then goes back to 53.4 ms with the glide, where it would otherwise
    // stay at 46.7 ms until the quiet half second is over and then step to 53.4 ms, holding one
    // frame for two periods.
    function setPlaybackRate(next) {
      if (!(next > 0) || !Number.isFinite(next)) throw RangeError(`Invalid playback rate: ${next}`);
      if (closed || next === (rateComing?.next ?? rate)) return;
      const now = performance.now();
      // Frames come unevenly for a while: written under the old rate, read off a clock that is
      // still settling, and Chromium's own frame selection loses its cadence for 0.3 to 0.4 s
      // after a change. None of that says how late frames will be, and none of it may lengthen
      // the wait. What was measured before still holds: it is time on the system clock.
      quietUntil = now + 500;
      initialDelays.length = 0;
      leadSettled = Math.max(leadSettled, quietUntil);
      // A change back before the clock showed the first one leaves nothing to change but what the
      // clock may have done meanwhile: follow it as closely as after a change.
      if (next === rate) {
        rateComing = null;
        rateChanged = now;
      }
      else if (clockOffset !== null && now - clockTime < 1000 && refreshSynced() && !stalled) {
        rateComing = {next, at: rateComing?.at ?? now, floor: rateComing?.floor ?? Infinity};
      } else takeRate(next, now);
    }
    // The change of rate from the time that the source clock changed pace.
    function takeRate(next, at) {
      rateComing = null;
      if (next === rate) return;
      const old = rate;
      const from = lead(at, clockOffset !== null ? clockOffset + at * old : sourceVideo.currentTime * 1000) * old / next;
      if (clockOffset !== null) {
        const sourceMs = clockOffset + at * old;
        clockOffset = clockAverage = clockRecent = sourceMs - at * next;
        clockReadings = Math.max(1, Math.round(25 / refreshMs));
      }
      rate = next;
      rateChanged = at;
      // What the wait was before an earlier change held it, shortened since as it would have been.
      const margin = (refreshSynced() && !stalled ? refreshMs / 2 : 0) + 4;
      const before = held ? held.ms - Math.max(0, at - held.at) / 1000 : -Infinity;
      leadMs = Math.max(leadMs, before, Math.max(levelNow, levelBefore) + margin);
      const base = periods(), wanted = Math.min(base + inputPeriodMs, Math.max(base, leadMs));
      held = wanted < leadMs ? {ms: leadMs, at} : null;
      // The speed that keeps the picture on the old pace. Should the wait have to grow while the
      // rate falls to half or less, that speed would stop the picture: let the wait grow at most
      // half a millisecond a millisecond there, so that the picture runs at least at half the rate.
      let speed = Math.abs(next - old) / next;
      if (wanted > from && next < old) speed = Math.min(speed, 0.5);
      glide = {from, at, speed};
      limit(base);
    }
    // After a change of rate Chromium's own video can go on at the old pace for 75 to 140 ms
    // while its clock already runs faster, and then skip 100 to 133 ms of media in one frame, a
    // gap of up to 38 ms in the page's video; in the runs measured last it skipped 67 ms more 26 to
    // 37 ms later. Paced by the clock, the picture would go through those holes in the media at the
    // new pace, and longer where the frames before them came late and the frame after them was
    // then held for the whole wait: 62.5 to 79 ms measured. So in the half second after a change,
    // the frame after a hole shows now, and the picture goes on from it at a quarter of the new
    // rate, 0.5x at 2x, until the clock is the wait wanted ahead of it again: 80 to 100 ms at 2x.
    // Faster than that, the frame between the frame after the skip and the next original would
    // come past due when the source presents that original 23 to 38 ms later, as measured. The
    // picture keeps that pace by itself, not by a wait that grows at a set speed: for 25 ms after
    // its skip Chromium's clock runs at about 1.45x, and a wait that grew by 0.75 ms a millisecond
    // left the picture standing still for those 25 ms and more. No frame is passed over: the
    // frames queued after it keep their order and come due later.
    //
    // The frame after the skip is often ahead of the source clock: in Chromium 156, by up to 36 ms
    // of media. The wait in effect is then below zero for a moment, the picture ahead of the clock.
    // Held at zero, the picture had that distance to make up as well before the next frame.
    //
    // Which holes count. The hole counts source intervals, not output frames: passed through
    // without interpolation, only originals come, and when Chromium presents every other frame of
    // a 60 FPS source at 2x they are two source intervals apart, four frames of the 120 FPS output,
    // regularly and on time. Those must be paced, not pulled forward one by one. So a hole counts:
    // - of more than 2.5 intervals, once the picture has passed the last frame shown by an output
    //   frame. By a source interval instead, a skip frame waited 20 to 25 ms more at 2x;
    // - of more than 1.5 intervals while the picture is still catching up from a skip, as for the
    //   second skip. That one came 3 to 24 ms of media ahead of the clock as read, which does not
    //   tell it from frames on time: at 2x those come up to 24 to 38 ms of media ahead of it.
    // What that gives up: a single source frame missed, 67 ms of media at 30 FPS, that comes on
    // time and not right after a skip, is not caught up, since at the output it looks the same as
    // frames passed through every other one. Catching up again can go on only within the half
    // second, and the last one recovers in 4/3 of its wait and the distance its frame was ahead.
    function catchUp(sourceMs) {
      const now = performance.now(), interval = 1e6 / (inputRate || fps);
      if (!(now < quietUntil) || shownTs === null || writing || !frames.length) return;
      const ts = frames[0].timestamp, hole = (ts - shownTs) / interval;
      const starved = dueInMs(shownTs + 1e6 / fps, sourceMs) < 0, again = glide?.picture !== undefined;
      if (!((hole > 2.5 && starved) || (hole > 1.5 && again)) || !(dueInMs(ts, sourceMs) > 0)) return;
      glide = {picture: ts / 1000, at: now, pace: rate / 4};
    }
    // During GPU stream startup the first intermediates can already be too late for
    // canWrite, so their arrival never reaches settleLead. Sample once per original
    // before that check. Keep this estimate out of the long-term high-water mark.
    function observeSource(timestampUs) {
      const now = performance.now();
      started ??= now;
      if (now - started >= startupMs || now < quietUntil || glide || rateComing) return;
      const delay = (clockNow() - timestampUs / 1000) / rate;
      if (!Number.isFinite(delay)) return;
      initialDelays.push(delay);
      if (initialDelays.length < 5) return;
      const median = [...initialDelays].sort((a, b) => a - b)[2];
      initialDelays.shift();
      if (median <= 0) return;
      // Slow first renders can inflate the GPU estimate too. Add at most the
      // observed source delay to the original budget for this cadence.
      const wanted = baseLead(inputPeriodMs, framePeriodMs, median);
      leadMs = Math.max(leadMs, Math.min(maxLeadMs, baseLeadMs + median, wanted));
      leadSettled = now;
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
      // Starting up delays the first frames by more than playback does later, and so does a
      // change of playback rate for a moment.
      if (now - started < startupMs || now < quietUntil) return;
      const late = (clockNow() - timestampUs / 1000) / rate + (readyMs?.(image) ?? 0);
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
        if (leadReadyAt === Infinity) leadReadyAt = now;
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
      canWrite, write, close, fail, suspend, setInputFps, setPlaybackRate, waitForSlot,
      observeSource: baseLead ? observeSource : undefined,
      get closed() { return closed; },
      get playbackRate() { return rate; },
      // The wait in effect, which differs from the one wanted while it glides after a change of rate.
      stats: () => ({submitted, dropped, queue: frames.length, leadMs: lead(), baseLeadMs,
        lateMs: Math.max(levelNow, levelBefore), leadReadyAt})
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
        (meta.expectedDisplayTime - performance.now()) * paced.playbackRate) : null;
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
    // A live track plays at the rate it is written: the <video> stays at 1 at any source rate.
    const {canWrite, write, close, setInputFps, setPlaybackRate, waitForSlot} = paced;
    return {canWrite, write, close, stats, setInputFps, setPlaybackRate, waitForSlot};
  }

  globalThis.NativeRifeDirectOutput = Object.freeze({supported, create, createPaced});
})();
