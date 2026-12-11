// Keep the page's video as its audio/interaction master. The sibling only
// presents the native decoder's output. It never takes a place in page layout.
(() => {
  'use strict';

  const marker = 'data-yt-rife-decoding';
  function set(style, name, value) {
    if (style.getPropertyValue(name) !== value || style.getPropertyPriority(name) !== 'important') {
      style.setProperty(name, value, 'important');
    }
  }

  function borderBox(css, axis, fallback) {
    let size = parseFloat(css[axis]);
    if (!Number.isFinite(size)) return fallback;
    if (css.boxSizing === 'content-box') {
      for (const side of axis === 'width' ? ['Left', 'Right'] : ['Top', 'Bottom']) {
        size += parseFloat(css['padding' + side]) || 0;
        size += parseFloat(css['border' + side + 'Width']) || 0;
      }
    }
    return size;
  }

  function isNativeFullscreen(source, root = source.getRootNode()) {
    return source.ownerDocument.fullscreenElement === source || root.fullscreenElement === source;
  }

  // Watch the source even while its resolution is excluded and there is no output view.
  function watchControls(source, onChange) {
    const events = new AbortController();
    let interactionUntil = 0, overControls = false, lastBlocked = false, timer;
    function blocked() {
      return (overControls || performance.now() < interactionUntil) &&
        (source.controls || isNativeFullscreen(source));
    }
    function notify() {
      const value = blocked();
      if (lastBlocked !== value) {
        lastBlocked = value;
        onChange();
      }
    }
    function interaction(e) {
      if (e.type === 'pointerleave' || e.type === 'blur') {
        overControls = false;
        interactionUntil = 0;
      } else {
        if (!source.controls && !isNativeFullscreen(source)) return;
        if (e.type.startsWith('pointer')) {
          const rect = source.getBoundingClientRect();
          overControls = e.pointerType !== 'touch' && e.clientY >= rect.bottom - Math.min(65, rect.height / 3);
        }
        interactionUntil = performance.now() + 3200;
      }
      clearTimeout(timer);
      if (interactionUntil && !overControls) timer = setTimeout(notify, 3250);
      notify();
    }
    for (const type of ['pointerenter', 'pointermove', 'pointerdown', 'pointerup', 'pointerleave',
      'focus', 'blur', 'keydown', 'contextmenu']) {
      source.addEventListener(type, interaction, {signal: events.signal, capture: true, passive: true});
    }
    return {
      get blocked() { return blocked(); },
      close() { events.abort(); clearTimeout(timer); }
    };
  }

  // Chrome steps snapped cue lines by about 1.2 em and sizes cue text at 5% of
  // the shorter side of the picture.
  const cueLineHeight = 1.2, cueFontShare = 0.05;
  const cueAligns = ['start', 'center', 'end', 'left', 'right'];

  // Where Chrome would put one cue in the video's box: its left edge and width
  // in percent of the box width and, for an explicit line, the edge its line is
  // counted from and the distance from that edge. Chrome has no lineAlign or
  // positionAlign, but they are honoured where a browser has them.
  function cueLayout(cue) {
    const align = cueAligns.includes(cue.align) ? cue.align : 'center';
    const leftish = align === 'start' || align === 'left', rightish = align === 'end' || align === 'right';
    const position = typeof cue.position === 'number' && cue.position >= 0 && cue.position <= 100 ? cue.position
      : leftish ? 0 : rightish ? 100 : 50;
    const anchor = {'line-left': 'left', center: 'center', 'line-right': 'right'}[cue.positionAlign] ??
      (leftish ? 'left' : rightish ? 'right' : 'center');
    const room = anchor === 'left' ? 100 - position : anchor === 'right' ? position
      : 2 * Math.min(position, 100 - position);
    const size = Math.min(typeof cue.size === 'number' && cue.size >= 0 ? cue.size : 100, room);
    const left = anchor === 'left' ? position : anchor === 'right' ? position - size : position - size / 2;
    const layout = {align, left, size, from: null, offset: null, center: false};
    if (cue.snapToLines !== false) {
      // Line n counts lines down from the top, and -n counts up from the bottom.
      // An automatic line stacks with the other cues at the bottom.
      if (typeof cue.line === 'number' && Number.isFinite(cue.line)) {
        const line = Math.trunc(cue.line);
        layout.from = line >= 0 ? 'top' : 'bottom';
        layout.offset = (line >= 0 ? line : -line - 1) * cueLineHeight + 'em';
      }
    } else {
      const line = typeof cue.line === 'number' && cue.line >= 0 && cue.line <= 100 ? cue.line : 100;
      layout.from = cue.lineAlign === 'end' ? 'bottom' : 'top';
      layout.offset = (cue.lineAlign === 'end' ? 100 - line : line) + '%';
      layout.center = cue.lineAlign === 'center';
    }
    return layout;
  }

  // With surface 'canvas', the shadow root also holds a <canvas> for canvas
  // output, and shows it in place of the <video> until setSurface('video'), as
  // when canvas output falls back to the <video>. Above the canvas, a layer
  // draws the source's showing cues, which Chrome draws only inside a <video>.
  function create(source, onAvailable, controls, {surface} = {}) {
    const doc = source.ownerDocument;
    const win = doc.defaultView;
    const host = doc.createElement('span');
    host.id = 'yt-rife-output';
    host.setAttribute('data-native-rife-output', '');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all:initial!important;display:block!important;position:absolute!important;box-sizing:border-box!important;pointer-events:none!important;overflow:hidden!important;opacity:0!important;margin:0!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;';
    const shadow = host.attachShadow({mode: 'open'});
    const surfaceStyle = 'all:initial;display:block;width:100%;height:100%;margin:0;pointer-events:none;';
    const video = doc.createElement('video');
    video.setAttribute('data-native-rife-output', '');
    video.style.cssText = surfaceStyle;
    video.muted = video.defaultMuted = true;
    video.playsInline = true;
    video.disablePictureInPicture = true;
    video.disableRemotePlayback = true;
    video.tabIndex = -1;
    shadow.append(video);
    let canvas = null, captionLayer = null, displayed = 'video';
    if (surface === 'canvas') {
      canvas = doc.createElement('canvas');
      canvas.setAttribute('data-native-rife-output', '');
      canvas.style.cssText = surfaceStyle;
      // A <video> without a media source never makes its cues active, so it
      // cannot draw them over the canvas. Chrome's default WebVTT look is
      // copied here instead. position() places the layer and sets its font size.
      captionLayer = doc.createElement('div');
      captionLayer.setAttribute('data-native-rife-captions', '');
      captionLayer.style.cssText = 'all:initial;display:none;position:absolute;overflow:hidden;pointer-events:none;' +
        'color:#fff;font-family:sans-serif;line-height:' + cueLineHeight + ';white-space:pre-line;' +
        'overflow-wrap:break-word;';
      shadow.append(canvas, captionLayer);
      showSurface('canvas');
    }
    // The surface that is not displayed takes no room and draws nothing.
    // Over the <video>, its own mirrored text track shows the cues.
    function showSurface(name) {
      displayed = name;
      set(video.style, 'display', name === 'video' ? 'block' : 'none');
      set(canvas.style, 'display', name === 'canvas' ? 'block' : 'none');
      set(captionLayer.style, 'display', name === 'canvas' ? 'block' : 'none');
    }

    // Cues with an automatic line stack upwards from the bottom, the first one
    // lowest. An explicit line gets its own full-size column whose spacer gives
    // way when the cue would leave the box, as Chrome moves such cues back in.
    function drawCaptions(cues) {
      const columns = [];
      let stack = null;
      const column = (from, offset) => {
        const element = doc.createElement('div');
        element.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;display:flex;' +
          'flex-direction:' + (from === 'top' ? 'column' : 'column-reverse') + ';';
        if (offset) {
          const spacer = doc.createElement('div');
          spacer.style.cssText = 'flex:0 1 ' + offset + ';min-height:0;';
          element.append(spacer);
        }
        columns.push(element);
        return element;
      };
      for (const cue of cues) {
        const layout = cueLayout(cue);
        const row = doc.createElement('div');
        row.style.cssText = 'flex:none;margin-left:' + layout.left + '%;width:' + layout.size + '%;' +
          'text-align:' + layout.align + ';unicode-bidi:plaintext;' +
          (layout.center ? 'transform:translateY(-50%);' : '');
        const text = doc.createElement('span');
        text.style.cssText = 'background:rgba(0,0,0,0.8);padding:0 0.2em;' +
          '-webkit-box-decoration-break:clone;box-decoration-break:clone;';
        text.append(cueContent(cue.text));
        row.append(text);
        if (layout.from) column(layout.from, layout.offset).append(row);
        else (stack ??= column('bottom', null)).append(row);
      }
      captionLayer.replaceChildren(...columns);
    }
    // Parse the cue text as Chrome does for its own rendering, so markup such as
    // <i> or <v Name> styles the text rather than showing as tags.
    function cueContent(text) {
      try {
        const parsed = new VTTCue(0, 1, text);
        if (typeof parsed.getCueAsHTML === 'function') return parsed.getCueAsHTML();
      } catch { /* Plain text below. */ }
      return text;
    }
    function placeCaptions(css, width, height) {
      const pad = side => parseFloat(css['padding' + side]) || 0;
      const edge = side => pad(side) + (parseFloat(css['border' + side + 'Width']) || 0);
      width = Math.max(0, width - edge('Left') - edge('Right'));
      height = Math.max(0, height - edge('Top') - edge('Bottom'));
      // The host copies the source's padding and border, so the layer covers its content box like the canvas.
      set(captionLayer.style, 'left', pad('Left') + 'px');
      set(captionLayer.style, 'top', pad('Top') + 'px');
      set(captionLayer.style, 'width', width + 'px');
      set(captionLayer.style, 'height', height + 'px');
      let pictureWidth = width, pictureHeight = height;
      const w = source.videoWidth, h = source.videoHeight;
      if (w > 0 && h > 0 && css.objectFit !== 'fill') {
        const contain = Math.min(width / w, height / h);
        const scale = {cover: Math.max(width / w, height / h), none: 1, 'scale-down': Math.min(1, contain)}[
          css.objectFit] ?? contain;
        pictureWidth = w * scale;
        pictureHeight = h * scale;
      }
      set(captionLayer.style, 'font-size', cueFontShare * Math.min(pictureWidth, pictureHeight) + 'px');
    }

    let requested = false, visible = false, closed = false, layoutOK = false;
    let blockedSince = null, blockedBy;
    let savedOpacity, savedPriority;
    const originalMarker = source.getAttribute(marker);
    let raf;
    let attemptedFullscreenLayer = false;
    const events = new AbortController();
    const on = (element, type, handler, capture = false) =>
      element?.addEventListener(type, handler, {signal: events.signal, capture, passive: true});
    const ro = new ResizeObserver(schedule);
    let observedParent = null;
    ro.observe(source);

    // A showing native cue is part of the original <video>'s rendering. Mirror
    // the current text onto the new native element and, in a canvas view, into
    // the caption layer, or leave the original visible for an unsupported track.
    // Page-drawn caption elements stay in place.
    let watchedTracks = new Set();
    let outputTrack, previousCues = [], captionsReadable = true;
    function updateCaptions() {
      const active = [];
      captionsReadable = true;
      try {
        for (const track of source.textTracks) {
          if (track.mode !== 'showing') continue;
          if (!track.activeCues) { captionsReadable = false; continue; }
          for (const cue of track.activeCues) {
            if (typeof cue.text !== 'string') captionsReadable = false;
            else active.push(cue);
          }
        }
        if (active.length !== previousCues.length || active.some((cue, i) => previousCues[i] !== cue)) {
          if (!outputTrack) outputTrack = video.addTextTrack('captions', 'Original captions');
          outputTrack.mode = 'showing';
          const cues = outputTrack.cues;
          for (let i = (cues?.length ?? 0) - 1; i >= 0; i--) outputTrack.removeCue(cues[i]);
          for (const sourceCue of active) {
            const cue = new VTTCue(0, 1e9, sourceCue.text);
            for (const key of ['vertical', 'snapToLines', 'line', 'lineAlign', 'position',
              'positionAlign', 'size', 'align']) {
              if (sourceCue[key] !== undefined) cue[key] = sourceCue[key];
            }
            outputTrack.addCue(cue);
          }
          if (captionLayer) drawCaptions(active);
          previousCues = active;
        }
      } catch { captionsReadable = false; }
      refresh();
    }
    function watchTracks() {
      const tracks = new Set(source.textTracks);
      for (const track of watchedTracks) {
        if (!tracks.has(track)) track.removeEventListener('cuechange', updateCaptions);
      }
      for (const track of tracks) {
        if (!watchedTracks.has(track)) track.addEventListener('cuechange', updateCaptions);
      }
      watchedTracks = tracks;
      updateCaptions();
    }

    function placeFullscreenLayer(fullscreen) {
      if (fullscreen && !attemptedFullscreenLayer) {
        attemptedFullscreenLayer = true;
        if (typeof host.showPopover !== 'function') return;
        // A sibling normally sits below a fullscreen <video> in the top layer.
        // A manual popover can draw above it without replacing its fullscreen
        // session. The presentation accepts no pointer events or focus.
        try {
          host.popover = 'manual';
          host.showPopover();
        } catch { /* If the browser refuses, the original stays visible. */ }
      } else if (!fullscreen && attemptedFullscreenLayer) {
        attemptedFullscreenLayer = false;
        if (host.hasAttribute('popover')) {
          try { host.hidePopover(); } catch { /* Detached by site or browser. */ }
          host.removeAttribute('popover');
        }
      }
    }

    function coverBlocker() {
      if (closed || !layoutOK) return 'layout';
      // Readable cues are drawn over either surface. Only the original can show the others.
      if (!captionsReadable) return 'captions';
      const root = source.getRootNode();
      if (doc.pictureInPictureElement === source || root.pictureInPictureElement === source) return 'pip';
      if (isNativeFullscreen(source, root) && !(host.popover === 'manual' && host.matches(':popover-open'))) return 'fullscreen';
      if (controls.blocked) return 'controls';
      return null;
    }

    function refresh() {
      blockedBy = coverBlocker();
      const available = !blockedBy;
      if (!available) blockedSince ??= performance.now();
      else if (blockedSince !== null) {
        blockedSince = null;
        onAvailable?.();
      }
      const cover = requested && available;
      if (cover === visible) return;
      visible = cover;
      if (cover) {
        savedOpacity = source.style.getPropertyValue('opacity');
        savedPriority = source.style.getPropertyPriority('opacity');
        const pictureOpacity = win.getComputedStyle(source).opacity;
        source.setAttribute(marker, '');
        set(source.style, 'opacity', '0');
        set(host.style, 'opacity', pictureOpacity);
      } else {
        set(host.style, 'opacity', '0');
        if (source.style.getPropertyValue('opacity') === '0' && source.style.getPropertyPriority('opacity') === 'important') {
          if (savedOpacity) source.style.setProperty('opacity', savedOpacity, savedPriority);
          else source.style.removeProperty('opacity');
        }
        if (originalMarker === null) source.removeAttribute(marker);
        else source.setAttribute(marker, originalMarker);
      }
    }

    function schedule() {
      if (!closed && !raf) raf = win.requestAnimationFrame(() => { raf = 0; position(); });
    }

    function position() {
      if (closed) return;
      if (!source.isConnected || !source.parentNode) {
        layoutOK = false;
        refresh();
        return;
      }
      if (host.parentNode !== source.parentNode) {
        source.after(host);
        if (observedParent) ro.unobserve(observedParent);
        observedParent = source.parentElement || source.getRootNode().host;
        if (observedParent) ro.observe(observedParent);
      }
      if (host.slot !== source.slot) host.slot = source.slot;
      const nativeFullscreen = isNativeFullscreen(source);
      placeFullscreenLayer(nativeFullscreen);
      const css = win.getComputedStyle(source);
      const rect = source.getBoundingClientRect();
      layoutOK = rect.width > 1 && rect.height > 1 && css.visibility === 'visible' && css.display !== 'none';
      if (!layoutOK) { refresh(); return; }
      if (visible && (source.style.getPropertyValue('opacity') !== '0' ||
          source.style.getPropertyPriority('opacity') !== 'important')) {
        // The site changed its own opacity while the overlay was showing.
        // Save that new value so turning the extension off restores it.
        savedOpacity = source.style.getPropertyValue('opacity');
        savedPriority = source.style.getPropertyPriority('opacity');
        const pictureOpacity = css.opacity;
        set(source.style, 'opacity', '0');
        set(host.style, 'opacity', pictureOpacity);
      }
      const style = host.style;
      const width = borderBox(css, 'width', source.offsetWidth), height = borderBox(css, 'height', source.offsetHeight);
      set(style, 'position', nativeFullscreen || css.position === 'fixed' ? 'fixed' : 'absolute');
      set(style, 'width', width + 'px');
      set(style, 'height', height + 'px');
      if (captionLayer) placeCaptions(css, width, height);
      for (const name of ['z-index', 'transform', 'transform-origin', 'translate', 'rotate', 'scale',
        'clip-path', 'filter', 'border-radius', 'background-color', 'padding',
        'border-top', 'border-right', 'border-bottom', 'border-left']) {
        set(style, name, css.getPropertyValue(name));
      }
      for (const surface of canvas ? [video, canvas] : [video]) {
        set(surface.style, 'object-fit', css.objectFit);
        set(surface.style, 'object-position', css.objectPosition);
      }
      // Siblings usually share an offset parent, even inside a scrolling or
      // transformed player. Offsets use its pre-transform, padding-box units.
      let left = source.offsetLeft, top = source.offsetTop;
      set(style, 'left', left + 'px');
      set(style, 'top', top + 'px');
      const actual = host.getBoundingClientRect();
      const dx = rect.left - actual.left, dy = rect.top - actual.top;
      if (Math.abs(dx) > 0.75 || Math.abs(dy) > 0.75) {
        // Sticky/fixed positions, writing modes and transformed containing
        // blocks can use different origins. Measure both local axes, then map
        // the viewport error back into CSS coordinates without moving the video.
        set(style, 'left', (left + 32) + 'px');
        const x = host.getBoundingClientRect();
        set(style, 'left', left + 'px');
        set(style, 'top', (top + 32) + 'px');
        const y = host.getBoundingClientRect();
        const ax = (x.left - actual.left) / 32, ay = (x.top - actual.top) / 32;
        const bx = (y.left - actual.left) / 32, by = (y.top - actual.top) / 32;
        const det = ax * by - bx * ay;
        if (Math.abs(det) > 0.001) {
          left += (by * dx - bx * dy) / det;
          top += (ax * dy - ay * dx) / det;
        }
        set(style, 'left', left + 'px');
        set(style, 'top', top + 'px');
      }
      refresh();
    }

    function close() {
      if (closed) return;
      closed = true;
      requested = false;
      refresh();
      ro.disconnect();
      events.abort();
      for (const track of watchedTracks) track.removeEventListener('cuechange', updateCaptions);
      watchedTracks.clear();
      captionLayer?.replaceChildren();
      if (raf) win.cancelAnimationFrame(raf);
      placeFullscreenLayer(false);
      host.remove();
    }

    on(source.textTracks, 'addtrack', watchTracks);
    on(source.textTracks, 'removetrack', watchTracks);
    on(source.textTracks, 'change', updateCaptions);
    for (const type of ['enterpictureinpicture', 'leavepictureinpicture', 'resize']) on(source, type, schedule);
    on(doc, 'fullscreenchange', schedule, true);
    on(host, 'toggle', schedule);
    on(doc, 'scroll', schedule, true);
    const tree = source.getRootNode();
    if (tree !== doc) on(tree, 'scroll', schedule, true);
    on(win, 'resize', schedule);
    on(win.visualViewport, 'resize', schedule);
    position();
    watchTracks();
    return {
      video, canvas, position, refresh, close,
      // Choose the <video> or, in a view made with a canvas, the <canvas>.
      setSurface(name) {
        if (!canvas || (name !== 'video' && name !== 'canvas') || name === displayed) return;
        showSurface(name);
        refresh();
      },
      get surface() { return displayed; },
      show() { requested = true; refresh(); },
      hide() { requested = false; refresh(); },
      get visible() { return visible; },
      get blockedBy() { return blockedBy; },
      get blockedSince() { return blockedSince; }
    };
  }

  globalThis.NativeRifePresentation = Object.freeze({watchControls, create});
})();
