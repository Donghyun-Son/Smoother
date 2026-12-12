(() => {
  'use strict';
  const t = SmootherText;
  // The page's own text is English. Replace it with the browser's language, where there are
  // messages in it.
  document.documentElement.lang = t('language');
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  document.getElementById('privacy-link').href = t('privacyPage');
  // A blank field represents automatic 2× playback.
  const form = document.getElementById('fps-setting');
  const input = document.getElementById('target-fps');
  const apply = document.getElementById('apply-fps');
  const auto = document.getElementById('auto-fps');
  const targetSummary = document.getElementById('settings-target');
  const error = document.getElementById('fps-error');
  const engine = document.getElementById('interpolation-engine');
  const modelStatus = document.getElementById('model-status');
  const model = document.getElementById('model');
  model.textContent = SmootherModel.name;
  const output = document.getElementById('output-mode');
  const align = document.getElementById('align-fps');
  const resolution = document.getElementById('skip-resolution');
  const resolutionWarning = document.getElementById('resolution-warning');
  for (const {width, height} of SmootherResolution.presets) {
    resolution.add(new Option(`${height}p (${width} × ${height})`, String(height)));
  }
  function showResolutionWarning(value) {
    const warn = SmootherResolution.allowsAbove4K(value);
    resolutionWarning.hidden = !warn;
    resolution.setAttribute('aria-describedby', warn ? 'resolution-hint resolution-warning' : 'resolution-hint');
  }
  // The stats panel on the video. Pages without its switch leave it out.
  const statsOverlay = document.getElementById('stats-overlay');
  const controls = {interpolationEngine: engine, outputMode: output, alignFps: align, skipResolution: resolution,
    ...statsOverlay && {statsOverlay}};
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
  const diagnostics = document.getElementById('diagnostics-panel');
  diagnostics.addEventListener('toggle', function showRtxHint() {
    if (!diagnostics.open) return;
    diagnostics.removeEventListener('toggle', showRtxHint);
    // Chrome on Windows ignores powerPreference and warns on every call that sets it
    // (https://crbug.com/369219127), so leave it out there.
    const options = navigator.userAgentData?.platform === 'Windows' ? {} : {powerPreference: 'high-performance'};
    navigator.gpu?.requestAdapter(options)?.then(adapter => {
      document.getElementById('rtx-hint').hidden = !/nvidia/i.test(adapter?.info?.vendor ?? '');
    }, () => {});
  });
  // The shortcut that the user can change at chrome://extensions/shortcuts. Chrome reports an
  // empty one when none is set or the suggested one conflicts.
  const statsShortcut = document.getElementById('stats-shortcut');
  if (statsShortcut && chrome.commands?.getAll) {
    chrome.commands.getAll().then(commands => {
      const key = commands.find(command => command.name === 'toggle-stats')?.shortcut;
      statsShortcut.textContent = t(key ? 'statsOverlayShortcut' : 'statsOverlayNoShortcut', key);
      statsShortcut.hidden = false;
    }, () => {});
  }

  function showSetting(key, value) {
    const el = controls[key];
    if (key === 'interpolationEngine') {
      selected[key] = el.value = value === 'vfg-small' || value === 'vfg-high' ? value : 'rife';
      model.dataset.preferred = el.value === 'rife' ? SmootherModel.name : el.value === 'vfg-small' ? 'VFG Small' : 'VFG High';
      if (model.dataset.active !== 'true') model.textContent = model.dataset.preferred;
      showModelStatus();
    } else if (key === 'alignFps') {
      selected[key] = el.checked = value !== false;
    } else if (key === 'statsOverlay') {
      selected[key] = el.checked = value === true;
    } else if (key === 'skipResolution') {
      // A removed setting returns to the default. A saved 0 means no limit.
      selected[key] = SmootherResolution.presetFor(value ?? SmootherResolution.defaultLimit)?.height ?? 0;
      el.value = String(selected[key]);
      showResolutionWarning(selected[key]);
    } else {
      selected[key] = el.value = ['lowLatency', 'compatibility'].includes(value) ? value : 'canvasVideo';
    }
    el.disabled = false;
  }

  for (const [key, el] of Object.entries(controls)) {
    el.addEventListener('change', async () => {
      const value = el === align || el === statsOverlay ? el.checked : el === resolution ? Number(el.value) : el.value;
      if (el === resolution) showResolutionWarning(value);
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
    auto.disabled = saved === undefined || (saved === 'auto' && !input.value && !input.validity.badInput);
    auto.hidden = auto.disabled;
  }

  function show(value) {
    saved = Number.isFinite(value) && value >= 1 && value <= 240 ? value : 'auto';
    targetSummary.textContent = saved === 'auto' ? t('autoDouble') : saved + ' fps';
    input.value = saved === 'auto' ? '' : String(saved);
    input.disabled = false;
    updateButtons();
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
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (form.reportValidity()) save(input.value === '' ? 'auto' : input.valueAsNumber);
  });
  auto.addEventListener('click', () => save('auto'));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.targetFps) show(changes.targetFps.newValue);
    if (changes.vfgRevision && !changes.interpolationEngine) showModelStatus();
    for (const key of Object.keys(controls)) {
      if (changes[key]) showSetting(key, changes[key].newValue);
    }
  });
  chrome.storage.local.get({targetFps: 'auto', interpolationEngine: 'rife', outputMode: 'canvasVideo', alignFps: true,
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
