// One discovery instance per document, including cross-origin player frames with site access.
(() => {
  'use strict';
  // Scripts that arrive twice in a frame must not replace the observers in use.
  if (globalThis.NativeRifeSites) return;

  // The extension's own elements: the output, and the stats panel in the top layer.
  const ownOutput = '#yt-rife-output, [data-native-rife-output], [data-smoother-stats]';
  const nativeShadowHosts = new Set('article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span'.split(' '));
  const roots = new Map();
  const videos = new Set();
  let intersections;
  let geometry;
  let preferred;
  let needsPruning = false;
  let sweepTimer;
  let sweepRequest;

  function parentAcrossRoots(element) {
    return element.assignedSlot || element.parentElement || element.getRootNode().host || null;
  }

  function isInsideOutput(element) {
    for (let node = element; node; node = parentAcrossRoots(node)) {
      if (node.matches(ownOutput)) return true;
    }
    return false;
  }

  function isAdVideo(video) {
    if (!/(^|\.)youtube(?:-nocookie)?\.com$/i.test(location.hostname)) return false;
    for (let element = video; element; element = parentAcrossRoots(element)) {
      if (element.matches('.ad-showing, .ad-interrupting')) return true;
    }
    return false;
  }

  function track(element) {
    if (element.localName === 'video' && element instanceof HTMLVideoElement) {
      if (!videos.has(element) && !isInsideOutput(element)) {
        videos.add(element);
        geometry.observe(element);
      }
      // The UA's native media controls are never a source of frames.
      return;
    }
    if (!(element instanceof HTMLElement)) return;
    if (!element.localName.includes('-') && !nativeShadowHosts.has(element.localName)) return;
    const root = element.shadowRoot || globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element);
    if (root && !roots.has(root)) observeRoot(root);
  }

  function walkerFor(root, addedRoots) {
    return document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode: element => addedRoots?.has(element) || element.matches(ownOutput)
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
  }

  function scanAdded(node, addedRoots) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.matches(ownOutput)) return;
      track(node);
    }
    const walker = walkerFor(node, addedRoots);
    for (let element = walker.nextNode(); element; element = walker.nextNode()) track(element);
  }

  function forgetDetached() {
    for (const video of videos) {
      if (video.isConnected && video.ownerDocument === document && !isInsideOutput(video)) continue;
      videos.delete(video);
      geometry.unobserve(video);
      intersections.delete(video);
      if (preferred === video) preferred = null;
    }
    for (const [root, record] of roots) {
      if (!root.host || (root.host.isConnected && root.host.ownerDocument === document)) continue;
      record.observer.disconnect();
      record.events.abort();
      roots.delete(root);
    }
  }

  function observeRoot(root) {
    if (root.host && isInsideOutput(root.host)) return;
    const events = new AbortController();
    const observer = new MutationObserver(mutations => {
      const addedRoots = new Set();
      for (const change of mutations) {
        if (!needsPruning) {
          for (const old of change.removedNodes) {
            if (old.nodeType === Node.ELEMENT_NODE && !old.matches(ownOutput)) { needsPruning = true; break; }
          }
        }
        for (const added of change.addedNodes) {
          if (added.nodeType !== Node.ELEMENT_NODE || !added.isConnected || added.ownerDocument !== document) continue;
          const destination = added.getRootNode();
          if (destination === root) addedRoots.add(added);
          // A newly attached shadow root may receive the node before the idle sweep discovers it.
          else if (!roots.has(destination)) observeRoot(destination);
        }
      }
      // An insertion may contain other insertions from the same batch. Each has its own walk.
      for (const added of addedRoots) scanAdded(added, addedRoots);
    });
    roots.set(root, {observer, events});
    observer.observe(root, {childList: true, subtree: true});
    root.addEventListener('pointerdown', selectFromEvent, {capture: true, passive: true, signal: events.signal});
    root.addEventListener('keydown', selectFromEvent, {capture: true, signal: events.signal});
    scanAdded(root);
  }

  // Attaching a shadow root to an *already connected* element emits no childList mutation.
  // Look for late attachments in bounded idle slices. Normal insertions are discovered immediately.
  function scheduleShadowSweep() {
    sweepTimer = setTimeout(() => {
      if (document.hidden) { scheduleShadowSweep(); return; }
      const iter = roots.keys();
      let walker;
      function slice(deadline) {
        let budget = 240;
        do {
          if (!walker) {
            const next = iter.next();
            if (next.done) { scheduleShadowSweep(); return; }
            walker = walkerFor(next.value);
          }
          const element = walker.nextNode();
          if (element) track(element);
          else walker = null;
        } while (--budget > 0 && deadline.timeRemaining() > 1);
        sweepRequest = requestIdleCallback(slice, {timeout: 1500});
      }
      sweepRequest = requestIdleCallback(slice, {timeout: 1500});
    }, 4000);
  }

  function visibleArea(video) {
    // The extension intentionally hides its decoding source while its sibling shows the result.
    const decoding = video.hasAttribute('data-yt-rife-decoding');
    if (!video.checkVisibility({opacityProperty: !decoding, visibilityProperty: true})) return 0;
    if (decoding) {
      // The output shares this source's ancestors. Their opacity still matters when a
      // carousel hides the whole player. A slot or display:contents parent has no box.
      let parent = parentAcrossRoots(video);
      while (parent && !parent.checkVisibility({opacityProperty: true})) {
        if (getComputedStyle(parent).display !== 'contents') return 0;
        parent = parentAcrossRoots(parent);
      }
    }
    const entry = intersections.get(video);
    if (entry && !entry.isIntersecting) return 0;
    const box = video.getBoundingClientRect();
    const width = Math.max(0, Math.min(innerWidth, box.right) - Math.max(0, box.left));
    const height = Math.max(0, Math.min(innerHeight, box.bottom) - Math.max(0, box.top));
    // A fully visible player can grow from 0 × 0 without crossing an IO threshold.
    const rect = entry?.intersectionRatio === 1 ? null : entry?.intersectionRect;
    return Math.min(width, rect?.width ?? width) * Math.min(height, rect?.height ?? height);
  }

  function selectFromEvent(event) {
    if (!event.isTrusted || (event.type === 'keydown' && !['Space','Enter','MediaPlayPause'].includes(event.code))) return;
    const path = event.composedPath();
    const direct = path.find(element => videos.has(element));
    if (direct) { preferred = direct; return; }
    // Site controls often sit next to the video, so choose a video in the same player.
    let target = null, distance = Infinity;
    for (const video of videos) {
      if (!visibleArea(video)) continue;
      const rect = video.getBoundingClientRect();
      if (event.type === 'pointerdown' && (event.clientX < rect.left || event.clientX > rect.right ||
          event.clientY < rect.top || event.clientY > rect.bottom)) continue;
      let ancestor = parentAcrossRoots(video);
      for (let depth = 1; ancestor && depth <= 6; depth++, ancestor = parentAcrossRoots(ancestor)) {
        if (ancestor === document.body || ancestor === document.documentElement) break;
        const index = path.indexOf(ancestor);
        if (index < 0) continue;
        if (index + depth < distance) { distance = index + depth; target = video; }
        break;
      }
    }
    if (target) preferred = target;
  }

  function findVideo() {
    if (!geometry) {
      // A choice kept while the page was hidden may have left the page since.
      if (preferred && (!preferred.isConnected || preferred.ownerDocument !== document)) preferred = null;
      intersections = new WeakMap();
      geometry = new IntersectionObserver((entries, observer) => {
        if (observer !== geometry) return;
        for (const entry of entries) if (videos.has(entry.target)) intersections.set(entry.target, entry);
      }, {threshold: [0, 0.01, 0.25, 0.5, 0.75, 1]});
      observeRoot(document);
      scheduleShadowSweep();
    }
    if (needsPruning) { forgetDetached(); needsPruning = false; }
    let best = null, bestPriority = -1, bestArea = 0;
    const fullscreen = document.fullscreenElement;
    for (const video of videos) {
      if (!video.isConnected || video.error) continue;
      const area = visibleArea(video);
      if (!area) continue;
      if (fullscreen) {
        let node = video;
        while (node && node !== fullscreen) node = parentAcrossRoots(node);
        if (!node) continue;
      }
      const playing = !video.paused && !video.ended && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
      const priority = (playing ? 4 : 0) + (video === preferred ? 2 : 0) + (video.videoWidth > 0 ? 1 : 0);
      if (priority > bestPriority || (priority === bestPriority && area > bestArea)) {
        best = video; bestPriority = priority; bestArea = area;
      }
    }
    return best;
  }

  // A hidden page keeps the video the user picked, so that the same one plays on return.
  function disconnect({keepChoice = false} = {}) {
    clearTimeout(sweepTimer);
    if (sweepRequest != null) cancelIdleCallback(sweepRequest);
    for (const {observer, events} of roots.values()) {
      observer.disconnect();
      events.abort();
    }
    geometry?.disconnect();
    roots.clear();
    videos.clear();
    geometry = null;
    intersections = null;
    if (!keepChoice) preferred = null;
    needsPruning = false;
  }

  globalThis.NativeRifeSites = Object.freeze({findVideo, isAdVideo, disconnect});
})();
