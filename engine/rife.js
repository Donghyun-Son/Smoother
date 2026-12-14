// Practical-RIFE v4.25 inference in WGSL, adapted from FrameBoost.
// Input is two frames, output is bidirectional flow and a blend mask anchored at the requested time.
// Convolutions group channels by four. With shader-f16, weights and intermediate activations
// use half precision. Biases, accumulation across input groups, flow, masks and warping use FP32.
// Tensors are planar, one whole plane per channel group: neighbouring threads then read neighbouring
// memory, which measured 3.4 times faster here than keeping a pixel's channels together.
(() => {
  "use strict";

  const WORKGROUP = 8;
  const FRAME_VEC4 = 2; // rgb + 4 feature channels per pixel

  const group4 = (channels) => Math.ceil(channels / 4);

  // How the invocations of a block's convolution cover its output. A workgroup is an 8 by 8
  // square of pixels ("tile"), unless a side of the output is not a multiple of 8. There the
  // squares that hang over the edge leave most of their threads idle: of the 128 threads on a
  // 10 by 6 layer only 60 have a pixel. Such a layer takes 64 consecutive pixels per workgroup
  // ("linear"). In a large residual layer an invocation computes two by two pixels ("quad", see
  // quadShader). Every shape gives the same values as the tiles: on an Apple M4 all outputs of
  // the network stayed bit-identical at six input sizes, with and without shader-f16, and the
  // GPU time of a call at 640 by 384, 60 times per second, fell by 0.7 ms, about 5%.
  const workgroup = (linear) => (linear ? `${WORKGROUP * WORKGROUP}` : `${WORKGROUP}, ${WORKGROUP}`);
  // Declares ox and oy, the output pixel of the invocation.
  const pixelOf = (linear) => (linear ? `
  let pixel = i32(g.x);
  if (pixel >= d.outW * d.outH) { return; }
  let ox = pixel % d.outW;
  let oy = pixel / d.outW;` : `
  let ox = i32(g.x);
  let oy = i32(g.y);
  if (ox >= d.outW || oy >= d.outH) { return; }`);
  // The smallest residual layer computed in quads. On the M4 the layers of the two finest blocks
  // at 640 by 384, 3840 and 15360 pixels, ran faster in quads, and those of the other blocks,
  // 960 pixels and fewer, ran slower.
  const QUAD_PIXELS = 2048;

  // Each invocation computes `groups` consecutive output groups of one pixel, so the input stays
  // in cache for all of them. Large FP32 network inputs otherwise get read again from memory for
  // every output group, which on GPUs with a small cache made the first convolution of the two
  // finest blocks three times slower on an Apple M4. The groups are summed one after another
  // with the same loop as a single group: interleaving them, or even hoisting the input load
  // into a variable, lets the shader compiler round the sums differently.
  function convShader({ inChannels, outChannels, stride, residual, half, floatInput, groups, linear, batched }) {
    const ic = group4(inChannels);
    const oc = group4(outChannels);
    const vector = half ? "vec4h" : "vec4f";
    const each = (line) => Array.from({ length: groups }, (_, k) => line(k)).join("\n");
    const acc = (k) => (groups === 1 ? "acc" : `acc${k}`);
    const out = (k) => (k ? `o + ${k}` : "o");
    return /* wgsl */ `
${half ? "enable f16;" : ""}
struct Dim { inW: i32, inH: i32, outW: i32, outH: i32 }
@group(0) @binding(0) var<uniform> d: Dim;
@group(0) @binding(1) var<storage, read> src: array<${floatInput ? "vec4f" : vector}>;
@group(0) @binding(2) var<storage, read> wt: array<${half ? "mat4x4h" : "mat4x4f"}>;
@group(0) @binding(3) var<storage, read> extra: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> dst: array<${vector}>;
const IC = ${ic};
const OC = ${oc};
@compute @workgroup_size(${workgroup(linear)})
fn main(@builtin(global_invocation_id) g: vec3u) {${pixelOf(linear)}
  let o = i32(g.z)${groups > 1 ? ` * ${groups}` : ""}${batched ? " % OC" : ""};
  ${batched ? `let batchIndex = i32(g.z) / ${oc / groups};` : ""}
  let plane = d.inW * d.inH;
${each((k) => `  var ${acc(k)} = extra[${out(k)}];`)}
  var tap = 0;
  for (var ky = -1; ky <= 1; ky++) {
    let sy = oy * ${stride} + ky;
    for (var kx = -1; kx <= 1; kx++) {
      let sx = ox * ${stride} + kx;
      if (sx >= 0 && sy >= 0 && sx < d.inW && sy < d.inH) {
        let at = ${batched ? "batchIndex * IC * plane + " : ""}sy * d.inW + sx;
        let w = (o * 9 + tap) * IC;
${each((k) => `        for (var i = 0; i < IC; i++) { ${acc(k)} += vec4f(wt[w + ${k ? `${k * 9} * IC + ` : ""}i] * ${vector}(src[i * plane + at])); }`)}
      }
      tap++;
    }
  }
${each((k) => `  ${residual ? `${acc(k)} = ${acc(k)} * extra[OC + ${out(k)}] + vec4f(src[(${batched ? "batchIndex * IC + " : ""}${out(k)}) * plane + oy * d.inW + ox]);` : ""}
  ${acc(k)} = max(${acc(k)}, ${acc(k)} * 0.2);
  dst[(${batched ? "batchIndex * OC + " : ""}${out(k)}) * d.outW * d.outH + oy * d.outW + ox] = ${vector}(${acc(k)});`)}
}`;
  }

  // A residual convolution, two by two output pixels per invocation. The four pixels share each
  // weight, which is then loaded once instead of four times. Every pixel is still summed tap by
  // tap and input group by input group, as in convShader. A tap outside the input adds zero
  // where convShader adds nothing. The layer keeps its size, so a pixel has the same index in
  // the input and in the output.
  function quadShader({ inChannels, outChannels, half, batched }) {
    const ic = group4(inChannels);
    const oc = group4(outChannels);
    const vector = half ? "vec4h" : "vec4f";
    const pixels = [[0, 0], [1, 0], [0, 1], [1, 1]];
    const four = (line) => pixels.map(([x, y], n) => line(n, x, y)).join("\n");
    const taps = [0, 1, 2].flatMap((ky) => [0, 1, 2].map((kx) => /* wgsl */ `  {
    let w = (o * 9 + ${ky * 3 + kx}) * IC;
${four((n, x, y) => `    let at${n} = row${ky + y} + column${kx + x}; let in${n} = inRow${ky + y} && inColumn${kx + x};`)}
    for (var i = 0; i < IC; i++) {
      let m = wt[w + i];
      let base = (${batched ? "batchIndex * IC + " : ""}i) * plane;
${four((n) => `      acc${n} += vec4f(m * select(${vector}(0.0), src[base + at${n}], in${n}));`)}
    }
  }`)).join("\n");
    return /* wgsl */ `
${half ? "enable f16;" : ""}
struct Dim { inW: i32, inH: i32, outW: i32, outH: i32 }
@group(0) @binding(0) var<uniform> d: Dim;
@group(0) @binding(1) var<storage, read> src: array<${vector}>;
@group(0) @binding(2) var<storage, read> wt: array<${half ? "mat4x4h" : "mat4x4f"}>;
@group(0) @binding(3) var<storage, read> extra: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> dst: array<${vector}>;
const IC = ${ic};
const OC = ${oc};
@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn main(@builtin(global_invocation_id) g: vec3u) {
  let x0 = i32(g.x) * 2;
  let y0 = i32(g.y) * 2;
  if (x0 >= d.outW || y0 >= d.outH) { return; }
  let o = i32(g.z)${batched ? " % OC" : ""};
  ${batched ? "let batchIndex = i32(g.z) / OC;" : ""}
  let plane = d.inW * d.inH;
  // The four columns and rows of input the pixels read, clamped for the load, and whether each lies inside.
${[0, 1, 2, 3].map((c) => `  let inColumn${c} = x0 + ${c - 1} >= 0 && x0 + ${c - 1} < d.inW; let column${c} = clamp(x0 + ${c - 1}, 0, d.inW - 1);
  let inRow${c} = y0 + ${c - 1} >= 0 && y0 + ${c - 1} < d.inH; let row${c} = clamp(y0 + ${c - 1}, 0, d.inH - 1) * d.inW;`).join("\n")}
  var acc0 = extra[o];
  var acc1 = acc0;
  var acc2 = acc0;
  var acc3 = acc0;
${taps}
${four((n, x, y) => `  if (x0 + ${x} < d.outW && y0 + ${y} < d.outH) {
    let at = (y0 + ${y}) * d.inW + x0 + ${x};
    var acc = acc${n} * extra[OC + o] + vec4f(src[i32(g.z) * plane + at]);
    acc = max(acc, acc * 0.2);
    dst[i32(g.z) * plane + at] = ${vector}(acc);
  }`)}
}`;
  }

  function transposeShader({ inChannels, half, linear, outputGroups }) {
    const batched = !!outputGroups;
    const ic = group4(inChannels);
    return /* wgsl */ `
${half ? "enable f16;" : ""}
struct Dim { inW: i32, inH: i32, outW: i32, outH: i32 }
@group(0) @binding(0) var<uniform> d: Dim;
@group(0) @binding(1) var<storage, read> src: array<${half ? "vec4h" : "vec4f"}>;
@group(0) @binding(2) var<storage, read> wt: array<${half ? "mat4x4h" : "mat4x4f"}>;
@group(0) @binding(3) var<storage, read> extra: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> dst: array<vec4f>;
const IC = ${ic};
@compute @workgroup_size(${workgroup(linear)})
fn main(@builtin(global_invocation_id) g: vec3u) {${pixelOf(linear)}
  // Kernel 4, stride 2, padding 1: output = 2 * input + k - 1, so two taps per axis contribute.
  let kx0 = (ox + 1) & 1;
  let ky0 = (oy + 1) & 1;
  let o = i32(g.z)${batched ? ` % ${outputGroups}` : ""};
  ${batched ? `let batchIndex = i32(g.z) / ${outputGroups};` : ""}
  let plane = d.inW * d.inH;
  var acc = extra[o];
  for (var ky = ky0; ky < 4; ky += 2) {
    let sy = (oy + 1 - ky) / 2;
    for (var kx = kx0; kx < 4; kx += 2) {
      let sx = (ox + 1 - kx) / 2;
      if (sx >= 0 && sy >= 0 && sx < d.inW && sy < d.inH) {
        let at = ${batched ? "batchIndex * IC * plane + " : ""}sy * d.inW + sx;
        let w = (o * 16 + ky * 4 + kx) * IC;
        for (var i = 0; i < IC; i++) { acc += vec4f(wt[w + i] * src[i * plane + at]); }
      }
    }
  }
  dst[i32(g.z) * d.outW * d.outH + oy * d.outW + ox] = acc;
}`;
  }

  const FRAME_SAMPLERS = ["a", "b"]
    .map(
      (name) => /* wgsl */ `
fn sample_${name}(x: f32, y: f32, c: i32) -> vec4f {
  let px = clamp(x, 0.0, f32(d.w - 1));
  let py = clamp(y, 0.0, f32(d.h - 1));
  let x0 = i32(px);
  let y0 = i32(py);
  let x1 = min(x0 + 1, d.w - 1);
  let y1 = min(y0 + 1, d.h - 1);
  let fx = px - f32(x0);
  let fy = py - f32(y0);
  let top = mix(${name}[(y0 * d.w + x0) * ${FRAME_VEC4} + c], ${name}[(y0 * d.w + x1) * ${FRAME_VEC4} + c], fx);
  let bottom = mix(${name}[(y1 * d.w + x0) * ${FRAME_VEC4} + c], ${name}[(y1 * d.w + x1) * ${FRAME_VEC4} + c], fx);
  return mix(top, bottom, fy);
}`,
    )
    .join("\n");

  // Both frames at full-resolution pixel i, moved along the current flow.
  const WARPED = /* wgsl */ `
struct Warped { a0: vec4f, a1: vec4f, b0: vec4f, b1: vec4f }
fn warped(i: i32, origin: i32) -> Warped {
  let f = flow[origin + i];
  let x = f32(i % d.w);
  let y = f32(i / d.w);
  return Warped(sample_a(x + f.x, y + f.y, 0), sample_a(x + f.x, y + f.y, 1),
                sample_b(x + f.z, y + f.w, 0), sample_b(x + f.z, y + f.w, 1));
}`;

  // Network input of one block: the frames and the current estimate, resized to the block's scale.
  // After the first block both frames are warped along the current flow, but only at the
  // full-resolution pixels this block samples. That equals resizing fully warped frames,
  // without writing and reading back two full-resolution frames per block.
  // Keep warp arithmetic in FP32. Store its result at the precision conv0 consumes
  // so that each convolution tap can load the rounded value directly.
  const prepShader = (first, half) => /* wgsl */ `
${half ? "enable f16;" : ""}
alias InputGroup = ${half ? "vec4h" : "vec4f"};
struct Dim { w: i32, h: i32, outW: i32, outH: i32, scale: f32 }
@group(0) @binding(0) var<uniform> d: Dim;
@group(0) @binding(1) var<storage, read> a: array<vec4f>;
@group(0) @binding(2) var<storage, read> b: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> dst: array<InputGroup>;
@group(0) @binding(4) var<uniform> timestep: vec4f;
${first ? "" : `
@group(0) @binding(5) var<storage, read> flow: array<vec4f>;
@group(0) @binding(6) var<storage, read> mask: array<f32>;
@group(0) @binding(7) var<storage, read> features: array<vec4f>;
fn sampleFeatures(offset: i32, corners: vec4i, w: vec2f) -> vec4f {
  let i = corners + vec4i(offset);
  return mix(mix(features[i.x], features[i.y], w.x), mix(features[i.z], features[i.w], w.x), w.y);
}`}
${FRAME_SAMPLERS}
${first ? "" : WARPED}
@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn main(@builtin(global_invocation_id) g: vec3u) {
  let ox = i32(g.x);
  let oy = i32(g.y);
  if (ox >= d.outW || oy >= d.outH) { return; }
  let x = (f32(ox) + 0.5) * d.scale - 0.5;
  let y = (f32(oy) + 0.5) * d.scale - 0.5;
  ${
    first
      ? /* wgsl */ `
  let a0 = sample_a(x, y, 0);
  let a1 = sample_a(x, y, 1);
  let b0 = sample_b(x, y, 0);
  let b1 = sample_b(x, y, 1);
  let m = 0.0;`
      : /* wgsl */ `
  let px = clamp(x, 0.0, f32(d.w - 1));
  let py = clamp(y, 0.0, f32(d.h - 1));
  let x0 = i32(px);
  let y0 = i32(py);
  let x1 = min(x0 + 1, d.w - 1);
  let y1 = min(y0 + 1, d.h - 1);
  let fx = px - f32(x0);
  let fy = py - f32(y0);
  let origin = i32(g.z) * d.w * d.h;
  let localCorners = vec4i(y0 * d.w + x0, y0 * d.w + x1, y1 * d.w + x0, y1 * d.w + x1);
  let corners = vec4i(origin) + localCorners;
  let m = mix(mix(mask[corners.x], mask[corners.y], fx), mix(mask[corners.z], mask[corners.w], fx), fy);
  let f = mix(mix(flow[corners.x], flow[corners.y], fx), mix(flow[corners.z], flow[corners.w], fx), fy);
  let c00 = warped(localCorners.x, origin);
  var a0 = c00.a0;
  var a1 = c00.a1;
  var b0 = c00.b0;
  var b1 = c00.b1;
  // At full scale every sample falls on a pixel and the other corners have zero weight.
  if (d.scale != 1.0) {
    let c10 = warped(localCorners.y, origin);
    let c01 = warped(localCorners.z, origin);
    let c11 = warped(localCorners.w, origin);
    a0 = mix(mix(c00.a0, c10.a0, fx), mix(c01.a0, c11.a0, fx), fy);
    a1 = mix(mix(c00.a1, c10.a1, fx), mix(c01.a1, c11.a1, fx), fy);
    b0 = mix(mix(c00.b0, c10.b0, fx), mix(c01.b0, c11.b0, fx), fy);
    b1 = mix(mix(c00.b1, c10.b1, fx), mix(c01.b1, c11.b1, fx), fy);
  }`
  }
  let plane = d.outW * d.outH;
  let i = i32(g.z) * ${first ? 4 : 7} * plane + oy * d.outW + ox;
  dst[i] = InputGroup(vec4f(a0.xyz, b0.x));
  dst[i + plane] = InputGroup(vec4f(b0.yz, a0.w, a1.x));
  dst[i + plane * 2] = InputGroup(vec4f(a1.yz, b0.w, b1.x));
  dst[i + plane * 3] = InputGroup(vec4f(b1.yz, timestep[g.z], m));
  ${first ? "" : `
  dst[i + plane * 4] = InputGroup(sampleFeatures(origin, corners, vec2f(fx, fy)));
  dst[i + plane * 5] = InputGroup(sampleFeatures(origin + d.w * d.h, corners, vec2f(fx, fy)));
  dst[i + plane * 6] = InputGroup(f / d.scale);`}
}`;

  // Each group of four decoder channels supplies the four spatial phases of one
  // PixelShuffle output channel. Only the first four blocks pass features on.
  const shuffleShader = (carryFeatures, finishFlow) => /* wgsl */ `
struct Dim { inW: i32, inH: i32, outW: i32, outH: i32 }
@group(0) @binding(0) var<uniform> d: Dim;
@group(0) @binding(1) var<storage, read> src: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> dst: array<vec4f>;
${finishFlow ? "@group(0) @binding(3) var<storage, read_write> mask: array<f32>;" : ""}
@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn main(@builtin(global_invocation_id) g: vec3u) {
  let ox = i32(g.x);
  let oy = i32(g.y);
  if (ox >= d.outW || oy >= d.outH) { return; }
  let plane = d.inW * d.inH;
  let at = i32(g.z) * ${carryFeatures ? 13 : 5} * plane + (oy / 2) * d.inW + ox / 2;
  let sub = (oy & 1) * 2 + (ox & 1);
  // Input channel c * 4 + sub sits in plane number c, at component sub.
  let i = (i32(g.z) * ${finishFlow ? 1 : carryFeatures ? 4 : 2} * d.outH + oy) * d.outW + ox;
  let f = vec4f(src[at][sub], src[at + plane][sub], src[at + plane * 2][sub], src[at + plane * 3][sub]);
  let m = src[at + plane * 4][sub];
  ${finishFlow ? `dst[i] += f;
  mask[i] = m;` : `dst[i] = f;
  dst[i + d.outW * d.outH] = vec4f(m, 0.0, 0.0, 0.0);`}
  ${carryFeatures ? `
  dst[i + 2 * d.outW * d.outH] = vec4f(src[at + plane * 5][sub], src[at + plane * 6][sub],
                                        src[at + plane * 7][sub], src[at + plane * 8][sub]);
  dst[i + 3 * d.outW * d.outH] = vec4f(src[at + plane * 9][sub], src[at + plane * 10][sub],
                                        src[at + plane * 11][sub], src[at + plane * 12][sub]);` : ""}
}`;

  // Back to full resolution: flow rescales and accumulates, the mask is replaced.
  const mergeShader = (carryFeatures) => /* wgsl */ `
struct Dim { w: i32, h: i32, inW: i32, inH: i32, scale: f32, keep: f32 }
@group(0) @binding(0) var<uniform> d: Dim;
@group(0) @binding(1) var<storage, read> src: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> flow: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> mask: array<f32>;
${carryFeatures ? `
@group(0) @binding(4) var<storage, read_write> features: array<vec4f>;
fn sampleFeatures(offset: i32, corners: vec4i, w: vec2f) -> vec4f {
  let i = corners + vec4i(offset);
  return mix(mix(src[i.x], src[i.y], w.x), mix(src[i.z], src[i.w], w.x), w.y);
}` : ""}
@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn main(@builtin(global_invocation_id) g: vec3u) {
  let ox = i32(g.x);
  let oy = i32(g.y);
  if (ox >= d.w || oy >= d.h) { return; }
  let x = clamp((f32(ox) + 0.5) / d.scale - 0.5, 0.0, f32(d.inW - 1));
  let y = clamp((f32(oy) + 0.5) / d.scale - 0.5, 0.0, f32(d.inH - 1));
  let x0 = i32(x);
  let y0 = i32(y);
  let x1 = min(x0 + 1, d.inW - 1);
  let y1 = min(y0 + 1, d.inH - 1);
  let fx = x - f32(x0);
  let fy = y - f32(y0);
  let plane = d.inW * d.inH;
  let first = i32(g.z) * ${carryFeatures ? 4 : 2} * plane;
  let i00 = first + y0 * d.inW + x0;
  let i10 = first + y0 * d.inW + x1;
  let i01 = first + y1 * d.inW + x0;
  let i11 = first + y1 * d.inW + x1;
  let f = mix(mix(src[i00], src[i10], fx), mix(src[i01], src[i11], fx), fy);
  let m = mix(mix(src[i00 + plane].x, src[i10 + plane].x, fx), mix(src[i01 + plane].x, src[i11 + plane].x, fx), fy);
  let origin = i32(g.z) * d.w * d.h;
  let i = origin + oy * d.w + ox;
  if (d.keep == 0.0) { flow[i] = f * d.scale; } else { flow[i] += f * d.scale; }
  mask[i] = m;
  ${carryFeatures ? `
  let corners = vec4i(i00, i10, i01, i11);
  features[origin + i] = sampleFeatures(2 * plane, corners, vec2f(fx, fy));
  features[origin + i + d.w * d.h] = sampleFeatures(3 * plane, corners, vec2f(fx, fy));` : ""}
}`;

  // Joins rgb and encoder features into the two-vec4 frame layout the other passes read.
  const PACK_SHADER = /* wgsl */ `
struct Dim { w: i32, h: i32 }
@group(0) @binding(0) var<uniform> d: Dim;
@group(0) @binding(1) var<storage, read> rgb: array<vec4f>;
@group(0) @binding(2) var<storage, read> feat: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> dst: array<vec4f>;
@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn main(@builtin(global_invocation_id) g: vec3u) {
  let x = i32(g.x);
  let y = i32(g.y);
  if (x >= d.w || y >= d.h) { return; }
  let i = y * d.w + x;
  dst[i * 2] = vec4f(rgb[i].xyz, feat[i].x);
  dst[i * 2 + 1] = vec4f(feat[i].yzw, 0.0);
}`;

  // Conv weights are [out, in, h, w] and transposed ones [in, out, h, w]; both become
  // mat4x4 blocks indexed by output group, kernel tap and input group.
  function packWeights(weights, entry, transpose, ArrayType) {
    const [d0, d1, kh, kw] = entry.shape;
    const inC = transpose ? d0 : d1;
    const outC = transpose ? d1 : d0;
    const ic = group4(inC);
    const oc = group4(outC);
    const taps = kh * kw;
    const out = new ArrayType(oc * taps * ic * 16);
    const base = entry.offset;
    for (let o = 0; o < outC; o++) {
      for (let c = 0; c < inC; c++) {
        const head = (transpose ? c * outC + o : o * inC + c) * taps;
        for (let tap = 0; tap < taps; tap++) {
          const m = (((o >> 2) * taps + tap) * ic + (c >> 2)) * 16;
          out[m + (c & 3) * 4 + (o & 3)] = weights[base + head + tap];
        }
      }
    }
    return out;
  }

  function packExtra(weights, index, biasName, betaName, channels) {
    const oc = group4(channels);
    const out = new Float32Array(oc * 4 * (betaName ? 2 : 1));
    const bias = index[biasName].offset;
    for (let c = 0; c < channels; c++) out[c] = weights[bias + c];
    if (betaName) {
      const beta = index[betaName].offset;
      for (let c = 0; c < channels; c++) out[oc * 4 + c] = weights[beta + c];
    }
    return out;
  }

  class RifeNetwork {
    /** With tiles, every layer keeps the tile shape: the reference the other shapes are tested against. */
    constructor(device, weights, index, tiles = false) {
      this.device = device;
      this.tiles = tiles;
      // Each block refines the preceding estimate at twice the resolution.
      this.blockScales = [16, 8, 4, 2, 1];
      const half = device.features.has("shader-f16") && typeof Float16Array !== "undefined";
      const WeightArray = half ? Float16Array : Float32Array;
      this.activationBytes = WeightArray.BYTES_PER_ELEMENT;
      this.pipelines = new Map();
      this.layers = { blocks: [] };
      const buffer = (data) => this.#upload(data);
      const conv = (name, residual, stride, input) => {
        const entry = index[`${name}.weight`];
        const [outChannels, inChannels] = entry.shape;
        const floatInput = input === "rgb";
        // Group the block outputs for input reuse. The RGB head keeps its original summation order.
        const groups = input === "block" && group4(outChannels) % 4 === 0 ? 4 : 1;
        const key = `conv${inChannels}-${outChannels}-${stride}-${residual}-${floatInput}-${groups}`;
        return {
          inChannels,
          outChannels,
          dispatchGroups: group4(outChannels) / groups,
          weight: buffer(packWeights(weights, entry, false, WeightArray)),
          extra: buffer(packExtra(weights, index, `${name}.bias`, residual ? name.replace(/\.conv$/, ".beta") : null, outChannels)),
          quad: residual && stride === 1 && groups === 1,
          pipeline: (shape, batched = false) => this.#pipeline(`${key}-${batched ? "batch" : "single"}-${shape}`, () => (shape === "quad"
            ? quadShader({ inChannels, outChannels, half, batched })
            : convShader({ inChannels, outChannels, stride, residual, half, floatInput, groups, linear: shape === "linear", batched }))),
        };
      };
      const deconv = (name) => {
        const entry = index[`${name}.weight`];
        const [inChannels, outChannels] = entry.shape;
        return {
          outChannels,
          weight: buffer(packWeights(weights, entry, true, WeightArray)),
          extra: buffer(packExtra(weights, index, `${name}.bias`, null, outChannels)),
          pipeline: (shape, outputGroups = 0) => this.#pipeline(`deconv${inChannels}-${outputGroups}-${shape}`, () =>
            transposeShader({ inChannels, half, linear: shape === "linear", outputGroups })),
        };
      };
      this.layers.head = [
        conv("encode.cnn0", false, 2, "rgb"),
        conv("encode.cnn1", false, 1),
        conv("encode.cnn2", false, 1),
        deconv("encode.cnn3"),
      ];
      this.blockScales.forEach((_, b) => {
        const prefix = `block${b}`;
        this.layers.blocks.push({
          conv0: conv(`${prefix}.conv0.0.0`, false, 2, "block"),
          conv1: conv(`${prefix}.conv0.1.0`, false, 2),
          residual: Array.from({ length: 8 }, (_, r) => conv(`${prefix}.convblock.${r}.conv`, true, 1)),
          last: deconv(`${prefix}.lastconv.0`),
        });
      });
      // The encoder's layers are always tiles. The blocks' shapes follow the size given to configure.
      for (const layer of this.layers.head) layer.pipeline("tile");
      this.prepFirst = this.#pipeline("prep-first", () => prepShader(true, half));
      this.prepNext = this.#pipeline("prep-next", () => prepShader(false, half));
      this.packPipeline = this.#pipeline("pack", () => PACK_SHADER);
      this.owned = [];
    }

    /** Allocates every tensor for one input size. Both sides must be multiples of 16 * 4 / scale. */
    configure(width, height, scale = 1, batch = 1) {
      if (!Number.isInteger(batch) || batch < 1 || batch > 4) throw RangeError("Expected one to four times per pair");
      this.release();
      this.batch = batch;
      this.width = width;
      this.height = height;
      const bytes = (w, h, channels, elementBytes = 4) => w * h * group4(channels) * 4 * elementBytes;
      const tensor = (w, h, channels) => this.#tensor(batch * bytes(w, h, channels));
      const uniform = (values) => this.#uniform(values);

      this.flow = tensor(width, height, 4);
      this.mask = this.#tensor(batch * width * height * 4);
      this.features = tensor(width, height, 8);
      const halfW = Math.ceil(width / 2);
      const halfH = Math.ceil(height / 2);
      this.packDim = uniform([width, height]);
      // All five blocks share the time of each slice. Update them in a single write.
      this.timestep = uniform([0, 0, 0, 0]);
      this.setTimes(Array(batch).fill(0.5));

      const layouts = this.layers.blocks.map((layer, b) => {
        const blockScale = this.blockScales[b] / scale;
        const w = Math.floor(width / blockScale);
        const h = Math.floor(height / blockScale);
        const w2 = Math.ceil(w / 2);
        const h2 = Math.ceil(h / 2);
        const w4 = Math.ceil(w2 / 2);
        const h4 = Math.ceil(h2 / 2);
        const carryFeatures = b < this.blockScales.length - 1;
        const rawChannels = carryFeatures ? 52 : 20;
        const residualBytes = bytes(w4, h4, layer.conv1.outChannels, this.activationBytes);
        const aBytes = Math.max(
          residualBytes,
          bytes(w, h, layer.conv0.inChannels, this.activationBytes),
          bytes(w, h, carryFeatures ? 16 : 8),
        );
        const bBytes = Math.max(
          residualBytes,
          bytes(w2, h2, layer.conv0.outChannels, this.activationBytes),
          bytes(w2, h2, rawChannels),
        );
        return {w, h, w2, h2, w4, h4, blockScale, carryFeatures, rawChannels, aBytes, bBytes};
      });

      // Encoding and inference run in sequence. Only packed frames, flow, mask and
      // refinement features have to survive a change of stage.
      const encodeHalfBytes = bytes(halfW, halfH, 16, this.activationBytes);
      const scratchA = this.#tensor(Math.max(encodeHalfBytes, ...layouts.map(layout => batch * layout.aBytes)));
      const scratchB = this.#tensor(Math.max(encodeHalfBytes, bytes(width, height, 4), ...layouts.map(layout => batch * layout.bBytes)));
      this.encodeGroups = {
        scratchA, scratchB,
        dim0: uniform([width, height, halfW, halfH]),
        dimHalf: uniform([halfW, halfH, halfW, halfH]),
        dim1: uniform([halfW, halfH, width, height]),
      };
      this.blocks = layouts.map((layout, b) => {
        const {w, h, w2, h2, w4, h4, blockScale, carryFeatures, rawChannels} = layout;
        const layer = this.layers.blocks[b];
        const steps = [];
        const conv = (l, src, dst, dim, outW, outH, groups = l.dispatchGroups) => {
          const shape = this.#shape(l, outW, outH);
          const pipeline = l.pipeline(shape, batch > 1 ? groups : 0);
          steps.push(this.#step(pipeline, this.#convGroup(l, pipeline, src, dim, dst), outW, outH, groups, shape));
        };
        conv(layer.conv0, scratchA, scratchB, uniform([w, h, w2, h2]), w2, h2);
        conv(layer.conv1, scratchB, scratchA, uniform([w2, h2, w4, h4]), w4, h4);
        const resDim = uniform([w4, h4, w4, h4]);
        layer.residual.forEach((r, i) => {
          const src = i % 2 ? scratchB : scratchA;
          const dst = i % 2 ? scratchA : scratchB;
          conv(r, src, dst, resDim, w4, h4);
        });
        // The final block contributes only flow and mask.
        conv(layer.last, scratchA, scratchB, uniform([w4, h4, w2, h2]), w2, h2, group4(rawChannels));
        // At full scale the final shuffle can accumulate flow and replace the mask directly.
        const finishFlow = !carryFeatures && blockScale === 1;
        const shuffle = this.#pipeline(`shuffle-${carryFeatures}-${finishFlow}`, () => shuffleShader(carryFeatures, finishFlow));
        const shuffleDim = uniform([w2, h2, w, h]);
        const shuffleBuffers = finishFlow ? [shuffleDim, scratchB, this.flow, this.mask] : [shuffleDim, scratchB, scratchA];
        steps.push(this.#step(shuffle, this.#group(shuffle, shuffleBuffers), w, h));
        if (!finishFlow) {
          const merge = this.#pipeline("merge-" + carryFeatures, () => mergeShader(carryFeatures));
          const mergeDim = this.#mixedUniform([width, height, w, h], [blockScale, b === 0 ? 0 : 1]);
          const mergeInputs = [mergeDim, scratchA, this.flow, this.mask];
          if (carryFeatures) mergeInputs.push(this.features);
          steps.push(this.#step(merge, this.#group(merge, mergeInputs), width, height));
        }
        const prepDim = this.#mixedUniform([width, height, w, h], [blockScale]);
        return { steps, input: scratchA, prepDim, w, h, first: b === 0 };
      });
    }

    /** Set the time the flow is anchored at. Takes effect from the next infer call. */
    setTime(t) {
      this.device.queue.writeBuffer(this.timestep, 0, new Float32Array([t]));
    }

    setTimes(times) {
      if (!times.length || times.length > this.batch) throw RangeError("Invalid batch size");
      this.device.queue.writeBuffer(this.timestep, 0, new Float32Array(times));
    }

    createFrameTensor() {
      return this.#tensor(this.width * this.height * FRAME_VEC4 * 16);
    }

    // Ring slots can go away while their network stays warm at the same resolution.
    releaseFrameTensor(frame) {
      const index = this.owned.indexOf(frame);
      if (index < 0) return;
      this.owned.splice(index, 1);
      frame.destroy();
    }

    /** Steps turning rgb, a vec4f tensor of the input size, into a frame tensor with features. */
    planEncode(rgb, frame) {
      const head = this.layers.head;
      const w = this.width;
      const h = this.height;
      const halfW = Math.ceil(w / 2);
      const halfH = Math.ceil(h / 2);
      const {scratchA, scratchB, dim0, dimHalf, dim1} = this.encodeGroups;
      const groups = (this.encodeBindGroups ??= new Map());
      let bound = groups.get(rgb);
      if (!bound) {
        const step = (layer, src, dim, dst, outW, outH) => {
          const pipeline = layer.pipeline("tile");
          return this.#step(pipeline, this.#convGroup(layer, pipeline, src, dim, dst), outW, outH,
            layer.dispatchGroups ?? group4(layer.outChannels));
        };
        bound = [
          step(head[0], rgb, dim0, scratchA, halfW, halfH),
          step(head[1], scratchA, dimHalf, scratchB, halfW, halfH),
          step(head[2], scratchB, dimHalf, scratchA, halfW, halfH),
          step(head[3], scratchA, dim1, scratchB, w, h),
        ];
        groups.set(rgb, bound);
      }
      const pack = this.#group(this.packPipeline, [this.packDim, rgb, scratchB, frame]);
      return [...bound, this.#step(this.packPipeline, pack, w, h)];
    }

    /** Steps filling this.flow (0.5→0 xy, 0.5→1 zw, in pixels of the input) and this.mask (before sigmoid). */
    planInfer(frameA, frameB) {
      const plan = [];
      for (const block of this.blocks) {
        const pipeline = block.first ? this.prepFirst : this.prepNext;
        const inputs = [block.prepDim, frameA, frameB, block.input, this.timestep];
        if (!block.first) inputs.push(this.flow, this.mask, this.features);
        plan.push(this.#step(pipeline, this.#group(pipeline, inputs), block.w, block.h), ...block.steps);
      }
      return plan;
    }

    /** Runs steps inside a compute pass. Order matters and the caller decides where to cut. */
    run(pass, steps, count = 1) {
      // Each time has its own activation planes. Dispatch consecutive channel
      // groups along z for each time, sharing the weights and the two inputs.
      for (const { pipeline, group, x, y, z } of steps) {
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(x, y, z * count);
      }
    }

    release() {
      for (const buffer of this.owned) buffer.destroy();
      this.owned = [];
      this.encodeBindGroups = null;
    }

    dispose() {
      this.release();
      for (const buffer of this.weightBuffers ?? []) buffer.destroy();
    }

    #step(pipeline, group, w, h, z = 1, shape = "tile") {
      if (shape === "linear") return { pipeline, group, x: Math.ceil((w * h) / WORKGROUP ** 2), y: 1, z };
      // A quad covers two by two pixels.
      if (shape === "quad") [w, h] = [Math.ceil(w / 2), Math.ceil(h / 2)];
      return { pipeline, group, x: Math.ceil(w / WORKGROUP), y: Math.ceil(h / WORKGROUP), z };
    }

    /** The shape of a block convolution's invocations for an output of w by h. */
    #shape(layer, w, h) {
      if (this.tiles) return "tile";
      if (layer.quad && w * h >= QUAD_PIXELS) return "quad";
      return w % WORKGROUP || h % WORKGROUP ? "linear" : "tile";
    }

    #convGroup(layer, pipeline, src, dim, dst) {
      return this.#group(pipeline, [dim, src, layer.weight, layer.extra, dst]);
    }

    #group(pipeline, buffers) {
      return this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
    }

    #pipeline(key, source) {
      if (!this.pipelines.has(key)) {
        const module = this.device.createShaderModule({ code: source() });
        this.pipelines.set(key, this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } }));
      }
      return this.pipelines.get(key);
    }

    #upload(data) {
      const buffer = this.device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(buffer, 0, data);
      (this.weightBuffers ??= []).push(buffer);
      return buffer;
    }

    #tensor(size) {
      const buffer = this.device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
      this.owned.push(buffer);
      return buffer;
    }

    #uniform(values) {
      const buffer = this.device.createBuffer({ size: Math.ceil((values.length * 4) / 16) * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(buffer, 0, new Int32Array(values));
      this.owned.push(buffer);
      return buffer;
    }

    #mixedUniform(ints, floats) {
      const buffer = this.device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(buffer, 0, new Int32Array(ints));
      this.device.queue.writeBuffer(buffer, ints.length * 4, new Float32Array(floats));
      this.owned.push(buffer);
      return buffer;
    }
  }

  // Bilinear samplers of frame tensors a and b, for shaders with a uniform `d` holding `w` and `h`.
  globalThis.FrameBoostRife = { RifeNetwork, frameSamplers: FRAME_SAMPLERS };
})();
