'use strict';

// node tests/captions.cjs <Chrome for Testing executable>
// A page's own <track> cues must appear over the canvas surface, which Chrome does not draw
// cues on. presentation.js runs as a plain page script: no extension or GPU output is needed.
// The source plays a canvas stream, since a <video> with no media makes none of its cues active.
const {chromium} = require(process.env.RIFE_PLAYWRIGHT || 'playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {createServer} = require('node:http');
const {join} = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');

const width = 640, height = 360;
const vtt = 'WEBVTT\n\n00:00:00.000 --> 01:00:00.000\nBOTTOM CAPTION\nSECOND LINE\n\n' +
  '00:00:00.000 --> 01:00:00.000 line:0\nTOP CAPTION\n';
const page = '<!doctype html><body style="margin:20px;background:#fff">' +
  `<div style="position:relative;width:${width}px;height:${height}px">` +
  `<video id="source" muted playsinline style="display:block;width:${width}px;height:${height}px">` +
  '<track default kind="captions" srclang="en" label="English" src="/captions.vtt"></video></div>';

async function waitFor(read, accept, description) {
  let value;
  for (let attempt = 0; attempt < 100; attempt++) {
    value = await read();
    if (accept(value)) return value;
    await delay(100);
  }
  assert.fail(description + ': ' + JSON.stringify(value));
}

// Count the kinds of pixel in horizontal bands of a screenshot of the player, decoded by the page itself.
// The source plays red, the canvas is blue, and a cue is white text on translucent black.
function count(tab, png, bands) {
  return tab.evaluate(async ({data, bands}) => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + data;
    await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height), context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    return bands.map(([top, bottom]) => {
      const n = {text: 0, shade: 0, canvas: 0, source: 0, left: Infinity, right: -1, top: Infinity, bottom: -1};
      for (let y = top; y < bottom; y++) {
        for (let x = 0; x < image.width; x++) {
          const i = (y * image.width + x) * 4, [r, g, b] = pixels.subarray(i, i + 3);
          if (r > 200 && g > 200 && b > 200) {
            n.text++;
            n.left = Math.min(n.left, x); n.right = Math.max(n.right, x);
            n.top = Math.min(n.top, y); n.bottom = Math.max(n.bottom, y);
          } else if (r < 25 && g < 40 && b < 70 && b > 20) n.shade++;
          else if (b > 150 && r < 40) n.canvas++;
          else if (r > 150 && g < 60 && b < 60) n.source++;
        }
      }
      return n;
    });
  }, {data: png.toString('base64'), bands});
}

async function main() {
  const [executablePath] = process.argv.slice(2);
  if (!executablePath) throw Error('Expected a Chrome for Testing executable.');
  const script = fs.readFileSync(join(__dirname, '..', 'presentation.js'), 'utf8');
  const server = createServer((req, res) => {
    if (req.url === '/captions.vtt') {
      res.writeHead(200, {'Content-Type': 'text/vtt'});
      res.end(vtt);
    } else {
      res.writeHead(200, {'Content-Type': 'text/html'});
      res.end(page);
    }
  });
  let browser;
  try {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    browser = await chromium.launch({executablePath, headless: true,
      args: ['--autoplay-policy=no-user-gesture-required']});
    const tab = await browser.newPage({viewport: {width: 800, height: 600}});
    await tab.goto('http://127.0.0.1:' + server.address().port + '/');
    await tab.addScriptTag({content: script});
    await tab.evaluate(async () => {
      const source = document.getElementById('source');
      const feed = document.createElement('canvas');
      feed.width = 320;
      feed.height = 180;
      const context = feed.getContext('2d');
      // A canvas stream sends a frame only after the canvas is drawn, so keep drawing.
      const paint = () => {
        context.fillStyle = 'rgb(220, 0, 0)';
        context.fillRect(0, 0, feed.width, feed.height);
        requestAnimationFrame(paint);
      };
      paint();
      source.srcObject = feed.captureStream();
      await source.play();
      source.textTracks[0].mode = 'showing';
    });
    const activeCues = () => tab.evaluate(() => [...document.getElementById('source').textTracks[0].activeCues ?? []]
      .map(cue => cue.text));
    await waitFor(activeCues, cues => cues.length === 2, 'The source never made both cues active');

    // A canvas view whose canvas shows plain blue, as canvas output would show the interpolated picture.
    const state = await tab.evaluate(() => {
      const source = document.getElementById('source');
      const view = window.view = NativeRifePresentation.create(source, () => {}, {blocked: false}, {surface: 'canvas'});
      view.canvas.width = source.videoWidth;
      view.canvas.height = source.videoHeight;
      const context = view.canvas.getContext('2d');
      context.fillStyle = 'rgb(0, 80, 220)';
      context.fillRect(0, 0, view.canvas.width, view.canvas.height);
      view.show();
      return {surface: view.surface, visible: view.visible, blockedBy: view.blockedBy};
    });
    assert.deepEqual(state, {surface: 'canvas', visible: true, blockedBy: null},
      'The canvas view did not cover the source while readable cues showed');

    const clip = {x: 20, y: 20, width, height};
    // Bands for the top cue's line, the middle where no cue is, and the bottom cue's two lines of 1.2 x 18 px.
    const bands = [[0, 40], [140, 220], [300, height]];
    const snap = async () => {
      await tab.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return count(tab, await tab.screenshot({clip}), bands);
    };
    const [top, middle, bottom] = await snap();
    console.log('Over the canvas:', JSON.stringify({top, middle, bottom}));
    for (const [name, band] of [['top', top], ['bottom', bottom]]) {
      assert(band.text > 150, `No cue text over the canvas at the ${name}: ${JSON.stringify(band)}`);
      assert(band.shade > 300, `No translucent black behind the cue at the ${name}: ${JSON.stringify(band)}`);
      assert(band.canvas > 0 && band.source === 0, `The canvas does not show around the cue at the ${name}`);
      assert(Math.abs((band.left + band.right) / 2 - width / 2) < 12, `The ${name} cue is not centred`);
    }
    assert(top.top < 12, 'The line:0 cue is not at the top: ' + JSON.stringify(top));
    assert(bottom.bottom > height - 12, 'The automatic cue is not at the bottom: ' + JSON.stringify(bottom));
    // Two lines of about 18 px text, 5% of the picture's height, stepped by about 21.6 px.
    assert(bottom.bottom - bottom.top > 25 && bottom.bottom - bottom.top < 50,
      'The bottom cue does not have two lines of the expected size: ' + JSON.stringify(bottom));
    assert.equal(middle.text, 0);
    assert.equal(middle.canvas, width * 80, 'The canvas is not shown in full between the cues');

    // The drawn cues follow the source's track.
    await tab.evaluate(() => { document.getElementById('source').textTracks[0].mode = 'hidden'; });
    const hidden = await snap();
    assert.deepEqual(hidden.map(band => band.text), [0, 0, 0], 'Cues stayed after their track was hidden');
    assert.deepEqual(hidden.map(band => band.canvas), bands.map(([a, b]) => (b - a) * width));
    await tab.evaluate(() => { document.getElementById('source').textTracks[0].mode = 'showing'; });
    await waitFor(activeCues, cues => cues.length === 2, 'The source did not show its cues again');
    const again = await snap();
    assert(again[0].text > 150 && again[2].text > 150, 'Cues did not return: ' + JSON.stringify(again));

    // Chrome's own rendering of the same cues on the uncovered source, for comparison of place and size.
    // Chrome may follow the system's caption style, so only the rough geometry is compared.
    await tab.evaluate(() => window.view.hide());
    const [ownTop, , ownBottom] = await snap();
    console.log('Chrome on the source:', JSON.stringify({top: ownTop, bottom: ownBottom}));
    assert(ownTop.text > 0 && ownBottom.text > 0, 'Chrome did not draw the cues on the uncovered source');
    for (const [name, ours, own] of [['top', top, ownTop], ['bottom', bottom, ownBottom]]) {
      assert(Math.abs(ours.top - own.top) < 8 && Math.abs(ours.bottom - own.bottom) < 8,
        `The ${name} cue's lines are not where Chrome puts them: ${JSON.stringify({ours, own})}`);
    }

    await tab.evaluate(() => window.view.close());
    const closed = await tab.evaluate(() => ({host: !!document.getElementById('yt-rife-output'),
      opacity: document.getElementById('source').style.opacity}));
    assert.deepEqual(closed, {host: false, opacity: ''});
    console.log('Native cues drawn over the canvas surface, following their track, passed.');
  } finally {
    await browser?.close();
    server.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
