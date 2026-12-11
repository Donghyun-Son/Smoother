'use strict';

// Rebuild only when updating the checked-in Small engine. No npm dependencies at runtime.
// Install esbuild@0.28.2 in a scratch directory, set NODE_PATH to that directory's
// node_modules, then run: node tools/build-vfg-small.cjs [path to upstream checkout]
// Without a checkout only the MIT sources below are fetched. Never fetch model assets.
const {createHash} = require('node:crypto');
const {readFile, writeFile} = require('node:fs/promises');
const {join, posix} = require('node:path');
const esbuild = require('esbuild');

const revision = '563dcb6593d49c1f13968091d3d5e85baece30ec';
const checksum = '2c99aef20d82a47bf77ef331a5c800a905f3f46f15ee1f9e64629ecc7df94abc';
const files = [
  'LICENSE',
  'extension/src/pipeline/shader_source.ts', 'extension/src/pipeline/vfg_pipeline.ts',
  'extension/src/pipeline/vfg_shader.ts', 'extension/src/weights/loader.ts',
  'extension/src/weights/vfg_loader.ts',
  ...['attn', 'conv', 'conv_fused', 'd2s', 'downscale', 'ffn', 'uncertainty', 'warp']
    .map(name => 'extension/src/shaders/vfg_' + name + '.wgsl'),
].sort();

async function source(path) {
  if (process.argv[2]) return readFile(join(process.argv[2], path), 'utf8');
  const url = 'https://raw.githubusercontent.com/wyanzhao/webgpu-vsr/' + revision + '/' + path;
  const res = await fetch(url);
  if (!res.ok) throw Error(path + ' HTTP ' + res.status);
  return res.text();
}

// A nearly uniform flash or cut can have low optical-flow uncertainty. Preserve
// the first original if over 85% of a coarse grid changed by more than 40%.
const cutShader = `enable f16;
@group(0) @binding(0) var a: texture_2d<f32>;
@group(0) @binding(1) var b: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> shot: array<u32>;
var<workgroup> changed: atomic<u32>;
@compute @workgroup_size(64)
fn checkFlash(@builtin(local_invocation_index) lane: u32) {
  let size = vec2f(textureDimensions(a));
  var n = 0u;
  for (var i = lane; i < 576u; i += 64u) {
    let coord = vec2i((vec2f(f32(i % 32u), f32(i / 32u)) + 0.5) * size / vec2f(32, 18));
    let delta = abs(textureLoad(a, coord, 0).rgb - textureLoad(b, coord, 0).rgb);
    if (dot(delta, vec3f(1.0 / 3.0)) > 0.4) { n++; }
  }
  atomicAdd(&changed, n);
  workgroupBarrier();
  if (lane == 0u && atomicLoad(&changed) >= 490u) { shot[0] = 1u; }
}`;

const entry = `
import {VfgPipeline} from './pipeline/vfg_pipeline';
import {createVfgWeightBundle, clearVfgWeightBufferCache} from './weights/vfg_loader';

const users = new WeakMap();
async function create(device, width, height, {bytes, manifest}) {
  if (!device.features.has('shader-f16') || typeof Float16Array === 'undefined') {
    throw Error('VFG Small requires shader-f16 and Float16Array');
  }
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= device.limits.maxTextureDimension2D)) {
    throw RangeError('Invalid VFG input dimensions');
  }
  // The caller authenticates the manifest. Check the entire payload once, including padding.
  const bundle = await createVfgWeightBundle(manifest, bytes, false);
  const pipeline = new VfgPipeline();
  users.set(device, (users.get(device) || 0) + 1);
  let closed = false;
  function destroy() {
    if (closed) return;
    closed = true;
    pipeline.destroy();
    const remaining = users.get(device) - 1;
    if (remaining) users.set(device, remaining);
    else {
      users.delete(device);
      clearVfgWeightBufferCache(device);
    }
  }
  try {
    await pipeline.initialize(device, width, height, bundle);
    const check = await device.createComputePipelineAsync({label: 'vfg-check-flash', layout: 'auto',
      compute: {module: device.createShaderModule({code: ${JSON.stringify(cutShader)}}), entryPoint: 'checkFlash'}});
    const pairs = new WeakMap();
    function checkFlash(pass, a, b) {
      let pair = pairs.get(a);
      if (!pair || pair.b !== b) {
        const bind = device.createBindGroup({layout: check.getBindGroupLayout(0), entries: [
          {binding: 0, resource: a}, {binding: 1, resource: b},
          {binding: 2, resource: {buffer: pipeline.shotCutBuffer()}}
        ]});
        pairs.set(a, pair = {b, bind});
      }
      pass.setPipeline(check);
      pass.setBindGroup(0, pair.bind);
      pass.dispatchWorkgroups(1, 1, 1);
    }
    return {
      encode(encoder, previous, current, output, fraction) {
        if (closed) throw Error('VFG Small is closed');
        if (!Number.isFinite(fraction) || fraction <= 0 || fraction >= 1) {
          throw RangeError('Invalid VFG timestep');
        }
        pipeline.encode(encoder, previous, current, output, {t: fraction, checkFlash});
      },
      destroy,
    };
  } catch (error) {
    destroy();
    throw error;
  }
}
globalThis.SmootherVfgSmall = Object.freeze({create});
`;

async function build() {
  if (esbuild.version !== '0.28.2') throw Error('Use esbuild 0.28.2 for deterministic output');
  const inputs = new Map(await Promise.all(files.map(async path => [path, (await source(path)).replaceAll('\r\n', '\n')])));
  const hash = createHash('sha256');
  for (const [path, data] of inputs) hash.update(path).update(data);
  if (hash.digest('hex') !== checksum) throw Error('Unexpected WebGPU VSR source files');

  // Keep just the shared helpers we need. The other exports pull in VSR and HDR.
  const src = 'extension/src/';
  const loader = inputs.get(src + 'weights/loader.ts');
  const shader = inputs.get(src + 'pipeline/shader_source.ts');
  inputs.set(src + 'weights/loader.ts', loader.slice(loader.indexOf('export class WeightValidationError'), loader.indexOf('function product(')));
  inputs.set(src + 'pipeline/shader_source.ts', shader.slice(shader.indexOf('export function preprocess('), shader.indexOf('function constBlock(')));
  // Older browsers can still run RIFE. Avoid instantiating Float16Array at script load.
  const path = src + 'pipeline/vfg_pipeline.ts';
  inputs.set(path, inputs.get(path)
    .replace('new Float16Array(1)', 'typeof Float16Array === "undefined" ? null : new Float16Array(1)')
    .replace(/(pass\.setBindGroup\(0, this\.uncertaintyP95Bg\);\s*pass\.dispatchWorkgroups\(1, 1, 1\);)/,
      '$1\n      opts.checkFlash(pass, prevView, currView);'));
  // Keep scene cuts at the original media timestamp even for t > 0.5.
  const warp = src + 'shaders/vfg_warp.wgsl';
  inputs.set(warp, inputs.get(warp).replace('nearest real input', 'previous input')
    .replace(/let rgb = select\([^;]+u\.timestep <= 0\.5,\s*\);/, 'let rgb = textureLoad(prev_tex, coord, 0).rgb;'));
  if (!inputs.get(path).includes('opts.checkFlash') || inputs.get(warp).includes('u.timestep <= 0.5')) {
    throw Error('Could not install the Smoother shot-cut policy');
  }

  const output = await esbuild.build({
    stdin: {contents: entry, sourcefile: 'smoother-vfg-small.js', loader: 'js'},
    plugins: [{name: 'pinned-sources', setup(ctx) {
      ctx.onResolve({filter: /.*/}, ({path, importer, namespace}) => ({
        path: posix.join(namespace === 'webgpu-vsr' ? posix.dirname(importer) : src, path + (path.endsWith('.wgsl') ? '' : '.ts')),
        namespace: 'webgpu-vsr',
      }));
      ctx.onLoad({filter: /.*/, namespace: 'webgpu-vsr'}, ({path}) => {
        const data = inputs.get(path);
        if (!data) throw Error('Missing source ' + path);
        if (!path.endsWith('.wgsl')) return {contents: data, loader: 'ts'};
        // Keep WGSL readable as multi-line template strings in the installed extension.
        const literal = data.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${');
        return {contents: 'export default `' + literal + '`;', loader: 'js'};
      });
    }}],
    banner: {js: '// Generated by tools/build-vfg-small.cjs from wyanzhao/webgpu-vsr @ ' + revision +
      '\n// MIT (c) 2026 Yanzhao Wang. See engine/LICENSE-WebGPU-VSR.txt. No model weights included.'},
    bundle: true, format: 'iife', target: 'chrome125', charset: 'utf8', write: false,
  });
  const dir = join(__dirname, '..', 'engine');
  await writeFile(join(dir, 'vfg-small.js'), output.outputFiles[0].text);
  await writeFile(join(dir, 'LICENSE-WebGPU-VSR.txt'), inputs.get('LICENSE'));
}

build().catch(error => { console.error(error); process.exitCode = 1; });
