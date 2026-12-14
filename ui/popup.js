'use strict';

const byId = id => document.getElementById(id);
const t = SmootherText;
const toggle = byId('enabled');
const isEnabled = () => toggle.ariaChecked === 'true';
const siteSetting = byId('site-setting'), siteToggle = byId('site-enabled');
const allSites = {origins: ['https://*/*', 'http://*/*']};
let poll, shownRank = -1, refreshTimer;
let site, disabledSites = [], changedSites = false, accessLost = false;
let receivedChange = false, notice = '';
let hasAccess = false, accessRead = 0;

function showPermissionNote() {
  const show = !isEnabled() && !hasAccess;
  byId('data-use').hidden = !show;
  toggle.setAttribute('aria-describedby', show ? 'power-shortcut data-use' : 'power-shortcut');
}

async function readAccess() {
  const revision = ++accessRead;
  const granted = await chrome.permissions.contains(allSites).catch(() => false);
  if (revision !== accessRead) return;
  hasAccess = granted;
  showPermissionNote();
}
chrome.permissions.onAdded.addListener(readAccess);
chrome.permissions.onRemoved.addListener(readAccess);
readAccess();

function showText(id, value) {
  const element = byId(id);
  if (element.textContent !== value) element.textContent = value;
}

function showDetail(detail) {
  const message = notice || detail;
  showText('detail', message);
  byId('detail').hidden = !message;
  byId('status-card').hidden = !isEnabled() && !message;
}

function startPolling(name) {
  poll = undefined;
  shownRank = -1;
  render({kind: 'checking', site: name});
  refresh();
}

function showEnabled(enabled) {
  toggle.ariaChecked = String(enabled);
  showPermissionNote();
  poll = undefined;
  clearInterval(refreshTimer);
  if (enabled) {
    accessLost = false;
    startPolling();
    refreshTimer = setInterval(refresh, 650);
  } else {
    render({kind: 'off', detail: accessLost ? t('siteAccessLost') : ''});
  }
}
// The page tells which site it belongs to, once automatic playback is on.
function showSite(name) {
  site = isEnabled() ? name : undefined;
  siteSetting.hidden = !site;
  if (!site) return;
  showText('site-label', site);
  if (!siteToggle.disabled) siteToggle.checked = !disabledSites.includes(site);
}
function showDisabledSites(value) {
  disabledSites = savedSiteNames(value);
  byId('excluded-count').hidden = disabledSites.length === 0;
  showText('excluded-count', t('sitesOffCount', disabledSites.length));
}

byId('manage-sites').addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const url = event.currentTarget.href;
  chrome.runtime.openOptionsPage().catch(() => window.open(url, '_blank', 'noopener'));
});
siteToggle.addEventListener('change', async () => {
  const use = siteToggle.checked, name = site, previousList = disabledSites;
  siteToggle.disabled = true;
  notice = '';
  try {
    const result = await chrome.runtime.sendMessage({type: 'set-site-enabled', site: name, enabled: use});
    if (!result?.ok) throw Error();
  } catch {
    siteToggle.checked = !use;
    notice = t('saveSiteFailed');
    showDetail('');
  } finally {
    siteToggle.disabled = false;
    if (site !== name || disabledSites !== previousList) showSite(site);
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.accessLost) {
    accessLost = changes.accessLost.newValue === true;
    if (!isEnabled() && !toggle.disabled) showEnabled(false);
  }
  if (area !== 'local') return;
  if (changes.disabledSites) {
    const wasExcluded = disabledSites.includes(site);
    showDisabledSites(changes.disabledSites.newValue);
    changedSites = true;
    if (site && wasExcluded !== disabledSites.includes(site)) startPolling(site);
  }
  if (!changes.interpolationEnabled) return;
  receivedChange = true;
  notice = '';
  showEnabled(changes.interpolationEnabled.newValue === true);
});
Promise.all([chrome.storage.local.get({interpolationEnabled: false, disabledSites: []}),
  chrome.storage.session.get('accessLost')]).then(([prefs, noted]) => {
  const {interpolationEnabled} = prefs;
  accessLost = noted.accessLost === true;
  if (!changedSites) showDisabledSites(prefs.disabledSites);
  if (!receivedChange) showEnabled(interpolationEnabled === true);
  toggle.disabled = false;
}).catch(() => { render({kind: 'unavailable', detail: t('loadEnabledFailed')}); });
toggle.addEventListener('click', async () => {
  if (toggle.disabled || toggle.ariaDisabled === 'true') return;
  const enabled = !isEnabled();
  // Keep keyboard focus and the last confirmed power state while Chrome handles the request.
  toggle.ariaDisabled = 'true';
  notice = '';
  try {
    if (enabled) {
      // Chrome asks the user, and its dialog may close this popup before the answer. The note
      // lets the background script turn interpolation on in that case.
      chrome.storage.session.set({enableRequested: Date.now()});
      const granted = await chrome.permissions.request(allSites);
      await chrome.storage.session.remove('enableRequested');
      if (!granted) {
        notice = t('siteAccessNeeded');
        showEnabled(false);
        return;
      }
    }
    await chrome.storage.local.set({interpolationEnabled: enabled});
  } catch {
    notice = t('saveEnabledFailed');
    showEnabled(isEnabled());
  } finally {
    toggle.ariaDisabled = 'false';
  }
});
async function refresh() {
  // When a player disappears or stops, publish the best reply from the completed poll.
  // An idle iframe replying first on the next poll must not briefly replace a playing one.
  if (poll?.complete && (!poll.frame || poll.rank < shownRank)) {
    shownRank = poll.rank;
    render(poll.frame);
  }
  const request = {token: crypto.randomUUID(), rank: -1};
  poll = request;
  try {
    const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
    if (request !== poll) return;
    request.tabId = tab?.id;
    // A tab's playing video may live in a cross-origin iframe. Collect replies
    // from all matching frames without requesting browsing history permissions.
    await chrome.tabs.sendMessage(request.tabId, {type: 'rife-collect', token: request.token});
    request.complete = true;
  } catch {
    request.complete = true;
    if (request === poll && !request.frame) {
      shownRank = -1;
      render();
    }
  }
}
chrome.runtime.onMessage.addListener((message, sender) => {
  if (!poll || message?.type !== 'rife-frame' || message.token !== poll.token || sender.tab?.id !== poll.tabId) return;
  const info = message.state;
  const rank = SmootherFrameRank(info);
  if (rank <= poll.rank) return;
  poll.rank = rank;
  poll.frame = info;
  if (rank >= shownRank) {
    shownRank = rank;
    render(info);
  }
});

function playbackStatus(state) {
  if (site && (disabledSites.includes(site) || state?.kind === 'off'))
    return ['off', t('effectOffSite')];
  switch (state?.kind) {
    case 'off': return ['off', t('effectOff'), state.detail];
    case 'checking': return ['waiting', t('checkingTab')];
    case 'running': return state.visible === true
      ? ['active', t('effectActive')]
      : ['original', t('effectOriginal'), t('originalControlsShown')];
    case 'original': return ['original', t('effectOriginal'), state.detail];
    case 'warming': return ['waiting', t('effectWarming'), state.detail];
    case 'error': return ['error', t('effectError'), state.detail];
    case 'unavailable': return ['error', t('statusUnavailable'), state.detail];
    case 'waiting': return ['waiting', t('effectWaiting'), state.detail === t('playToStart') ? '' : state.detail];
    default: return ['waiting', t('effectWaiting'), t('noVideoPage')];
  }
}

const formatRate = (fps, digits = 2) => Number.isFinite(fps)
  ? fps.toLocaleString(undefined, {maximumFractionDigits: digits}) : '—';

function render(state) {
  showSite(state?.site);
  const [mode, title, detail] = playbackStatus(state);
  byId('status-card').dataset.state = mode;
  showText('status-title', title);
  const diagnostics = mode === 'off' ? undefined : state;
  showDetail([detail, diagnostics?.engineFallback, diagnostics?.outputFallback].filter(Boolean).join(' '));
  byId('live-rates').hidden = mode !== 'active';
  if (mode === 'active') {
    showText('source-rate', formatRate(state.inputFps));
    showText('output-rate', formatRate(state.outputFps, 1));
  }
  const model = byId('model');
  model.dataset.active = String(!!diagnostics?.modelName);
  showText('model-label', t(diagnostics?.modelName ? 'activeModel' : 'labelModel'));
  showText('model', diagnostics?.modelName || model.dataset.preferred || SmootherModel.name);
  const size = diagnostics?.width > 0 && diagnostics.height > 0
    ? diagnostics.width + ' × ' + diagnostics.height : '';
  showText('source-resolution', size || '—');
  showText('resolution-summary', size);
  const backend = diagnostics?.backendName ? [diagnostics.backendName, diagnostics.precision].filter(Boolean).join(' · ')
    : diagnostics?.kind === 'warming' ? t('backendPreparing')
    : diagnostics?.kind === 'waiting' ? t('backendWaiting') : t('backendUnused');
  showText('backend', backend);
  byId('stats').hidden = !diagnostics?.codec;
  if (byId('stats').hidden) return;
  const speed = state.playbackRate ?? 1;
  byId('rate').textContent = formatRate(state.inputFps) + ' → ' + formatRate(state.targetFps * speed) + ' fps' +
    (speed === 1 ? '' : ' · ' + t('statsSpeed', formatRate(speed)));
  byId('actual').textContent = state.outputFps == null ? t('measuring') : state.outputFps.toFixed(1) + ' fps';
  byId('interpolation').textContent = state.interpolationMs == null ? t('measuring') : t('msPerFrame', state.interpolationMs.toFixed(1));
  byId('generated').textContent = t('frameCount', state.generated.toLocaleString());
  byId('codec').textContent = state.outputMode === 'lowLatency' ? t('outputDirectFrames')
    : state.outputMode === 'canvasVideo' ? t('outputCanvasVideo') : t('outputCompatibility', state.codec);
  byId('delay').textContent = Number.isFinite(state.lagMs) ? Math.round(state.lagMs) + ' ms' : t('measuring');
}
