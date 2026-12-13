// Experimental split EMA32 FP16 graphs. The extension supplies the runtime, not the models.
// All model input, features and warp outputs stay on the same GPUDevice.
(() => {
  'use strict';
  let runtime;
  function loadRuntime() {
    if (!runtime) {
      const url = file => chrome.runtime.getURL('engine/ort/' + file);
      runtime = import(url('ort.webgpu.bundle.min.mjs')).then(ort => {
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.proxy = false;
        ort.env.wasm.wasmPaths = {wasm: url('ort-wasm-simd-threaded.asyncify.wasm')};
        return ort;
      }).catch(error => { runtime = null; throw error; });
    }
    return runtime;
  }

  // Fit without stretching. Only the 32-pixel alignment border may be unused.
  // The 960×544 graph, for example, has an active 960×540 grid on 16:9 video.
  function geometry(width, height, w, h) {
    const scale = Math.min(w / width, h / height);
    const x = Math.round(width * scale), y = Math.round(height * scale);
    if (w % 32 || h % 32 || x < 32 || y < 32 || w - x >= 32 || h - y >= 32) {
      throw Object.assign(Error('Incompatible VFG High graph size'), {code: 'size'});
    }
    return [x, y, Math.floor((w - x) / 2), Math.floor((h - y) / 2)];
  }

  const common = `
    enable f16;
    struct Sizes { grid: vec2u, extent: vec2u, pad: vec2u };
    @group(0) @binding(0) var<uniform> d: Sizes;
    @group(0) @binding(1) var prev: texture_2d<f32>;
    @group(0) @binding(2) var curr: texture_2d<f32>;
    @group(0) @binding(3) var linearClamp: sampler;`;

  const prepare = common + `
    @group(0) @binding(4) var<storage, read_write> rgb: array<f16>;
    // Four taps reduce aliasing when shrinking the full-resolution inputs.
    fn sampleFrame(tex: texture_2d<f32>, uv: vec2f, delta: vec2f) -> vec3f {
      let flip = delta * vec2f(1, -1);
      return 0.25 * (textureSampleLevel(tex, linearClamp, uv - delta, 0).rgb +
                     textureSampleLevel(tex, linearClamp, uv + delta, 0).rgb +
                     textureSampleLevel(tex, linearClamp, uv - flip, 0).rgb +
                     textureSampleLevel(tex, linearClamp, uv + flip, 0).rgb);
    }
    @compute @workgroup_size(8, 8)
    fn pack(@builtin(global_invocation_id) p: vec3u) {
      if (any(p.xy >= d.grid)) { return; }
      let q = clamp(vec2i(p.xy) - vec2i(d.pad), vec2i(0), vec2i(d.extent) - 1);
      let uv = (vec2f(q) + 0.5) / vec2f(d.extent);
      let stepUV = max(vec2f(0.0), 0.25 / vec2f(d.extent) - 0.25 / vec2f(textureDimensions(prev)));
      let a = sampleFrame(prev, uv, stepUV);
      let b = sampleFrame(curr, uv, stepUV);
      let pixels = d.grid.x * d.grid.y;
      let idx = p.x + p.y * d.grid.x;
      for (var c = 0u; c < 3u; c++) {
        rgb[idx + c * pixels] = f16(a[c]);
        rgb[idx + (c + 3u) * pixels] = f16(b[c]);
      }
    }`;

  const composite = common + `
    @group(0) @binding(4) var<storage, read> flow: array<f16>;
    @group(0) @binding(5) var<storage, read> mask: array<f16>;
    @group(0) @binding(6) var dest: texture_storage_2d<rgba16float, write>;
    @group(0) @binding(7) var<storage, read_write> cut: u32;

    struct Motion { x: vec4f, y: vec4f, score: vec4f };
    fn motionAt(p: vec2u) -> Motion {
      let i = p.x + p.y * d.grid.x;
      let n = d.grid.x * d.grid.y;
      return Motion(
        vec4f(f32(flow[i]), f32(flow[i+2u*n]), f32(flow[i+4u*n]), f32(flow[i+6u*n])),
        vec4f(f32(flow[i+n]), f32(flow[i+3u*n]), f32(flow[i+5u*n]), f32(flow[i+7u*n])),
        vec4f(f32(mask[i]), f32(mask[i+n]), f32(mask[i+2u*n]), f32(mask[i+3u*n])));
    }
    fn blend(a: Motion, b: Motion, w: f32) -> Motion {
      return Motion(mix(a.x, b.x, w), mix(a.y, b.y, w), mix(a.score, b.score, w));
    }
    fn motion(uv: vec2f) -> Motion {
      let q = clamp(uv * vec2f(d.extent) - 0.5, vec2f(0), vec2f(d.extent) - 1.0);
      let a = vec2u(q) + d.pad;
      let b = min(a + 1u, d.extent + d.pad - 1u);
      let w = fract(q);
      return blend(blend(motionAt(a), motionAt(vec2u(b.x, a.y)), w.x),
                   blend(motionAt(vec2u(a.x, b.y)), motionAt(b), w.x), w.y);
    }
    fn warp(tex: texture_2d<f32>, uv: vec2f, m: Motion, i: u32) -> vec3f {
      let offset = vec2f(m.x[i], m.y[i]) / vec2f(d.extent);
      return textureSampleLevel(tex, linearClamp, uv + offset, 0).rgb;
    }

    // Test the residual after motion compensation. A hard cut holds the first
    // original until the second original's presentation timestamp, as in RIFE.
    var<workgroup> errors: array<f32, 64>;
    @compute @workgroup_size(64)
    fn checkCut(@builtin(local_invocation_index) lane: u32) {
      var error = 0.0;
      for (var i = lane; i < 576u; i += 64u) {
        let uv = (vec2f(f32(i%32u), f32(i/32u)) + 0.5) / vec2f(32, 18);
        let m = motion(uv);
        let r0 = abs(warp(prev, uv, m, 0u) - warp(curr, uv, m, 1u));
        let r1 = abs(warp(prev, uv, m, 2u) - warp(curr, uv, m, 3u));
        error += min(dot(r0, vec3f(1.0/3.0)), dot(r1, vec3f(1.0/3.0)));
      }
      errors[lane] = error;
      workgroupBarrier();
      if (lane == 0u) {
        var sum = 0.0;
        for (var i = 0u; i < 64u; i++) { sum += errors[i]; }
        cut = select(0u, 1u, sum > 576.0 * 0.09);
      }
    }

    @compute @workgroup_size(8, 8)
    fn compose(@builtin(global_invocation_id) p: vec3u) {
      let size = textureDimensions(dest);
      if (any(p.xy >= size)) { return; }
      var color = textureLoad(prev, vec2i(p.xy), 0).rgb;
      if (cut == 0u) {
        let uv = (vec2f(p.xy) + 0.5) / vec2f(size);
        let m = motion(uv);
        let v = m.score;
        let e = exp(v - max(max(v.x,v.y),max(v.z,v.w)));
        let w = e / dot(e, vec4f(1));
        color = w.x * warp(prev, uv, m, 0u) + w.y * warp(curr, uv, m, 1u) +
                w.z * warp(prev, uv, m, 2u) + w.w * warp(curr, uv, m, 3u);
      }
      textureStore(dest, vec2i(p.xy), vec4f(color, 1.0));
    }`;

  async function create(adapter, width, height, model) {
    const {width: w, height: h} = model;
    const grid = geometry(width, height, w, h);
    function checkSize({limits}) {
      const bytes = 16 * w * h; // Flow and the largest backbone outputs.
      if (bytes > limits.maxStorageBufferBindingSize || bytes > limits.maxBufferSize ||
          Math.max(width, height) > limits.maxTextureDimension2D) {
        throw Object.assign(Error('VFG High graph exceeds device limits'), {code: 'size'});
      }
    }
    checkSize(adapter);
    const ort = await loadRuntime();
    let device;
    const sessions = [], buffers = [], tensors = [];
    async function destroy() {
      for (const tensor of tensors) tensor.dispose();
      await Promise.allSettled(sessions.map(session => session.release()));
      for (const buffer of buffers) buffer.destroy();
    }
    function buffer(size, usage) {
      const b = device.createBuffer({size, usage});
      buffers.push(b);
      return b;
    }
    function tensor(dims) {
      const size = dims.reduce((a, b) => a * b, 2);
      const b = buffer(size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
      const value = ort.Tensor.fromGpuBuffer(b, {dataType: 'float16', dims});
      tensors.push(value);
      return value;
    }
    async function open(bytes, inputs, outputs) {
      const session = await ort.InferenceSession.create(new Uint8Array(bytes), {
        // Preserve the graphs' channel-first layout through both pixel shuffles.
        // Layout conversion can silently displace motion on the WebGPU backend.
        executionProviders: [{name: 'webgpu', preferredLayout: 'NCHW'}], preferredOutputLocation: 'gpu-buffer',
        executionMode: 'sequential'
      });
      sessions.push(session);
      for (const [names, expected] of [[session.inputNames, inputs], [session.outputNames, outputs]]) {
        if (names.length !== expected.length || expected.some(name => !names.includes(name))) {
          throw Error('Unexpected VFG High graph interface');
        }
      }
      return session;
    }
    try {
      // ORT Web binds externally allocated GPU tensors to its default device
      // (id 0). Requesting an additional device gives it a different ORT id.
      const names = ['b4_mot_ps', 'b4_app_ps', 'b5_mot_ps', 'b5_app_ps'];
      const backbone = await open(model.backbone, ['imgs_pad'], names);
      device = ort.env.webgpu.device;
      if (!device?.features.has('shader-f16')) throw Object.assign(Error('WebGPU FP16 unavailable'), {code: 'unsupported'});
      checkSize(device);
      const head = await open(model.flow, ['imgs_pad', ...names, 'timestep'], ['flow', 'mask']);
      if (device !== ort.env.webgpu.device) throw Error('VFG High sessions must share the same GPU device');
      const imgs = tensor([2, 3, h, w]);
      const features = {
        b4_mot_ps: tensor([2, 16, h / 2, w / 2]), b4_app_ps: tensor([2, 16, h / 2, w / 2]),
        b5_mot_ps: tensor([2, 32, h / 4, w / 4]), b5_app_ps: tensor([2, 32, h / 4, w / 4])
      };
      const maps = {flow: tensor([1, 8, h, w]), mask: tensor([1, 4, h, w])};
      const sizes = buffer(32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(sizes, 0, new Uint32Array([w, h, ...grid]));
      const sampler = device.createSampler({magFilter: 'linear', minFilter: 'linear'});
      const flag = buffer(4, GPUBufferUsage.STORAGE);
      const shader = code => device.createShaderModule({code});
      const pipeline = (module, entryPoint) => device.createComputePipelineAsync({layout: 'auto',
        compute: {module, entryPoint}});
      const render = shader(composite);
      const [pack, check, draw] = await Promise.all([
        pipeline(shader(prepare), 'pack'), pipeline(render, 'checkCut'), pipeline(render, 'compose')
      ]);
      // Bind groups for the most recently used (previous, current, output) views. In a ring a
      // slot pairs with different neighbours over time, so the whole combination is the key.
      // Most recent first; the oldest goes once the list is full, and forget() drops released views.
      const recent = [], keep = 16;
      function bindings(a, b, out) {
        const index = recent.findIndex(entry => entry.a === a && entry.b === b && entry.out === out);
        let entry = index >= 0 ? recent[index] : null;
        if (index > 0) recent.splice(index, 1);
        if (!entry) {
          const inputs = [{buffer: sizes}, a, b, sampler];
          const warp = [...inputs, {buffer: maps.flow.gpuBuffer}, {buffer: maps.mask.gpuBuffer}, out, {buffer: flag}];
          const group = (pipe, resources) => device.createBindGroup({layout: pipe.getBindGroupLayout(0),
            entries: resources.flatMap((resource, binding) => resource ? [{binding, resource}] : [])});
          entry = {a, b, out, groups: [group(pack, [...inputs, {buffer: imgs.gpuBuffer}]),
            group(check, warp.map((r, i) => i === 6 ? null : r)), group(draw, warp)]};
          recent.length = Math.min(recent.length, keep - 1);
        }
        if (index !== 0) recent.unshift(entry);
        return entry.groups;
      }
      function forget(view) {
        for (let i = recent.length; i--;) {
          if ([recent[i].a, recent[i].b, recent[i].out].includes(view)) recent.splice(i, 1);
        }
      }
      function dispatch(encoder, pipe, group, x = 1, y = 1) {
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipe);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(x, y);
        pass.end();
      }
      return {
        device,
        async encode(encoder, prev, curr, out, fraction, samePair, checkActive) {
          const [inputGroup, cutGroup, drawGroup] = bindings(prev, curr, out);
          if (!samePair) {
            const first = device.createCommandEncoder();
            dispatch(first, pack, inputGroup, w / 8, h / 8);
            device.queue.submit([first.finish()]);
            await backbone.run({imgs_pad: imgs}, features);
            checkActive?.();
          }
          const time = new ort.Tensor('float16', new Float16Array([fraction]), [1, 1, 1, 1]);
          try { await head.run({imgs_pad: imgs, ...features, timestep: time}, maps); }
          finally { time.dispose(); }
          checkActive?.();
          dispatch(encoder, check, cutGroup);
          dispatch(encoder, draw, drawGroup, Math.ceil(width / 8), Math.ceil(height / 8));
        },
        forget,
        destroy
      };
    } catch (error) {
      await destroy();
      throw error;
    }
  }
  globalThis.SmootherVfgHigh = Object.freeze({create});
})();
