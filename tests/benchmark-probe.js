// Loaded only by the temporary benchmark extension. Match compositor PTS to
// accepted source timestamps without drawing or copying any additional pixels.
(() => {
  'use strict';
  // Engines and playback keep stage timings while this is set. Pages never set it.
  globalThis.SmootherProfiling = true;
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
    // Everything else, the canvas surface included, comes from the view itself.
    return Object.create(view, {
      show: {value() { view.show(); mark(true); }},
      hide: {value() { view.hide(); mark(false); }},
      close: {value() { view.close(); mark(false); }}
    });
  }};
  let samples = [], native = [];
  let counters;
  chrome.runtime.onMessage.addListener((message, _, reply) => {
    if (message?.type === 'rife-benchmark-samples') reply(samples);
    if (message?.type === 'rife-benchmark-native') reply(native);
    if (message?.type === 'rife-benchmark-counters') reply(counters?.());
  });
  globalThis.YTRifeNativeOutput = {...original, async create(options) {
    // A canvas reports each frame it draws; the other outputs are observed through their video.
    let drawn = null;
    const output = await original.create({...options, onPresented: info => drawn?.(info)});
    const {video, signal} = options;
    const source = options.sourceVideo || document.querySelector('video');
    const mode = output.stats().outputMode;
    // The canvas streamed to a video also reports the drawing each video frame showed.
    const direct = mode === 'lowLatency', canvas = mode === 'canvas', drawing = canvas || mode === 'canvasVideo';
    counters = () => {
      const stats = output.stats();
      const sourceQuality = source.getVideoPlaybackQuality();
      const outputQuality = canvas ? {totalVideoFrames: stats.presented, droppedVideoFrames: 0} : video.getVideoPlaybackQuality();
      return {time: performance.now(), sourceDropped: sourceQuality.droppedVideoFrames,
        submitted: stats.submitted, sinkDropped: stats.dropped, outputTotal: outputQuality.totalVideoFrames, outputDropped: outputQuality.droppedVideoFrames};
    };
    const accepted = [];
    let firstTimestamp;
    let clockVerified;
    samples = [];
    native = [];
    // How far the page's own video trails its media clock when it reaches the screen, by the
    // same formula: what an output adds is its lag beyond this.
    function sourceSample(now, meta) {
      if (signal.aborted) return;
      if (native.length < 3000) {
        native.push({time: source.currentTime,
          lag: source.currentTime * 1000 + (meta.expectedDisplayTime - now) * source.playbackRate - meta.mediaTime * 1000});
      }
      source.requestVideoFrameCallback(sourceSample);
    }
    source.requestVideoFrameCallback(sourceSample);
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
    if (drawing) {
      drawn = ({pts, now, expectedDisplayTime, presented}) => {
        if (signal.aborted) return;
        const row = {time: source.currentTime, expected: expectedDisplayTime, presented};
        if (accepted.some(time => Math.abs(time - pts) <= 1)) {
          row.lag = row.time * 1000 + (expectedDisplayTime - now) * source.playbackRate - pts / 1000;
        }
        if (samples.length < 3000) samples.push(row);
      };
    } else {
      video.requestVideoFrameCallback(sample);
    }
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
