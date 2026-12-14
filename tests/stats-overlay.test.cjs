'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {text: messages} = require('./helpers/text.cjs');

const overlay = readFileSync(join(__dirname, '..', 'content/stats-overlay.js'), 'utf8');

function style() {
  const values = new Map();
  return {
    cssText: '',
    getPropertyValue: name => values.get(name)?.value ?? '',
    getPropertyPriority: name => values.get(name)?.priority ?? '',
    setProperty(name, value, priority = '') { values.set(name, {value, priority}); },
    removeProperty(name) { values.delete(name); }
  };
}

// A page with one <video>. The top layer is a list in paint order: its last element is on top.
// Listeners that the overlay adds to the document and window are counted while they live.
function page({vw = 1280, vh = 720, rect = {left: 100, top: 50, width: 640, height: 360}, locale} = {}) {
  const p = {topLayer: [], frames: [], live: new Set(), rects: 0, points: [], roots: [], hit: undefined, now: 0,
    panel: {width: 240, height: 180}, rect, closes: 0, unslotted: null};
  // The hit test of a document or shadow root: what is at the point, the host by default.
  const elementFromPoint = root => (x, y) => {
    p.points.push([x, y]);
    p.roots.push(root);
    return p.hit === undefined ? p.overlay.host : p.hit;
  };
  const track = target => {
    const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target);
    target.addEventListener = (type, fn, options) => {
      add(type, fn, options);
      const entry = {target, type, fn};
      p.live.add(entry);
      options?.signal?.addEventListener('abort', () => p.live.delete(entry));
    };
    target.removeEventListener = (type, fn, options) => {
      remove(type, fn, options);
      for (const entry of p.live) if (entry.target === target && entry.type === type && entry.fn === fn) p.live.delete(entry);
    };
    return target;
  };

  class Element extends EventTarget {
    constructor(tagName) {
      super();
      Object.assign(this, {tagName, style: style(), children: [], parentNode: null, hidden: false,
        attributes: new Map(), open: false, writes: 0, text: ''});
    }
    get textContent() { return this.text; }
    set textContent(value) { this.writes++; this.text = String(value); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    hasAttribute(name) { return this.attributes.has(name); }
    append(...nodes) {
      for (const node of nodes) { node.remove?.(); node.parentNode = this; this.children.push(node); }
    }
    remove() {
      if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
      if (this.open) { this.open = false; p.topLayer.splice(p.topLayer.indexOf(this), 1); }
    }
    get isConnected() {
      let node = this;
      while (node.parentNode || node.host) node = node.parentNode || node.host;
      return node === p.doc;
    }
    attachShadow(init) {
      const root = new Element('#shadow-root');
      Object.assign(root, {mode: init.mode, host: this, adoptedStyleSheets: [], fullscreenElement: null,
        elementFromPoint: elementFromPoint(root)});
      if (init.mode === 'open') this.shadowRoot = root;
      return root;
    }
    getRootNode() {
      let node = this;
      while (node.parentNode) node = node.parentNode;
      return node;
    }
    // An element that is not slotted into its parent's shadow tree has no box.
    getClientRects() { return this.parentNode && this.parentNode === p.unslotted ? [] : [{}]; }
    get offsetWidth() { return p.panel.width; }
    get offsetHeight() { return p.panel.height; }
    getBoundingClientRect() {
      p.rects++;
      const r = p.rect;
      return {...r, right: r.left + r.width, bottom: r.top + r.height};
    }
    matches(selector) {
      if (selector !== ':popover-open') throw SyntaxError(selector);
      return this.open;
    }
    showPopover() {
      if (this.getAttribute('popover') !== 'manual' || !this.isConnected || this.open) throw Error('InvalidStateError');
      this.open = true;
      p.topLayer.push(this);
    }
    hidePopover() {
      if (!this.open) return;
      this.open = false;
      p.topLayer.splice(p.topLayer.indexOf(this), 1);
    }
    // Every element of the shadow tree, depth first.
    *all() { for (const child of this.children) { yield child; yield* child.all(); } }
  }

  const sheets = [];
  class CSSStyleSheet { replaceSync(text) { this.text = text; sheets.push(this); } }
  const created = [];
  const doc = track(Object.assign(new EventTarget(), {
    fullscreenElement: null,
    createElement(tag) { const el = new Element(tag); created.push(el); return el; },
  }));
  doc.elementFromPoint = elementFromPoint(doc);
  p.doc = doc;
  doc.documentElement = Object.assign(new Element('html'), {parentNode: doc, clientWidth: vw, clientHeight: vh});
  const viewport = track(new EventTarget());
  const win = track(Object.assign(new EventTarget(), {
    innerWidth: vw, innerHeight: vh, visualViewport: viewport, CSSStyleSheet,
    requestAnimationFrame(callback) { p.frames.push(callback); return p.frames.length; },
    cancelAnimationFrame(id) { p.frames[id - 1] = null; }
  }));
  const player = new Element('div');
  doc.documentElement.append(player);
  p.video = new Element('video');
  player.append(p.video);

  const context = {AbortController, performance: {now: () => p.now}};
  runInNewContext(overlay, context);
  const text = locale ? messages(locale) : (name, ...parts) => parts.length ? `${name}(${parts.join(',')})` : name;
  p.overlay = context.SmootherStatsOverlay.create({document: doc, window: win, text, onClose: () => p.closes++});
  Object.assign(p, {doc, win, viewport, created, sheets, Element,
    flush() { const frames = p.frames.splice(0); for (const frame of frames) frame?.(); return frames.filter(Boolean).length; },
    listeners() { return [...p.live].filter(entry => [doc, win, viewport].includes(entry.target)).map(entry => entry.type).sort(); },
    // The row text as written, no-break spaces included.
    rawRows() {
      const rows = [...p.overlay.host.shadowRoot.all()].filter(el => el.getAttribute('class') === 'row');
      return Object.fromEntries(rows.map(row => [row.children[0].textContent, row.hidden ? null : row.children[1].textContent]));
    },
    // The row text with no-break spaces read as spaces, for assertions about content.
    rows() {
      return Object.fromEntries(Object.entries(p.rawRows()).map(([k, v]) => [k, v && v.replace(/ /g, ' ')]));
    },
    left: () => p.overlay.host.style.getPropertyValue('left'),
    top: () => p.overlay.host.style.getPropertyValue('top'),
    onTop: () => p.topLayer.at(-1) === p.overlay.host,
    // Another element enters the top layer above the panel, as a fullscreen element or popover does.
    cover(el = new Element('div')) { p.topLayer.push(el); return el; },
    // An element becomes fullscreen (null: fullscreen ends), and the document says so.
    fullscreen(el, root = doc) {
      root.fullscreenElement = el;
      if (el) p.cover(el);
      doc.dispatchEvent(new Event('fullscreenchange'));
    },
    button: () => p.created.find(el => el.tagName === 'button'),
    home: () => p.overlay.host.parentNode
  });
  return p;
}

const n = value => value.toLocaleString();

const full = {
  kind: 'running', detail: 'running', visible: true, covering: true, blocker: '', screen: 'video',
  inputFps: 23.976, outputFps: 47.95, targetFps: 47.952, steps: 2, playbackRate: 1.5, passThrough: null,
  refreshHz: 240, width: 1920, height: 1080, shownWidth: 3840, shownHeight: 2160, modelWidth: 1920, modelHeight: 1088,
  flowLevel: 0, flowLevels: 3, hdr: false, modelName: 'Practical-RIFE v4.25', backendName: 'WebGPU', precision: 'FP16',
  engineFallback: null, outputMode: 'canvasVideo', codec: 'WebGPU', outputFallback: null,
  interpolationMs: 4.25, gpuFrames: {costMs: 6.04}, generated: 1200, submitted: 2400, presented: 2390,
  dropped: 3, skipped: 1, queue: 2, leadMs: 41.6, lateMs: 0, lagMs: 12.4
};

test('the host is marked, isolated, styled without inline style rules, and starts detached', () => {
  const p = page();
  const {host} = p.overlay;
  assert.equal(host.getAttribute('data-smoother-stats'), '');
  assert.equal(host.getAttribute('popover'), 'manual');
  assert.equal(host.shadowRoot.mode, 'open');
  assert.match(host.style.cssText, /^all:initial!important;/);
  assert.match(host.style.cssText, /position:fixed!important/);
  assert.match(host.style.cssText, /pointer-events:none!important/);
  assert.equal(host.isConnected, false);
  // A constructed sheet: no <style> element and no style attribute anywhere.
  assert.equal(host.shadowRoot.adoptedStyleSheets.length, 1);
  assert.equal(host.shadowRoot.adoptedStyleSheets[0], p.sheets[0]);
  assert.match(p.sheets[0].text, /forced-colors: active/);
  assert.match(p.sheets[0].text, /\.panel \{[^}]*pointer-events: none/);
  assert.match(p.sheets[0].text, /\.close \{[^}]*pointer-events: auto/);
  // all: unset on the button would otherwise undo the hidden attribute.
  assert.match(p.sheets[0].text, /\.close\[hidden\] \{ display: none; \}/);
  // Korean segments break only at spaces, which NBSP keeps inside a segment.
  assert.match(p.sheets[0].text, /\ndd \{[^}]*word-break: keep-all/);
  assert.match(p.sheets[0].text, /tabular-nums/);
  assert(!p.created.some(el => el.tagName === 'style'));
  assert(!p.created.some(el => el.hasAttribute('style')));
  const button = p.created.find(el => el.tagName === 'button');
  assert.equal(button.getAttribute('type'), 'button');
  assert.equal(button.getAttribute('aria-label'), 'statsClose');
  assert.equal(button.textContent, '×');
});

test('show attaches once on top, hide removes the host and every listener, and show works again', () => {
  const p = page();
  const {overlay} = p;
  overlay.show(p.video);
  assert.equal(overlay.host.parentNode, p.doc.documentElement);
  assert(p.onTop());
  assert.equal(overlay.host.style.getPropertyValue('visibility'), 'visible');
  const listening = p.listeners();
  assert.deepEqual(listening, ['fullscreenchange', 'resize', 'resize', 'scroll', 'toggle']);
  overlay.show(p.video);
  overlay.show(p.video);
  assert.equal(p.doc.documentElement.children.filter(el => el === overlay.host).length, 1);
  assert.deepEqual(p.topLayer, [overlay.host]);
  assert.deepEqual(p.listeners(), listening);

  overlay.hide();
  assert.equal(overlay.host.isConnected, false);
  assert.deepEqual(p.topLayer, []);
  assert.deepEqual(p.listeners(), []);
  overlay.hide();
  // A frame scheduled before hide does nothing after it.
  overlay.show(p.video);
  p.doc.dispatchEvent(new Event('scroll'));
  overlay.hide();
  assert.equal(p.flush(), 0);

  overlay.show(p.video);
  assert(overlay.host.isConnected);
  assert(p.onTop());
  assert.deepEqual(p.listeners(), listening);
  overlay.hide();
});

test('show with another video anchors to it', () => {
  const p = page();
  p.overlay.show(p.video);
  assert.equal(p.left(), '108px');
  assert.equal(p.top(), '58px');
  const other = new p.Element('video');
  p.rect = {left: 300, top: 200, width: 320, height: 180};
  p.overlay.show(other);
  assert.equal(p.left(), '308px');
  assert.equal(p.top(), '208px');
  assert.deepEqual(p.listeners(), ['fullscreenchange', 'resize', 'resize', 'scroll', 'toggle']);
  p.overlay.hide();
});

test('update fills the rows, writes only changed text, and hides rows without data', () => {
  const p = page();
  p.overlay.show(p.video);
  p.overlay.update(full);
  assert.deepEqual(p.rows(), {
    statsStatus: 'effectActive',
    statsScreen: 'statsScreenVideo',
    statsPicture: 'statsPictureInterpolated',
    statsFrameRate: '23.98 → 48 fps · statsTarget(71.93) · ×2 · statsSpeed(1.5)',
    statsDisplay: '240 Hz',
    statsResolution: '1920 × 1080 · statsShown(3840 × 2160) · statsModelInput(1920 × 1088) · statsFlowLevel(1,3)',
    statsModel: 'Practical-RIFE v4.25 · WebGPU · FP16',
    outputMode: 'outputCanvasVideo',
    statsInterpolation: 'msPerFrame(4.3) · statsGpuP90(6.0)',
    statsFrames: `statsGenerated(${n(1200)}) · statsSubmitted(${n(2400)}) · statsPresented(${n(2390)}) · statsDropped(3) · ` +
      'statsSkipped(1) · statsQueue(2)',
    statsDelay: 'statsLag(12) · statsLead(42)'
  });
  const values = [...p.overlay.host.shadowRoot.all()].filter(el => el.tagName === 'dd');
  const writes = () => values.reduce((sum, el) => sum + el.writes, 0);
  const before = writes();
  p.overlay.update({...full});
  assert.equal(writes(), before);
  p.overlay.update({...full, generated: 1201});
  assert.equal(writes(), before + 1);

  // Original playback, because of a blocker: the reason is on the picture row.
  p.overlay.update({kind: 'running', covering: false, blocker: 'toolbarControls', screen: 'player',
    inputFps: 30, outputFps: NaN, passThrough: 'speed', targetFps: 30, playbackRate: 1, steps: 0,
    outputMode: 'compatibility', codec: 'avc1.42e02a', outputFallback: 'fallbackCanvasFailed', hdr: true});
  assert.deepEqual(p.rows(), {
    statsStatus: 'effectOriginal',
    statsScreen: 'statsScreenPlayer',
    statsPicture: 'statsPictureOriginal · toolbarControls',
    statsFrameRate: '30 fps · statsPassThrough',
    statsDisplay: null,
    statsResolution: 'HDR',
    statsModel: null,
    outputMode: 'outputCompatibility(avc1.42e02a) · fallbackCanvasFailed',
    statsInterpolation: null,
    statsFrames: null,
    statsDelay: null
  });
  const picture = values[2];
  assert.equal(picture.getAttribute('data-state'), 'off');
  // A playback state that predates the blocker field explains a running original as before.
  p.overlay.update({kind: 'running', visible: false});
  assert.equal(p.rows().statsPicture, 'statsPictureOriginal · originalControlsShown');
  p.overlay.update({kind: 'original', detail: 'liveStream'});
  assert.equal(p.rows().statsStatus, 'effectOriginal · liveStream');
  assert.equal(p.rows().statsPicture, 'statsPictureOriginal');
  p.overlay.hide();
});

test('the model row only reports active RIFE optimizations, including recovery and single-intermediate playback', () => {
  for (const locale of ['ko', 'en']) {
    const p = page({locale}), t = messages(locale);
    const model = [full.modelName, full.backendName, full.precision].join(' · ');
    const check = (level, shared, settings) => {
      p.overlay.update({...full, rifeOptimizationLevel: level, rifeSharedMotion: shared});
      const expected = settings ? [model, t('rifeAutoOptimize'), ...settings.map(key => t(key))].join(' · ') : model;
      assert.equal(p.rows()[t('statsModel')], expected);
    };
    check(0, false, ['statsRifeAllOn']);
    check(1, true, ['statsRifeSharedMotion']);
    check(2, true, ['statsRifeSharedMotion', 'statsRifeOverlayOff']);
    check(3, true, ['statsRifeSharedMotion', 'statsRifeOverlayOff', 'statsRifeDetectionOff']);
    check(3, false, ['statsRifeOverlayOff', 'statsRifeDetectionOff']);
    check(2, false, ['statsRifeOverlayOff']);
    check(0, false, ['statsRifeAllOn']);
    for (const level of [null, undefined, -1, 4, '1', 1.5]) check(level, true);
    p.overlay.update({...full, passThrough: 'speed', rifeOptimizationLevel: 1});
    assert.equal(p.rows()[t('statsModel')], model);
    p.overlay.update({...full, kind: 'warming', rifeOptimizationLevel: 1});
    assert.equal(p.rows()[t('statsModel')], model);
  }
});

test('number rows break only between segments, and sentences still wrap at their own spaces', () => {
  const p = page();
  p.overlay.show(p.video);
  const separator = ' · ';
  p.overlay.update({...full, modelName: 'Practical RIFE v4.25'});
  const raw = p.rawRows();
  for (const key of ['statsFrameRate', 'statsDisplay', 'statsResolution', 'statsModel', 'statsInterpolation', 'statsFrames', 'statsDelay']) {
    const segments = raw[key].split(separator);
    // The only ordinary spaces are the breakable ones after each dot.
    assert.equal(raw[key].split(' ').length, segments.length, key);
    for (const segment of segments) assert(!segment.includes(' '), `${key}: ${segment}`);
  }
  assert.equal(raw.statsModel, 'Practical RIFE v4.25 · WebGPU · FP16');
  assert.equal(raw.statsDisplay, '240 Hz');

  const sentence = 'The video is drawn by the page itself';
  p.overlay.update({kind: 'original', detail: sentence, covering: false, blocker: sentence,
    modelName: 'RIFE', engineFallback: sentence, outputMode: 'lowLatency', outputFallback: sentence});
  const text = p.rawRows();
  assert.equal(text.statsStatus, 'effectOriginal' + separator + sentence);
  assert.equal(text.statsPicture, 'statsPictureOriginal' + separator + sentence);
  assert.equal(text.statsModel, 'RIFE' + separator + sentence);
  assert.equal(text.outputMode, 'outputDirectFrames' + separator + sentence);
  p.overlay.hide();
});

test('the picture row says interpolated only while interpolated frames cover the video', () => {
  const p = page();
  p.overlay.show(p.video);
  const picture = () => [p.rows().statsPicture,
    [...p.overlay.host.shadowRoot.all()].filter(el => el.tagName === 'dd')[2].getAttribute('data-state')];
  // A high speed: the output still covers the video, but passes the originals through.
  p.overlay.update({...full, kind: 'original', detail: 'speedOriginal', covering: true, visible: true, passThrough: 'speed'});
  assert.deepEqual(picture(), ['statsPictureOriginal · statsPassThrough', 'off']);
  assert.equal(p.rows().statsStatus, 'effectOriginal · speedOriginal');
  // macOS can show the page's original directly, with no output covering it.
  p.overlay.update({kind: 'original', covering: false, blocker: '', passThrough: 'speed', inputFps: 30, playbackRate: 2});
  assert.deepEqual(picture(), ['statsPictureOriginal · statsPassThrough', 'off']);
  assert.equal(p.rows().statsDelay, null);
  // Running and covering, yet passing through: still the originals.
  p.overlay.update({...full, passThrough: 'overload'});
  assert.deepEqual(picture(), ['statsPictureOriginal · statsPassThrough', 'off']);
  // Covering, not running, nothing passed through: original, without a reason.
  p.overlay.update({kind: 'warming', covering: true, blocker: undefined});
  assert.deepEqual(picture(), ['statsPictureOriginal', 'off']);
  p.overlay.update(full);
  assert.deepEqual(picture(), ['statsPictureInterpolated', 'on']);
  p.overlay.hide();
});

test('HDR is named only when the video is known to be HDR, and the delay row says what each number is', () => {
  const p = page();
  const resolution = hdr => { p.overlay.update({width: 1920, height: 1080, hdr}); return p.rows().statsResolution; };
  assert.equal(resolution(true), '1920 × 1080 · HDR');
  // false is also "not probed yet".
  assert.equal(resolution(false), '1920 × 1080');
  assert.equal(resolution(undefined), '1920 × 1080');
  // The delay behind the audio first, then the part of it that pacing holds; lateMs only tunes that.
  p.overlay.update({lagMs: 76.4, leadMs: 62.2, lateMs: 56});
  assert.equal(p.rows().statsDelay, 'statsLag(76) · statsLead(62)');
  p.overlay.update({lateMs: 56});
  assert.equal(p.rows().statsDelay, null);
  // The compatibility output has no pacing wait.
  p.overlay.update({lagMs: 0});
  assert.equal(p.rows().statsDelay, 'statsLag(0)');
});

test('an empty or broken snapshot hides the rows without throwing', () => {
  const p = page();
  for (const snapshot of [undefined, null, {}, 'x']) p.overlay.update(snapshot);
  assert(Object.values(p.rows()).every(value => value === null));
  p.overlay.show(p.video);
  const odd = {kind: 'mystery', detail: 5, inputFps: NaN, outputFps: Infinity, targetFps: null, steps: 1.5,
    playbackRate: NaN, refreshHz: -1, width: NaN, height: 1080, shownWidth: 0, modelName: 7, gpuFrames: null,
    interpolationMs: undefined, generated: -3, queue: NaN, leadMs: NaN, flowLevel: 2, flowLevels: undefined,
    screen: 'elsewhere', covering: null, visible: undefined};
  p.overlay.update(odd);
  // Only what the overlay can tell itself: the page is not fullscreen.
  assert.deepEqual(Object.entries(p.rows()).filter(([, value]) => value !== null),
    [['statsScreen', 'statsScreenWindow']]);
  p.doc.fullscreenElement = p.video;
  p.overlay.update({});
  assert.equal(p.rows().statsScreen, 'statsScreenVideo');
  p.doc.fullscreenElement = p.video.parentNode;
  p.overlay.update({});
  assert.equal(p.rows().statsScreen, 'statsScreenPlayer');
  p.overlay.hide();
});

test('the close button calls onClose and keeps the press from the player', () => {
  const p = page();
  p.overlay.show(p.video);
  const button = p.created.find(el => el.tagName === 'button');
  let reached = 0;
  for (const type of ['pointerdown', 'click', 'keydown']) {
    const e = new Event(type, {bubbles: true});
    button.dispatchEvent(e);
    reached += e.cancelBubble ? 0 : 1;
  }
  assert.equal(p.closes, 1);
  assert.equal(reached, 0);
  p.overlay.hide();
});

test('the panel goes back on top when fullscreen changes or another popover opens, without looping', () => {
  const p = page();
  p.overlay.show(p.video);
  // A player container entering fullscreen joins the top layer above the panel.
  p.cover();
  assert(!p.onTop());
  p.doc.dispatchEvent(new Event('fullscreenchange'));
  assert(p.onTop());
  // The output's popover opens above a fullscreen <video>.
  const output = p.cover();
  p.doc.dispatchEvent(Object.assign(new Event('toggle'), {newState: 'open'}));
  assert(p.onTop());
  // A closing popover, a <details> toggle and the panel's own toggles change nothing.
  p.cover();
  p.doc.dispatchEvent(Object.assign(new Event('toggle'), {newState: 'closed'}));
  p.doc.dispatchEvent(new Event('toggle'));
  p.overlay.host.dispatchEvent(Object.assign(new Event('toggle'), {newState: 'open'}));
  assert(!p.onTop());
  p.topLayer.pop();
  // Something that reopens above the panel each time: three raises in a burst, then none until the next update.
  const reopen = () => {
    p.topLayer.splice(p.topLayer.indexOf(output), 1);
    p.cover(output);
    p.doc.dispatchEvent(Object.assign(new Event('toggle'), {newState: 'open'}));
    return p.onTop();
  };
  p.now += 2001;
  let raises = 0;
  for (let i = 0; i < 6; i++) raises += reopen() ? 1 : 0;
  assert.equal(raises, 3);
  assert(!p.onTop());
  // The update after the burst raises once, and the panel ends on top: it never gives up for good.
  p.overlay.update({});
  assert(p.onTop());
  p.overlay.update({});
  assert(p.onTop());
  // Still within the same two seconds: the next popover leaves it to the next update again.
  assert.equal(reopen(), false);
  p.overlay.update({});
  assert(p.onTop());
  // A new window allows raises again at once.
  p.now += 2001;
  assert.equal(reopen(), true);
  p.overlay.hide();
});

test('update raises a covered panel once, and hides the close button if that does not help', () => {
  const p = page();
  p.overlay.show(p.video);
  p.overlay.update(full);
  assert.equal(p.points.length, 1);
  // The close button is near the panel's top-right corner.
  assert.deepEqual(p.points[0], [108 + 240 - 13, 58 + 13]);
  assert.deepEqual(p.roots, [p.doc]);
  const dialog = p.cover();
  p.hit = dialog;
  const rects = p.rects;
  p.overlay.update(full);
  assert(p.onTop());
  assert.equal(p.rects, rects + 1);
  assert.equal(p.points.length, 2);
  assert.equal(p.button().hidden, false);
  // The site's modal keeps the panel out of reach: no further raises, and no button that passes its click on.
  p.cover(dialog);
  p.overlay.update(full);
  assert.equal(p.button().hidden, true);
  assert.equal(p.points.length, 3);
  // A hidden button takes no hit test, so none is made.
  p.hit = undefined;
  p.overlay.update(full);
  p.overlay.update(full);
  assert(!p.onTop());
  assert.equal(p.points.length, 3);
  assert.equal(p.button().hidden, true);
  // A fullscreen change shows it again and tries again.
  p.doc.dispatchEvent(new Event('fullscreenchange'));
  assert(p.onTop());
  assert.equal(p.button().hidden, false);
  p.flush();
  p.hit = dialog;
  p.cover(dialog);
  p.overlay.update(full);
  assert(p.onTop());
  p.overlay.update(full);
  assert.equal(p.button().hidden, true);
  // So does another video.
  p.overlay.show(new p.Element('video'));
  assert.equal(p.button().hidden, false);
  p.overlay.hide();
});

test('a close button hidden for a cover comes back once the cover is gone, testing only now and then', () => {
  const p = page();
  p.overlay.show(p.video);
  p.overlay.update(full);
  const dialog = p.cover();
  p.hit = dialog;
  p.overlay.update(full);
  p.cover(dialog);
  p.overlay.update(full);
  assert.equal(p.button().hidden, true);
  // The cover stays: one hit test every ten updates, no raise, and the button hidden after each.
  const raises = () => p.topLayer.filter(el => el === p.overlay.host).length;
  for (let round = 0; round < 2; round++) {
    const points = p.points.length, rects = p.rects, layer = [...p.topLayer];
    for (let i = 0; i < 9; i++) p.overlay.update(full);
    assert.equal(p.points.length, points);
    p.overlay.update(full);
    assert.equal(p.points.length, points + 1);
    assert.equal(p.rects, rects + 10);
    assert.deepEqual(p.topLayer, layer);
    assert.equal(raises(), 1);
    assert.equal(p.button().hidden, true);
  }
  // The cover goes: within the next ten updates the button is back, and stays.
  p.topLayer.splice(p.topLayer.indexOf(dialog), 1);
  p.hit = undefined;
  let back = 0;
  for (let i = 0; i < 10 && p.button().hidden; i++) { p.overlay.update(full); back = i + 1; }
  assert.equal(p.button().hidden, false);
  assert(back <= 10);
  const points = p.points.length;
  p.overlay.update(full);
  p.overlay.update(full);
  assert.equal(p.button().hidden, false);
  // Shown again, the button is tested on every update as before.
  assert.equal(p.points.length, points + 2);
  p.overlay.hide();
});

test('the root element or the body fullscreen keeps a working close button', () => {
  const p = page();
  p.overlay.show(p.video);
  const root = p.doc.documentElement;
  p.fullscreen(root);
  assert.equal(p.home(), root);
  assert(p.onTop());
  assert.equal(p.button().hidden, false);
  const points = p.points.length;
  p.overlay.update(full);
  p.overlay.update(full);
  assert.equal(p.points.length, points + 2);
  assert.equal(p.roots.at(-1), p.doc);
  p.fullscreen(null);
  const body = new p.Element('body');
  root.append(body);
  p.doc.body = body;
  p.fullscreen(body);
  assert.equal(p.home(), body);
  assert(p.onTop());
  assert.equal(p.button().hidden, false);
  p.overlay.update(full);
  p.overlay.update(full);
  assert.equal(p.points.length, points + 4);
  assert.equal(p.button().hidden, false);
  p.fullscreen(null);
  assert.equal(p.home(), root);
  assert.equal(p.button().hidden, false);
  p.overlay.hide();
});

test('a fullscreen element where the host does not render still hides the close button, and is never retested', () => {
  const p = page();
  const player = p.video.parentNode;
  p.overlay.show(p.video);
  // The body, as an element that does not render the host: back to the root, without a button.
  const body = new p.Element('body');
  p.doc.documentElement.append(body);
  p.unslotted = body;
  p.fullscreen(body);
  assert.equal(p.home(), p.doc.documentElement);
  assert.equal(p.button().hidden, true);
  // Even the root element itself, once it did not render the host.
  p.fullscreen(player);
  assert.equal(p.home(), player);
  p.unslotted = p.doc.documentElement;
  p.fullscreen(p.doc.documentElement);
  assert.equal(p.home(), p.doc.documentElement);
  assert.equal(p.button().hidden, true);
  // A button hidden for where the host lives takes no hit test, however long it waits.
  const points = p.points.length;
  for (let i = 0; i < 25; i++) p.overlay.update(full);
  assert.equal(p.points.length, points);
  assert.equal(p.button().hidden, true);
  p.overlay.hide();
});

test('a close button hidden for a fullscreen <video> is never retested, even after a cover', () => {
  const p = page();
  p.overlay.show(p.video);
  p.overlay.update(full);
  const dialog = p.cover();
  p.hit = dialog;
  p.overlay.update(full);
  p.cover(dialog);
  p.overlay.update(full);
  assert.equal(p.button().hidden, true);
  p.fullscreen(p.video);
  assert.equal(p.button().hidden, true);
  p.hit = undefined;
  const points = p.points.length;
  for (let i = 0; i < 25; i++) p.overlay.update(full);
  assert.equal(p.points.length, points);
  assert.equal(p.button().hidden, true);
  p.overlay.hide();
});

test('in a fullscreen player the host lives inside it, and goes back to the document after', () => {
  const p = page();
  const player = p.video.parentNode;
  p.overlay.show(p.video);
  assert.equal(p.home(), p.doc.documentElement);
  p.fullscreen(player);
  // Moved inside the fullscreen element, shown again, on top of it, with a close button that works.
  assert.equal(p.home(), player);
  assert(p.overlay.host.open);
  assert(p.onTop());
  assert.equal(p.button().hidden, false);
  // The hit test asks the host's own root.
  p.overlay.update(full);
  assert.equal(p.roots.at(-1), p.doc);
  // Updates leave it there.
  p.overlay.update(full);
  assert.equal(p.home(), player);
  assert.equal(player.children.filter(el => el === p.overlay.host).length, 1);
  // Another element of the page becomes fullscreen.
  const other = new p.Element('section');
  p.doc.documentElement.append(other);
  p.fullscreen(other);
  assert.equal(p.home(), other);
  assert(p.onTop());
  p.fullscreen(null);
  assert.equal(p.home(), p.doc.documentElement);
  assert(p.overlay.host.open);
  assert.equal(p.button().hidden, false);
  // hide() takes the host from wherever it lives.
  p.fullscreen(player);
  p.overlay.hide();
  assert.equal(p.overlay.host.isConnected, false);
  assert(!player.children.includes(p.overlay.host));
  assert.deepEqual(p.topLayer.filter(el => el === p.overlay.host), []);
  assert.deepEqual(p.listeners(), []);
});

test('a fullscreen <video> or replaced element keeps the host in the document, without a close button', () => {
  const p = page();
  p.overlay.show(p.video);
  p.fullscreen(p.video);
  assert.equal(p.home(), p.doc.documentElement);
  assert(p.onTop());
  assert.equal(p.button().hidden, true);
  // No hit test: nothing in the panel takes a click.
  const points = p.points.length;
  p.overlay.update(full);
  p.overlay.update(full);
  assert.equal(p.points.length, points);
  assert.equal(p.rows().statsScreen, 'statsScreenVideo');
  for (const tag of ['IFRAME', 'CANVAS', 'IMG']) {
    const el = new p.Element(tag);
    p.doc.documentElement.append(el);
    p.fullscreen(el);
    assert.equal(p.home(), p.doc.documentElement, tag);
    assert.equal(p.button().hidden, true, tag);
  }
  p.fullscreen(null);
  assert.equal(p.button().hidden, false);
  p.overlay.hide();
});

test('a fullscreen shadow host takes the host into its open shadow root, or leaves it in the document', () => {
  const p = page();
  p.overlay.show(p.video);
  // A player whose open shadow root holds the fullscreen element: the innermost one is the home.
  const outer = new p.Element('my-player'), shadow = outer.attachShadow({mode: 'open'});
  const inner = new p.Element('div');
  shadow.append(inner);
  p.doc.documentElement.append(outer);
  shadow.fullscreenElement = inner;
  p.fullscreen(outer);
  assert.equal(p.home(), inner);
  assert.equal(p.button().hidden, false);
  // Its hit test asks the shadow root, which returns the host rather than the player.
  p.overlay.update(full);
  p.overlay.update(full);
  assert.equal(p.roots.at(-1), shadow);
  assert(p.onTop());
  assert.equal(p.button().hidden, false);
  // The shadow host itself fullscreen: into its open shadow root.
  shadow.fullscreenElement = null;
  p.fullscreen(outer);
  assert.equal(p.home(), shadow);
  assert(p.overlay.host.isConnected);
  assert(p.onTop());
  assert.equal(p.button().hidden, false);
  // A shadow host with a closed root that does not slot the panel: it does not render there.
  const closed = new p.Element('closed-player');
  closed.attachShadow({mode: 'closed'});
  p.doc.documentElement.append(closed);
  p.unslotted = closed;
  p.fullscreen(closed);
  assert.equal(p.home(), p.doc.documentElement);
  assert(p.overlay.host.open);
  assert.equal(p.button().hidden, true);
  // And it stays out of it on later updates.
  p.overlay.update(full);
  assert.equal(p.home(), p.doc.documentElement);
  p.fullscreen(null);
  assert.equal(p.button().hidden, false);
  p.overlay.hide();
  assert.equal(p.overlay.host.isConnected, false);
});

test('the panel follows the video, kept inside the viewport, through one frame per burst of scrolling', () => {
  const p = page();
  p.overlay.show(p.video);
  for (let i = 0; i < 3; i++) p.doc.dispatchEvent(new Event('scroll'));
  p.win.dispatchEvent(new Event('resize'));
  assert.equal(p.frames.length, 1);
  // Scrolled so the video's corner is above and left of the viewport.
  p.rect = {left: -200, top: -100, width: 1280, height: 720};
  assert.equal(p.flush(), 1);
  assert.equal(p.left(), '4px');
  assert.equal(p.top(), '4px');
  // A corner too near the right and bottom edges.
  p.rect = {left: 1200, top: 650, width: 640, height: 360};
  p.viewport.dispatchEvent(new Event('resize'));
  p.flush();
  assert.equal(p.left(), 1280 - 240 - 4 + 'px');
  assert.equal(p.top(), 720 - 180 - 4 + 'px');
  assert.equal(p.overlay.host.style.getPropertyValue('visibility'), 'visible');
  // A video entirely off screen takes the panel with it.
  p.rect = {left: 0, top: 900, width: 640, height: 360};
  p.overlay.update({});
  assert.equal(p.overlay.host.style.getPropertyValue('visibility'), 'hidden');
  p.overlay.hide();
});
