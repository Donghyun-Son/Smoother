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
// The DOM double keeps children in order, so a test can read what the caption layer draws.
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
    // The canvas view's caption layer, found in the shadow root.
    layer() { return host.shadowRoot.children.find(child => child.hasAttribute('data-native-rife-captions')); }
  };
  return p;
}

// One declaration of an element's inline style, written with cssText or set on its own.
function declared(element, name) {
  const value = element.style.getPropertyValue(name);
  if (value) return value;
  const match = new RegExp('(?:^|;)\\s*' + name + '\\s*:\\s*([^;]*)').exec(element.style.cssText);
  return match ? match[1].trim() : '';
}
const text = node => typeof node === 'string' ? node : node.fragment ?? node.children.map(text).join('');

// What the caption layer draws: per column, its direction and spacer, then each row's box and text.
function drawn(p) {
  return p.layer().children.map(column => {
    const rows = column.children.filter(child => child.children.length);
    const spacer = column.children.find(child => !child.children.length);
    return {
      direction: declared(column, 'flex-direction'), spacer: spacer && declared(spacer, 'flex').split(' ')[2],
      rows: rows.map(row => ({left: declared(row, 'margin-left'), width: declared(row, 'width'),
        align: declared(row, 'text-align'), text: text(row), ...(declared(row, 'transform') &&
          {transform: declared(row, 'transform')})}))
    };
  });
}
const shown = element => [element.style.getPropertyValue('display'), element.style.getPropertyPriority('display')];

test('a view without a surface option has only its <video>, as before', () => {
  for (const options of [[], [{}], [{surface: 'video'}]]) {
    const p = page(), view = p.create(...options), track = p.track();
    assert.deepEqual(p.host.shadowRoot.children, [view.video]);
    assert.equal(view.canvas, null);
    assert.equal(view.surface, 'video');
    assert.deepEqual(shown(view.video), ['', '']);
    view.setSurface('canvas');
    assert.equal(view.surface, 'video');
    assert.deepEqual(shown(view.video), ['', '']);
    // Captions mirror onto the <video>, so they do not keep the view from covering the source.
    p.cues(track, 'Hello');
    view.show();
    assert.equal(view.blockedBy, null);
    assert.equal(view.visible, true);
    assert.deepEqual(view.video.track.cues.map(cue => cue.text), ['Hello']);
    view.close();
  }
});

test('a canvas view shows its canvas, styled like the <video>, and switches to the <video> for a fallback', () => {
  const p = page(), view = p.create({surface: 'canvas'}), track = p.track(), layer = p.layer();
  assert.equal(view.canvas.tagName, 'canvas');
  assert.equal(view.canvas.style.cssText, view.video.style.cssText);
  assert.equal(view.canvas.getAttribute('data-native-rife-output'), '');
  assert.equal(view.surface, 'canvas');
  assert.deepEqual(shown(view.canvas), ['block', 'important']);
  assert.deepEqual(shown(view.video), ['none', 'important']);
  assert.deepEqual(shown(layer), ['block', 'important']);
  for (const surface of [view.video, view.canvas]) {
    assert.equal(surface.style.getPropertyValue('object-fit'), 'contain');
    assert.equal(surface.style.getPropertyValue('object-position'), '50% 50%');
  }
  p.css.objectFit = 'cover';
  p.css.objectPosition = '0% 100%';
  view.position();
  for (const surface of [view.video, view.canvas]) {
    assert.equal(surface.style.getPropertyValue('object-fit'), 'cover');
    assert.equal(surface.style.getPropertyValue('object-position'), '0% 100%');
  }
  view.show();
  assert.equal(view.visible, true);

  // Readable cues are drawn over either surface, so they never uncover the original.
  p.cues(track, 'Hello');
  assert.equal(view.blockedBy, null);
  assert.equal(view.visible, true);
  view.setSurface('video');
  assert.equal(view.surface, 'video');
  assert.deepEqual(shown(view.video), ['block', 'important']);
  assert.deepEqual(shown(view.canvas), ['none', 'important']);
  // Over the <video>, its mirrored track shows the cue, so the layer hides.
  assert.deepEqual(shown(layer), ['none', 'important']);
  assert.equal(view.blockedBy, null);
  assert.equal(view.visible, true);
  view.setSurface('canvas');
  assert.equal(view.surface, 'canvas');
  assert.deepEqual(shown(view.canvas), ['block', 'important']);
  assert.deepEqual(shown(view.video), ['none', 'important']);
  assert.deepEqual(shown(layer), ['block', 'important']);
  assert.equal(view.blockedBy, null);
  p.cues(track);
  assert.equal(view.blockedBy, null);
  assert.equal(view.visible, true);
  view.setSurface('other');
  assert.equal(view.surface, 'canvas');
  view.close();
  assert.equal(view.visible, false);
});

test('readable cues over the canvas appear in its caption layer, and on the <video> for a fallback', () => {
  const p = page(), view = p.create({surface: 'canvas'}), track = p.track();
  const layer = p.layer();
  assert.deepEqual(p.host.shadowRoot.children, [view.video, view.canvas, layer]);
  assert.equal(declared(layer, 'pointer-events'), 'none');
  view.show();
  p.cues(track, 'Hello\nthere');
  assert.equal(view.visible, true);
  assert.deepEqual(drawn(p), [{direction: 'column-reverse', spacer: undefined,
    rows: [{left: '0%', width: '100%', align: 'center', text: 'Hello\nthere'}]}]);
  // The <video> keeps its own copy for a fallback to it.
  assert.deepEqual(view.video.track.cues.map(cue => cue.text), ['Hello\nthere']);
  assert.equal(view.video.track.mode, 'showing');
  view.close();
});

test('cues that cannot be read still leave the original visible, over either surface', () => {
  for (const surface of ['canvas', 'video']) {
    const p = page(), view = p.create({surface}), track = p.track();
    view.show();
    p.cues(track, {data: new ArrayBuffer(4)});
    assert.equal(view.blockedBy, 'captions', surface);
    assert.equal(view.visible, false);
    p.cues(track, 'Readable');
    assert.equal(view.blockedBy, null, surface);
    assert.equal(view.visible, true);
    // A showing track without a list of active cues cannot be read either.
    const other = p.track();
    other.activeCues = null;
    p.cues(track, 'Readable');
    assert.equal(view.blockedBy, 'captions', surface);
    p.tracks.pop();
    p.source.textTracks.dispatchEvent(new Event('removetrack'));
    assert.equal(view.blockedBy, null, surface);
    view.close();
  }
});

test('the caption layer follows cue changes, several cues and track modes', () => {
  const p = page(), view = p.create({surface: 'canvas'}), track = p.track();
  view.show();
  p.cues(track, 'First');
  assert.deepEqual(drawn(p).flatMap(column => column.rows.map(row => row.text)), ['First']);
  p.cues(track, 'Second');
  assert.deepEqual(drawn(p).flatMap(column => column.rows.map(row => row.text)), ['Second']);
  // Automatic lines stack from the bottom, so the first cue comes first in a reversed column.
  const second = p.track();
  p.cues(second, 'Third');
  assert.deepEqual(drawn(p), [{direction: 'column-reverse', spacer: undefined, rows: [
    {left: '0%', width: '100%', align: 'center', text: 'Second'},
    {left: '0%', width: '100%', align: 'center', text: 'Third'}]}]);
  // A hidden track is not drawn.
  second.mode = 'hidden';
  p.source.textTracks.dispatchEvent(new Event('change'));
  assert.deepEqual(drawn(p).flatMap(column => column.rows.map(row => row.text)), ['Second']);
  p.cues(track);
  assert.deepEqual(p.layer().children, []);
  assert.deepEqual(view.video.track.cues, []);
  assert.equal(view.visible, true);
  view.close();
});

test('cue settings place the text where Chrome would', () => {
  const p = page(), view = p.create({surface: 'canvas'}), track = p.track();
  const place = cue => { p.cues(track, {text: 'x', ...cue}); return drawn(p)[0]; };
  const row = (left, width, align = 'center') => ({left: left + '%', width: width + '%', align, text: 'x'});
  // Line numbers count down from the top, negative ones up from the bottom, in steps of 1.2 em.
  assert.deepEqual(place({line: 0}), {direction: 'column', spacer: '0em', rows: [row(0, 100)]});
  assert.deepEqual(place({line: 2}), {direction: 'column', spacer: '2.4em', rows: [row(0, 100)]});
  assert.deepEqual(place({line: -1}), {direction: 'column-reverse', spacer: '0em', rows: [row(0, 100)]});
  assert.deepEqual(place({line: -3}), {direction: 'column-reverse', spacer: '2.4em', rows: [row(0, 100)]});
  // Without snapping, the line is a percentage of the height, from the top unless aligned at its end.
  assert.deepEqual(place({line: 50, snapToLines: false}), {direction: 'column', spacer: '50%', rows: [row(0, 100)]});
  assert.deepEqual(place({line: 90, snapToLines: false, lineAlign: 'end'}),
    {direction: 'column-reverse', spacer: '10%', rows: [row(0, 100)]});
  assert.deepEqual(place({line: 40, snapToLines: false, lineAlign: 'center'}),
    {direction: 'column', spacer: '40%', rows: [{...row(0, 100), transform: 'translateY(-50%)'}]});
  assert.deepEqual(place({line: 'auto', snapToLines: false}),
    {direction: 'column', spacer: '100%', rows: [row(0, 100)]});
  // Position, alignment and size set the box across the width, limited to what fits.
  assert.deepEqual(place({position: 10, align: 'start', size: 40}).rows, [row(10, 40, 'start')]);
  assert.deepEqual(place({position: 'auto', align: 'start'}).rows, [row(0, 100, 'start')]);
  assert.deepEqual(place({align: 'end'}).rows, [row(0, 100, 'end')]);
  assert.deepEqual(place({position: 80, align: 'right', size: 50}).rows, [row(30, 50, 'right')]);
  assert.deepEqual(place({size: 30}).rows, [row(35, 30)]);
  assert.deepEqual(place({position: 20, size: 100}).rows, [row(0, 40)]);
  assert.deepEqual(place({position: 70, align: 'left', size: 50}).rows, [row(70, 30, 'left')]);
  assert.deepEqual(place({position: 60, positionAlign: 'line-right', align: 'start', size: 20}).rows,
    [row(40, 20, 'start')]);
  view.close();
});

test('cue text is parsed for markup where the browser can, and drawn white on translucent black', () => {
  const p = page({parsed: true}), view = p.create({surface: 'canvas'}), track = p.track();
  p.cues(track, '<i>Hi</i>');
  const [row] = p.layer().children[0].children;
  const [box] = row.children;
  assert.deepEqual(box.children, [{fragment: '<i>Hi</i>'}]);
  assert.equal(declared(box, 'background'), 'rgba(0,0,0,0.8)');
  const layer = p.layer();
  assert.equal(declared(layer, 'color'), '#fff');
  assert.equal(declared(layer, 'white-space'), 'pre-line');
  view.close();
});

test('the caption layer covers the content box with text at 5% of the picture\'s shorter side', () => {
  const p = page();
  Object.assign(p.css, {paddingLeft: '10px', paddingTop: '4px', paddingRight: '4px', paddingBottom: '3px',
    borderLeftWidth: '1px', borderTopWidth: '1px', borderRightWidth: '1px', borderBottomWidth: '1px'});
  const view = p.create({surface: 'canvas'}), layer = p.layer();
  const box = () => ['left', 'top', 'width', 'height'].map(name => layer.style.getPropertyValue(name));
  const font = () => parseFloat(layer.style.getPropertyValue('font-size'));
  const near = (actual, expected) => assert(Math.abs(actual - expected) < 1e-9, actual + ' is not ' + expected);
  // 640 x 360 less padding and border leaves a 624 x 351 content box, which a 16:9 picture fills.
  // An absolute child starts inside the border, so only the padding offsets the layer.
  assert.deepEqual(box(), ['10px', '4px', '624px', '351px']);
  near(font(), 351 * 0.05);
  for (const name of Object.keys(p.css)) if (/^(padding|border)/.test(name)) delete p.css[name];
  view.position();
  assert.deepEqual(box(), ['0px', '0px', '640px', '360px']);
  near(font(), 18);
  // A portrait picture fitted into the box is narrower than it is high.
  Object.assign(p.source, {videoWidth: 1080, videoHeight: 1920});
  view.position();
  near(font(), 360 * 1080 / 1920 * 0.05);
  p.css.objectFit = 'cover';
  view.position();
  near(font(), 32);
  p.css.objectFit = 'fill';
  view.position();
  near(font(), 18);
  // Without a known picture size, the box stands in for it.
  Object.assign(p.source, {videoWidth: 0, videoHeight: 0});
  p.css.objectFit = 'contain';
  view.position();
  near(font(), 18);
  view.close();
});

test('closing the view stops following cues and empties its caption layer', () => {
  const p = page(), view = p.create({surface: 'canvas'}), track = p.track();
  view.show();
  p.cues(track, 'Before');
  const layer = p.layer();
  assert.equal(layer.children.length, 1);
  view.close();
  assert.equal(view.visible, false);
  assert.equal(p.host.parentNode, null);
  assert.deepEqual(layer.children, []);
  const created = p.created.length;
  p.cues(track, 'After');
  p.track();
  p.source.textTracks.dispatchEvent(new Event('change'));
  assert.deepEqual(layer.children, []);
  assert.deepEqual(view.video.track.cues.map(cue => cue.text), ['Before']);
  assert.equal(p.created.length, created);
  assert.equal(view.blockedBy, 'layout');
});
