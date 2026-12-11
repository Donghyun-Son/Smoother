// One device for capture, the selected VFG pipeline, and the output canvas.
// Playback owns VideoFrame lifetimes. Reuse GPU inputs across adjacent pairs and timesteps.
(() => {
  'use strict';
  const t = SmootherText;
  const nameFor = id => id === 'vfg-small' ? 'VFG Small' : 'VFG High';
  const unsupported = () => Object.assign(Error(t('webgpuUnavailable')), {code: 'unsupported'});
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

  async function create(width, height, id) {
    if (!['vfg-small', 'vfg-high'].includes(id)) throw Error(t('modelUnsupported'));
    const adapter = await navigator.gpu?.requestAdapter({powerPreference: 'high-performance'});
    if (!adapter?.features.has('shader-f16') || typeof Float16Array === 'undefined' ||
        Math.max(width, height) > adapter.limits.maxTextureDimension2D) throw unsupported();
    const model = await SmootherModelClient.load(id);
    const shared = id === 'vfg-high';
    let pipeline = shared ? await SmootherVfgHigh.create(adapter, width, height, model) : null;
    const device = shared ? pipeline.device : await adapter.requestDevice({
      requiredFeatures: globalThis.SmootherGpuTimer?.features(adapter, ['shader-f16']) ?? ['shader-f16']});
    const state = deviceState(device);
    const timer = globalThis.SmootherGpuTimer?.create(device) ?? null;
    let closed = false, busy = false, failed = false, context, result, scoped = false;
    const slots = [];
    const failedGpu = () => { failed = true; };
    const unavailable = () => closed || failed || state.lost;
    device.addEventListener('uncapturederror', failedGpu);
    function resetInputs() {
      for (const slot of slots) slot.frame = null;
    }
    function close() {
      if (closed) return;
      closed = true;
      device.removeEventListener('uncapturederror', failedGpu);
      resetInputs();
      context?.unconfigure();
      for (const slot of slots) slot.texture.destroy();
      result?.destroy();
      // High's default device is managed by ORT and reused across sessions.
      if (shared) pipeline.destroy().catch(() => {});
      else try { pipeline?.destroy(); } finally { device.destroy(); }
    }

    try {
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
        slots.push({texture, view: texture.createView(), frame: null});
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
          const samePair = a.frame === previous && b.frame === current;
          upload(a, previous);
          upload(b, current);
          const encoder = device.createCommandEncoder();
          // High submits preprocessing and its inference sessions on this queue before
          // appending its final warp. Small records all stages on this single encoder.
          await pipeline.encode(encoder, a.view, b.view, dest, fraction, samePair);
          if (unavailable()) throw Error(t('gpuLost'));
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
        } finally { busy = false; }
      }
      return {modelId: id, modelName: nameFor(id), backend: 'WebGPU', precision: 'FP16', isVfg: true,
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
