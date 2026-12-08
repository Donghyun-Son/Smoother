'use strict';

const byId = id => document.getElementById(id);
const toggle = byId('enabled');
toggle.disabled = true;
chrome.storage.local.get({enabled: true}).then(({enabled}) => {
  toggle.checked = enabled;
  toggle.disabled = false;
});
toggle.addEventListener('change', () => chrome.storage.local.set({enabled: toggle.checked}));
byId('open-file').addEventListener('click', async () => {
  let url = chrome.runtime.getURL('local.html');
  if (directFile && tabId != null) {
    try {
      const info = await chrome.tabs.sendMessage(tabId, {type: 'rife-local-file'}, {frameId: 0});
      const file = new URL(info.url);
      if (file.protocol === 'file:' && !file.hostname) {
        const fragment = new URLSearchParams({file: file.href, t: String(info.time), paused: info.paused ? '1' : '0'});
        await chrome.tabs.update(tabId, {url: url + '#' + fragment});
        window.close();
        return;
      }
    } catch { /* A navigated tab can still open the file picker. */ }
  }
  await chrome.tabs.create({url});
  window.close();
});

let tabId, token, best = -1, directFile = false;
async function refresh() {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  tabId = tab?.id;
  best = -1;
  token = crypto.randomUUID();
  try {
    // A tab's playing video may live in a cross-origin iframe. Collect replies
    // from all matching frames without requesting browsing history permissions.
    await chrome.tabs.sendMessage(tabId, {type: 'rife-collect', token});
  } catch {
    // The local file picker is a regular extension page, not a content script.
    try {
      const info = await chrome.runtime.sendMessage({type: 'rife-local-status', tabId});
      render(info);
    } catch { render(); }
  }
}
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== 'rife-frame' || message.token !== token || sender.tab?.id !== tabId) return;
  const info = message.state;
  const group = {running: 6, warming: 5, error: 4, original: 3, off: 2, waiting: 1}[info.kind] || 0;
  const rank = group * 1e12 + (info.visible ? 1e10 : 0) + (info.width || 0) * (info.height || 0);
  if (rank > best) { best = rank; render(info); }
});
function render(state) {
  RifeSettingsUI.showEngine(state?.modelName, state?.backendName, state?.precision, state?.kind);
  directFile = state?.localFile === true;
  byId('open-file').textContent = directFile ? '이 파일을 보간해서 열기' : '로컬 동영상 열기';
  byId('detail').textContent = state?.detail || '영상 페이지를 새로고침해 주세요. PC의 파일은 아래 버튼으로 열 수 있습니다. 브라우저 내부 설정 페이지에서는 실행되지 않습니다.';
  if (state?.kind === 'running' && state.visible === false)
    byId('detail').textContent = '원래 플레이어 조작부 또는 자막을 표시 중입니다.';
  if (state?.outputFallback) byId('detail').textContent += ' ' + state.outputFallback;
  byId('stats').hidden = !state?.codec;
  if (!state?.codec) return;
  const formatRate = fps => fps.toLocaleString('ko-KR', {maximumFractionDigits: 2});
  byId('rate').textContent = formatRate(state.inputFps) + ' → ' + formatRate(state.targetFps) + ' fps';
  byId('actual').textContent = state.outputFps == null ? '측정 중' : state.outputFps.toFixed(1) + ' fps';
  byId('interpolation').textContent = state.interpolationMs == null ? '측정 중' : state.interpolationMs.toFixed(1) + ' ms/장';
  byId('generated').textContent = state.generated.toLocaleString() + '장';
  byId('codec').textContent = state.outputMode === 'lowLatency' ? '저지연 · 동영상 트랙' : '호환 · ' + state.codec;
  byId('delay').textContent = Number.isFinite(state.lagMs) ? Math.round(state.lagMs) + ' ms' : '측정 중';
}
refresh();
setInterval(refresh, 650);
