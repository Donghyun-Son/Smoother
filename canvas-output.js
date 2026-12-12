// Present GPU-resident frames on a WebGPU canvas in the presentation host. Originals are ring
// textures that each video frame was drawn into once; interpolated frames are rendered into
// textures just before they are due (gpu-frames.js). The queue and refresh timing are the
// low-latency track's, so nothing is encoded or decoded, and no media element stands between
// a frame and the screen: a frame drawn in an animation frame shows at the next refresh.
(() => {
  'use strict';
  const t = SmootherText;

  const blitShader = `
    @group(0) @binding(0) var picture: texture_2d<f32>;
    @group(0) @binding(1) var sampling: sampler;
    struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f };
    @vertex fn vs(@builtin(vertex_index) i: u32) -> Vertex {
      let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return Vertex(vec4f(uv.x * 2. - 1., 1. - uv.y * 2., 0., 1.), uv);
    }
    @fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
      return vec4f(textureSampleLevel(picture, sampling, uv, 0.).rgb, 1.);
    }`;

  function supported() {
    return typeof globalThis.NativeRifeDirectOutput?.createPaced === 'function' &&
      typeof navigator !== 'undefined' && !!navigator.gpu;
  }

  // frames: the session's GPU frames (gpu-frames.js), whose device the canvas uses and whose
  // handles are what playback writes here.
  //
  // With stream: 'capture', the canvas is not shown itself: every drawing becomes a frame of
  // canvas.captureStream() on `video`, so that the browser and the graphics driver present it
  // as video, which lets them apply video processing such as RTX Video Super Resolution and HDR.
  function create({canvas, frames, sourceVideo, width, height, fps, inputFps, playbackRate = 1, signal, onError,
    onPresented, stream = null, video = null}) {
    signal?.throwIfAborted();
    if (!supported() || !canvas || !frames?.device || !sourceVideo || !(playbackRate > 0) ||
        (stream && (!video || typeof canvas.captureStream !== 'function'))) {
      throw Error(t('canvasUnavailable'));
    }
    const device = frames.device;
    let context, pipeline, sampler, presented = 0, lagMs = null;
    let captured = null, track = null, shownCallback = null;
    // Recent drawings, to tell which one a frame of the video showed.
    const drawn = [];
    const groups = new WeakMap();
    const paced = NativeRifeDirectOutput.createPaced({sourceVideo, width, height, fps, inputFps, playbackRate, signal,
      onError, deliver: draw, tooLargeMessage: t('canvasFrameTooLarge'), capacity: 24,
      adopt: (frame, timestamp) => frame.retain(timestamp), prepare: frame => frame.prepare?.(),
      prepareAheadMs: frames.aheadMs, readyMs: frames.readyMs, baseLead: frames.baseLead,
      release() {
        if (shownCallback != null) video.cancelVideoFrameCallback(shownCallback);
        if (captured && video.srcObject === captured) {
          video.pause();
          video.srcObject = null;
        }
        track?.stop();
        context?.unconfigure();
      }});

    function bindings(view) {
      let bound = groups.get(view);
      if (!bound) {
        bound = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
          entries: [{binding: 0, resource: view}, {binding: 1, resource: sampler}]});
        groups.set(view, bound);
      }
      return bound;
    }
    // The core hands over a frame at the refresh, or from a timer while animation frames have
    // stopped, after its work was submitted. The queue runs that work before this draw. A
    // drawing in an animation frame reaches the screen with the next refresh; a timer has no
    // refresh to go by, so assume the one after a full period from now.
    function draw(frame, {refreshTime, refreshMs}) {
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({colorAttachments: [{
        view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1]
      }]});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindings(frame.view));
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
      const now = performance.now();
      if (track) {
        track.requestFrame();
        drawn.push({now, pts: frame.timestamp, sourceMs: sourceVideo.currentTime * 1000});
        if (drawn.length > 32) drawn.shift();
        return;
      }
      presented++;
      const expectedDisplayTime = (refreshTime ?? now) + refreshMs;
      // The same estimate as the track's: how far the picture trails the audio when it
      // reaches the screen, in milliseconds of the system clock.
      lagMs = Math.max(0, sourceVideo.currentTime * 1000 - frame.timestamp / 1000 +
        (expectedDisplayTime - now) * playbackRate);
      onPresented?.({pts: frame.timestamp, now, expectedDisplayTime, presented});
    }
    // A frame of the captured stream on screen: the latest drawing before it was presented.
    function shown(now, meta) {
      shownCallback = video.requestVideoFrameCallback(shown);
      presented = meta.presentedFrames;
      const source = drawn.filter(entry => entry.now <= meta.presentationTime).at(-1);
      if (!source) return;
      lagMs = Math.max(0, source.sourceMs - source.pts / 1000 + (meta.expectedDisplayTime - source.now) * playbackRate);
      onPresented?.({pts: source.pts, now, expectedDisplayTime: meta.expectedDisplayTime, presented});
    }
    function resize(w, h) {
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
    }
    try {
      resize(width, height);
      context = canvas.getContext('webgpu');
      // A canvas that already has a context of another kind has no WebGPU context.
      if (!context) throw Error(t('canvasContextFailed'));
      const format = navigator.gpu.getPreferredCanvasFormat();
      context.configure({device, format, alphaMode: 'opaque', colorSpace: 'srgb'});
      const module = device.createShaderModule({code: blitShader});
      pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module, entryPoint: 'vs'},
        fragment: {module, entryPoint: 'fs', targets: [{format}]}});
      sampler = device.createSampler({magFilter: 'linear', minFilter: 'linear'});
      if (stream) {
        // Frames only when a drawing asks for one, so the stream follows the pacing here.
        captured = canvas.captureStream(0);
        [track] = captured.getVideoTracks();
        if (!track?.requestFrame) throw Error(t('canvasUnavailable'));
        video.muted = true;
        video.playsInline = true;
        video.srcObject = captured;
        video.defaultPlaybackRate = video.playbackRate = 1;
        shownCallback = video.requestVideoFrameCallback(shown);
        video.play().catch(error => paced.fail(error));
      }
    } catch (error) { paced.close(); throw error; }
    function stats() {
      return {outputMode: stream ? 'canvasVideo' : 'canvas', outputFallback: null,
        codec: stream ? 'WebGPU → video' : 'WebGPU', ...paced.stats(), presented, lagMs};
    }
    const {canWrite, write, close, setInputFps, waitForSlot} = paced;
    return {canWrite, write, close, stats, setInputFps, waitForSlot, resize};
  }

  globalThis.NativeRifeCanvasOutput = Object.freeze({supported, create});
})();
