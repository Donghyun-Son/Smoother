// GPU-resident frames for one playback session. In its frame callback, each video frame is
// drawn once from an external texture into a ring of textures, and the engine encodes it
// there. Interpolated frames are handles that render into a pooled texture only when the
// output starts their work, shortly before they are due. Neither the capture nor a render
// waits for the GPU: the queue orders every use of a texture.
(() => {
  'use strict';
  const t = SmootherText;

  const captureShader = `
    @group(0) @binding(0) var source: texture_external;
    @group(0) @binding(1) var sampling: sampler;
    struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f };
    @vertex fn vs(@builtin(vertex_index) i: u32) -> Vertex {
      let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return Vertex(vec4f(uv.x * 2. - 1., 1. - uv.y * 2., 0., 1.), uv);
    }
    @fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
      return vec4f(textureSampleBaseClampToEdge(source, sampling, uv).rgb, 1.);
    }`;

  // The GPU time of the slowest of recent frames: from timestamp queries where the device has
  // them, else from the wait for the queue, without the part spent behind the frame before.
  function costTracker(seedMs) {
    const samples = [];
    let lastDone = -Infinity, count = 0, totalMs = 0, renderMs = 0;
    function add(ms) {
      renderMs += ms;
      samples.push(ms);
      if (samples.length > 48) samples.shift();
    }
    return {
      add,
      completed(started, timed) {
        // Count finished renders independently of the later timestamp readback.
        // As in the VideoFrame path, exclude time queued behind the preceding render.
        const now = performance.now();
        const elapsed = now - Math.max(started, lastDone);
        lastDone = now;
        count++;
        totalMs += elapsed;
        if (!timed) add(elapsed);
        return elapsed;
      },
      get renderMs() { return renderMs; },
      high() {
        if (samples.length < 4) return seedMs;
        const sorted = [...samples].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length * 0.9)];
      },
      totals: () => ({count, totalMs})
    };
  }

  // Source textures for up to 256 MiB: 12 at 1080p, 8 at 4K. A frame waits in the ring for the
  // output's delay, and until the renders that read it have started.
  function ringSizeFor(width, height) {
    return Math.max(6, Math.min(12, Math.floor(256 * 1024 * 1024 / (width * height * 4))));
  }

  function create({engine, video, width, height, ringSize = ringSizeFor(width, height)}) {
    const gpu = engine?.gpu;
    if (!gpu) throw Error(t('canvasUnavailable'));
    const device = gpu.device;
    const format = navigator.gpu.getPreferredCanvasFormat();
    const module = device.createShaderModule({code: captureShader});
    const capturePipeline = device.createRenderPipeline({layout: 'auto', vertex: {module, entryPoint: 'vs'},
      fragment: {module, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]}});
    const sampler = device.createSampler({magFilter: 'linear', minFilter: 'linear'});
    const slots = gpu.createRing(ringSize).map(({view}, index) => ({index, view, refs: 0}));
    const pool = [];
    // The output can drop its ring handle before the GPU has read the source.
    // Bound the number of decoder frames independently of the output queue.
    let heldFrames = 0;
    let closed = false, captured = 0, skipped = 0;
    // Settles once the last asynchronous render was submitted; null while none is pending.
    let tail = null;
    const cost = costTracker(8);
    // ONNX Runtime's device, which VFG High uses, may have no timestamp queries.
    let timer, captureTimer;
    const captureGpu = {count: 0, totalMs: 0};
    try {
      if (device.features?.has('timestamp-query')) {
        timer = globalThis.SmootherGpuTimer?.create(device, {always: true, onSample: cost.add});
      }
      // The benchmark also times each capture, with the engine's encoding of the frame.
      captureTimer = globalThis.SmootherGpuTimer?.create(device,
        {onSample: ms => { captureGpu.count++; captureGpu.totalMs += ms; }});
    } catch (error) {
      timer?.close();
      gpu.release();
      throw error;
    }

    function sourceHandle(slot, timestamp) {
      slot.refs++;
      let open = true;
      return {
        timestamp, view: slot.view, slot,
        retain: next => sourceHandle(slot, next),
        close() { if (open) { open = false; slot.refs--; } }
      };
    }

    // Draws the frame the video presents now into a free ring texture, and has the engine
    // encode it. Returns null when every texture is still in use; the frame is then skipped.
    function capture(timestamp) {
      if (closed) return null;
      if (heldFrames >= slots.length) { skipped++; return null; }
      const slot = slots.find(candidate => candidate.refs === 0);
      if (!slot) { skipped++; return null; }
      const call = captureTimer?.start();
      let frame;
      try {
        // Importing the video directly can give black strips under load. Pin the
        // decoded frame through submission, even when this session closes first.
        frame = new VideoFrame(video, {timestamp});
        upload(slot, call, frame);
        if (call) captureTimer.submitted(call);
        const done = device.queue.onSubmittedWorkDone();
        heldFrames++;
        const release = () => { frame.close(); heldFrames--; };
        done.then(release, release);
        if (call) done.then(() => captureTimer.done(call), () => captureTimer.failed(call));
      } catch (error) {
        frame?.close();
        captureTimer?.failed(call);
        throw error;
      }
      captured++;
      return sourceHandle(slot, timestamp);
    }
    function upload(slot, call, source) {
      const external = device.importExternalTexture({source});
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({colorAttachments: [{
        view: slot.view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1]
      }]});
      pass.setPipeline(capturePipeline);
      // The external texture belongs to this capture. Never reuse its bindings.
      pass.setBindGroup(0, device.createBindGroup({layout: capturePipeline.getBindGroupLayout(0),
        entries: [{binding: 0, resource: external}, {binding: 1, resource: sampler}]}));
      pass.draw(3);
      pass.end();
      gpu.ingest(encoder, slot.index);
      if (call?.slot >= 0) captureTimer.stop(call, encoder);
      device.queue.submit([encoder.finish()]);
    }

    function acquireOutput() {
      const free = pool.find(entry => !entry.busy);
      if (free) { free.busy = true; return free; }
      // Interpolated frames render at the source size, as the originals in the ring are.
      const texture = device.createTexture({size: [width, height], format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING});
      const entry = {texture, view: texture.createView(), busy: true};
      pool.push(entry);
      return entry;
    }
    function releaseOutput(entry) {
      entry.busy = false;
      if (!closed && pool.length > 8) {
        pool.splice(pool.indexOf(entry), 1);
        entry.texture.destroy();
      }
    }

    // An interpolated frame between two captured frames. Its handles share one render. The
    // inputs stay in the ring until the render is submitted; the output texture until the last
    // handle closes, which the presenting draw follows on the queue.
    function interpolated(a, b, timestamp, fraction, times) {
      const job = {a: a.retain(a.timestamp), b: b.retain(b.timestamp), refs: 0, output: null, ready: undefined, rendering: false};
      function releaseInputs() {
        job.a?.close();
        job.b?.close();
        job.a = job.b = null;
        job.rendering = false;
        if (!job.refs && job.output) {
          releaseOutput(job.output);
          job.output = null;
        }
      }
      // Renders start in order. An engine that submits asynchronously, as VFG High does while
      // ONNX Runtime runs, takes the next one only after the last was submitted.
      function render() {
        if (closed || !job.a) return undefined;
        job.output = acquireOutput();
        const started = performance.now();
        // Timestamp queries bracket the render on the queue; a span that cannot be timed
        // (all readbacks pending) counts by the clock instead.
        const call = timer?.start();
        function failed(error) {
          releaseInputs();
          timer?.failed(call);
          // Only a model failure can be helped by switching to RIFE. Keep capture,
          // timing and canvas errors on the regular output retry path.
          if (engine.isVfg) throw Object.assign(Error(t('vfgFailed'), {cause: error}), {vfgInference: true});
          throw error;
        }
        let submitted;
        try { submitted = gpu.interpolate(job.a.slot.index, job.b.slot.index, fraction, job.output.view, format, times); }
        catch (error) { return failed(error); }
        function finish() {
          releaseInputs();
          if (closed) return;
          try {
            if (call?.slot >= 0) {
              const encoder = device.createCommandEncoder();
              timer.stop(call, encoder);
              device.queue.submit([encoder.finish()]);
            }
            if (call) timer.submitted(call);
            device.queue.onSubmittedWorkDone().then(() => {
              const elapsed = cost.completed(started, call?.slot >= 0);
              if (call) timer.done(call, elapsed);
            }, () => timer?.failed(call));
          } catch (error) {
            timer?.failed(call);
            throw error;
          }
        }
        if (typeof submitted?.then === 'function') {
          job.rendering = true;
          return submitted.then(finish, failed);
        }
        finish();
        return undefined;
      }
      function prepare() {
        if (job.ready !== undefined) return job.ready;
        const result = tail ? tail.then(render) : render();
        if (typeof result?.then !== 'function') return (job.ready = null);
        const settled = result.catch(() => {});
        tail = settled;
        settled.then(() => { if (tail === settled) tail = null; });
        return (job.ready = result);
      }
      function handle(ts) {
        job.refs++;
        let open = true;
        return {
          timestamp: ts,
          get view() { return job.output?.view; },
          retain: next => handle(next),
          prepare,
          close() {
            if (!open) return;
            open = false;
            // Dropping a late frame cannot free textures an asynchronous submit still uses.
            job.refs--;
            if (!job.refs && !job.rendering) releaseInputs();
          }
        };
      }
      return handle(timestamp);
    }

    return {
      device, format,
      capture,
      interpolated,
      // How far ahead of its due time an interpolated frame starts, and how long after its
      // write it is ready: the slower of recent frames and a margin for the refresh it goes out at.
      aheadMs: () => cost.high() + 6,
      // An original is ready when it is written; an interpolated frame once it has rendered.
      readyMs: frame => frame?.prepare ? cost.high() + 1 : 0,
      // The shortest wait for a frame: the next original arrives up to an input interval less
      // one output interval after the first in-between that needs it, or a full interval when
      // the output grid does not line up with the originals. Allow for receipt of that
      // original after its media time and for the render before applying the 30 ms floor.
      baseLead(inputPeriodMs, framePeriodMs, sourceDelayMs = 0) {
        const ratio = inputPeriodMs / framePeriodMs, steps = Math.round(ratio);
        const gap = steps >= 1 && Math.abs(ratio - steps) < 0.01 ? inputPeriodMs - framePeriodMs : inputPeriodMs;
        return Math.max(30, sourceDelayMs + gap + cost.high() + 10);
      },
      // Completed interpolations and their queue time, for the interpolation time readout.
      timing: cost.totals,
      stats: () => ({captured, skipped, ring: slots.length, inUse: slots.filter(slot => slot.refs).length,
        costMs: cost.high(), renders: cost.totals().count, renderGpuMs: cost.renderMs,
        captureGpuMs: captureGpu.count ? captureGpu.totalMs / captureGpu.count : null}),
      close() {
        if (closed) return;
        closed = true;
        timer?.close();
        captureTimer?.close();
        for (const entry of pool.splice(0)) entry.texture.destroy();
        gpu.release();
      }
    };
  }

  globalThis.SmootherGpuFrames = Object.freeze({create});
})();
