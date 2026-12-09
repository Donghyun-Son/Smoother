(() => {
  'use strict';
  // A blank field represents automatic 2× playback.
  const form = document.getElementById('fps-setting');
  const input = document.getElementById('target-fps');
  const apply = document.getElementById('apply-fps');
  const auto = document.getElementById('auto-fps');
  const error = document.getElementById('fps-error');
  const output = document.getElementById('output-mode');
  const align = document.getElementById('align-fps');
  const controls = {outputMode: output, alignFps: align};
  const selected = {};
  let saved;

  document.getElementById('model').textContent = YTRifeEngine.modelName;
  // RTX Video exists only on NVIDIA GPUs.
  navigator.gpu?.requestAdapter({powerPreference: 'high-performance'})?.then(adapter => {
    document.getElementById('rtx-hint').hidden = !/nvidia/i.test(adapter?.info?.vendor ?? '');
  }, () => {});

  function showSetting(key, value) {
    const el = controls[key];
    if (key === 'alignFps') {
      selected[key] = el.checked = value !== false;
    } else {
      selected[key] = el.value = value === 'lowLatency' ? value : 'compatibility';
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
  chrome.storage.local.get({targetFps: 'auto', outputMode: 'compatibility', alignFps: true}).then(prefs => {
    if (saved === undefined) show(prefs.targetFps);
    for (const key of Object.keys(controls)) {
      if (!Object.hasOwn(selected, key)) showSetting(key, prefs[key]);
    }
  }).catch(() => {
    error.textContent = '보간 설정을 읽지 못했습니다.';
    error.hidden = false;
  });

  function showBackend(backendName, precision, kind) {
    const inactive = kind === 'warming' ? '준비 중' : kind === 'waiting' ? '대기 중' : '미사용';
    document.getElementById('backend').textContent = backendName
      ? [backendName, precision].filter(Boolean).join(' · ') : inactive;
  }
  globalThis.RifeSettingsUI = Object.freeze({showBackend});
  showBackend(null, null, 'waiting');
})();
