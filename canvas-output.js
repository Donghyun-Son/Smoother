// Draw source-timestamped frames on a page canvas, paced by the same queue and
// refresh timing as the low-latency track. Nothing is encoded or decoded, and no
// media element stands between a frame and the screen: a frame drawn in an
// animation frame shows at the next refresh.
(() => {
  'use strict';
  const t = SmootherText;

  function supported() {
    return typeof VideoFrame === 'function' && typeof globalThis.NativeRifeDirectOutput?.createPaced === 'function';
  }

  function create({canvas, sourceVideo, width, height, fps, inputFps, playbackRate = 1, signal, onError, onPresented}) {
    signal?.throwIfAborted();
    if (!supported() || !canvas || !sourceVideo || !(playbackRate > 0)) {
      throw Error(t('canvasUnavailable'));
    }
    let context, presented = 0, lagMs = null;
    // The core checks the surface budget before the canvas is touched.
    const paced = NativeRifeDirectOutput.createPaced({sourceVideo, width, height, fps, inputFps, playbackRate, signal,
      onError, deliver: draw, tooLargeMessage: t('canvasFrameTooLarge')});

    // The core hands over a frame at the refresh, or from a timer while animation
    // frames have stopped, and closes it afterwards. A drawing in an animation
    // frame reaches the screen with the next refresh; a timer has no refresh to
    // go by, so assume the one after a full period from now.
    function draw(frame, {refreshTime, refreshMs}) {
      context.drawImage(frame, 0, 0, width, height);
      presented++;
      const now = performance.now();
      const expectedDisplayTime = (refreshTime ?? now) + refreshMs;
      // The same estimate as the track's: how far the picture trails the audio
      // when it reaches the screen, in milliseconds of the system clock.
      lagMs = Math.max(0, sourceVideo.currentTime * 1000 - frame.timestamp / 1000 +
        (expectedDisplayTime - now) * playbackRate);
      onPresented?.({pts: frame.timestamp, now, expectedDisplayTime, presented});
    }
    try {
      canvas.width = width;
      canvas.height = height;
      context = canvas.getContext('2d', {alpha: false, colorSpace: 'srgb'});
      // A canvas that already has a context of another kind has no 2D context.
      if (!context) throw Error(t('canvasContextFailed'));
    } catch (error) { paced.close(); throw error; }
    function stats() {
      return {outputMode: 'canvas', outputFallback: null, codec: 'canvas', ...paced.stats(), presented, lagMs};
    }
    const {canWrite, write, close, setInputFps, waitForSlot} = paced;
    return {canWrite, write, close, stats, setInputFps, waitForSlot};
  }

  globalThis.NativeRifeCanvasOutput = Object.freeze({supported, create});
})();
