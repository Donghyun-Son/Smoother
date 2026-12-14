// Play GPU-resident frames as video. Originals are ring textures that each video frame was
// drawn into once; interpolated frames are rendered into textures just before they are due
// (gpu-frames.js). Each due frame is drawn on a hidden WebGPU canvas, and the canvas's
// captureStream() plays in the output <video>, one frame per drawing and with no encoder. The
// queue and refresh timing are the low-latency track's. Because the browser presents the
// result as video, the graphics driver's video processing, such as NVIDIA RTX Video Super
// Resolution and RTX Video HDR, applies as it does to the page's own video.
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
  // handles are what playback writes here. The canvas keeps the source size, so that the
  // <video> scales the picture as the page's video would be, and the driver sees the same.
  function create({canvas, video, frames, sourceVideo, width, height, fps, inputFps, playbackRate = 1, signal, onError,
    onPresented}) {
    signal?.throwIfAborted();
    if (!supported() || !canvas || !video || typeof canvas.captureStream !== 'function' || !frames?.device ||
        !sourceVideo || !(playbackRate > 0)) {
      throw Error(t('canvasUnavailable'));
    }
    const device = frames.device;
    let context, pipeline, sampler, captured = null, track = null, shownCallback = null, presented = 0, lagMs = null;
    let interpolatedDraws = 0;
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
    // stopped, after its work was submitted; the queue runs that work before this drawing.
    function draw(frame) {
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({colorAttachments: [{
        view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1]
      }]});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindings(frame.view));
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
      track.requestFrame();
      if (frame.prepare) interpolatedDraws++;
      drawn.push({now: performance.now(), pts: frame.timestamp, sourceMs: sourceVideo.currentTime * 1000,
        rate: paced.playbackRate});
      if (drawn.length > 32) drawn.shift();
    }
    // A frame of the stream on screen: the latest drawing before it was presented. The lag is
    // how far the picture trails the audio when it reaches the screen, as the track's is. The
    // source runs on from the drawing at the rate it played at then.
    function shown(now, meta) {
      shownCallback = video.requestVideoFrameCallback(shown);
      presented = meta.presentedFrames;
      const source = drawn.filter(entry => entry.now <= meta.presentationTime).at(-1);
      if (!source) return;
      lagMs = Math.max(0, source.sourceMs - source.pts / 1000 + (meta.expectedDisplayTime - source.now) * source.rate);
      onPresented?.({pts: source.pts, now, expectedDisplayTime: meta.expectedDisplayTime, presented});
    }
    try {
      canvas.width = width;
      canvas.height = height;
      context = canvas.getContext('webgpu');
      // A canvas that already has a context of another kind has no WebGPU context.
      if (!context) throw Error(t('canvasContextFailed'));
      const format = navigator.gpu.getPreferredCanvasFormat();
      context.configure({device, format, alphaMode: 'opaque', colorSpace: 'srgb'});
      const module = device.createShaderModule({code: blitShader});
      pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module, entryPoint: 'vs'},
        fragment: {module, entryPoint: 'fs', targets: [{format}]}});
      sampler = device.createSampler({magFilter: 'linear', minFilter: 'linear'});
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
    } catch (error) { paced.close(); throw error; }
    function stats() {
      return {outputMode: 'canvasVideo', outputFallback: null, codec: 'WebGPU', ...paced.stats(), presented, interpolatedDraws, lagMs};
    }
    // The stream plays as it is drawn: the <video> stays at rate 1 at any source rate.
    const {canWrite, write, close, suspend, setInputFps, setPlaybackRate, waitForSlot, observeSource} = paced;
    return {canWrite, write, close, suspend, stats, setInputFps, setPlaybackRate, waitForSlot, observeSource};
  }

  globalThis.NativeRifeCanvasOutput = Object.freeze({supported, create});
})();
