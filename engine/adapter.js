// Full-size SDR interpolation using the bundled Practical-RIFE v4.25 network.
// No page canvas is displayed. The output is a VideoFrame for the WebCodecs encoder.
(() => {
  "use strict";
  const t = SmootherText;
  const {id: modelId, name: modelName} = SmootherModel;

  // Flow estimation runs at a reduced resolution; both warps sample the original frames.
  // A picture of any shape gets about the 640×384 samples of a 16:9 frame. A limit on each
  // side instead would leave an upright video less than a third of them.
  // The coarsest block runs at 1/16 scale and downsamples twice.
  function inferenceSize(width, height, samples = 640 * 384) {
    const scale = Math.min(1, Math.sqrt(samples / (width * height)));
    const aligned = (value) => Math.max(64, Math.round(value * scale / 64) * 64);
    return [aligned(width), aligned(height)];
  }

  const prepareShader = `
    struct Size { model: vec2u };
    @group(0) @binding(0) var<uniform> size: Size;
    @group(0) @binding(1) var source: texture_2d<f32>;
    @group(0) @binding(2) var sampling: sampler;
    @group(0) @binding(3) var<storage, read_write> rgb: array<vec4f>;
    @compute @workgroup_size(8, 8)
    fn main(@builtin(global_invocation_id) id: vec3u) {
      if (any(id.xy >= size.model)) { return; }
      let texel = 1.0 / vec2f(size.model);
      let uv = (vec2f(id.xy) + 0.5) * texel;
      let r = 0.25 * texel;
      let c = textureSampleLevel(source, sampling, uv - r, 0.) +
              textureSampleLevel(source, sampling, uv + r, 0.) +
              textureSampleLevel(source, sampling, uv + vec2f(-r.x, r.y), 0.) +
              textureSampleLevel(source, sampling, uv + vec2f(r.x, -r.y), 0.);
      rgb[id.y * size.model.x + id.x] = vec4f(c.rgb * 0.25, 0.);
    }`;

  // Test whether the network could explain the change between the source images: warp both
  // frames along the final flow at a grid of sample points and compare them.
  // On a hard cut, hold the preceding original until the next original's timestamp.
  const cutShader = () => `
    struct Dim { w: i32, h: i32 };
    @group(0) @binding(0) var<uniform> d: Dim;
    @group(0) @binding(1) var<storage, read> a: array<vec4f>;
    @group(0) @binding(2) var<storage, read> b: array<vec4f>;
    @group(0) @binding(3) var<storage, read> flow: array<vec4f>;
    @group(0) @binding(4) var<storage, read_write> isCut: u32;
    ${globalThis.FrameBoostRife.frameSamplers}
    var<workgroup> residual: array<f32, 64>;
    @compute @workgroup_size(64)
    fn main(@builtin(local_invocation_index) lane: u32) {
      var total = 0.0;
      for (var i = lane; i < 576u; i += 64u) {
        let p = vec2i(vec2u(i % 32u, i / 32u) * vec2u(u32(d.w), u32(d.h)) / vec2u(32u, 18u));
        let f = flow[p.y * d.w + p.x];
        let x = f32(p.x);
        let y = f32(p.y);
        let warpedA = sample_a(x + f.x, y + f.y, 0);
        let warpedB = sample_b(x + f.z, y + f.w, 0);
        total += dot(abs(warpedA.rgb - warpedB.rgb), vec3f(1.0 / 3.0));
      }
      residual[lane] = total;
      workgroupBarrier();
      if (lane == 0u) {
        var sum = 0.0;
        for (var i = 0u; i < 64u; i++) { sum += residual[i]; }
        isCut = select(0u, 1u, sum / 576.0 > 0.09);
      }
    }`;

  const outputShader = `
    struct Size { model: vec2u };
    @group(0) @binding(0) var<uniform> size: Size;
    @group(0) @binding(1) var frameA: texture_2d<f32>;
    @group(0) @binding(2) var frameB: texture_2d<f32>;
    @group(0) @binding(3) var sampling: sampler;
    @group(0) @binding(4) var<storage, read> flow: array<vec4f>;
    @group(0) @binding(5) var<storage, read> mask: array<f32>;
    @group(0) @binding(6) var<storage, read> isCut: u32;
    struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f };
    @vertex fn vs(@builtin(vertex_index) i: u32) -> Vertex {
      let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
      return Vertex(vec4f(uv.x * 2. - 1., 1. - uv.y * 2., 0., 1.), uv);
    }
    fn indexAt(p: vec2i) -> u32 {
      let q = vec2u(clamp(p, vec2i(0), vec2i(size.model) - vec2i(1)));
      return q.y * size.model.x + q.x;
    }
    @fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
      if (isCut != 0u) { return vec4f(textureSampleLevel(frameA, sampling, uv, 0.).rgb, 1.); }
      let p = uv * vec2f(size.model) - 0.5;
      let lo = vec2i(floor(p));
      let w = fract(p);
      let i00 = indexAt(lo);
      let i10 = indexAt(lo + vec2i(1, 0));
      let i01 = indexAt(lo + vec2i(0, 1));
      let i11 = indexAt(lo + vec2i(1, 1));
      let displacement = mix(mix(flow[i00], flow[i10], w.x), mix(flow[i01], flow[i11], w.x), w.y);
      let logits = mix(mix(mask[i00], mask[i10], w.x), mix(mask[i01], mask[i11], w.x), w.y);
      let a = textureSampleLevel(frameA, sampling, uv + displacement.xy / vec2f(size.model), 0.);
      let b = textureSampleLevel(frameB, sampling, uv + displacement.zw / vec2f(size.model), 0.);
      return vec4f(mix(b.rgb, a.rgb, 1.0 / (1.0 + exp(-logits))), 1.);
    }`;

  function group(device, pipeline, entries) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: entries.map((resource, binding) => ({ binding, resource })),
    });
  }

  async function loadAsset(file, parse) {
    const response = await fetch(chrome.runtime.getURL("engine/models/" + file));
    if (!response.ok) throw new Error(t("modelReadFailed", file));
    return response[parse]();
  }

  // A failure that trying again cannot change, so playback does not retry it.
  const permanent = (message) => Object.assign(new Error(message), { permanent: true });

  async function create(width, height, requestedModel = modelId) {
    if (requestedModel !== modelId) {
      throw permanent(t("modelUnsupported"));
    }
    if (![width, height].every((n) => Number.isInteger(n) && n > 0)) {
      throw permanent(t("videoSizeInvalid"));
    }
    // Chrome on Windows ignores powerPreference and warns on every call that sets it
    // (https://crbug.com/369219127), so leave it out there.
    const options = navigator.userAgentData?.platform === "Windows" ? {} : { powerPreference: "high-performance" };
    const requestAdapter = () => navigator.gpu?.requestAdapter(options);
    const adapter = await requestAdapter();
    if (!adapter) throw new Error(t("webgpuUnavailable"));
    if (width > adapter.limits.maxTextureDimension2D || height > adapter.limits.maxTextureDimension2D) {
      throw permanent(t("textureTooLarge"));
    }
    const [bytes, index] = await Promise.all([
      loadAsset("rife425.bin", "arrayBuffer"), loadAsset("rife425.json", "json"),
    ]);
    if (bytes.byteLength !== 22659104 ||
        index["encode.cnn3.weight"]?.shape[1] !== 4 ||
        index["block4.conv0.0.0.weight"]?.shape[1] !== 28 ||
        index["block4.lastconv.0.weight"]?.shape[1] !== 52) {
      throw permanent(t("modelFileInvalid", modelName));
    }
    const weights = new Float32Array(bytes);
    if (adapter.features.has("shader-f16") && typeof Float16Array !== "undefined") {
      try {
        return await createOnAdapter(adapter, ["shader-f16"], width, height, weights, index);
      } catch (error) {
        // A driver can advertise f16 but fail to compile one of the kernels.
        // An adapter may only grant one device, so get another for the FP32 path.
        const fallback = await requestAdapter();
        if (!fallback) throw error;
        return createOnAdapter(fallback, [], width, height, weights, index);
      }
    }
    return createOnAdapter(adapter, [], width, height, weights, index);
  }

  async function createOnAdapter(adapter, requiredFeatures, width, height, weights, index) {
    const device = await adapter.requestDevice({
      requiredFeatures: globalThis.SmootherGpuTimer?.features(adapter, requiredFeatures) ?? requiredFeatures,
    });
    try {
      device.pushErrorScope("validation");
      device.pushErrorScope("out-of-memory");
      const engine = buildEngine(device, width, height, weights, index);
      const memoryError = await device.popErrorScope();
      const validationError = await device.popErrorScope();
      if (memoryError || validationError) throw new Error((memoryError || validationError).message);
      return engine;
    } catch (error) {
      device.destroy();
      throw error;
    }
  }

  // Flow sample counts, from the default down to what an overloaded GPU can still keep up with.
  const flowSamples = [640 * 384, 448 * 256, 320 * 192];

  function buildEngine(device, width, height, weights, index) {
    // Distinct model sizes only: a small video has fewer levels.
    const levels = flowSamples.map((samples) => inferenceSize(width, height, samples))
      .filter((size, i, all) => i === all.findIndex((other) => other[0] === size[0] && other[1] === size[1]));
    let level = 0;
    let [modelWidth, modelHeight] = levels[0];
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("webgpu");
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, colorSpace: "srgb", alphaMode: "opaque" });
    const network = new globalThis.FrameBoostRife.RifeNetwork(device, weights, index);
    let lastFraction = 0.5; // configure() initializes each timestep uniform to 0.5.
    const compute = (code) => device.createComputePipeline({
      layout: "auto", compute: { module: device.createShaderModule({ code }), entryPoint: "main" },
    });
    const prepare = compute(prepareShader);
    const cut = compute(cutShader());
    const shader = device.createShaderModule({ code: outputShader });
    // One output pipeline per target format: the canvas of the VideoFrame path, and whatever the
    // GPU path renders into.
    const outputs = new Map();
    function outputPipeline(target) {
      if (!outputs.has(target)) {
        outputs.set(target, device.createRenderPipeline({
          layout: "auto",
          vertex: { module: shader, entryPoint: "vs" },
          fragment: { module: shader, entryPoint: "fs", targets: [{ format: target }] },
        }));
      }
      return outputs.get(target);
    }
    const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const size = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const cutFlag = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE });
    let rgb = null;
    const inputTexture = () => device.createTexture({
      size: [width, height], format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    // The VideoFrame path keeps two slots of its own. The GPU path's ring comes from createRing().
    const slots = Array.from({ length: 2 }, () => {
      const texture = inputTexture();
      return { texture, view: texture.createView(), input: null };
    });
    let ring = [];
    // Everything sized by the model: the tensors of every slot, and the bindings between slots.
    function attach(slot) {
      slot.tensor = network.createFrameTensor();
      slot.prepareGroup = group(device, prepare, [{ buffer: size }, slot.view, sampler, { buffer: rgb }]);
      slot.encode = network.planEncode(rgb, slot.tensor);
      slot.input = null;
      slot.ingested = false;
    }
    let pairs = new Map();
    function pairOf(a, b) {
      let pair = pairs.get(a)?.get(b);
      if (!pair) {
        pair = {
          infer: network.planInfer(a.tensor, b.tensor),
          cut: group(device, cut, [
            { buffer: size }, { buffer: a.tensor }, { buffer: b.tensor }, { buffer: network.flow }, { buffer: cutFlag },
          ]),
          draws: new Map(),
        };
        if (!pairs.has(a)) pairs.set(a, new Map());
        pairs.get(a).set(b, pair);
      }
      return pair;
    }
    function drawOf(pair, a, b, target) {
      if (!pair.draws.has(target)) {
        pair.draws.set(target, group(device, outputPipeline(target), [
          { buffer: size }, a.view, b.view, sampler, { buffer: network.flow },
          { buffer: network.mask }, { buffer: cutFlag },
        ]));
      }
      return pair.draws.get(target);
    }
    function configureModel() {
      [modelWidth, modelHeight] = levels[level];
      network.configure(modelWidth, modelHeight);
      lastFraction = 0.5;
      device.queue.writeBuffer(size, 0, new Uint32Array([modelWidth, modelHeight]));
      rgb?.destroy();
      rgb = device.createBuffer({ size: modelWidth * modelHeight * 16, usage: GPUBufferUsage.STORAGE });
      pairs = new Map();
      for (const slot of [...slots, ...ring]) attach(slot);
    }
    configureModel();
    let pending = false;
    let closed = false;
    let gpuError = null;
    const timer = globalThis.SmootherGpuTimer?.create(device) ?? null;
    device.addEventListener("uncapturederror", (event) => { gpuError = event.error.message; });
    device.lost.then((info) => { gpuError = info.message || t("gpuLost"); });
    function encodeSlot(pass, slot) {
      pass.setPipeline(prepare);
      pass.setBindGroup(0, slot.prepareGroup);
      pass.dispatchWorkgroups(modelWidth / 8, modelHeight / 8);
      network.run(pass, slot.encode);
      slot.ingested = true;
    }
    function prepareFrame(pass, slot, frame) {
      device.queue.copyExternalImageToTexture({ source: frame }, { texture: slot.texture, colorSpace: "srgb" }, [width, height]);
      encodeSlot(pass, slot);
    }
    function setTime(fraction) {
      if (fraction !== lastFraction) {
        network.setTime(fraction);
        lastFraction = fraction;
      }
    }
    // Flow, cut test and the warp into `view`, with `pass` already holding the inputs' encoding.
    function synthesize(encoder, pass, a, b, view, target) {
      const pair = pairOf(a, b);
      network.run(pass, pair.infer);
      pass.setPipeline(cut);
      pass.setBindGroup(0, pair.cut);
      pass.dispatchWorkgroups(1);
      pass.end();
      const render = encoder.beginRenderPass({ colorAttachments: [{
        view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1],
      }] });
      render.setPipeline(outputPipeline(target));
      render.setBindGroup(0, drawOf(pair, a, b, target));
      render.draw(3);
      render.end();
    }
    // The GPU runs at most this many frames at once. The caller gets each frame as soon as its
    // work is submitted: the queue runs in order, so the next frame's uploads and the shared
    // scratch buffers wait for it, and the snapshot of the canvas is taken in submission order.
    const maxInFlight = 2;
    const inFlight = [];
    const completed = { count: 0, totalMs: 0 };
    let lastDone = -Infinity;
    // Caller owns both inputs and the returned frame; await each call before the next.
    async function interpolate(previous, current, timestamp, fraction) {
      if (closed || gpuError) throw new Error(gpuError || t("engineClosed"));
      if (pending) throw new Error(t("engineBusy"));
      if (!Number.isFinite(fraction) || fraction <= 0 || fraction >= 1) {
        throw new Error(t("fractionInvalid"));
      }
      if ([previous, current].some((f) => f.displayWidth !== width || f.displayHeight !== height)) {
        throw new Error(t("resolutionChanged"));
      }
      pending = true;
      let frame, call;
      try {
        while (inFlight.length >= maxInFlight) await inFlight[0];
        if (closed || gpuError) throw new Error(gpuError || t("engineClosed"));
        const started = performance.now();
        call = timer?.start();
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        // Keep the same pairing for another output time, or swap roles when playback advances.
        const previousSlot = slots[1].input === previous ? 1 : 0;
        const a = slots[previousSlot], b = slots[1 - previousSlot];
        if (a.input !== previous) prepareFrame(pass, a, previous);
        if (b.input !== current) prepareFrame(pass, b, current);
        setTime(fraction);
        synthesize(encoder, pass, a, b, context.getCurrentTexture().createView(), format);
        if (call) timer.stop(call, encoder);
        device.queue.submit([encoder.finish()]);
        timer?.submitted(call);
        // Snapshot while this task still owns the current canvas texture.
        frame = new VideoFrame(canvas, { timestamp, alpha: "discard" });
        const submitted = call;
        const work = device.queue.onSubmittedWorkDone().then(() => {
          timer?.done(submitted);
          // A frame queued behind another starts on the GPU when that one ends: count the
          // time from there, so that the total is the work and not the wait in the queue.
          const now = performance.now();
          completed.count++;
          completed.totalMs += now - Math.max(started, lastDone);
          lastDone = now;
        }, () => timer?.failed(submitted)).finally(() => inFlight.splice(inFlight.indexOf(work), 1));
        inFlight.push(work);
        a.input = previous;
        b.input = current;
        return frame;
      } catch (error) {
        timer?.failed(call);
        for (const slot of slots) slot.input = null;
        frame?.close();
        throw error;
      } finally {
        pending = false;
      }
    }

    // The GPU-resident path: playback draws each source frame into a ring texture, the engine
    // encodes it once, and interpolated frames go straight into the caller's texture. Nothing
    // here waits for the GPU; the queue orders every use of the shared buffers.
    function releaseRing() {
      for (const slot of ring) slot.texture.destroy();
      ring = [];
      pairs = new Map();
    }
    function available() {
      if (closed || gpuError) throw new Error(gpuError || t("engineClosed"));
    }
    const gpu = {
      device,
      get levels() { return levels.length; },
      get level() { return level; },
      get flowSize() { return [modelWidth, modelHeight]; },
      createRing(count) {
        available();
        releaseRing();
        ring = Array.from({ length: count }, () => {
          const texture = inputTexture();
          const slot = { texture, view: texture.createView() };
          attach(slot);
          return slot;
        });
        return ring.map(({ texture, view }) => ({ texture, view }));
      },
      ingest(encoder, i) {
        available();
        const pass = encoder.beginComputePass();
        encodeSlot(pass, ring[i]);
        pass.end();
      },
      interpolate(i, j, fraction, view, target) {
        available();
        if (!(fraction > 0 && fraction < 1)) throw new Error(t("fractionInvalid"));
        const a = ring[i], b = ring[j];
        // A uniform write lands on the queue at once, so each frame is submitted before the next
        // one sets its time.
        setTime(fraction);
        const encoder = device.createCommandEncoder();
        synthesize(encoder, encoder.beginComputePass(), a, b, view, target);
        device.queue.submit([encoder.finish()]);
      },
      // A cheaper flow resolution. The slots' encodings depend on it, so encode the ring again.
      setLevel(next) {
        available();
        next = Math.max(0, Math.min(levels.length - 1, next));
        if (next === level) return false;
        level = next;
        const encoded = ring.filter((slot) => slot.ingested);
        configureModel();
        if (encoded.length) {
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginComputePass();
          for (const slot of encoded) encodeSlot(pass, slot);
          pass.end();
          device.queue.submit([encoder.finish()]);
        }
        return true;
      },
      release: releaseRing,
    };
    return {
      get modelWidth() { return modelWidth; }, get modelHeight() { return modelHeight; },
      modelId, modelName, backend: "WebGPU",
      precision: device.features.has("shader-f16") ? "FP16 / FP32" : "FP32",
      get reusable() { return !closed && !gpuError && !pending; },
      interpolate,
      gpu,
      // Interpolations whose GPU work has finished, and the time each took without the queue wait.
      timing: () => ({ ...completed }),
      profile: timer ? timer.totals : undefined,
      resetInputs() {
        for (const slot of slots) slot.input = null;
      },
      close() {
        if (closed) return;
        closed = true;
        for (const slot of slots) slot.input = null;
        releaseRing();
        context.unconfigure();
        device.destroy();
      },
    };
  }

  globalThis.YTRifeEngine = Object.freeze({create, modelName, inferenceSize});
})();
