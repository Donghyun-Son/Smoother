(() => {
  'use strict';
  // Used by both extension pages. A blank field represents automatic 2× playback.
  const form = document.getElementById('fps-setting');
  const input = document.getElementById('target-fps');
  const apply = document.getElementById('apply-fps');
  const auto = document.getElementById('auto-fps');
  const error = document.getElementById('fps-error');
  const model = document.getElementById('rife-model');
  const output = document.getElementById('output-mode');
  const align = document.getElementById('align-fps');
  const controls = {rifeModel: model, outputMode: output, alignFps: align};
  const selected = {};
  let saved, activeModel;

  for (const version of Object.keys(YTRifeEngine.models)) {
    const label = 'v' + version + (version === YTRifeEngine.defaultModel ? ' (기본)' : '');
    model.add(new Option(label, version));
  }

  function showSetting(key, value) {
    const el = controls[key];
    if (key === 'alignFps') {
      selected[key] = el.checked = value !== false;
    } else {
      if (key === 'rifeModel') value = Object.hasOwn(YTRifeEngine.models, value) ? value : YTRifeEngine.defaultModel;
      if (key === 'outputMode') value = value === 'lowLatency' ? value : 'compatibility';
      selected[key] = el.value = value;
      if (key === 'rifeModel' && !activeModel) document.getElementById('model').textContent = YTRifeEngine.models[value];
    }
    el.disabled = false;
  }

  for (const [key, el] of Object.entries(controls)) {
    el.addEventListener('change', async () => {
      const value = el === align ? el.checked : el.value;
      el.disabled = true;
      try {
        await chrome.storage.local.set({[key]: value});
        error.hidden = true;
      } catch {
        showSetting(key, selected[key]);
        error.textContent = '재생 설정을 저장하지 못했습니다. 다시 시도해 주세요.';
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
  }

  function show(value) {
    saved = Number.isFinite(value) && value >= 1 && value <= 240 ? value : 'auto';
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
      error.textContent = '목표 FPS를 저장하지 못했습니다. 다시 시도해 주세요.';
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
    for (const key of Object.keys(controls)) {
      if (changes[key]) showSetting(key, changes[key].newValue);
    }
  });
  chrome.storage.local.get({targetFps: 'auto', rifeModel: YTRifeEngine.defaultModel, outputMode: 'compatibility', alignFps: true}).then(prefs => {
    if (saved === undefined) show(prefs.targetFps);
    for (const key of Object.keys(controls)) {
      if (!Object.hasOwn(selected, key)) showSetting(key, prefs[key]);
    }
  }).catch(() => {
    error.textContent = '보간 설정을 읽지 못했습니다.';
    error.hidden = false;
  });

  function showEngine(modelName, backendName, precision, kind) {
    activeModel = modelName;
    document.getElementById('model-label').textContent = modelName ? '사용 모델' : '선택 모델';
    document.getElementById('model').textContent = modelName || YTRifeEngine.models[selected.rifeModel || YTRifeEngine.defaultModel];
    const inactive = kind === 'warming' ? '준비 중' : kind === 'waiting' ? '대기 중' : '미사용';
    document.getElementById('backend').textContent = backendName
      ? [backendName, precision].filter(Boolean).join(' · ') : inactive;
  }
  globalThis.RifeSettingsUI = Object.freeze({showEngine});
  showEngine(null, null, null, 'waiting');
})();
