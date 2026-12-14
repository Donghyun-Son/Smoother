'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');

function discoveryPage() {
  // TreeWalker prunes an entire branch when its filter returns FILTER_REJECT.
  function* descendants(node, filter) {
    for (const child of node.children) {
      if (filter.acceptNode(child) === 2) continue;
      yield child;
      yield* descendants(child, filter);
    }
  }
  const document = Object.assign(new EventTarget(), {
    children: [], getRootNode() { return this; },
    createTreeWalker(root, whatToShow, filter) {
      const elements = descendants(root, filter);
      return {nextNode: () => elements.next().value};
    }
  });
  let hostChecks = 0;
  const mutations = new Map(), geometry = [], listeners = [];
  const listen = document.addEventListener.bind(document);
  document.addEventListener = (type, fn, options) => { listeners.push({type, fn}); listen(type, fn, options); };
  class HTMLElement {
    constructor(name, parent) {
      this.localName = name;
      this.nodeType = 1;
      this.children = [];
      this.parentElement = parent instanceof HTMLElement ? parent : null;
      this.root = this.parentElement?.getRootNode() || parent;
      this.ownerDocument = document;
      this.isConnected = true;
      parent.children.push(this);
    }
    getRootNode() { return this.root; }
    get shadowRoot() { hostChecks++; return null; }
    matches() { return false; }
    checkVisibility({opacityProperty}) { return this.display !== 'contents' && (!opacityProperty || !this.transparent); }
  }
  class HTMLVideoElement extends HTMLElement {
    hasAttribute() { return false; }
    getBoundingClientRect() { return {left: 0, top: 0, right: 100, bottom: 100}; }
  }
  const context = {
    document, HTMLElement, HTMLVideoElement, HTMLMediaElement: {HAVE_CURRENT_DATA: 2},
    innerWidth: 500, innerHeight: 500, Node: {ELEMENT_NODE: 1},
    NodeFilter: {SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2},
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(root) { mutations.set(root, this.callback); }
      disconnect() {}
    },
    IntersectionObserver: class {
      constructor(callback) { geometry.push(entries => callback(entries, this)); }
      observe() {} unobserve() {} disconnect() {}
    },
    AbortController, setTimeout() {}, clearTimeout() {}, getComputedStyle: element => ({display: element.display})
  };
  runInNewContext(readFileSync(join(__dirname, '..', 'content/media-sites.js'), 'utf8'), context);
  return {document, HTMLElement, HTMLVideoElement, mutations, geometry, listeners,
    discovery: context.NativeRifeSites, hostChecks: () => hostChecks};
}

test('nested insertions check each shadow host once and still discover the source video', () => {
  const {document, HTMLElement, HTMLVideoElement, mutations, discovery, hostChecks} = discoveryPage();
  assert.equal(discovery.findVideo(), null);
  const records = [];
  let parent = document;
  for (let i = 0; i < 300; i++) {
    parent = new HTMLElement('div', parent);
    records.push({addedNodes: [parent], removedNodes: []});
  }
  // This video was already in the innermost div when it was inserted.
  const source = new HTMLVideoElement('video', parent);
  // A move in the same batch can mention the same node twice.
  records.push({addedNodes: [parent], removedNodes: [parent]});
  mutations.get(document)(records);
  assert.equal(discovery.findVideo(), source);
  assert.equal(hostChecks(), 300);
});

test('a video moved into a newly attached shadow root is discovered in the same batch', () => {
  const {document, HTMLElement, HTMLVideoElement, mutations, discovery} = discoveryPage();
  const host = new HTMLElement('div', document);
  assert.equal(discovery.findVideo(), null);
  const shadow = Object.assign(new EventTarget(), {host, children: []});
  const moved = new HTMLVideoElement('video', shadow);
  // The document saw the video added and removed before the shadow root had an observer.
  mutations.get(document)([{addedNodes: [moved], removedNodes: []}, {addedNodes: [], removedNodes: [moved]}]);
  assert.equal(discovery.findVideo(), moved);
});

test('moving nodes into an output shadow tree installs no observer or input listeners', () => {
  const {document, HTMLElement, HTMLVideoElement, mutations, discovery} = discoveryPage();
  const output = new HTMLElement('div', document);
  output.matches = () => true;
  const nestedHost = new HTMLElement('div', output);
  discovery.findVideo();
  for (const host of [output, nestedHost]) {
    const listeners = [];
    const shadow = {host, children: [], addEventListener(type) { listeners.push(type); }};
    const moved = new HTMLVideoElement('video', shadow);
    mutations.get(document)([{addedNodes: [moved], removedNodes: []}, {addedNodes: [], removedNodes: [moved]}]);
    assert.equal(mutations.has(shadow), false);
    assert.deepEqual(listeners, []);
  }
});

test('the video the user picked stays picked while the page is hidden, but not after a full disconnect', () => {
  const {document, HTMLVideoElement, listeners, discovery} = discoveryPage();
  const large = new HTMLVideoElement('video', document);
  const small = new HTMLVideoElement('video', document);
  small.getBoundingClientRect = () => ({left: 0, top: 0, right: 50, bottom: 50});
  assert.equal(discovery.findVideo(), large);
  const press = () => listeners.findLast(listener => listener.type === 'pointerdown')
    .fn({isTrusted: true, type: 'pointerdown', composedPath: () => [small, document]});
  press();
  assert.equal(discovery.findVideo(), small);
  discovery.disconnect({keepChoice: true});
  assert.equal(discovery.findVideo(), small);

  // A picked video that left the page while it was hidden is no longer preferred.
  small.isConnected = false;
  discovery.disconnect({keepChoice: true});
  assert.equal(discovery.findVideo(), large);
  small.isConnected = true;
  assert.equal(discovery.findVideo(), large);

  press();
  assert.equal(discovery.findVideo(), small);
  discovery.disconnect();
  assert.equal(discovery.findVideo(), large);
});

test('a fully intersecting video can grow from zero without another intersection entry', () => {
  const {document, HTMLVideoElement, geometry, discovery} = discoveryPage();
  const video = new HTMLVideoElement('video', document);
  let size = 0;
  video.getBoundingClientRect = () => ({left: 0, top: 0, right: size, bottom: size, width: size, height: size});
  assert.equal(discovery.findVideo(), null);
  const observed = video.getBoundingClientRect();
  geometry[0]([{target: video, isIntersecting: true, intersectionRatio: 1,
    boundingClientRect: observed, intersectionRect: observed}]);
  size = 300;
  assert.equal(discovery.findVideo(), video);
  const thumbnail = new HTMLVideoElement('video', document);
  discovery.disconnect();
  size = 40;
  assert.equal(discovery.findVideo(), thumbnail);
  const small = video.getBoundingClientRect();
  geometry[1]([{target: video, isIntersecting: true, intersectionRatio: 1,
    boundingClientRect: small, intersectionRect: small}]);
  size = 300;
  assert.equal(discovery.findVideo(), video);
});

test('only the decoding source itself may be transparent, including across display:contents', () => {
  const {document, HTMLElement, HTMLVideoElement, discovery} = discoveryPage();
  const slide = new HTMLElement('div', document);
  const wrapper = new HTMLElement('span', slide);
  wrapper.display = 'contents';
  const source = new HTMLVideoElement('video', wrapper);
  source.transparent = true;
  source.hasAttribute = key => key === 'data-yt-rife-decoding';
  const other = new HTMLVideoElement('video', document);
  assert.equal(discovery.findVideo(), source);
  slide.transparent = true;
  assert.equal(discovery.findVideo(), other);
  slide.transparent = false;
  assert.equal(discovery.findVideo(), source);
});

test('discovery after disconnect uses current layout until its new intersection report arrives', () => {
  const {document, HTMLVideoElement, geometry, discovery} = discoveryPage();
  const source = new HTMLVideoElement('video', document);
  assert.equal(discovery.findVideo(), source);
  const offscreen = [{target: source, isIntersecting: false}];
  geometry[0](offscreen);
  assert.equal(discovery.findVideo(), null);
  discovery.disconnect();
  assert.equal(discovery.findVideo(), source);
  geometry[0](offscreen);
  assert.equal(discovery.findVideo(), source);
  geometry[1](offscreen);
  assert.equal(discovery.findVideo(), null);
});

test('the stats panel coming and going, at the root or in a fullscreen player, is neither scanned nor pruned for', () => {
  const {document, HTMLElement, HTMLVideoElement, mutations, discovery, hostChecks} = discoveryPage();
  const source = new HTMLVideoElement('video', document);
  const player = new HTMLElement('div', document);
  // A video still tracked though detached shows whether a batch pruned the tracked set.
  const probe = new HTMLVideoElement('video', document);
  probe.getBoundingClientRect = () => ({left: 0, top: 0, right: 400, bottom: 400});
  assert.equal(discovery.findVideo(), probe);
  probe.isConnected = false;
  // The panel's host carries data-smoother-stats; its content is in its own shadow root.
  const panel = new HTMLElement('div', document);
  panel.matches = () => true;
  const checks = hostChecks();
  const observed = mutations.get(document);
  // Shown at the root, moved into the fullscreen player and back, then hidden.
  observed([{target: document, addedNodes: [panel], removedNodes: []}]);
  observed([{target: document, addedNodes: [], removedNodes: [panel]},
    {target: player, addedNodes: [panel], removedNodes: []}]);
  observed([{target: player, addedNodes: [], removedNodes: [panel]},
    {target: document, addedNodes: [panel], removedNodes: []}]);
  observed([{target: document, addedNodes: [], removedNodes: [panel]}]);
  assert.equal(hostChecks(), checks);
  probe.isConnected = true;
  assert.equal(discovery.findVideo(), probe);

  // Any other element removed still prunes the detached video.
  probe.isConnected = false;
  observed([{target: player, addedNodes: [], removedNodes: [new HTMLElement('div', player)]}]);
  assert.equal(discovery.findVideo(), source);
  probe.isConnected = true;
  assert.equal(discovery.findVideo(), source);
});
