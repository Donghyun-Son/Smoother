(() => {
  'use strict';
  const t = SmootherText;
  // The page's own text is English. Replace it with the browser's language, where there are
  // messages in it.
  document.documentElement.lang = t('language');
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  document.getElementById('privacy-link').href = t('privacyPage');

  // A hover preview lasts while the pointer is over the icon or its help.
  // A click pins it, leaving subsequent clicks, Escape and light dismiss to Chrome.
  for (const button of document.querySelectorAll('.info-button')) {
    const help = button.popoverTargetElement;
    let timer, preview = false;
    const cancel = () => clearTimeout(timer);
    function leave() {
      cancel();
      if (preview) timer = setTimeout(() => help.hidePopover(), 180);
    }
    button.addEventListener('pointerenter', event => {
      if (event.pointerType !== 'mouse') return;
      cancel();
      if (help.matches(':popover-open')) return;
      timer = setTimeout(() => {
        if (!button.matches(':hover') || help.matches(':popover-open')) return;
        help.showPopover();
        preview = true;
      }, 120);
    });
    button.addEventListener('pointerleave', leave);
    help.addEventListener('pointerenter', cancel);
    help.addEventListener('pointerleave', leave);
    help.addEventListener('beforetoggle', () => {
      cancel();
      preview = false;
    });
    button.addEventListener('click', event => {
      cancel();
      if (!preview) return;
      event.preventDefault();
      preview = false;
    });
  }
  // A blank field represents automatic 2× playback.
  const form = document.getElementById('fps-setting');
  const input = document.getElementById('target-fps');
  const apply = document.getElementById('apply-fps');
  const presets = document.getElementById('fps-presets');
  const choices = document.querySelectorAll('[data-fps]');
  const editor = document.getElementById('fps-controls');
  const edit = document.getElementById('edit-fps');
  const customLabel = document.getElementById('custom-label');
  const settingsSummary = document.getElementById('settings-summary');
  const error = document.getElementById('fps-error');
  const engine = document.getElementById('interpolation-engine');
  const engines = document.querySelectorAll('[data-engine]');
  const modelStatus = document.getElementById('model-status');
  const model = document.getElementById('model');
  model.textContent = SmootherModel.name;
  const output = document.getElementById('output-mode');
  const methods = document.querySelectorAll('[data-method]');
  const align = document.getElementById('align-fps');
  const rifeAutoOptimize = document.getElementById('rife-auto-optimize');
  const rifeManual = document.getElementById('rife-manual');
  const rifeAutoNote = document.getElementById('rife-auto-note');
  const rifeOptions = {
    rifePerFrameMotion: document.getElementById('rife-per-frame-motion'),
    rifeOverlayProtection: document.getElementById('rife-overlay-protection'),
    rifeSceneDetection: document.getElementById('rife-scene-detection')
  };
  const rifeSummary = document.getElementById('rife-summary');
  const resolution = document.getElementById('skip-resolution');
  const resolutionWarning = document.getElementById('resolution-warning');
  for (const {width, height} of SmootherResolution.presets) {
    resolution.add(new Option(`${height}p (${width} × ${height})`, String(height)));
  }
  function showResolutionInfo(value) {
    const preset = SmootherResolution.presetFor(value);
    document.getElementById('resolution-limit').textContent = preset
      ? t('resolutionPixels', preset.height, preset.pixels.toLocaleString(document.documentElement.lang))
      : t('noResolutionLimit');
    document.getElementById('resolution-hint').textContent = preset
      ? t('skipResolutionHint', preset.width, preset.height) : t('unlimitedResolutionHint');
    const warn = SmootherResolution.allowsAbove4K(value);
    resolutionWarning.hidden = !warn;
    resolution.setAttribute('aria-describedby', warn ? 'resolution-hint resolution-warning' : 'resolution-hint');
  }
  // The stats panel on the video. Pages without its switch leave it out.
  const statsOverlay = document.getElementById('stats-overlay');
  const controls = {interpolationEngine: engine, outputMode: output, alignFps: align, skipResolution: resolution,
    rifeAutoOptimize, ...rifeOptions, ...statsOverlay && {statsOverlay}};
  const selected = {};
  let saved;

  let statusRequest = 0;
  async function showModelStatus() {
    const request = ++statusRequest;
    const id = engine.value;
    modelStatus.textContent = '';
    if (id === 'rife') return;
    try {
      const installed = await SmootherModelStore.list();
      if (request === statusRequest) modelStatus.textContent = t(installed[id] ? 'modelInstalled' : 'modelMissing');
    } catch {
      if (request === statusRequest) modelStatus.textContent = t('modelStatusFailed');
    }
  }
  document.getElementById('back-to-monitor').addEventListener('click', () => {
    const panel = document.querySelector('details[open]');
    if (!panel) return;
    panel.open = false;
    panel.querySelector('summary').focus();
  });
  // Read the actual bindings. A suggested key may be in use or remapped by the user.
  const shortcutsUrl = 'chrome://extensions/shortcuts';
  document.getElementById('edit-shortcuts').addEventListener('click', async () => {
    try {
      await chrome.tabs.create({url: shortcutsUrl});
    } catch {
      error.textContent = t('shortcutsManual', shortcutsUrl);
      error.hidden = false;
    }
  });
  chrome.commands.getAll().then(commands => {
    for (const [name, id] of [['toggle-interpolation', 'power-shortcut'], ['toggle-stats', 'stats-shortcut']]) {
      const key = commands.find(command => command.name === name)?.shortcut;
      const hint = document.getElementById(id);
      hint.textContent = key || t('shortcutUnset');
      hint.hidden = false;
    }
  }, () => {});

  function showSetting(key, value) {
    const el = controls[key];
    if (key === 'interpolationEngine') {
      selected[key] = el.value = value === 'vfg-small' || value === 'vfg-high' ? value : 'rife';
      for (const entry of engines) entry.setAttribute('aria-current', String(entry.dataset.engine === el.value));
      model.dataset.preferred = el.value === 'rife' ? SmootherModel.name : el.value === 'vfg-small' ? 'VFG Small' : 'VFG High';
      if (model.dataset.active !== 'true') model.textContent = model.dataset.preferred;
      showModelStatus();
    } else if (key === 'rifeAutoOptimize' || Object.hasOwn(rifeOptions, key)) {
      // Keep the manual choices in sync while automatic mode controls playback.
      selected[key] = el.checked = value !== false;
      const auto = selected.rifeAutoOptimize !== false;
      rifeManual.hidden = auto;
      rifeAutoNote.hidden = !auto;
      const keys = Object.keys(rifeOptions);
      rifeSummary.textContent = auto ? t('rifeAutoOptimize') :
        t('rifeSettingsCount', keys.filter(name => selected[name] !== false).length, keys.length);
    } else if (key === 'alignFps') {
      selected[key] = el.checked = value !== false;
    } else if (key === 'statsOverlay') {
      selected[key] = el.checked = value === true;
    } else if (key === 'skipResolution') {
      // A removed setting returns to the default. A saved 0 means no limit.
      selected[key] = SmootherResolution.presetFor(value ?? SmootherResolution.defaultLimit)?.height ?? 0;
      el.value = String(selected[key]);
      showResolutionInfo(selected[key]);
    } else {
      selected[key] = el.value = ['lowLatency', 'compatibility'].includes(value) ? value : 'canvasVideo';
      for (const method of methods) method.setAttribute('aria-current', String(method.dataset.method === el.value));
    }
    if (el === engine || el === output) {
      const method = output.value === 'compatibility' ? t('outputCompatibilityOption') :
        output.value === 'lowLatency' ? t('outputDirectFrames') : t('outputCanvasVideo');
      const name = engine.value === 'rife' ? 'RIFE' : model.dataset.preferred;
      settingsSummary.textContent = name + ' · ' + method;
    }
    el.disabled = false;
  }

  for (const [key, el] of Object.entries(controls)) {
    el.addEventListener('change', async () => {
      const value = typeof selected[key] === 'boolean' ? el.checked : el === resolution ? Number(el.value) : el.value;
      if (el === resolution) showResolutionInfo(value);
      el.disabled = true;
      try {
        await chrome.storage.local.set({[key]: value});
        error.hidden = true;
      } catch {
        showSetting(key, selected[key]);
        error.textContent = t('saveSettingsFailed');
        error.hidden = false;
      } finally {
        el.disabled = false;
      }
    });
  }

  function updateButtons() {
    apply.disabled = saved === undefined || (input.validity.valid &&
      (input.value === '' ? saved === 'auto' : input.valueAsNumber === saved));
  }

  function setEditing(open) {
    editor.hidden = !open;
    presets.hidden = open;
    edit.setAttribute('aria-expanded', String(open));
    customLabel.textContent = open ? t('cancelEdit') :
      edit.dataset.custom === 'true' ? saved + ' fps' : t('customFps');
    input.value = saved === 'auto' ? '' : String(saved);
    input.disabled = !open;
    updateButtons();
    if (open) {
      input.focus();
      input.select();
    }
  }

  function show(value) {
    const wasEditing = !editor.hidden && saved !== undefined;
    saved = Number.isFinite(value) && value >= 1 && value <= 240 ? value : 'auto';
    let custom = true;
    for (const choice of choices) {
      const current = choice.dataset.fps === String(saved);
      if (current) custom = false;
      choice.setAttribute('aria-pressed', String(current));
      choice.disabled = false;
    }
    edit.disabled = false;
    edit.dataset.custom = String(custom);
    setEditing(false);
    if (wasEditing) edit.focus();
  }

  async function save(value) {
    try {
      await chrome.storage.local.set({targetFps: value});
      error.hidden = true;
      show(value);
    } catch {
      error.textContent = t('saveTargetFailed');
      error.hidden = false;
    }
  }

  input.addEventListener('input', updateButtons);
  edit.addEventListener('click', () => setEditing(editor.hidden));
  for (const choice of choices) {
    choice.addEventListener('click', () => {
      const fps = choice.dataset.fps;
      if (fps !== String(saved)) save(fps === 'auto' ? 'auto' : Number(fps));
    });
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (form.reportValidity()) save(input.value === '' ? 'auto' : input.valueAsNumber);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.targetFps) show(changes.targetFps.newValue);
    if (changes.vfgRevision && !changes.interpolationEngine) showModelStatus();
    for (const key of Object.keys(controls)) {
      if (changes[key]) showSetting(key, changes[key].newValue);
    }
  });
  chrome.storage.local.get({targetFps: 'auto', interpolationEngine: 'rife', outputMode: 'canvasVideo', alignFps: true,
    rifeAutoOptimize: true, rifePerFrameMotion: true, rifeOverlayProtection: true, rifeSceneDetection: true,
    skipResolution: SmootherResolution.defaultLimit, statsOverlay: false}).then(prefs => {
    if (saved === undefined) show(prefs.targetFps);
    for (const key of Object.keys(controls)) {
      if (!Object.hasOwn(selected, key)) showSetting(key, prefs[key]);
    }
  }).catch(() => {
    error.textContent = t('loadSettingsFailed');
    error.hidden = false;
  });
})();
