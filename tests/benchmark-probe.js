// Loaded only by the temporary benchmark extension. Match compositor PTS to
// accepted source timestamps without drawing or copying any additional pixels.
(() => {
  'use strict';
  // On startup a registered script and the repair pass for already-open tabs
  // can both load this file. Bind a single listener to the actual output.
  if (globalThis.SmootherBenchmarkProbe) {
    Object.assign(globalThis, globalThis.SmootherBenchmarkProbe);
    return;
  }
  const original = globalThis.YTRifeNativeOutput;
  // The benchmark page times how long the interpolated picture takes to come back.
  const presentation = globalThis.NativeRifePresentation;
  globalThis.NativeRifePresentation = {...presentation, create(...args) {
    const view = presentation.create(...args);
    const mark = running => { document.documentElement.dataset.ytRifeState = running ? 'running' : 'original'; };
    return {
      video: view.video, position: view.position, refresh: view.refresh,
      get visible() { return view.visible; },
      get blockedSince() { return view.blockedSince; },
      show() { view.show(); mark(true); },
      hide() { view.hide(); mark(false); },
      close() { view.close(); mark(false); }
    };
  }};
  let samples = [];
  let counters;
  chrome.runtime.onMessage.addListener((message, _, reply) => {
    if (message?.type === 'rife-benchmark-samples') reply(samples);
    if (message?.type === 'rife-benchmark-counters') reply(counters?.());
  });
  globalThis.YTRifeNativeOutput = {...original, async create(options) {
    const output = await original.create(options);
    const {video, signal} = options;
    const source = options.sourceVideo || document.querySelector('video');
    const direct = output.stats().outputMode === 'lowLatency';
    counters = () => {
      const stats = output.stats();
      const sourceQuality = source.getVideoPlaybackQuality(), outputQuality = video.getVideoPlaybackQuality();
      return {time: performance.now(), sourceDropped: sourceQuality.droppedVideoFrames,
        submitted: stats.submitted, sinkDropped: stats.dropped, outputTotal: outputQuality.totalVideoFrames, outputDropped: outputQuality.droppedVideoFrames};
    };
    const accepted = [];
    let firstTimestamp;
    let clockVerified;
    samples = [];
    function sample(now, meta) {
      if (signal.aborted) return;
      const row = {time: source.currentTime, expected: meta.expectedDisplayTime, presented: meta.presentedFrames};
      // MSE samples use a clock relative to the first accepted source PTS.
      // The generated track in Chromium preserves each submitted VideoFrame PTS.
      const pts = Math.round(meta.mediaTime * 1e6) + (direct ? 0 : firstTimestamp);
      const match = accepted.some(time => Math.abs(time - pts) <= 1);
      if (clockVerified === undefined && accepted.length) clockVerified = match;
      if (clockVerified && match) {
        row.lag = row.time * 1000 + (meta.expectedDisplayTime - now) * source.playbackRate - pts / 1000;
      }
      if (samples.length < 3000) samples.push(row);
      video.requestVideoFrameCallback(sample);
    }
    video.requestVideoFrameCallback(sample);
    return {...output, write(image, time, duration) {
      if (!output.write(image, time, duration)) return false;
      firstTimestamp ??= time;
      accepted.push(time);
      if (accepted.length > 256) accepted.shift();
      return true;
    }};
  }};
  globalThis.SmootherBenchmarkProbe = {YTRifeNativeOutput: globalThis.YTRifeNativeOutput,
    NativeRifePresentation: globalThis.NativeRifePresentation};
})();
