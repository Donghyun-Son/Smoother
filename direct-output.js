// Feed source-timestamped frames to a live video track. The source <video>
// remains the audio clock; a generated track otherwise presents frame bursts
// as fast as its producer can write them.
(() => {
  'use strict';

  function supported() {
    return typeof MediaStreamTrackGenerator === 'function' &&
      typeof MediaStream === 'function' && typeof VideoFrame === 'function';
  }

  function create({video, sourceVideo, width, height, fps, inputFps, playbackRate = 1, signal, onError}) {
    signal?.throwIfAborted();
    if (!supported() || !sourceVideo || !(playbackRate > 0)) {
      throw Error('이 환경에서는 저지연 동영상 트랙을 열 수 없습니다.');
    }

    const track = new MediaStreamTrackGenerator({kind: 'video'});
    const frames = [];
    // Limit retained GPU surfaces by both frame count and approximate RGBA size.
    const capacity = Math.max(3, Math.min(24, Math.floor(96 * 1024 * 1024 / (width * height * 4))));
    // The next original has to arrive before the intermediate frames can be
    // produced. Re-evaluate this delay on sustained changes of source cadence.
    let leadMs = 45;
    const issued = [];
    let writer, stream, timer = null, callback;
    let wakeProducer = null;
    let closed = false, writing = false, lastAccepted = -Infinity;
    let submitted = 0, delivered = 0, dropped = 0, presented = 0, lagMs = null;
    let firstIssued = null, sourceClockVerified;

    function close() {
      if (closed) return;
      closed = true;
      wakeProducer?.();
      signal?.removeEventListener('abort', close);
      video.removeEventListener('error', mediaError);
      clearTimeout(timer);
      if (callback != null) video.cancelVideoFrameCallback(callback);
      for (const frame of frames) frame.close();
      frames.length = issued.length = 0;
      if (writer) writer.abort().catch(() => {}).finally(() => writer.releaseLock());
      track.stop();
      if (stream && video.srcObject === stream) {
        video.pause();
        video.srcObject = null;
      }
    }
    function fail(error) {
      if (closed) return;
      close();
      onError?.(error);
    }
    function mediaError() {
      fail(new Error(video.error?.message || '저지연 동영상 트랙 재생 오류'));
    }
    function onPresented(_, meta) {
      if (closed) return;
      presented = meta.presentedFrames;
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
      callback = video.requestVideoFrameCallback(onPresented);
    }
    function dueInMs(timestampUs, sourceMs = sourceVideo.currentTime * 1000) {
      return leadMs + (timestampUs / 1000 - sourceMs) / playbackRate;
    }
    function pump() {
      if (closed || writing || timer !== null || !frames.length) return;
      const sourceMs = sourceVideo.currentTime * 1000;
      const delay = dueInMs(frames[0].timestamp, sourceMs);
      if (delay > 1) {
        timer = setTimeout(() => { timer = null; pump(); }, Math.min(delay, 250));
        return;
      }
      // On a delayed timer tick present the newest due frame once. Emitting
      // every expired frame here would just fill the compositor with a burst.
      while (frames.length > 1 && dueInMs(frames[1].timestamp, sourceMs) <= 0) {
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
      if (firstIssued === null) firstIssued = frame.timestamp;
      issued.push(frame.timestamp);
      if (issued.length > 64) issued.shift();
      (async () => {
        try {
          await writer.write(frame);
          delivered++;
        } catch (error) {
          fail(error);
        } finally {
          frame.close();
          writing = false;
          wakeProducer?.();
          pump();
        }
      })();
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
      const remaining = dueInMs(timestampUs);
      if (closed || wakeProducer || !(timestampUs > lastAccepted && remaining > 0)) return Promise.resolve(false);
      return new Promise(resolve => {
        const timeout = setTimeout(() => finish(false), Math.ceil(remaining));
        function finish(available) {
          clearTimeout(timeout);
          wakeProducer = null;
          resolve(available);
        }
        wakeProducer = () => finish(canWrite(timestampUs) && dueInMs(timestampUs) >= 0);
      });
    }
    function setInputFps(rate) {
      if (closed || !Number.isFinite(rate) || rate <= 0) return;
      const inputPeriodMs = 1000 / (rate * playbackRate);
      // Allow up to two output intervals of scheduling jitter. At 30→60 this
      // gives a 65 ms budget; fast sources still use the 45 ms floor. Slow
      // sources always need at least one full input interval for the next pair.
      leadMs = Math.max(45, inputPeriodMs + 8, Math.min(65, inputPeriodMs + 2 * framePeriodMs));
      wakeProducer?.();
      clearTimeout(timer);
      timer = null;
      pump();
    }
    function write(image, timestampUs, durationUs = 1e6 / fps) {
      const ts = Math.round(timestampUs), duration = Math.round(durationUs);
      if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(duration) || duration <= 0 ||
          !canWrite(ts)) { dropped++; return false; }
      try {
        frames.push(new VideoFrame(image, {timestamp: ts, duration, alpha: 'discard'}));
        lastAccepted = ts;
        submitted++;
        pump();
        return true;
      } catch (error) { fail(error); return false; }
    }
    try {
      setInputFps(inputFps);
      writer = track.writable.getWriter();
      // WritableStream rejects closed as well as write() on track failures.
      writer.closed.catch(fail);
      stream = new MediaStream([track]);
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      video.defaultPlaybackRate = video.playbackRate = 1;
      video.addEventListener('error', mediaError);
      signal?.addEventListener('abort', close, {once: true});
      callback = video.requestVideoFrameCallback(onPresented);
      // A live stream needs its first frame before play() can resolve.
      video.play().catch(fail);
    } catch (error) { close(); throw error; }
    function stats() {
      return {outputMode: 'lowLatency', outputFallback: null, codec: 'MediaStreamTrackGenerator',
        submitted, delivered, dropped, queue: frames.length, presented, width, height, lagMs,
        firstTimestampUs: null};
    }
    return {canWrite, write, close, stats, setInputFps, waitForSlot};
  }

  globalThis.NativeRifeDirectOutput = Object.freeze({supported, create});
})();
