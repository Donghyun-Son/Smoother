'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');

const presentation = readFileSync(join(__dirname, '..', 'presentation.js'), 'utf8');

// Inline styles keep both the properties set one by one and those written as cssText.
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

// A page with one source <video> in a player and as many text tracks as a test adds.
// The DOM double keeps children in order.
function page({videoWidth = 1920, videoHeight = 1080, parsed = false} = {}) {
  const created = [];
  const element = tagName => {
    const attributes = new Map();
    const el = Object.assign(new EventTarget(), {
      tagName, style: style(), parentNode: null, children: [],
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute: name => attributes.get(name) ?? null,
      removeAttribute(name) { attributes.delete(name); },
      hasAttribute: name => attributes.has(name),
      attachShadow() { return (this.shadowRoot = element('#shadow-root')); },
      getBoundingClientRect: () => ({left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360}),
      matches: () => false,
      remove() { this.parentNode = null; }
    });
    if (tagName === 'video') el.addTextTrack = kind => (el.track = {kind, mode: 'disabled', cues: [],
      addCue(cue) { this.cues.push(cue); }, removeCue(cue) { this.cues.splice(this.cues.indexOf(cue), 1); }});
    created.push(el);
    return el;
  };
  const css = {width: '640px', height: '360px', boxSizing: 'border-box', visibility: 'visible', display: 'block',
    position: 'relative', opacity: '1', objectFit: 'contain', objectPosition: '50% 50%', getPropertyValue: () => ''};
  const win = Object.assign(new EventTarget(), {getComputedStyle: () => css, requestAnimationFrame: () => 1,
    cancelAnimationFrame() {}});
  const doc = Object.assign(new EventTarget(), {createElement: element, defaultView: win});
  const player = element('div');
  const tracks = [];
  const textTracks = Object.assign(new EventTarget(), {*[Symbol.iterator]() { yield* tracks; }});
  let host = null;
  const source = Object.assign(element('video'), {
    ownerDocument: doc, isConnected: true, parentNode: player, parentElement: player, slot: '', textTracks,
    offsetLeft: 0, offsetTop: 0, offsetWidth: 640, offsetHeight: 360, videoWidth, videoHeight,
    getRootNode: () => doc, after(node) { node.parentNode = player; host = node; }
  });
  // With parsed, cues come back from getCueAsHTML as a fragment, as Chrome parses WebVTT markup.
  class VTTCue {
    constructor(start, end, text) { Object.assign(this, {start, end, text}); }
    getCueAsHTML() { return {fragment: this.text}; }
  }
  if (!parsed) delete VTTCue.prototype.getCueAsHTML;
  const context = {
    AbortController, performance: {now: () => 0}, VTTCue,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }
  };
  runInNewContext(presentation, context);
  const p = {
    source, css, tracks, created,
    get host() { return host; },
    create: (...options) => context.NativeRifePresentation.create(source, () => {}, {blocked: false}, ...options),
    // Add a text track to the source, showing unless another mode is given.
    track(mode = 'showing') {
      const track = Object.assign(new EventTarget(), {mode, activeCues: []});
      tracks.push(track);
      textTracks.dispatchEvent(new Event('addtrack'));
      return track;
    },
    // Make cues active on a track, as plain text or cue objects with settings, and fire its cuechange.
    cues(track, ...cues) {
      track.activeCues = cues.map(cue => typeof cue === 'string' ? {text: cue} : cue);
      track.dispatchEvent(new Event('cuechange'));
    },
  };
  return p;
}

const shown = element => [element.style.getPropertyValue('display'), element.style.getPropertyPriority('display')];

test('a view without the canvas option has only its <video>, as before', () => {
  for (const options of [[], [{}], [{canvas: false}]]) {
    const p = page(), view = p.create(...options), track = p.track();
    assert.deepEqual(p.host.shadowRoot.children, [view.video]);
    assert.equal(view.canvas, null);
    // Captions mirror onto the <video>, so they do not keep the view from covering the source.
    p.cues(track, 'Hello');
    view.show();
    assert.equal(view.blockedBy, null);
    assert.equal(view.visible, true);
    assert.deepEqual(view.video.track.cues.map(cue => cue.text), ['Hello']);
    view.close();
  }
});

test('a view with a canvas keeps it hidden beside the <video>, which shows the picture and the captions', () => {
  const p = page(), view = p.create({canvas: true}), track = p.track();
  assert.deepEqual(p.host.shadowRoot.children, [view.video, view.canvas]);
  assert.equal(view.canvas.tagName, 'canvas');
  assert.equal(view.canvas.getAttribute('data-native-rife-output'), '');
  assert.match(view.canvas.style.cssText, /display:none/);
  assert.deepEqual(shown(view.video), ['', '']);
  p.cues(track, 'Hello');
  view.show();
  assert.equal(view.blockedBy, null);
  assert.equal(view.visible, true);
  assert.deepEqual(view.video.track.cues.map(cue => cue.text), ['Hello']);
  view.close();
  assert.equal(view.visible, false);
});

test('cues that cannot be read leave the original visible', () => {
  for (const options of [{}, {canvas: true}]) {
    const p = page(), view = p.create(options), track = p.track();
    view.show();
    p.cues(track, {data: new ArrayBuffer(4)});
    assert.equal(view.blockedBy, 'captions');
    assert.equal(view.visible, false);
    p.cues(track, 'Readable');
    assert.equal(view.blockedBy, null);
    assert.equal(view.visible, true);
    view.close();
  }
});
