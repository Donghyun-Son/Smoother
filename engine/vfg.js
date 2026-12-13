// One device for capture, the selected VFG pipeline, and the output canvas.
// Playback owns VideoFrame lifetimes. Reuse GPU inputs across adjacent pairs and timesteps.
// engine.gpu runs the same pipeline without VideoFrames: playback draws each source frame into
// a ring slot, and the engine draws each result straight into a texture that playback presents.
(() => {
  'use strict';
  const t = SmootherText;
  const nameFor = id => id === 'vfg-small' ? 'VFG Small' : 'VFG High';
  const unsupported = () => Object.assign(Error(t('webgpuUnavailable')), {code: 'unsupported'});
  const tooLarge = () => Object.assign(Error(t('textureTooLarge')), {code: 'size'});
  // Match computeVfgGeometry in vfg-small.js. Each of the largest workspace buffers
  // takes 16 bytes per pixel after scaling the short side and padding both axes.
  function smallBufferBytes(width, height) {
    const scale = Math.min(1, 540 / Math.min(width, height));
    const padded = side => Math.ceil(side * scale / 16) * 16;
    return padded(width) * padded(height) * 16;
  }
  const devices = new WeakMap();
  function deviceState(device) {
    if (!devices.has(device)) {
      const state = {lost: false};
      device.lost.then(() => { state.lost = true; });
      devices.set(device, state);
    }
    return devices.get(device);
  }

  const present = `
    @group(0) @binding(0) var image: texture_2d<f32>;
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
    }
    @fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
      // RGB values are already in the same sRGB space as playback's original frames.
      return vec4f(textureLoad(image, vec2i(pos.xy), 0).rgb, 1.0);
    }`;

  // engine.gpu's targets can have any size, so the result is sampled. Where a target pixel's
  // centre falls on a texel centre, bilinear filtering returns that texel alone; loading it
  // directly there keeps the hardware's sub-texel rounding out of it, so a target of the source
  // size gets exactly the values the VideoFrame path presents. Values are written as stored
  // (sRGB-encoded), so targets should use a format without the -srgb suffix, as canvases do.
  const scaled = `
    @group(0) @binding(0) var image: texture_2d<f32>;
    @group(0) @binding(1) var linearClamp: sampler;
    struct Varyings { @builtin(position) position: vec4f, @location(0) uv: vec2f };
    @vertex fn vs(@builtin(vertex_index) i: u32) -> Varyings {
      let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return Varyings(vec4f(p * 2.0 - 1.0, 0.0, 1.0), vec2f(p.x, 1.0 - p.y));
    }
    @fragment fn fs(v: Varyings) -> @location(0) vec4f {
      let texel = v.uv * vec2f(textureDimensions(image));
      if (all(abs(fract(texel) - 0.5) < vec2f(1.0 / 256.0))) {
        return vec4f(textureLoad(image, vec2i(texel), 0).rgb, 1.0);
      }
      return vec4f(textureSampleLevel(image, linearClamp, v.uv, 0.0).rgb, 1.0);
    }`;

  async function create(width, height, id) {
    if (!['vfg-small', 'vfg-high'].includes(id)) throw Error(t('modelUnsupported'));
    // Chrome on Windows ignores powerPreference and warns on every call that sets it
    // (https://crbug.com/369219127), so leave it out there.
    const options = navigator.userAgentData?.platform === 'Windows' ? {} : {powerPreference: 'high-performance'};
    const adapter = await navigator.gpu?.requestAdapter(options);
    if (!adapter?.features.has('shader-f16') || typeof Float16Array === 'undefined') throw unsupported();
    if (Math.max(width, height) > adapter.limits.maxTextureDimension2D) throw tooLarge();
    const model = await SmootherModelClient.load(id);
    const shared = id === 'vfg-high';
    let pipeline = shared ? await SmootherVfgHigh.create(adapter, width, height, model) : null;
    const device = shared ? pipeline.device : await adapter.requestDevice({
      requiredFeatures: globalThis.SmootherGpuTimer?.features(adapter, ['shader-f16']) ?? ['shader-f16']});
    const state = deviceState(device);
    let closed = false, busy = false, failed = false, context, result, timer, scoped = false;
    // The VideoFrame path's two slots, and engine.gpu's ring. A slot's version counts the writes
    // to its texture. `encoded` records the slots, and their versions, that High's cached
    // backbone features were computed from; any write to either slot makes them stale.
    const slots = [];
    let ring = [], encoded = null;
    const failedGpu = () => { failed = true; };
    const unavailable = () => closed || failed || state.lost;
    function checkActive() {
      if (unavailable()) throw Error(t('gpuLost'));
    }
    device.addEventListener('uncapturederror', failedGpu);
    function resetInputs() {
      for (const slot of slots) slot.frame = null;
      encoded = null;
    }
    function releaseRing() {
      for (const slot of ring) {
        // Small keys its bind groups weakly by view; High keeps a short list that must drop them.
        pipeline.forget?.(slot.view);
        slot.texture.destroy();
      }
      ring = [];
      encoded = null;
    }
    function close() {
      if (closed) return;
      closed = true;
      device.removeEventListener('uncapturederror', failedGpu);
      // A queued render can still be inside one of High's inference sessions. Its finally
      // block releases the tensors and sessions after that call returns.
      if (!busy) dispose();
    }
    function finishRender() {
      busy = false;
      if (closed) dispose();
    }
    function dispose() {
      resetInputs();
      releaseRing();
      timer?.close();
      context?.unconfigure();
      for (const slot of slots) slot.texture.destroy();
      result?.destroy();
      // High's default device is managed by ORT and reused across sessions.
      if (shared) pipeline.destroy().catch(() => {});
      else try { pipeline?.destroy(); } finally { device.destroy(); }
    }

    try {
      const {limits} = device;
      if (Math.max(width, height) > limits.maxTextureDimension2D) throw tooLarge();
      if (!shared) {
        const bytes = smallBufferBytes(width, height);
        if (bytes > limits.maxStorageBufferBindingSize || bytes > limits.maxBufferSize) throw tooLarge();
      }
      timer = globalThis.SmootherGpuTimer?.create(device);
      device.pushErrorScope('validation');
      device.pushErrorScope('out-of-memory');
      scoped = true;
      const canvas = new OffscreenCanvas(width, height);
      context = canvas.getContext('webgpu');
      if (!context) throw unsupported();
      const format = navigator.gpu.getPreferredCanvasFormat();
      context.configure({device, format, alphaMode: 'opaque', colorSpace: 'srgb'});
      const size = [width, height];
      const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT;
      for (let i = 0; i < 2; i++) {
        const texture = device.createTexture({size, format: 'rgba8unorm', usage});
        slots.push({texture, view: texture.createView(), frame: null, version: 0});
      }
      result = device.createTexture({size, format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING});
      const dest = result.createView();
      const module = device.createShaderModule({code: present});
      const draw = device.createRenderPipeline({layout: 'auto', vertex: {module, entryPoint: 'vs'},
        fragment: {module, entryPoint: 'fs', targets: [{format}]}});
      const bind = device.createBindGroup({layout: draw.getBindGroupLayout(0), entries: [{binding: 0, resource: dest}]});
      if (!shared) pipeline = await SmootherVfgSmall.create(device, width, height, model);
      scoped = false;
      const [oom, invalid] = await Promise.all([device.popErrorScope(), device.popErrorScope()]);
      if (oom || invalid || unavailable()) throw Error((oom || invalid)?.message || t('gpuLost'));

      function upload(slot, frame) {
        if (slot.frame === frame) return;
        device.queue.copyExternalImageToTexture({source: frame}, {texture: slot.texture, colorSpace: 'srgb'}, size);
        slot.frame = frame;
        slot.version++;
      }
      // High reruns its backbone unless the pair and the contents of both slots are those of the
      // last encode, in that order. Small ignores the hint and recomputes everything.
      async function encodePair(encoder, a, b, fraction, check = checkActive) {
        const versions = [a.version, b.version];
        const samePair = encoded?.a === a && encoded.b === b &&
          encoded.versions[0] === versions[0] && encoded.versions[1] === versions[1];
        // A failure part way through leaves the cached features in an unknown state.
        encoded = null;
        await pipeline.encode(encoder, a.view, b.view, dest, fraction, samePair, check);
        encoded = {a, b, versions};
      }
      // As in the RIFE adapter: the caller gets each frame once its work is submitted, and the
      // GPU runs at most two at a time. The queue keeps uploads, the shared result texture and
      // the canvas snapshots in submission order.
      const maxInFlight = 2;
      const inFlight = [];
      const completed = {count: 0, totalMs: 0};
      let lastDone = -Infinity;
      async function interpolate(previous, current, timestamp, fraction) {
        if (unavailable()) throw Error(t('engineClosed'));
        if (busy) throw Error(t('engineBusy'));
        if (!(fraction > 0 && fraction < 1 && Number.isFinite(fraction))) throw Error(t('fractionInvalid'));
        if ([previous, current].some(f => f.displayWidth !== width || f.displayHeight !== height)) {
          throw Error(t('resolutionChanged'));
        }
        busy = true;
        let frame, call;
        try {
          while (inFlight.length >= maxInFlight) await inFlight[0];
          if (unavailable()) throw Error(t('engineClosed'));
          const started = performance.now();
          call = timer?.start();
          const i = slots[1].frame === previous ? 1 : 0;
          const a = slots[i], b = slots[1 - i];
          upload(a, previous);
          upload(b, current);
          const encoder = device.createCommandEncoder();
          // High submits preprocessing and its inference sessions on this queue before
          // appending its final warp. Small records all stages on this single encoder.
          await encodePair(encoder, a, b, fraction);
          checkActive();
          const render = encoder.beginRenderPass({colorAttachments: [{
            view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store',
            clearValue: [0, 0, 0, 1]
          }]});
          render.setPipeline(draw);
          render.setBindGroup(0, bind);
          render.draw(3);
          render.end();
          if (call) timer.stop(call, encoder);
          device.queue.submit([encoder.finish()]);
          timer?.submitted(call);
          frame = new VideoFrame(canvas, {timestamp, alpha: 'discard'});
          const submitted = call;
          const work = device.queue.onSubmittedWorkDone().then(() => {
            timer?.done(submitted);
            // Count from the end of the frame before, as in the RIFE adapter.
            const now = performance.now();
            completed.count++;
            completed.totalMs += now - Math.max(started, lastDone);
            lastDone = now;
          }, () => timer?.failed(submitted)).finally(() => inFlight.splice(inFlight.indexOf(work), 1));
          inFlight.push(work);
          return frame;
        } catch (error) {
          timer?.failed(call);
          frame?.close();
          resetInputs();
          throw error;
        } finally { finishRender(); }
      }

      // engine.gpu: one draw per format into targets of any size, sharing the result texture.
      const presenters = new Map();
      let scaledModule = null, sampler = null;
      async function presenter(format) {
        scaledModule ??= device.createShaderModule({code: scaled});
        sampler ??= device.createSampler({magFilter: 'linear', minFilter: 'linear'});
        const draw = await device.createRenderPipelineAsync({layout: 'auto',
          vertex: {module: scaledModule, entryPoint: 'vs'},
          fragment: {module: scaledModule, entryPoint: 'fs', targets: [{format}]}});
        checkActive();
        const entry = {draw, bind: device.createBindGroup({layout: draw.getBindGroupLayout(0),
          entries: [{binding: 0, resource: dest}, {binding: 1, resource: sampler}]})};
        presenters.set(format, entry);
        return entry;
      }
      function ringSlot(index) {
        const slot = Number.isInteger(index) ? ring[index] : undefined;
        if (!slot) throw RangeError('No VFG ring slot ' + index);
        return slot;
      }
      const ringUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST;
      const gpu = {
        device,
        createRing(count) {
          if (unavailable()) throw Error(t('engineClosed'));
          if (!Number.isInteger(count) || count < 2) throw RangeError('A VFG ring needs at least two slots');
          releaseRing();
          for (let i = 0; i < count; i++) {
            const texture = device.createTexture({label: 'vfg-ring-' + i, size, format: 'rgba8unorm',
              usage: ringUsage});
            ring.push({texture, view: texture.createView(), version: 0});
          }
          return ring.map(({texture, view}) => ({texture, view}));
        },
        // VFG has no per-frame work; the new contents only make High's cached features stale.
        ingest(encoder, index) {
          if (unavailable()) throw Error(t('engineClosed'));
          ringSlot(index).version++;
        },
        // Resolves once the last command buffer is submitted. Nothing here waits for the GPU:
        // the queue orders this work after the ring writes before it and before later draws.
        async interpolate(a, b, fraction, target, format) {
          if (unavailable()) throw Error(t('engineClosed'));
          if (busy) throw Error(t('engineBusy'));
          if (!(fraction > 0 && fraction < 1 && Number.isFinite(fraction))) throw Error(t('fractionInvalid'));
          const current = ring, first = ringSlot(a), second = ringSlot(b);
          // The ring may be released while a pipeline compiles or High awaits inference.
          // Submitting nothing then keeps destroyed textures out of the queue.
          const check = () => {
            checkActive();
            if (ring !== current) throw Error(t('engineClosed'));
          };
          busy = true;
          try {
            const {draw, bind} = presenters.get(format) ?? await presenter(format);
            check();
            const encoder = device.createCommandEncoder();
            await encodePair(encoder, first, second, fraction, check);
            check();
            const pass = encoder.beginRenderPass({colorAttachments: [{
              view: target, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1]
            }]});
            pass.setPipeline(draw);
            pass.setBindGroup(0, bind);
            pass.draw(3);
            pass.end();
            device.queue.submit([encoder.finish()]);
          } catch (error) {
            encoded = null;
            throw error;
          } finally { finishRender(); }
        },
        levels: 1,
        setLevel(level) {
          if (level !== 0) throw RangeError('VFG has a single flow level');
        },
        release: releaseRing
      };
      return {modelId: id, modelName: nameFor(id), backend: 'WebGPU', precision: 'FP16', isVfg: true, gpu,
        get reusable() { return !unavailable() && !busy; }, interpolate, resetInputs, close,
        // Interpolations whose GPU work has finished, and the time each took without the queue wait.
        timing: () => ({...completed}), profile: timer ? timer.totals : undefined};
    } catch (error) {
      if (scoped) await Promise.allSettled([device.popErrorScope(), device.popErrorScope()]);
      close();
      throw error;
    }
  }
  globalThis.SmootherVfgEngine = Object.freeze({create, nameFor});
})();
