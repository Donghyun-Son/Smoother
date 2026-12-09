// Full-size SDR interpolation using the bundled Practical-RIFE v4.25 network.
// No page canvas is displayed. The output is a VideoFrame for the WebCodecs encoder.
(() => {
  "use strict";
  const modelId = "4.25";
  const modelName = "Practical-RIFE v" + modelId;

  // Flow estimation runs at a reduced resolution; both warps sample the original frames.
  // A picture of any shape gets about the 640×384 samples of a 16:9 frame. A limit on each
  // side instead would leave an upright video less than a third of them.
  // The coarsest block runs at 1/16 scale and downsamples twice.
  function inferenceSize(width, height) {
    const scale = Math.min(1, Math.sqrt(640 * 384 / (width * height)));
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
    if (!response.ok) throw new Error("RIFE 모델을 읽을 수 없습니다: " + file);
    return response[parse]();
  }

  async function create(width, height, requestedModel = modelId) {
    if (requestedModel !== modelId) {
      throw new Error("지원하지 않는 RIFE 모델입니다.");
    }
    if (![width, height].every((n) => Number.isInteger(n) && n > 0)) {
      throw new Error("유효하지 않은 비디오 크기입니다.");
    }
    const requestAdapter = () => navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    const adapter = await requestAdapter();
    if (!adapter) throw new Error("WebGPU를 사용할 수 없습니다. 브라우저 그래픽 가속을 확인하세요.");
    if (width > adapter.limits.maxTextureDimension2D || height > adapter.limits.maxTextureDimension2D) {
      throw new Error("입력 영상이 GPU의 최대 텍스처 크기를 초과했습니다.");
    }
    const [bytes, index] = await Promise.all([
      loadAsset("rife425.bin", "arrayBuffer"), loadAsset("rife425.json", "json"),
    ]);
    if (bytes.byteLength !== 22659104 ||
        index["encode.cnn3.weight"]?.shape[1] !== 4 ||
        index["block4.conv0.0.0.weight"]?.shape[1] !== 28 ||
        index["block4.lastconv.0.weight"]?.shape[1] !== 52) {
      throw new Error(modelName + " 모델 파일을 확인해 주세요.");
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
    const device = await adapter.requestDevice({ requiredFeatures });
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

  function buildEngine(device, width, height, weights, index) {
    const [modelWidth, modelHeight] = inferenceSize(width, height);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("webgpu");
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, colorSpace: "srgb", alphaMode: "opaque" });
    const network = new globalThis.FrameBoostRife.RifeNetwork(device, weights, index);
    network.configure(modelWidth, modelHeight);
    let lastFraction = 0.5; // configure() initializes each timestep uniform to 0.5.
    const compute = (code) => device.createComputePipeline({
      layout: "auto", compute: { module: device.createShaderModule({ code }), entryPoint: "main" },
    });
    const prepare = compute(prepareShader);
    const cut = compute(cutShader());
    const shader = device.createShaderModule({ code: outputShader });
    const output = device.createRenderPipeline({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vs" },
      fragment: { module: shader, entryPoint: "fs", targets: [{ format }] },
    });
    const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const size = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(size, 0, new Uint32Array([modelWidth, modelHeight]));
    const rgb = device.createBuffer({ size: modelWidth * modelHeight * 16, usage: GPUBufferUsage.STORAGE });
    const cutFlag = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE });
    const slots = Array.from({ length: 2 }, () => {
      const texture = device.createTexture({
        size: [width, height], format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      const view = texture.createView();
      const tensor = network.createFrameTensor();
      const prepareGroup = group(device, prepare, [{ buffer: size }, view, sampler, { buffer: rgb }]);
      return { texture, view, tensor, prepareGroup, encode: network.planEncode(rgb, tensor), input: null };
    });
    // Both orders recur in playback, so keep reusable binding groups and commands.
    const pairs = slots.map((a, i) => {
      const b = slots[1 - i];
      return {
        infer: network.planInfer(a.tensor, b.tensor),
        cut: group(device, cut, [
          { buffer: size }, { buffer: a.tensor }, { buffer: b.tensor }, { buffer: network.flow }, { buffer: cutFlag },
        ]),
        draw: group(device, output, [
          { buffer: size }, a.view, b.view, sampler, { buffer: network.flow },
          { buffer: network.mask }, { buffer: cutFlag },
        ]),
      };
    });
    let pending = false;
    let closed = false;
    let gpuError = null;
    device.addEventListener("uncapturederror", (event) => { gpuError = event.error.message; });
    device.lost.then((info) => { gpuError = info.message || "GPU 연결이 끊어졌습니다."; });
    function prepareFrame(pass, slot, frame) {
      device.queue.copyExternalImageToTexture({ source: frame }, { texture: slot.texture, colorSpace: "srgb" }, [width, height]);
      pass.setPipeline(prepare);
      pass.setBindGroup(0, slot.prepareGroup);
      pass.dispatchWorkgroups(modelWidth / 8, modelHeight / 8);
      network.run(pass, slot.encode);
    }
    // Caller owns both inputs and the returned frame; await each output before the next.
    async function interpolate(previous, current, timestamp, fraction) {
      if (closed || gpuError) throw new Error(gpuError || "RIFE 엔진이 종료되었습니다.");
      if (pending) throw new Error("이전 RIFE 프레임이 처리 중입니다.");
      if (!Number.isFinite(fraction) || fraction <= 0 || fraction >= 1) {
        throw new Error("RIFE 보간 위치는 두 원본 프레임 사이여야 합니다.");
      }
      if ([previous, current].some((f) => f.displayWidth !== width || f.displayHeight !== height)) {
        throw new Error("입력 해상도가 변경되어 RIFE 엔진을 다시 시작해야 합니다.");
      }
      pending = true;
      let frame;
      try {
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        // Keep the same pairing for another output time, or swap roles when playback advances.
        const previousSlot = slots[1].input === previous ? 1 : 0;
        const a = slots[previousSlot], b = slots[1 - previousSlot];
        if (a.input !== previous) prepareFrame(pass, a, previous);
        if (b.input !== current) prepareFrame(pass, b, current);
        if (fraction !== lastFraction) {
          network.setTime(fraction);
          lastFraction = fraction;
        }
        const pair = pairs[previousSlot];
        network.run(pass, pair.infer);
        pass.setPipeline(cut);
        pass.setBindGroup(0, pair.cut);
        pass.dispatchWorkgroups(1);
        pass.end();
        const render = encoder.beginRenderPass({ colorAttachments: [{
          view: context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1],
        }] });
        render.setPipeline(output);
        render.setBindGroup(0, pair.draw);
        render.draw(3);
        render.end();
        device.queue.submit([encoder.finish()]);
        // Snapshot while this task still owns the current canvas texture.
        frame = new VideoFrame(canvas, { timestamp, alpha: "discard" });
        await device.queue.onSubmittedWorkDone();
        if (closed || gpuError) throw new Error(gpuError || "RIFE 엔진이 종료되었습니다.");
        a.input = previous;
        b.input = current;
        return frame;
      } catch (error) {
        for (const slot of slots) slot.input = null;
        frame?.close();
        throw error;
      } finally {
        pending = false;
      }
    }
    return {
      modelWidth, modelHeight, modelId, modelName, backend: "WebGPU",
      precision: device.features.has("shader-f16") ? "FP16 / FP32" : "FP32",
      get reusable() { return !closed && !gpuError && !pending; },
      interpolate,
      midpoint(previous, current, timestamp) {
        return interpolate(previous, current, timestamp, 0.5);
      },
      resetInputs() {
        for (const slot of slots) slot.input = null;
      },
      close() {
        if (closed) return;
        closed = true;
        for (const slot of slots) slot.input = null;
        context.unconfigure();
        device.destroy();
      },
    };
  }

  globalThis.YTRifeEngine = Object.freeze({create, modelName, inferenceSize});
})();
