'use strict';

// Burned-in text over a moving background, interpolated by a baseline engine and by the working
// tree's, each compared with the real in-between frames.
//   node tests/static-overlay.cjs <Chromium executable> [baseline git ref, default dev]
// Needs ffmpeg on PATH and a Korean font (Malgun Gothic on Windows, or SMOOTHER_OVERLAY_FONT and
// SMOOTHER_OVERLAY_FONT_THIN). The clips are 1080p at 120 fps; every fourth frame is an input,
// as from a 30 fps source, and the three frames between are the truth at 1/4, 1/2 and 3/4.
// SMOOTHER_OVERLAY_DIR keeps the clips and strips (default: a new temporary folder).
// SMOOTHER_OVERLAY_BACKGROUND pans over an image of your own instead of the fractal.
// SMOOTHER_OVERLAY_CRF sets the x264 quality, 20 by default; streaming sites look nearer 26-30.
// SMOOTHER_OVERLAY_CANDIDATE tries an adapter file of your own instead of the working tree's.
// SMOOTHER_OVERLAY_EXPECT_IDENTICAL=1 fails on any changed output pixel (for lifecycle fixes).
// The report gives PSNR in dB by region: text is the overlays and 3 pixels around them, near
// the ring out to 12 pixels, moving whatever changed between the truth and either input.
// Regions ending in "change" come from the window where the subtitle changes.
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const {execFileSync} = require('node:child_process');
const {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync} = require('node:fs');
const {createServer} = require('node:http');
const {tmpdir} = require('node:os');
const {join, resolve} = require('node:path');
const assert = require('node:assert/strict');

const width = 1920, height = 1080, fps = 120, frames = 360;
// The subtitle changes at this frame; the window starting at 176 spans the change.
const change = 180;
const starts = Array.from({length: 9}, (_, i) => 16 + 32 * i);
const stripStart = 112;

function ffmpeg(args, options = {}) {
  return execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    {maxBuffer: 1 << 30, ...options});
}

function prepare(dir) {
  const fonts = [
    [process.env.SMOOTHER_OVERLAY_FONT || 'C:/Windows/Fonts/malgunbd.ttf', 'bold.ttf'],
    [process.env.SMOOTHER_OVERLAY_FONT_THIN || 'C:/Windows/Fonts/malgun.ttf', 'thin.ttf'],
  ];
  for (const [from, to] of fonts) {
    if (!existsSync(from)) throw Error(`No font at ${from}: set SMOOTHER_OVERLAY_FONT and SMOOTHER_OVERLAY_FONT_THIN.`);
    copyFileSync(from, join(dir, to));
  }
  writeFileSync(join(dir, 'first.txt'), '움직이는 화면 위에서도 자막은 그대로');
  writeFileSync(join(dir, 'second.txt'), '두 번째 자막 · Second line 2026');
  writeFileSync(join(dir, 'logo.txt'), 'SMOOTHER TV');
  writeFileSync(join(dir, 'caption.txt'), 'ㅋㅋㅋ 정지 텍스트');
  if (!existsSync(join(dir, 'background.png'))) {
    const own = process.env.SMOOTHER_OVERLAY_BACKGROUND;
    ffmpeg(own
      ? ['-i', own, '-vf', 'scale=4096:1800:force_original_aspect_ratio=increase,crop=4096:1800', '-frames:v', '1', 'background.png']
      : ['-f', 'lavfi', '-i', 'mandelbrot=s=4096x1800:start_scale=0.02:end_scale=0.02:maxiter=2000', '-frames:v', '1', 'background.png'],
    {cwd: dir});
  }
  // Subtitles white with a black border, a logo on a translucent box, a thin yellow caption.
  const text = (file, font, size, colour, extra) =>
    `drawtext=fontfile=${font}:textfile=${file}:fontsize=${size}:fontcolor=${colour}:${extra}`;
  const overlays = [
    text('first.txt', 'bold.ttf', 60, 'white', `borderw=4:bordercolor=black:x=(w-text_w)/2:y=h-150:enable='lt(n,${change})'`),
    text('second.txt', 'bold.ttf', 60, 'white', `borderw=4:bordercolor=black:x=(w-text_w)/2:y=h-150:enable='gte(n,${change})'`),
    text('logo.txt', 'bold.ttf', 34, 'white', 'box=1:boxcolor=black@0.45:boxborderw=12:x=60:y=50'),
    text('caption.txt', 'thin.ttf', 44, 'yellow', 'borderw=3:bordercolor=black:x=w-text_w-80:y=60'),
  ].join(',');
  const background = ['-loop', '1', '-framerate', String(fps), '-i', 'background.png'];
  // 5.5 pixels a frame across, a slow sway up and down: 22 pixels between inputs.
  const pan = `crop=w=${width}:h=${height}:x='40+5.5*n':y='200+60*sin(n/80)',noise=alls=6:allf=t`;
  const crf = process.env.SMOOTHER_OVERLAY_CRF || '20';
  const encode = ['-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', crf, '-pix_fmt', 'yuv420p'];
  const clips = {
    subtitles: [...background, '-vf', `${pan},${overlays}`, ...encode, 'subtitles.mp4'],
    pan: [...background, '-vf', pan, ...encode, 'pan.mp4'],
    // A still background, a thin bar crossing it fast and a square moving slowly.
    objects: [...background,
      '-f', 'lavfi', '-i', `color=c=white:s=10x320:r=${fps}`, '-f', 'lavfi', '-i', `color=c=0xff3030:s=120x120:r=${fps}`,
      '-filter_complex', `[0:v]crop=${width}:${height}:1100:300,noise=alls=6:allf=t[bg];` +
        `[bg][1:v]overlay=x='mod(18.5*n,1900)':y=380:shortest=1[one];[one][2:v]overlay=x='200+4.5*n':y='600-1.5*n':shortest=1`,
      ...encode, 'objects.mp4'],
  };
  for (const [name, args] of Object.entries(clips)) {
    if (!existsSync(join(dir, name + '.mp4'))) ffmpeg(args, {cwd: dir});
  }
  // The same text alone on black, uncompressed, marks where the overlays are.
  const indices = starts.flatMap(s => [s - 4, s, s + 1, s + 2, s + 3, s + 4]);
  const select = `select='${indices.map(n => `eq(n,${n})`).join('+')}'`;
  const raw = ['-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'];
  const split = bytes => {
    const size = width * height * 4;
    assert.equal(bytes.length, size * indices.length, 'ffmpeg should return every selected frame');
    return new Map(indices.map((n, i) => [n, bytes.subarray(i * size, (i + 1) * size)]));
  };
  const decoded = {};
  for (const name of Object.keys(clips)) decoded[name] = split(ffmpeg(['-i', name + '.mp4', '-vf', `${select},format=rgba`, ...raw], {cwd: dir}));
  decoded.mask = split(ffmpeg(['-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${fps}:d=${frames / fps}`,
    '-vf', `${overlays},${select},format=rgba`, ...raw], {cwd: dir}));
  return decoded;
}

// Runs in the extension page. BaseEngine and NewEngine are the two adapters.
async function measure({url, clip, starts, change, stripStart, width, height, masked, boxes, expectIdentical}) {
  const fetchBytes = async (kind, n) => new Uint8Array(await (await fetch(`${url}/${kind}/${n}`)).arrayBuffer());
  const videoFrame = (bytes, n) => new VideoFrame(bytes, {format: 'RGBA', codedWidth: width, codedHeight: height, timestamp: n * 8333});
  const pixels = width * height;
  const dilate = (mask, radius) => {
    const across = new Uint8Array(pixels), out = new Uint8Array(pixels);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      for (let dx = Math.max(0, x - radius); dx <= Math.min(width - 1, x + radius); dx++) across[y * width + dx] = 1;
    }
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (!across[y * width + x]) continue;
      for (let dy = Math.max(0, y - radius); dy <= Math.min(height - 1, y + radius); dy++) out[dy * width + x] = 1;
    }
    return out;
  };
  const engines = {baseline: await BaseEngine.create(width, height), candidate: await NewEngine.create(width, height)};
  const totals = {};
  const add = (engine, region, got, want, mask) => {
    const entry = ((totals[engine] ??= {})[region] ??= {sse: 0, values: 0});
    for (let p = 0; p < pixels; p++) {
      if (mask && !mask[p]) continue;
      for (let c = 0; c < 3; c++) { const d = got[p * 4 + c] - want[p * 4 + c]; entry.sse += d * d; }
      entry.values += 3;
    }
  };
  const strips = {};
  try {
    for (const s of starts) {
      const [before, a, b] = await Promise.all([fetchBytes(clip, s - 4), fetchBytes(clip, s), fetchBytes(clip, s + 4)]);
      const frameA = videoFrame(a, s), frameB = videoFrame(b, s + 4);
      // Playback interpolates the pair before this one first, as it would.
      const previous = videoFrame(before, s - 4);
      try {
        for (const engine of Object.values(engines)) (await engine.interpolate(previous, frameA, (s - 2) * 8333, .5)).close();
      } finally { previous.close(); }
      let text = null, near = null;
      if (masked) {
        const marks = new Uint8Array(pixels);
        for (let n = s; n <= s + 4; n++) {
          const m = await fetchBytes('mask', n);
          for (let p = 0; p < pixels; p++) if (Math.max(m[p * 4], m[p * 4 + 1], m[p * 4 + 2]) > 20) marks[p] = 1;
        }
        text = dilate(marks, 3);
        near = new Uint8Array(pixels);
        const ring = dilate(marks, 12);
        for (let p = 0; p < pixels; p++) near[p] = ring[p] && !text[p] ? 1 : 0;
      }
      const results = {};
      try {
        for (const [k, fraction] of [[1, .25], [2, .5], [3, .75]]) {
          const truth = await fetchBytes(clip, s + k);
          // What moved between the truth and either input, wherever there is no overlay.
          const motion = new Uint8Array(pixels);
          for (let p = 0; p < pixels; p++) {
            for (let c = 0; c < 3; c++) {
              const t = truth[p * 4 + c];
              if (Math.abs(t - a[p * 4 + c]) > 24 || Math.abs(t - b[p * 4 + c]) > 24) { motion[p] = 1; break; }
            }
          }
          const moving = dilate(motion, 2);
          if (text) for (let p = 0; p < pixels; p++) if (text[p]) moving[p] = 0;
          let reference;
          for (const [name, engine] of Object.entries(engines)) {
            const frame = await engine.interpolate(frameA, frameB, (s + k) * 8333, fraction);
            const got = new Uint8Array(pixels * 4);
            try { await frame.copyTo(got, {format: 'RGBA', colorSpace: 'srgb'}); } finally { frame.close(); }
            if (expectIdentical) {
              if (name === 'baseline') reference = got;
              else for (let i = 0; i < got.length; i++) {
                if (got[i] !== reference[i]) throw Error(`${clip} frame ${s + k} changed at byte ${i}`);
              }
            }
            const region = s === change - 4 ? 'change' : '';
            add(name, 'all' + region, got, truth);
            add(name, 'moving' + region, got, truth, moving);
            if (text) { add(name, 'text' + region, got, truth, text); add(name, 'near' + region, got, truth, near); }
            if (s === stripStart) (results[name] ??= {})[k] = got;
          }
          if (s === stripStart) (results.truth ??= {})[k] = truth;
        }
      } finally { frameA.close(); frameB.close(); }
      if (s === stripStart) {
        // Rows: truth, baseline, candidate. Columns: input, 1/4, 1/2, 3/4, input.
        const box = (fromY, toY, fromX, toX) => {
          let x0 = width, y0 = height, x1 = 0, y1 = 0;
          for (let y = fromY; y < toY; y++) for (let x = fromX; x < toX; x++) {
            if (!text[y * width + x]) continue;
            x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
          }
          const w = Math.min(420, x1 - x0 + 1), cx = Math.round((x0 + x1) / 2);
          return {x: Math.max(0, cx - (w >> 1)), y: y0, w, h: y1 - y0 + 1};
        };
        const areas = text ? [['subtitle', box(height / 2, height, 0, width)], ['caption', box(0, height / 3, width / 2, width)],
          ['logo', box(0, height / 3, 0, width / 2)]] : boxes;
        for (const [name, area] of areas) {
          const gap = 6, label = 90;
          const canvas = new OffscreenCanvas(label + 5 * (area.w + gap), 3 * (area.h + gap));
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#202020'; ctx.fillRect(0, 0, canvas.width, canvas.height);
          ['truth', 'baseline', 'candidate'].forEach((row, r) => {
            ctx.fillStyle = '#fff'; ctx.font = '16px sans-serif'; ctx.fillText(row, 6, r * (area.h + gap) + area.h / 2 + 6);
            [a, results[row][1], results[row][2], results[row][3], b].forEach((bytes, c) => {
              const crop = new ImageData(area.w, area.h);
              for (let y = 0; y < area.h; y++) {
                const from = ((area.y + y) * width + area.x) * 4;
                crop.data.set(bytes.subarray(from, from + area.w * 4), y * area.w * 4);
              }
              ctx.putImageData(crop, label + c * (area.w + gap), r * (area.h + gap));
            });
          });
          const png = new Uint8Array(await (await canvas.convertToBlob({type: 'image/png'})).arrayBuffer());
          let binary = '';
          for (let i = 0; i < png.length; i += 0x8000) binary += String.fromCharCode(...png.subarray(i, i + 0x8000));
          strips[name] = btoa(binary);
        }
      }
    }
  } finally { for (const engine of Object.values(engines)) engine.close(); }
  const psnr = ({sse, values}) => values ? +(10 * Math.log10(255 * 255 / (sse / values))).toFixed(2) : null;
  const table = {};
  for (const [engine, regions] of Object.entries(totals)) {
    for (const [region, entry] of Object.entries(regions)) (table[region] ??= {})[engine] = psnr(entry);
  }
  return {table, strips};
}

// Three timesteps per pair. Advance the originals so the per-pair history work is included.
async function timing({url, width, height}) {
  const bytes = async n => new Uint8Array(await (await fetch(`${url}/pan/${n}`)).arrayBuffer());
  const results = {};
  for (const [w, h] of [[width, height], [3840, 2160]]) {
    const frames = [];
    for (const n of [108, 112, 116]) {
      const source = new VideoFrame(await bytes(n), {format: 'RGBA', codedWidth: width, codedHeight: height, timestamp: n * 8333});
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext('2d').drawImage(source, 0, 0, w, h);
      source.close();
      frames.push(new VideoFrame(canvas, {timestamp: n * 8333, alpha: 'discard'}));
    }
    const runs = {baseline: [], candidate: []};
    for (const name of ['baseline', 'candidate', 'candidate', 'baseline']) {
      const engine = await (name === 'baseline' ? BaseEngine : NewEngine).create(w, h);
      try {
        const run = async count => {
          for (let i = 0; i < count; i++) {
            const pair = Math.floor(i / 3) % frames.length;
            (await engine.interpolate(frames[pair], frames[(pair + 1) % frames.length], i, [.25, .5, .75][i % 3])).close();
          }
        };
        await run(15);
        await new Promise(done => setTimeout(done, 200));
        const before = engine.timing();
        await run(90);
        await new Promise(done => setTimeout(done, 300));
        const after = engine.timing();
        runs[name].push((after.totalMs - before.totalMs) / (after.count - before.count));
      } finally { engine.close(); }
    }
    for (const frame of frames) frame.close();
    results[`${w}x${h}`] = Object.fromEntries(Object.entries(runs).map(([name, ms]) =>
      [name, +(ms.reduce((sum, v) => sum + v, 0) / ms.length).toFixed(2)]));
  }
  return results;
}

async function main() {
  const executablePath = process.argv[2];
  const baselineRef = process.argv[3] || 'dev';
  if (!executablePath) throw Error('Expected the Chromium executable path.');
  const root = resolve(__dirname, '..');
  const extension = realpathSync(root);
  const dir = process.env.SMOOTHER_OVERLAY_DIR || mkdtempSync(join(tmpdir(), 'smoother-overlay-'));
  mkdirSync(dir, {recursive: true});
  console.log('Clips and strips in', dir);
  const baseline = execFileSync('git', ['show', `${baselineRef}:engine/adapter.js`], {cwd: root, encoding: 'utf8'});
  const decoded = prepare(dir);
  const server = createServer((request, response) => {
    const [, kind, n] = request.url.split('/');
    const bytes = decoded[kind]?.get(Number(n));
    response.writeHead(bytes ? 200 : 404, {'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/octet-stream'});
    response.end(bytes ?? '');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${server.address().port}`;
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
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.goto('chrome-extension://' + id + '/popup.html');
    await page.addScriptTag({url: 'engine/rife.js'});
    await page.evaluate(baseline);
    await page.evaluate(() => { globalThis.BaseEngine = YTRifeEngine; });
    const candidate = process.env.SMOOTHER_OVERLAY_CANDIDATE;
    if (candidate) await page.evaluate(readFileSync(candidate, 'utf8'));
    else await page.addScriptTag({url: 'engine/adapter.js'});
    await page.evaluate(() => { globalThis.NewEngine = YTRifeEngine; });
    const expectIdentical = process.env.SMOOTHER_OVERLAY_EXPECT_IDENTICAL === '1';
    if (!candidate && baseline.trim() === readFileSync(join(root, 'engine', 'adapter.js'), 'utf8').replaceAll('\r\n', '\n').trim()) {
      console.warn('The baseline and working adapters are identical. Pass a different git ref to compare changes.');
    }
    const report = {baseline: baselineRef, expectIdentical};
    // Around the thin bar and the square of the objects clip, where they are at stripStart.
    const boxes = {objects: [['bar', {x: 150, y: 360, w: 420, h: 360}], ['square', {x: 640, y: 380, w: 300, h: 200}]]};
    for (const clip of ['subtitles', 'pan', 'objects']) {
      const {table, strips} = await page.evaluate(measure,
        {url, clip, starts, change, stripStart, width, height, masked: clip === 'subtitles', boxes: boxes[clip] ?? [], expectIdentical});
      report[clip] = table;
      for (const [name, base64] of Object.entries(strips)) {
        const file = join(dir, `strip-${name}.png`);
        writeFileSync(file, Buffer.from(base64, 'base64'));
        console.log('Strip', file);
      }
    }
    report.gpuMs = await page.evaluate(timing, {url, width, height});
    console.log(JSON.stringify(report, null, 1));
    writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 1));
    assert.deepEqual(errors, [], 'The page must run without errors.');
  } finally {
    await context.close();
    server.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
