'use strict';

const byId = id => document.getElementById(id);
const t = SmootherText;
const toggle = byId('enabled');
const siteSetting = byId('site-setting'), siteToggle = byId('site-enabled');
let tabId, token, best = -1, refreshTimer;
let site, disabledSites = [], changedSites = false, accessLost = false;
let receivedChange = false;

function showEnabled(enabled) {
  toggle.checked = enabled;
  token = null;
  clearInterval(refreshTimer);
  if (enabled) {
    refresh();
    refreshTimer = setInterval(refresh, 650);
  } else {
    render({kind: 'off', detail: t(accessLost ? 'siteAccessLost' : 'turnOnToStart')});
  }
}
// The page tells which site it belongs to, once automatic playback is on.
function showSite(name) {
  site = toggle.checked ? name : undefined;
  siteSetting.hidden = !site;
  if (!site) return;
  byId('site-label').textContent = t('siteEnabled', site);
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
    byId('detail').textContent = t('saveSiteFailed');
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
Promise.all([chrome.storage.local.get({interpolationEnabled: false, disabledSites: []}),
  chrome.storage.session.get('accessLost')]).then(([prefs, noted]) => {
  const {interpolationEnabled} = prefs;
  accessLost = noted.accessLost === true;
  if (!changedSites) disabledSites = siteList(prefs.disabledSites);
  if (!receivedChange) showEnabled(interpolationEnabled === true);
  toggle.disabled = false;
}).catch(() => { byId('detail').textContent = t('loadEnabledFailed'); });
const allSites = {origins: ['https://*/*', 'http://*/*']};
toggle.addEventListener('change', async () => {
  const enabled = toggle.checked;
  toggle.disabled = true;
  try {
    if (enabled) {
      // Chrome asks the user, and its dialog may close this popup before the answer. The note
      // lets the background script turn Auto-apply on in that case.
      chrome.storage.session.set({enableRequested: Date.now()});
      const granted = await chrome.permissions.request(allSites);
      await chrome.storage.session.remove('enableRequested');
      if (!granted) {
        showEnabled(false);
        byId('detail').textContent = t('siteAccessNeeded');
        return;
      }
    }
    await chrome.storage.local.set({interpolationEnabled: enabled});
  } catch {
    showEnabled(!enabled);
    byId('detail').textContent = t('saveEnabledFailed');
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
  byId('detail').textContent = state?.detail || t('noVideoPage');
  if (state?.kind === 'running' && state.visible === false)
    byId('detail').textContent = t('originalControlsShown');
  if (state?.outputFallback) byId('detail').textContent += ' ' + state.outputFallback;
  byId('stats').hidden = !state?.codec;
  if (!state?.codec) return;
  const formatRate = fps => fps.toLocaleString(undefined, {maximumFractionDigits: 2});
  byId('rate').textContent = formatRate(state.inputFps) + ' → ' + formatRate(state.targetFps) + ' fps';
  byId('actual').textContent = state.outputFps == null ? t('measuring') : state.outputFps.toFixed(1) + ' fps';
  byId('interpolation').textContent = state.interpolationMs == null ? t('measuring') : t('msPerFrame', state.interpolationMs.toFixed(1));
  byId('generated').textContent = t('frameCount', state.generated.toLocaleString());
  byId('codec').textContent = state.outputMode === 'lowLatency' ? t('outputLowLatency') : t('outputCompatibility', state.codec);
  byId('delay').textContent = Number.isFinite(state.lagMs) ? Math.round(state.lagMs) + ' ms' : t('measuring');
}
