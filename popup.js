'use strict';

const byId = id => document.getElementById(id);
const toggle = byId('enabled');
const siteSetting = byId('site-setting'), siteToggle = byId('site-enabled');
let tabId, token, best = -1, refreshTimer;
let site, disabledSites = [], changedSites = false;
let receivedChange = false;

function showEnabled(enabled) {
  toggle.checked = enabled;
  token = null;
  clearInterval(refreshTimer);
  if (enabled) {
    refresh();
    refreshTimer = setInterval(refresh, 650);
  } else {
    render({kind: 'off', detail: '자동 적용을 켜면 웹 동영상 보간을 시작합니다.'});
  }
}
// The page tells which site it belongs to, once automatic playback is on.
function showSite(name) {
  site = toggle.checked ? name : undefined;
  siteSetting.hidden = !site;
  if (!site) return;
  byId('site-label').textContent = '이 사이트(' + site + ')에서 사용';
  if (!siteToggle.disabled) siteToggle.checked = !disabledSites.includes(site);
}
const siteList = value => Array.isArray(value) ? value : [];
siteToggle.addEventListener('change', async () => {
  const use = siteToggle.checked, name = site;
  siteToggle.disabled = true;
  try {
    const saved = siteList((await chrome.storage.local.get({disabledSites: []})).disabledSites);
    await chrome.storage.local.set({disabledSites: [...saved.filter(entry => entry !== name), ...(use ? [] : [name])]});
  } catch {
    siteToggle.checked = !use;
    byId('detail').textContent = '사이트 설정을 저장하지 못했습니다. 다시 시도해 주세요.';
  } finally {
    siteToggle.disabled = false;
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.disabledSites) {
    disabledSites = siteList(changes.disabledSites.newValue);
    changedSites = true;
    showSite(site);
  }
  if (!changes.interpolationEnabled) return;
  receivedChange = true;
  showEnabled(changes.interpolationEnabled.newValue === true);
});
chrome.storage.local.get({interpolationEnabled: false, disabledSites: []}).then(prefs => {
  const {interpolationEnabled} = prefs;
  if (!changedSites) disabledSites = siteList(prefs.disabledSites);
  if (!receivedChange) showEnabled(interpolationEnabled === true);
  toggle.disabled = false;
}).catch(() => { byId('detail').textContent = '자동 적용 설정을 읽지 못했습니다. 팝업을 다시 열어 주세요.'; });
toggle.addEventListener('change', async () => {
  const enabled = toggle.checked;
  toggle.disabled = true;
  try {
    await chrome.storage.local.set({interpolationEnabled: enabled});
  } catch {
    showEnabled(!enabled);
    byId('detail').textContent = '자동 적용 설정을 저장하지 못했습니다. 다시 시도해 주세요.';
  } finally {
    toggle.disabled = false;
  }
});
async function refresh() {
  const request = crypto.randomUUID();
  token = request;
  try {
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    if (request !== token) return;
    tabId = tab?.id;
    best = -1;
    // A tab's playing video may live in a cross-origin iframe. Collect replies
    // from all matching frames without requesting browsing history permissions.
    await chrome.tabs.sendMessage(tabId, {type: 'rife-collect', token});
  } catch {
    if (request === token) render();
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
  showSite(state?.site);
  RifeSettingsUI.showBackend(state?.backendName, state?.precision, state?.kind);
  byId('detail').textContent = state?.detail || '웹 동영상이 있는 페이지를 열어 주세요. 이미 열려 있다면 페이지를 새로고침해 주세요.';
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
