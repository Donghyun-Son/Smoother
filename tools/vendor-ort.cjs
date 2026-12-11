// Run with an extracted, unmodified onnxruntime-web@1.31.1 npm package directory.
// No npm install, network access or fetching of executable code at extension runtime.
'use strict';
const fs = require('node:fs');
const {createHash} = require('node:crypto');
const {join} = require('node:path');

const src = process.argv[2];
if (!src) throw Error('Expected the extracted npm package directory.');
const dest = join(__dirname, '..', 'engine', 'ort');
function verified(file, hash) {
  const bytes = fs.readFileSync(join(src, 'dist', file));
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('Unexpected ONNX Runtime file: ' + file);
  return bytes;
}

const moduleName = 'ort.webgpu.bundle.min.mjs';
const wasmName = 'ort-wasm-simd-threaded.asyncify.wasm';
const glue = verified(moduleName, 'c90275ffcd0e74e8929f527840ce9339399bfd45f11a74887e4b81a893907b70').toString('utf8');
const wasm = verified(wasmName, 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec');

// The upstream embind invoker generates JS from a signature with new Function.
// MV3 forbids that. Use a static closure with the same argument and return ABI.
// Symbol names and the 8-byte wire stride are specific to the pinned build.
function iu(count, signature, kind) {
  const [ret, ...args] = ou(count, signature >>> 0);
  return nu((handle, method, destructors, address) => {
    const values = args.map((type, i) => type.jd(address + i * 8));
    let result;
    switch (kind) {
      case 0: result = we(handle)(...values); break;
      case 1: result = we(handle)[Vt(method)](...values); break;
      case 2: result = Reflect.construct(we(handle), values); break;
      case 3: result = values.at(-1); break;
      default: throw Error('Unknown embind invoker');
    }
    if (!ret.Ee) return au(ret.kd.bind(ret), destructors, result);
  });
}
const begin = glue.indexOf('function iu('), end = glue.indexOf('function uu(', begin);
if (begin < 0 || end < 0) throw Error('Missing embind invoker');
const patched = (glue.slice(0, begin) + '\n// Smoother MV3 adaptation, see tools/vendor-ort.cjs\n'
  + iu.toString() + '\n' + glue.slice(end)).replace(/\/\/# sourceMappingURL=[^\n]*\s*$/, '').trimEnd() + '\n';
if (/\bnew Function\(|\beval\(/.test(patched)) throw Error('String compilation remains in ONNX glue.');
fs.mkdirSync(dest, {recursive: true});
fs.writeFileSync(join(dest, moduleName), patched);
fs.writeFileSync(join(dest, wasmName), wasm);
