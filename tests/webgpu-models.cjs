'use strict';

// node tests/webgpu-models.cjs <Chrome for Testing executable> [unpacked extension directory]
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const {resolve} = require('node:path');
const {realpathSync} = require('node:fs');
const assert = require('node:assert/strict');

async function checkModel(forceFp32) {
  const width = 640, height = 360;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', {alpha: false, colorSpace: 'srgb'});
  function source(x, timestamp) {
    ctx.fillStyle = '#131b28';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#23364b';
    for (let y = 0; y < height; y += 12) ctx.fillRect(0, y, width, 2);
    ctx.fillStyle = '#c34a32';
    ctx.fillRect(x, 105, 80, 72);
    ctx.fillStyle = '#fc754a';
    for (let i = 0; i < 8; i++) ctx.fillRect(x + 8 * i, 125, 4, 32);
    return new VideoFrame(canvas, {timestamp, alpha: 'discard'});
  }
  async function pixels(frame) {
    const rgb = new Uint8Array(width * height * 4);
    await frame.copyTo(rgb, {format: 'RGBA', colorSpace: 'srgb'});
    return rgb;
  }
  const a = source(144, 0), b = source(156, 40000), c = source(168, 80000);
  ctx.fillStyle = '#fafff2';
  ctx.fillRect(0, 0, width, height);
  const cut = new VideoFrame(canvas, {timestamp: 80000, alpha: 'discard'});
  const float16 = globalThis.Float16Array;
  let engine;
  try {
    if (forceFp32) globalThis.Float16Array = undefined;
    engine = await YTRifeEngine.create(width, height);
    const centers = [];
    for (const fraction of [.25, .5, .75]) {
      const frame = await engine.interpolate(a, b, 40000 * fraction, fraction);
      try {
        const bytes = await pixels(frame);
        let count = 0, sum = 0;
        for (let i = 0; i < bytes.length; i += 4) {
          if (bytes[i] - bytes[i + 2] < 65) continue;
          count++;
          sum += (i / 4) % width;
        }
        centers.push(sum / count);
      } finally { frame.close(); }
    }
    // The next pair reuses b's encoded features after all the block scratch buffers have been overwritten.
    async function nextMidpoint() {
      const frame = await engine.interpolate(b, c, 60000, .5);
      try { return await pixels(frame); }
      finally { frame.close(); }
    }
    const reused = await nextMidpoint();
    engine.resetInputs();
    const fresh = await nextMidpoint();
    const reusedMatchesFresh = reused.every((value, i) => value === fresh[i]);
    // Frames come back before their GPU work ends. Asking for the next ones at once, three in a
    // row with two allowed on the GPU, must give every frame the pixels of one asked for alone.
    const alone = [];
    for (const fraction of [.25, .5, .75]) {
      const frame = await engine.interpolate(b, c, 40000 + 40000 * fraction, fraction);
      try { alone.push(await pixels(frame)); } finally { frame.close(); }
    }
    const queued = [];
    for (const fraction of [.25, .5, .75]) queued.push(await engine.interpolate(b, c, 40000 + 40000 * fraction, fraction));
    let queuedMatchAlone = true;
    for (let i = 0; i < queued.length; i++) {
      try { queuedMatchAlone &&= (await pixels(queued[i])).every((value, at) => value === alone[i][at]); }
      finally { queued[i].close(); }
    }
    const timing = engine.timing();
    engine.resetInputs();
    const held = await engine.interpolate(b, cut, 60000, .5);
    try {
      const before = await pixels(b), after = await pixels(held);
      return {modelId: engine.modelId, name: engine.modelName, precision: engine.precision,
        centers, reusedMatchesFresh, queuedMatchAlone, timedCalls: timing.count,
        heldPrevious: before.every((value, i) => value === after[i])};
    } finally { held.close(); }
  } finally {
    globalThis.Float16Array = float16;
    engine?.close(); a.close(); b.close(); c.close(); cut.close();
  }
}

// Read the final warp, including the flow/mask slice bindings, on playback's GPU path.
async function checkRenderedFrames() {
  const width = 640, height = 360, size = [width, height], format = 'rgba8unorm';
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', {alpha: false});
  const source = x => {
    ctx.fillStyle = '#131b28'; ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#23364b';
    for (let y = 0; y < height; y += 12) ctx.fillRect(0, y, width, 2);
    ctx.fillStyle = '#c34a32'; ctx.fillRect(x, 105, 80, 72);
    ctx.fillStyle = '#fc754a';
    for (let i = 0; i < 8; i++) ctx.fillRect(x + 8 * i, 125, 4, 32);
    return ctx.getImageData(0, 0, width, height).data;
  };
  const a = source(144), b = source(156), c = source(168), white = new Uint8Array(a.length).fill(255);
  const times = [1, 2, 3, 4].map(i => Math.round(41667 * i / 5) / 41667);
  const center = bytes => {
    let sum = 0, count = 0;
    for (let i = 0; i < bytes.length; i += 4) {
      if (bytes[i] - bytes[i + 2] < 65) continue;
      sum += i / 4 % width; count++;
    }
    return sum / count;
  };
  const run = async (batch, options) => {
    const engine = await YTRifeEngine.create(width, height, undefined, batch, options);
    const {gpu} = engine, {device} = gpu;
    try {
      if (gpu.batchSize !== batch) throw Error('Unexpected fallback to serial inference');
      device.pushErrorScope('validation');
      device.pushErrorScope('out-of-memory');
      const ring = gpu.createRing(2);
      const texture = device.createTexture({size, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
      const view = texture.createView(), bytesPerRow = width * 4;
      const buffer = device.createBuffer({size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
      const put = (slot, data) => {
        device.queue.writeTexture({texture: ring[slot].texture}, data, {bytesPerRow}, size);
        const encoder = device.createCommandEncoder();
        gpu.ingest(encoder, slot);
        device.queue.submit([encoder.finish()]);
      };
      const render = async slot => {
        gpu.interpolate(0, 1, times[slot], view, format, batch > 1 ? times : undefined);
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow}, size);
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const rgba = new Uint8Array(buffer.getMappedRange().slice(0));
        buffer.unmap();
        return rgba;
      };
      put(0, a); put(1, b);
      const frames = [];
      for (const slot of times.keys()) {
        frames.push(await render(slot));
        if (options?.autoOptimize && slot === 0) gpu.setOptimizationLevel(1);
      }
      const centers = frames.map(center);
      if (!options) {
        // Keep the same times object and ring indices. After replacing a picture,
        // request the second intermediate first and change levels mid-pair.
        put(1, c);
        frames.push(await render(1));
        if (!gpu.setLevel(1)) throw Error('Expected a smaller flow grid');
        frames.push(await render(2));
        gpu.setLevel(0);
        frames.push(await render(3));
      }
      put(1, white);
      const cut = await render(3);
      if (!cut.every((value, i) => i % 4 !== 3 || value === 255)) throw Error('Invalid alpha at a cut');
      const held = cut.every((value, i) => value === a[i]);
      if (options?.autoOptimize) {
        if (!held || !gpu.activeShareMotion) throw Error('Shared motion lost a scene cut');
        gpu.setOptimizationLevel(2, false);
        put(1, white);
        const preciseCut = await render(1);
        if (gpu.activeShareMotion || !preciseCut.every((v, i) => v === a[i])) throw Error('Precise cut was lost');
        // The old cut flag still contains one. Disabling cuts must ignore it.
        gpu.setOptimizationLevel(3);
        put(1, b);
        if (!(center(await render(2)) > center(a) + 2)) throw Error('Stale cut suppressed motion');
        gpu.setOptimizationLevel(0);
        put(1, b);
        for (const slot of times.keys()) {
          const restored = await render(slot);
          if (!restored.every((v, i) => v === frames[slot][i])) throw Error('Full precision did not return');
        }
      }
      buffer.destroy(); texture.destroy();
      const oom = await device.popErrorScope(), invalid = await device.popErrorScope();
      if (oom || invalid) throw Error((oom || invalid).message);
      return {frames, centers, held};
    } finally { engine.close(); }
  };
  const serial = await run(1), parallel = await run(4);
  const auto = await run(4, {autoOptimize: true});
  if (!auto.frames.every((frame, i) => frame.every((value, j) => value === parallel.frames[i][j]))) {
    throw Error('Automatic mode changed the current batch before the next pair');
  }
  const matches = serial.frames.map((frame, i) => frame.every((value, j) => value === parallel.frames[i][j]));
  const variants = [];
  for (const [perFrameMotion, overlayProtection, sceneDetection] of [
    [false, false, false], [false, true, true], [true, false, true], [true, true, false]
  ]) {
    const {centers, held} = await run(1, {perFrameMotion, overlayProtection, sceneDetection});
    variants.push({perFrameMotion, overlayProtection, sceneDetection, centers, held});
  }
  return {matches, held: serial.held && parallel.held, variants};
}

// Repeated seeks can reuse one network. Observe its owned buffers while making and
// releasing the ring, with a real render still on the queue when the session ends.
async function checkRingReuse() {
  const {RifeNetwork} = FrameBoostRife;
  let network;
  FrameBoostRife.RifeNetwork = class extends RifeNetwork {
    constructor(...args) { super(...args); network = this; }
  };
  const results = [];
  try {
    for (const [width, height, count] of [[1920, 1080, 12], [3840, 2160, 8]]) {
      const engine = await YTRifeEngine.create(width, height), {gpu} = engine, {device} = gpu;
      try {
        const initial = network.owned.length;
        const extra = [];
        device.pushErrorScope('validation');
        device.pushErrorScope('out-of-memory');
        const target = device.createTexture({size: [width, height], format: 'rgba8unorm',
          usage: GPUTextureUsage.RENDER_ATTACHMENT});
        for (let i = 0; i < 3; i++) {
          gpu.createRing(count);
          const encoder = device.createCommandEncoder();
          gpu.ingest(encoder, 0);
          gpu.ingest(encoder, 1);
          device.queue.submit([encoder.finish()]);
          gpu.interpolate(0, 1, .5, target.createView(), 'rgba8unorm');
          gpu.release();
          await device.queue.onSubmittedWorkDone();
          extra.push(network.owned.length - initial);
        }
        target.destroy();
        const oom = await device.popErrorScope(), invalid = await device.popErrorScope();
        if (oom || invalid) throw Error((oom || invalid).message);
        results.push({width, height, extra});
      } finally { engine.close(); }
    }
  } finally { FrameBoostRife.RifeNetwork = RifeNetwork; }
  return results;
}

// Compare optimized layers to tiles and every batch slice to its serial result, bit for bit.
async function checkShapes(half) {
  const {RifeNetwork} = globalThis.FrameBoostRife;
  const adapter = await navigator.gpu.requestAdapter({powerPreference: 'high-performance'});
  if (half && !adapter.features.has('shader-f16')) return null;
  const device = await adapter.requestDevice({requiredFeatures: half ? ['shader-f16'] : []});
  const errors = [];
  device.addEventListener('uncapturederror', event => errors.push(event.error.message));
  const asset = (file, parse) => fetch(chrome.runtime.getURL('engine/models/' + file)).then(response => response[parse]());
  const weights = new Float32Array(await asset('rife425.bin', 'arrayBuffer')), index = await asset('rife425.json', 'json');
  const rows = [];
  try {
    device.pushErrorScope('validation');
    device.pushErrorScope('out-of-memory');
    // 640 by 384 is the size of a 16:9 video. The others put odd counts of tiles and quads on a side.
    for (const [width, height] of [[640, 384], [576, 448], [256, 192], [320, 192]]) {
      let seed = width;
      const noise = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
      // A box that moves over a gradient, with noise on the right half of the picture.
      const rgb = shift => {
        const data = new Float32Array(width * height * 4);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const box = (x - shift * 3) % 97 < 40 && (y + shift) % 61 < 25;
          const grain = x > width / 2 ? noise() * .3 : 0;
          data.set(box ? [.95, .1, .2] : [x / width + grain, y / height, .3 + grain], (y * width + x) * 4);
        }
        const buffer = device.createBuffer({size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
        device.queue.writeBuffer(buffer, 0, data);
        return buffer;
      };
      const a = rgb(0), b = rgb(6);
      const read = async buffer => {
        const copy = device.createBuffer({size: buffer.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(buffer, 0, copy, 0, buffer.size);
        device.queue.submit([encoder.finish()]);
        await copy.mapAsync(GPUMapMode.READ);
        const data = new Uint32Array(copy.getMappedRange().slice(0));
        copy.destroy();
        return data;
      };
      const prepare = (network, batch = 1) => {
        network.configure(width, height, 1, batch);
        const frameA = network.createFrameTensor(), frameB = network.createFrameTensor();
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        network.run(pass, network.planEncode(a, frameA));
        network.run(pass, network.planEncode(b, frameB));
        pass.end();
        device.queue.submit([encoder.finish()]);
        const plan = network.planInfer(frameA, frameB);
        return async time => {
          if (batch === 1) network.setTime(time);
          else network.setTimes(time);
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginComputePass();
          network.run(pass, plan, batch);
          pass.end();
          device.queue.submit([encoder.finish()]);
          return Promise.all([network.flow, network.mask, network.features].map(read));
        };
      };
      const compare = (got, want, time, batch = 1, slot = 0) => {
        let values = 0, differing = 0;
        want.forEach((tensor, i) => {
          if (got[i].length !== batch * tensor.length) throw Error('Unexpected batch tensor size');
          const offset = slot * tensor.length;
          for (let at = 0; at < tensor.length; at++) if (got[i][offset + at] !== tensor[at]) differing++;
          values += tensor.length;
        });
        rows.push({size: width + '×' + height, time, batch, slot, values, differing});
      };
      const shaped = new RifeNetwork(device, weights, index), tiled = new RifeNetwork(device, weights, index, true);
      const serial = prepare(shaped), reference = prepare(tiled);
      for (const time of [.5, .3]) compare(await serial(time), await reference(time), time);
      const shapes = network => ['tile', 'linear', 'quad'].filter(shape => [...network.pipelines.keys()].some(key => key.endsWith('-' + shape)));
      rows.push({size: width + '×' + height, shaped: shapes(shaped), tiled: shapes(tiled)});
      tiled.dispose();
      if (width === 640 || width === 320) {
        const parallel = new RifeNetwork(device, weights, index);
        for (const times of [[.2, .4, .6, .8], [.25, .5, .75], [.3333, .6667]]) {
          const got = await prepare(parallel, times.length)(times);
          for (const [slot, time] of times.entries()) compare(got, await serial(time), time, times.length, slot);
        }
        parallel.dispose();
      }
      shaped.dispose(); a.destroy(); b.destroy();
    }
    const oom = await device.popErrorScope(), invalid = await device.popErrorScope();
    if (oom || invalid) throw Error((oom || invalid).message);
  } finally { device.destroy(); }
  return {rows, errors};
}

async function main() {
  const executablePath = process.argv[2];
  const extension = realpathSync(process.argv[3] || resolve(__dirname, '..'));
  if (!executablePath) throw Error('Expected the Chrome for Testing executable path.');
  const context = await chromium.launchPersistentContext('', {executablePath, headless: true,
    ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-gpu',
      '--disable-extensions-except=' + extension, '--load-extension=' + extension]});
  try {
    const page = context.pages()[0];
    await page.goto('chrome://extensions-internals');
    const entries = JSON.parse(await page.locator('pre').innerText());
    const id = entries.find(e => e.path && resolve(e.path).toLowerCase() === extension.toLowerCase())?.id;
    assert(id, 'Project extension must be loaded in Chrome.');
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('chrome-extension://' + id + '/popup.html');
    assert.equal(await page.locator('#model').textContent(), 'Practical-RIFE v4.25');
    await page.addScriptTag({url: 'engine/rife.js'});
    await page.addScriptTag({url: 'engine/adapter.js'});
    for (const forceFp32 of [false, true]) {
      const result = await page.evaluate(checkModel, forceFp32);
      assert.equal(result.modelId, '4.25');
      assert.equal(result.name, 'Practical-RIFE v4.25');
      if (forceFp32) assert.equal(result.precision, 'FP32');
      assert(result.reusedMatchesFresh, 'Reusing an encoded frame should give the same pixels as encoding the pair again.');
      assert(result.heldPrevious, 'A hard cut should preserve the complete preceding frame.');
      assert(result.queuedMatchAlone, 'Frames asked for while earlier ones run must match frames asked for alone.');
      assert(result.timedCalls >= 9, 'The engine should time every interpolation whose GPU work finished.');
      result.centers.forEach((x, i) => assert(Math.abs(x - (186.5 + i * 3)) <= 1,
        'Interpolated object should advance at the requested time.'));
      console.log(result.name, result.precision, result.centers);
    }
    const rendered = await page.evaluate(checkRenderedFrames);
    assert.deepEqual(rendered.matches, Array(7).fill(true), 'Every rendered batch slice must match serial RGBA');
    assert(rendered.held, 'Both inference paths must hold the previous frame at a cut');
    for (const variant of rendered.variants) {
      const {centers, held, sceneDetection} = variant;
      assert(centers.every((x, i) => Number.isFinite(x) && (!i || x > centers[i - 1])), JSON.stringify(variant));
      // Without cut detection, the model itself can still select the first frame.
      if (sceneDetection) assert(held, JSON.stringify(variant));
    }
    console.log('RIFE batch output matches serial through slot reuse and level changes', rendered.variants);
    for (const {width, height, extra} of await page.evaluate(checkRingReuse)) {
      assert.deepEqual(extra, [0, 0, 0], 'No ring tensors may remain on the warm network.');
      console.log('RIFE ring reuse', width, height, 'extra buffers per release', extra);
    }
    for (const half of [true, false]) {
      const result = await page.evaluate(checkShapes, half);
      if (!result) { console.log('Layer shapes: FP16 is not available here.'); continue; }
      assert.deepEqual(result.errors, [], 'The networks must run without GPU errors.');
      for (const row of result.rows) {
        if (row.shaped) {
          assert.deepEqual(row.tiled, ['tile'], 'The reference network must use tiles only.');
          assert(row.shaped.includes('linear') && row.shaped.includes('quad'), `${row.size} should use every shape.`);
        } else {
          assert(row.values > 0);
          const comparison = row.batch === 1 ? 'layer shapes vs tiles' : `batch ${row.batch} slot ${row.slot} vs serial`;
          assert.equal(row.differing, 0, `${row.size} at ${row.time}: ${comparison}`);
        }
      }
      console.log('Layer shapes', half ? 'FP16' : 'FP32', 'match tiles at', [...new Set(result.rows.map(row => row.size))].join(', '));
      const slices = result.rows.filter(row => row.batch > 1);
      assert.equal(slices.length, 18);
      console.log('Batch inference', half ? 'FP16' : 'FP32', 'matches serial for', slices.length, 'slices');
    }
    await assert.rejects(page.evaluate(() => YTRifeEngine.create(128, 128, 'unknown')),
      /Unsupported RIFE model|지원하지 않는 RIFE 모델/);
    assert.deepEqual(errors, [], 'The extension popup must run without uncaught exceptions.');
  } finally { await context.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
