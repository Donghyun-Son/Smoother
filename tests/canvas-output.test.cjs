'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {text} = require('./text.cjs');

const read = file => readFileSync(join(__dirname, '..', file), 'utf8');
const [direct, canvasOutput, output, presentation] =
  ['direct-output.js', 'canvas-output.js', 'native-output.js', 'presentation.js'].map(read);
const settle = () => new Promise(resolve => setImmediate(resolve));
const near = (actual, expected, message) =>
  assert(Math.abs(actual - expected) < 1e-6, `${message}: ${actual} ≠ ${expected}`);

// The page as canvas output sees it: a canvas whose 2D context records each drawing, animation
// frames that run when the test says so, and a source clock that runs with the system clock.
// No MediaStreamTrackGenerator exists, which canvas output does not need.
function fixture({width = 1920, height = 1080, fps = 60, inputFps = 30, playbackRate = 1, sourceStart = 10,
  visibility = 'visible', context2d = true} = {}) {
  let now = 0, timerId = 0, refreshes = 0, streamSource;
  const animations = new Map(), timers = new Map(), events = new AbortController();
  const frames = [], draws = [], presentations = [];
  class VideoFrame {
    constructor(_, init) { Object.assign(this, init); frames.push(this); }
    close() { assert(!this.closed, 'frame closed twice'); this.closed = true; }
  }
  const drawing = {
    drawImage(image, ...place) {
      assert(image instanceof VideoFrame && !image.closed, 'an open frame is drawn');
      draws.push({pts: image.timestamp, at: now, place});
    }
  };
  const canvas = {
    width: 300, height: 150, contexts: [],
    getContext(type, options) { this.contexts.push({type, options}); return context2d ? drawing : null; }
  };
  class FakeMse extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); this.readyState = 'closed'; streamSource = this; }
    addSourceBuffer() { return Object.assign(new EventTarget(), {buffered: {length: 0}}); }
    endOfStream() { this.readyState = 'ended'; }
  }
  const video = Object.assign(new EventTarget(), {
    async play() {}, pause() {}, getAttribute(k) { return this[k]; }, removeAttribute(k) { delete this[k]; },
    load() {
      if (!this.src) return;
      queueMicrotask(() => { streamSource.readyState = 'open'; streamSource.dispatchEvent(new Event('sourceopen')); });
    },
    getVideoPlaybackQuality: () => ({droppedVideoFrames: 0, totalVideoFrames: 0})
  });
  const context = {
    VideoFrame, MediaSource: FakeMse,
    VideoEncoder: class {
      static async isConfigSupported() { return {supported: true}; }
      configure() {} close() {}
    },
    AbortController, performance: {now: () => now}, SmootherText: text(),
    URL: {createObjectURL: () => 'blob:test', revokeObjectURL() {}},
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, {fn, due: now + ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    document: {visibilityState: visibility},
    requestAnimationFrame(fn) { const id = ++timerId; animations.set(id, fn); return id; },
    cancelAnimationFrame(id) { animations.delete(id); }
  };
  for (const script of [direct, canvasOutput, output]) runInNewContext(script, context);
  const sourceVideo = {get currentTime() { return sourceStart + playbackRate * now / 1000; }};
  const options = {video, canvas, sourceVideo, width, height, fps, inputFps, playbackRate, signal: events.signal,
    onPresented: info => presentations.push(info)};
  return {
    context, canvas, frames, draws, presentations, events, timers,
    create: (outputMode = 'canvas', extra = {}) =>
      context.YTRifeNativeOutput.create({...options, outputMode, ...extra}),
    get now() { return now; },
    tick(ms) {
      now += ms;
      for (const [id, t] of timers) if (t.due <= now) { timers.delete(id); t.fn(); }
    },
    // The next refresh of a 60 Hz display. Its animation frames run late milliseconds after it,
    // and get the time of the refresh.
    refresh(late = 0) {
      const time = ++refreshes * 1000 / 60;
      this.tick(time + late - now);
      const callbacks = [...animations.values()];
      animations.clear();
      for (const fn of callbacks) fn(time);
    },
    get animationPending() { return animations.size > 0; }
  };
}

test('canvas output sizes its canvas, and draws each frame at the refresh nearest its source time', async () => {
  const f = fixture(), sink = await f.create();
  assert.equal(sink.stats().outputMode, 'canvas');
  assert.deepEqual([f.canvas.width, f.canvas.height], [1920, 1080]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.canvas.contexts)),
    [{type: '2d', options: {alpha: false, colorSpace: 'srgb'}}]);
  const pts = [10000000, 10016667, 10033333, 10050000];
  for (const time of pts) assert(sink.write({}, time, 16667));
  assert(!sink.write({}, 10033333, 16667), 'a frame no later than the last is refused');
  // At 30 → 60 FPS a frame is due 65 ms after the source passes it. The source is at 10 s at
  // time zero, so the first frame is due at 65 ms, and the refresh nearest that is the fourth.
  for (let n = 1; n <= 3; n++) f.refresh();
  assert.deepEqual(f.draws, []);
  for (let n = 4; n <= 10; n++) f.refresh();
  assert.deepEqual(f.draws.map(draw => draw.pts), pts);
  f.draws.forEach((draw, i) => {
    near(draw.at, (4 + i) * 1000 / 60, `frame ${i} drawn`);
    assert.deepEqual(draw.place, [0, 0, 1920, 1080]);
  });
  // Each frame is closed as soon as it is drawn.
  assert(f.frames.every(frame => frame.closed));
  // Nothing waits, so nothing asks for more refreshes.
  assert(!f.animationPending);
  sink.close();
});

test('a producer that keeps the queue full has one frame drawn at every refresh, in order', async () => {
  const f = fixture(), sink = await f.create();
  const period = 1e6 / 60;
  let next = 0;
  for (let n = 0; n < 3 * 60; n++) {
    let time;
    while (sink.canWrite(time = 10000000 + Math.round(next * period))) { assert(sink.write({}, time, 16667)); next++; }
    assert(sink.stats().queue <= 12, 'the queue holds at most 96 MiB of 1080p frames');
    f.refresh();
  }
  const shown = f.draws.map(draw => Math.round((draw.pts - 10000000) / period));
  assert.deepEqual(shown, shown.map((_, i) => i));
  assert.equal(f.draws.length, 3 * 60 - 3);
  assert.equal(sink.stats().dropped, 0);
  sink.close();
  assert(f.frames.every(frame => frame.closed));
});

test('the queue is bounded, and a late tick draws only the newest due frame', async () => {
  const f = fixture({visibility: 'hidden'}), sink = await f.create();
  let i = 0;
  while (sink.canWrite() && i < 100) assert(sink.write({}, 10000000 + i++ * 16667, 16667));
  // 96 MiB holds twelve 1080p frames.
  assert.equal(i, 12);
  assert(!sink.write({}, 12000000));
  assert.equal(sink.stats().dropped, 1);
  f.tick(65 + Math.ceil((i - 1) * 16.667) + 5);
  assert.deepEqual(f.draws.map(draw => draw.pts), [10000000 + (i - 1) * 16667]);
  assert.deepEqual({...sink.stats(), lagMs: undefined}, {outputMode: 'canvas', outputFallback: null, codec: 'canvas',
    submitted: 12, dropped: 12, queue: 0, presented: 1, lagMs: undefined});
  assert.equal(sink.canWrite(), true);
  sink.close();
  assert(f.frames.every(frame => frame.closed));
});

test('onPresented reports each drawn frame with the refresh it is expected to reach the screen at', async () => {
  const f = fixture(), sink = await f.create();
  assert.deepEqual({...sink.stats()}, {outputMode: 'canvas', outputFallback: null, codec: 'canvas',
    submitted: 0, dropped: 0, queue: 0, presented: 0, lagMs: null});
  assert(sink.write({}, 10000000, 16667));
  for (let n = 1; n <= 3; n++) f.refresh();
  f.refresh(2);
  assert.equal(f.presentations.length, 1);
  const [shown] = f.presentations;
  const refresh = 1000 / 60;
  assert.equal(shown.pts, 10000000);
  assert.equal(shown.presented, 1);
  near(shown.now, 4 * refresh + 2, 'drawn');
  // Drawn in an animation frame, it shows at the refresh after the one the frame belongs to.
  near(shown.expectedDisplayTime, 5 * refresh, 'shown');
  // When the frame reaches the screen, the source is 5 refreshes past it.
  near(sink.stats().lagMs, 5 * refresh, 'lag');
  assert.equal(sink.stats().presented, 1);
  sink.close();

  // In a hidden page a timer draws the frame. It is expected a refresh later.
  const hidden = fixture({visibility: 'hidden', playbackRate: 2}), timed = await hidden.create();
  assert(timed.write({}, 10000000, 16667));
  assert(!hidden.animationPending);
  // At double speed a 30 FPS source leaves the wait at its shortest, 45 ms on the system clock.
  hidden.tick(44);
  assert.deepEqual(hidden.presentations, []);
  hidden.tick(1);
  assert.equal(hidden.presentations.length, 1);
  const [timer] = hidden.presentations;
  near(timer.expectedDisplayTime, timer.now + refresh, 'shown');
  // The source has moved on by twice the time on the system clock.
  near(timed.stats().lagMs, 2 * timer.now + 2 * refresh, 'lag');
  timed.close();
  assert(hidden.frames.every(frame => frame.closed));
});

test('onPresented is optional', async () => {
  const f = fixture({visibility: 'hidden'}), sink = await f.create('canvas', {onPresented: undefined});
  assert(sink.write({}, 10000000, 16667));
  f.tick(65);
  assert.equal(f.draws.length, 1);
  assert.equal(sink.stats().presented, 1);
  sink.close();
});

test('close and abort release queued frames, timers, animation frames and a waiting producer', async () => {
  for (const end of ['close', 'abort']) {
    const f = fixture(), sink = await f.create();
    let ts = 10000000;
    while (sink.canWrite(ts)) { assert(sink.write({}, ts)); ts += 16667; }
    f.refresh();
    assert(f.animationPending && f.timers.size > 0);
    const waiting = sink.waitForSlot(ts);
    if (end === 'close') sink.close();
    else f.events.abort();
    assert.equal(await waiting, false);
    assert(!f.animationPending, 'no animation frame is left');
    assert.equal(f.timers.size, 0, 'no timer is left');
    assert(f.frames.length > 0 && f.frames.every(frame => frame.closed));
    assert.equal(sink.canWrite(), false);
    assert.equal(sink.write({}, ts), false);
    sink.close();
    f.refresh();
    await settle();
    assert.deepEqual(f.draws, []);
  }
});

test('canvas output falls back to compatibility without support or a canvas, or when it cannot open', async () => {
  const t = text();
  const missing = fixture(), sink = await missing.create('canvas', {canvas: undefined});
  assert.equal(sink.stats().outputMode, 'compatibility');
  assert.equal(sink.stats().outputFallback, t('fallbackCanvasUnsupported'));
  sink.close();

  // Canvas output paces frames with the core of the low-latency output.
  const unsupported = fixture();
  unsupported.context.NativeRifeDirectOutput = undefined;
  assert.equal(unsupported.context.YTRifeNativeOutput.supportsCanvas(), false);
  const plain = await unsupported.create();
  assert.equal(plain.stats().outputMode, 'compatibility');
  assert.equal(plain.stats().outputFallback, t('fallbackCanvasUnsupported'));
  assert.deepEqual(unsupported.canvas.contexts, []);
  plain.close();

  const refused = fixture({context2d: false}), failed = await refused.create();
  assert.equal(failed.stats().outputMode, 'compatibility');
  assert.equal(failed.stats().outputFallback, t('fallbackCanvasFailed', t('canvasContextFailed')));
  failed.close();

  // A frame larger than 96 MiB leaves the canvas as it is.
  const large = fixture({width: 7680, height: 4320}), compat = await large.create();
  assert.equal(compat.stats().outputMode, 'compatibility');
  assert.match(compat.stats().outputFallback, /96 MiB/);
  assert.deepEqual([large.canvas.width, large.canvas.height], [300, 150]);
  assert.deepEqual(large.canvas.contexts, []);
  compat.close();

  // Each output mode has an output of its own.
  const direct = fixture(), other = await direct.create('lowLatency');
  assert.equal(other.stats().outputMode, 'compatibility');
  assert.equal(other.stats().outputFallback, t('fallbackDirectUnsupported'));
  assert.deepEqual(direct.canvas.contexts, []);
  other.close();
});

test('a canvas that fails while drawing ends the output and reports the error', async () => {
  const errors = [];
  const f = fixture({visibility: 'hidden'});
  const sink = await f.create('canvas', {onError: error => errors.push(error.message)});
  f.canvas.getContext('2d').drawImage = () => { throw Error('The canvas was lost.'); };
  assert(sink.write({}, 10000000, 16667));
  assert(sink.write({}, 10016667, 16667));
  f.tick(65);
  assert.deepEqual(errors, ['The canvas was lost.']);
  assert(f.frames.every(frame => frame.closed));
  assert.equal(sink.canWrite(), false);
  assert.equal(f.timers.size, 0);
});

// A page with one source <video> in a player, enough of it for presentation.js to lay out its view.
function page() {
  const style = () => {
    const values = new Map();
    return {
      cssText: '',
      getPropertyValue: name => values.get(name)?.value ?? '',
      getPropertyPriority: name => values.get(name)?.priority ?? '',
      setProperty(name, value, priority = '') { values.set(name, {value, priority}); },
      removeProperty(name) { values.delete(name); }
    };
  };
  const rect = () => ({left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360});
  const element = tagName => {
    const attributes = new Map();
    const el = Object.assign(new EventTarget(), {
      tagName, style: style(), parentNode: null,
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute: name => attributes.get(name) ?? null,
      removeAttribute(name) { attributes.delete(name); },
      hasAttribute: name => attributes.has(name),
      attachShadow() { return (this.shadowRoot = {children: [], append(...nodes) { this.children.push(...nodes); }}); },
      getBoundingClientRect: rect, matches: () => false,
      remove() { this.parentNode = null; }
    });
    if (tagName === 'video') el.addTextTrack = kind => ({kind, mode: 'disabled', cues: [],
      addCue(cue) { this.cues.push(cue); }, removeCue(cue) { this.cues.splice(this.cues.indexOf(cue), 1); }});
    return el;
  };
  const css = {width: '640px', height: '360px', boxSizing: 'border-box', visibility: 'visible', display: 'block',
    position: 'relative', opacity: '1', objectFit: 'contain', objectPosition: '50% 50%', getPropertyValue: () => ''};
  const win = Object.assign(new EventTarget(), {getComputedStyle: () => css, requestAnimationFrame: () => 1,
    cancelAnimationFrame() {}});
  const doc = Object.assign(new EventTarget(), {createElement: element, defaultView: win});
  const player = element('div');
  const track = Object.assign(new EventTarget(), {mode: 'showing', activeCues: []});
  const textTracks = Object.assign(new EventTarget(), {*[Symbol.iterator]() { yield track; }});
  const source = Object.assign(element('video'), {
    ownerDocument: doc, isConnected: true, parentNode: player, parentElement: player, slot: '', textTracks,
    offsetLeft: 0, offsetTop: 0, offsetWidth: 640, offsetHeight: 360,
    getRootNode: () => doc, after(node) { node.parentNode = player; }
  });
  const context = {
    AbortController, performance: {now: () => 0},
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    VTTCue: class { constructor(start, end, text) { Object.assign(this, {start, end, text}); } }
  };
  runInNewContext(presentation, context);
  return {
    source, css,
    create: (...options) => context.NativeRifePresentation.create(source, () => {}, {blocked: false}, ...options),
    // Show a caption on the source's showing track, or none.
    caption(text) {
      track.activeCues = text ? [{text}] : [];
      track.dispatchEvent(new Event('cuechange'));
    }
  };
}
const shown = element => [element.style.getPropertyValue('display'), element.style.getPropertyPriority('display')];

test('a view without a surface option has only its <video>, as before', () => {
  const p = page(), view = p.create();
  assert.equal(view.canvas, null);
  assert.equal(view.surface, 'video');
  assert.deepEqual(shown(view.video), ['', '']);
  view.setSurface('canvas');
  assert.equal(view.surface, 'video');
  // Captions mirror onto the <video>, so they do not keep the view from covering the source.
  p.caption('Hello');
  view.show();
  assert.equal(view.blockedBy, null);
  assert.equal(view.visible, true);
  view.close();
});

test('a canvas view shows its canvas, styled like the <video>, and switches to the <video> for a fallback', () => {
  const p = page(), view = p.create({surface: 'canvas'});
  assert.equal(view.canvas.tagName, 'canvas');
  assert.equal(view.canvas.style.cssText, view.video.style.cssText);
  assert.equal(view.canvas.getAttribute('data-native-rife-output'), '');
  assert.equal(view.surface, 'canvas');
  assert.deepEqual(shown(view.canvas), ['block', 'important']);
  assert.deepEqual(shown(view.video), ['none', 'important']);
  for (const surface of [view.video, view.canvas]) {
    assert.equal(surface.style.getPropertyValue('object-fit'), 'contain');
    assert.equal(surface.style.getPropertyValue('object-position'), '50% 50%');
  }
  p.css.objectFit = 'cover';
  view.position();
  assert.equal(view.canvas.style.getPropertyValue('object-fit'), 'cover');
  view.show();
  assert.equal(view.visible, true);

  // Cues mirror onto the <video> only: over the canvas, the original stays visible to show them.
  p.caption('Hello');
  assert.equal(view.blockedBy, 'captions');
  assert.equal(view.visible, false);
  view.setSurface('video');
  assert.equal(view.surface, 'video');
  assert.deepEqual(shown(view.video), ['block', 'important']);
  assert.deepEqual(shown(view.canvas), ['none', 'important']);
  assert.equal(view.blockedBy, null);
  assert.equal(view.visible, true);
  view.setSurface('canvas');
  assert.equal(view.blockedBy, 'captions');
  p.caption(null);
  assert.equal(view.blockedBy, null);
  assert.equal(view.visible, true);
  view.setSurface('other');
  assert.equal(view.surface, 'canvas');
  view.close();
  assert.equal(view.visible, false);
});
