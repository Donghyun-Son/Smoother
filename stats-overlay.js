// A panel of playback numbers over the video, shown on demand, like a player's stats for nerds.
// It is a manual popover in the top layer, so it shows above the page, above a fullscreen player
// or <video>, and above the output's own popover. It builds its DOM once and runs nothing per
// frame: it moves on scroll, resize and fullscreen changes, and writes text only on update().
//
// Chromium draws a popover outside the fullscreen element above it but does not hit-test it: a
// click on its close button goes to what is under it. So while a player is fullscreen the panel
// lives inside it (or in its open shadow root), and where it cannot, as over a fullscreen <video>,
// it stays in the document without a close button; the shortcut and the popup still close it.
(() => {
  'use strict';

  // The panel starts this far inside the video's top-left corner, and keeps this far from the viewport's edges.
  const inset = 8, margin = 4;
  // The close button's centre, from the panel's top-right corner: its offset plus half its size.
  const closeFromRight = 1 + 12, closeFromTop = 1 + 12;
  // Raises that answer other popovers opening, within this window; past them the next update() raises.
  const burstMs = 2000, burstRaises = 3;
  // A close button hidden for a cover is tested again after this many updates, about 5 s at one per 500 ms.
  const retestUpdates = 10;
  // Elements that draw no children of their own: the panel cannot show inside them.
  const replaced = new Set(['VIDEO', 'AUDIO', 'IMG', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'INPUT', 'TEXTAREA', 'SELECT']);
  const xhtml = 'http://www.w3.org/1999/xhtml';

  const sheetText = `
.panel {
  position: relative; box-sizing: border-box; min-width: min(220px, calc(100vw - 8px)); max-width: min(400px, calc(100vw - 8px));
  padding: 6px 10px 9px; border-radius: 9px; background: rgba(16, 16, 16, 0.88); color: #f5faff;
  box-shadow: inset 0 0 0 1px #d9f1ff38, 0 2px 10px #00101e26;
  font: 11px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-variant-numeric: tabular-nums;
  text-align: start; pointer-events: none; user-select: none; -webkit-user-select: none; cursor: default;
}
.title { display: block; margin: 0 18px 5px 0; font-size: 12px; font-weight: 650; color: #88f4d8; }
.close {
  all: unset; position: absolute; top: 1px; right: 1px; width: 24px; height: 24px; border-radius: 7px;
  font: 17px/24px system-ui, sans-serif; text-align: center; color: inherit; cursor: pointer; pointer-events: auto;
}
.close[hidden] { display: none; }
.close:hover { background: rgba(255, 255, 255, 0.18); }
.close:focus-visible { outline: 2px solid #88f4d8; outline-offset: -2px; }
.rows { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 1px 12px; margin: 0;
  padding-top: 5px; border-top: 1px solid #d9f1ff38; }
.row { display: contents; }
.row[hidden] { display: none; }
dt { margin: 0; color: #beced9; white-space: nowrap; }
dd { margin: 0; word-break: keep-all; overflow-wrap: anywhere; }
dd[data-state="on"] { color: #88f4d8; }
dd[data-state="off"] { color: #ffd18a; }
@media (forced-colors: active) {
  .panel { background: Canvas; color: CanvasText; border: 1px solid CanvasText; }
  dt, dd[data-state] { color: CanvasText; }
  .close { color: ButtonText; background: ButtonFace; border: 1px solid ButtonText; box-sizing: border-box; }
}`;

  function set(style, name, value) {
    if (style.getPropertyValue(name) !== value || style.getPropertyPriority(name) !== 'important') {
      style.setProperty(name, value, 'important');
    }
  }

  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const string = value => typeof value === 'string' ? value : '';
  // A no-break space before the dot keeps it at the end of a line; the space after it is where a long row wraps.
  const join = parts => parts.filter(Boolean).join(' · ');
  // A short label or number: no-break spaces inside, so a line breaks only between segments.
  // Not for sentences (status reasons, blockers, fallbacks), which must still wrap at their own spaces.
  const glue = part => typeof part === 'string' ? part.replace(/ /g, ' ') : part;
  const tight = parts => join(parts.map(glue));
  const number = (value, digits = 0) => value.toLocaleString(undefined, {maximumFractionDigits: digits});
  const count = value => finite(value) && value >= 0 ? number(Math.round(value)) : '';
  const size = (width, height) => finite(width) && finite(height) && width > 0 && height > 0
    ? Math.round(width) + ' × ' + Math.round(height) : '';

  function create({document: doc, window: win, text: t, onClose}) {
    const host = doc.createElement('span');
    host.setAttribute('data-smoother-stats', '');
    host.setAttribute('popover', 'manual');
    // Like the output host: no page rule reaches it, and it takes no place in page layout.
    host.style.cssText = 'all:initial!important;display:block!important;position:fixed!important;left:0px!important;top:0px!important;right:auto!important;bottom:auto!important;width:auto!important;height:auto!important;margin:0!important;padding:0!important;border:0!important;background:none!important;overflow:visible!important;z-index:2147483647!important;pointer-events:none!important;visibility:hidden!important;';
    const shadow = host.attachShadow({mode: 'open'});
    // A constructed sheet, not a <style> element or a style attribute: pages may forbid inline styles.
    try {
      const sheet = new win.CSSStyleSheet();
      sheet.replaceSync(sheetText);
      shadow.adoptedStyleSheets = [sheet];
    } catch { /* Without the sheet the panel still shows its text. */ }

    const panel = doc.createElement('div');
    panel.setAttribute('class', 'panel');
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-labelledby', 'title');
    const title = doc.createElement('span');
    title.setAttribute('class', 'title');
    title.id = 'title';
    title.textContent = t('statsTitle');
    const close = doc.createElement('button');
    close.setAttribute('class', 'close');
    close.setAttribute('type', 'button');
    close.setAttribute('aria-label', t('statsClose'));
    close.setAttribute('title', t('statsClose'));
    close.textContent = '×';
    // The player under the panel must not also see a press on the button, or the keys that pressed it.
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'keydown', 'keyup']) {
      close.addEventListener(type, e => {
        e.stopPropagation();
        if (type === 'click') onClose?.();
      });
    }
    const list = doc.createElement('dl');
    list.setAttribute('class', 'rows');
    const rows = {};
    for (const [key, label] of [
      ['status', t('statsStatus')], ['screen', t('statsScreen')], ['picture', t('statsPicture')],
      ['rate', t('statsFrameRate')], ['display', t('statsDisplay')], ['resolution', t('statsResolution')],
      ['model', t('statsModel')], ['output', t('outputMode')], ['time', t('statsInterpolation')],
      ['frames', t('statsFrames')], ['delay', t('statsDelay')]]) {
      const row = doc.createElement('div');
      row.setAttribute('class', 'row');
      row.hidden = true;
      const name = doc.createElement('dt');
      name.textContent = label;
      const value = doc.createElement('dd');
      row.append(name, value);
      list.append(row);
      rows[key] = {row, value, text: '', state: ''};
    }
    panel.append(title, close, list);
    shadow.append(panel);

    let video = null, events = null, raf = 0, placed = null;
    // A fullscreen element where the host did not render.
    let unrendered = null;
    // Something above the close button that one raise did not clear: hide the button, and test again
    // every retestUpdates updates. outside: the host is not in the fullscreen element, so no button.
    let raisedForCover = false, coverBlocked = false, coverWait = 0, outside = false;
    // Other popovers opened faster than the raises allowed: the panel may be under one until the next update().
    let behind = false, burstStart = -Infinity, burstCount = 0;

    function write(key, text, state = '') {
      const r = rows[key];
      if (r.text !== text) { r.text = text; r.value.textContent = text; }
      if (r.row.hidden !== !text) r.row.hidden = !text;
      if (r.state !== state) {
        r.state = state;
        if (state) r.value.setAttribute('data-state', state);
        else r.value.removeAttribute('data-state');
      }
    }

    // The same headline as the popup's.
    function status(s) {
      const detail = string(s.detail);
      switch (s.kind) {
        case 'off': return join([t('effectOff'), detail]);
        case 'checking': return t('checkingTab');
        case 'running': return (s.covering ?? s.visible) === true ? t('effectActive') : t('effectOriginal');
        case 'original': return join([t('effectOriginal'), detail]);
        case 'warming': return join([t('effectWarming'), detail]);
        case 'error': return join([t('effectError'), detail]);
        case 'unavailable': return join([t('statusUnavailable'), detail]);
        case 'waiting': return join([t('effectWaiting'), detail === t('playToStart') ? '' : detail]);
        default: return '';
      }
    }

    function screen(s) {
      if (['window', 'player', 'video'].includes(s.screen)) return s.screen;
      if (!video) return '';
      const full = doc.fullscreenElement;
      if (!full) return 'window';
      return full === video || video.getRootNode?.()?.fullscreenElement === video ? 'video' : 'player';
    }

    function rifeOptimization(s) {
      const level = s.rifeOptimizationLevel;
      if (!Number.isInteger(level) || level < 0 || level > 3 || s.kind !== 'running' || s.passThrough) return '';
      // With only one intermediate frame there is no motion to share, even
      // when the controller has turned off the other features.
      return tight([t('rifeAutoOptimize'), level === 0 && t('statsRifeAllOn'),
        (level === 1 || (level >= 2 && s.rifeSharedMotion === true)) && t('statsRifeSharedMotion'),
        level >= 2 && t('statsRifeOverlayOff'), level === 3 && t('statsRifeDetectionOff')]);
    }

    function render(s) {
      const headline = status(s);
      write('status', headline);
      const where = screen(s);
      write('screen', where === 'video' ? t('statsScreenVideo') : where === 'player' ? t('statsScreenPlayer')
        : where ? t('statsScreenWindow') : '');

      const shown = s.covering ?? s.visible;
      // The output may cover the video and still pass the originals through, at a high speed.
      if (shown === true && s.kind === 'running' && !s.passThrough) write('picture', t('statsPictureInterpolated'), 'on');
      else if (!headline && shown == null) write('picture', '');
      else {
        // Without the blocker field, a running session that does not cover shows the player's own controls.
        const reason = shown !== true && s.blocker ? string(s.blocker)
          : s.passThrough ? t('statsPassThrough')
          : shown !== true && s.blocker === undefined && s.kind === 'running' ? t('originalControlsShown') : '';
        write('picture', join([t('statsPictureOriginal'), reason]), 'off');
      }

      const input = finite(s.inputFps) && s.inputFps > 0 ? number(s.inputFps, 2) : '';
      const output = finite(s.outputFps) && s.outputFps >= 0 ? number(s.outputFps, 1) : '';
      // The target is per media second. Compare it with output measured per wall second.
      const speed = finite(s.playbackRate) && s.playbackRate > 0 ? s.playbackRate : 1;
      write('rate', tight([
        input && output ? input + ' → ' + output + ' fps' : (input || output) && (input || output) + ' fps',
        !s.passThrough && finite(s.targetFps) && s.targetFps > 0 && t('statsTarget', number(s.targetFps * speed, 2)),
        Number.isInteger(s.steps) && s.steps > 0 && '×' + s.steps,
        speed !== 1 && t('statsSpeed', number(speed, 2)),
        s.passThrough && t('statsPassThrough')]));

      write('display', finite(s.refreshHz) && s.refreshHz > 0 ? glue(number(s.refreshHz, 2) + ' Hz') : '');

      const shownSize = size(s.shownWidth, s.shownHeight), modelSize = size(s.modelWidth, s.modelHeight);
      const levels = s.flowLevels, level = s.flowLevel;
      write('resolution', tight([
        size(s.width, s.height),
        shownSize && t('statsShown', shownSize),
        modelSize && t('statsModelInput', modelSize),
        Number.isInteger(levels) && levels > 1 && Number.isInteger(level) && level >= 0 &&
          t('statsFlowLevel', level + 1, levels),
        // false also means not probed yet.
        s.hdr === true && 'HDR']));

      write('model', join([tight([string(s.modelName), string(s.backendName), string(s.precision)]),
        rifeOptimization(s), string(s.engineFallback)]));

      const mode = s.outputMode === 'lowLatency' ? t('outputDirectFrames')
        : s.outputMode === 'canvasVideo' ? t('outputCanvasVideo')
          : s.outputMode === 'compatibility'
            ? string(s.codec) ? t('outputCompatibility', s.codec) : t('outputCompatibilityOption') : '';
      write('output', join([glue(mode), string(s.outputFallback)]));

      const p90 = s.gpuFrames?.costMs;
      write('time', tight([
        finite(s.interpolationMs) && t('msPerFrame', s.interpolationMs.toFixed(1)),
        finite(p90) && t('statsGpuP90', p90.toFixed(1))]));

      const frames = (value, name) => count(value) && name(count(value));
      write('frames', tight([
        frames(s.generated, n => t('statsGenerated', n)),
        frames(s.submitted, n => t('statsSubmitted', n)),
        frames(s.presented, n => t('statsPresented', n)),
        frames(s.dropped, n => t('statsDropped', n)),
        frames(s.skipped, n => t('statsSkipped', n)),
        frames(s.queue, n => t('statsQueue', n))]));

      // lagMs: how far the picture trails the audio on screen, the popup's delay. leadMs: the part of
      // it that each frame waits behind the source clock, so the next original is in. lateMs, which
      // only tunes that wait, is left out: it read as frames being late.
      const ms = value => finite(value) ? number(Math.round(value)) : '';
      write('delay', tight([
        ms(s.lagMs) && t('statsLag', ms(s.lagMs)),
        ms(s.leadMs) && t('statsLead', ms(s.leadMs))]));
    }

    // A browser without popovers rejects the selector.
    function isOpen() {
      try { return host.matches(':popover-open'); } catch { return false; }
    }

    // Put the panel on top of the top layer: a popover shown again goes to its end.
    function raise() {
      if (typeof host.showPopover !== 'function' || !host.isConnected) return;
      try {
        if (isOpen()) host.hidePopover();
        host.showPopover();
      } catch { /* Without popovers the z-index still puts it above most of the page. */ }
    }

    // The innermost fullscreen element, through open shadow roots.
    function fullscreen() {
      let full = doc.fullscreenElement || null;
      while (full?.shadowRoot?.fullscreenElement) full = full.shadowRoot.fullscreenElement;
      return full;
    }

    // Where the host lives: in the fullscreen element, or its open shadow root, if it can show there.
    function home(full) {
      const root = doc.documentElement || doc.body;
      if (!full || full === video || full === unrendered) return root;
      if (full.shadowRoot) return full.shadowRoot;
      if (replaced.has(full.tagName) || (full.namespaceURI && full.namespaceURI !== xhtml)) return root;
      return full;
    }

    function move(parent) {
      try { if (isOpen()) host.hidePopover(); } catch { /* Removed below either way. */ }
      host.remove();
      parent.append(host);
      raise();
    }

    // Put the host where it can take clicks, and show the close button only where it can.
    function attach() {
      const full = fullscreen(), parent = home(full);
      let moved = false;
      if (host.parentNode !== parent || !host.isConnected) {
        move(parent);
        moved = true;
        // A light child of a shadow host that does not slot it has no box: back to the document.
        if (parent === full && typeof host.getClientRects === 'function' && !host.getClientRects().length) {
          unrendered = full;
          move(home(full));
        }
      }
      // Outside the fullscreen element the button is drawn but takes no clicks. The root element or
      // the body may itself be fullscreen: then the host is inside it.
      const parentNow = host.parentNode;
      outside = !!full && (full === unrendered || (parentNow !== full && parentNow !== full.shadowRoot));
      const hidden = outside || coverBlocked;
      if (close.hidden !== hidden) close.hidden = hidden;
      return moved;
    }

    // Read layout only: one rectangle of the video and the panel's own size.
    function measure() {
      const rect = video.getBoundingClientRect();
      const root = doc.documentElement;
      const width = root?.clientWidth || win.innerWidth || 0, height = root?.clientHeight || win.innerHeight || 0;
      const w = host.offsetWidth || 0, h = host.offsetHeight || 0;
      return {
        left: Math.round(Math.max(margin, Math.min(rect.left + inset, width - w - margin))),
        top: Math.round(Math.max(margin, Math.min(rect.top + inset, height - h - margin))),
        w, h,
        onScreen: rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
          rect.left < width && rect.top < height
      };
    }

    function place(p) {
      set(host.style, 'left', p.left + 'px');
      set(host.style, 'top', p.top + 'px');
      set(host.style, 'visibility', p.onScreen ? 'visible' : 'hidden');
      placed = p;
    }

    function position() {
      if (video && host.isConnected) place(measure());
    }

    function schedule() {
      if (video && !raf) raf = win.requestAnimationFrame(() => { raf = 0; position(); });
    }

    // Something above the close button, such as a site's dialog: raise once, and if that does not
    // help, hide the button, which would pass its click to what is above it. The output's popover
    // takes no pointer events, so it never shows here: toggled() answers it. The host's own root
    // finds the host when it sits in a shadow tree; a hidden button takes no hit test. A button hidden
    // for a cover is shown, tested and hidden again within one call now and then, so nothing paints
    // between; one outside the fullscreen element is never tested.
    function checkCover(p) {
      if (outside) return;
      const retest = coverBlocked;
      if (retest) {
        if (++coverWait < retestUpdates) return;
        coverWait = 0;
        close.hidden = false;
      }
      const root = host.getRootNode?.();
      const hit = (typeof root?.elementFromPoint === 'function' ? root : doc)
        .elementFromPoint(p.left + p.w - closeFromRight, p.top + closeFromTop);
      if (!hit || hit === host) { raisedForCover = coverBlocked = false; return; }
      if (retest || raisedForCover) { coverBlocked = close.hidden = true; coverWait = 0; return; }
      raisedForCover = true;
      raise();
    }

    // Another popover opened, such as the output's over a fullscreen <video>: go back above it, at
    // most a few times in a burst; past that the next update() raises once.
    function toggled(e) {
      if (e.target === host || e.newState !== 'open') return;
      const now = performance.now();
      if (now - burstStart > burstMs) { burstStart = now; burstCount = 0; }
      if (++burstCount > burstRaises) { behind = true; return; }
      raise();
    }

    // The fullscreen element changed: move the host to its new home, and above it.
    function fullscreenChanged() {
      raisedForCover = coverBlocked = behind = false;
      burstStart = -Infinity;
      if (!attach()) raise();
      schedule();
    }

    function listen() {
      events?.abort();
      events = new AbortController();
      const capture = {signal: events.signal, capture: true, passive: true};
      const plain = {signal: events.signal, passive: true};
      doc.addEventListener('scroll', schedule, capture);
      doc.addEventListener('fullscreenchange', fullscreenChanged, capture);
      doc.addEventListener('toggle', toggled, capture);
      // Toggle events do not leave a shadow tree, and the output sits beside the video in it.
      const tree = video.getRootNode?.();
      if (tree && tree !== doc) {
        tree.addEventListener('scroll', schedule, capture);
        tree.addEventListener('toggle', toggled, capture);
      }
      win.addEventListener('resize', schedule, plain);
      win.visualViewport?.addEventListener('resize', schedule, plain);
    }

    function show(target) {
      if (!target) return;
      if (target !== video) {
        video = target;
        raisedForCover = coverBlocked = false;
        listen();
      }
      if (!attach() && !isOpen()) raise();
      position();
    }

    function update(snapshot) {
      render(snapshot && typeof snapshot === 'object' ? snapshot : {});
      if (!video) return;
      if (!attach() && behind) raise();
      behind = false;
      const p = measure();
      // Test the spot where the close button is now; after a move or resize, wait for the next update.
      if (placed?.onScreen && p.onScreen && p.left === placed.left && p.top === placed.top && p.w === placed.w) checkCover(p);
      place(p);
    }

    function hide() {
      events?.abort();
      events = null;
      if (raf) win.cancelAnimationFrame(raf);
      raf = 0;
      video = placed = unrendered = null;
      raisedForCover = coverBlocked = behind = false;
      if (host.isConnected) {
        try { if (isOpen()) host.hidePopover(); } catch { /* Removed below either way. */ }
        host.remove();
      }
      set(host.style, 'visibility', 'hidden');
    }

    return {host, show, update, hide};
  }

  globalThis.SmootherStatsOverlay = Object.freeze({create});
})();
