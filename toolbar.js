// The global badge is the fallback on pages that cannot run content scripts.
// Each connected frame contributes one current state, never a history of samples.
const SmootherToolbar = (() => {
  'use strict';
  const t = SmootherText;
  const tabs = new Map();
  let enabled;
  const idle = '#2861ad', active = '#087550', original = '#6d677b';
  const fallback = on => on
    ? {text: 'ON', color: idle, title: t('toolbarOn')}
    : {text: 'OFF', color: '#59615f', title: t('toolbarOff')};

  function appearance(info) {
    const show = (text, color, heading, detail) => ({
      text, color, title: [t('toolbarStatus', heading), detail].filter(Boolean).join('\n')
    });
    if (!info) return fallback(true);
    const {kind, detail, inputFps, outputFps} = info;
    switch (kind) {
      case 'running': {
        if (!info.visible) return show('–', original, t('effectOriginal'), detail || t('originalControlsShown'));
        if (!(Number.isFinite(outputFps) && outputFps > 0)) return show('…', active, t('effectActive'), t('measuring'));
        const source = Number.isFinite(inputFps) ? String(+inputFps.toFixed(2)) : '—';
        return show(String(Math.round(outputFps)), active, t('effectActive'),
          t('toolbarRates', source, +outputFps.toFixed(1)));
      }
      case 'off': return show('–', original, t('effectOffSite'));
      case 'original': return show('–', original, t('effectOriginal'), detail);
      case 'error': return show('!', '#b34432', t('effectError'), detail);
      case 'warming': return show('ON', idle, t('effectWarming'), detail);
      default: return show('ON', idle, t('effectWaiting'), detail);
    }
  }

  function paint(tabId, next, previous) {
    const scope = tabId == null ? {} : {tabId};
    const writes = [];
    if (next.text !== previous?.text) writes.push(chrome.action.setBadgeText({...scope, text: next.text}));
    if (next.title !== previous?.title) writes.push(chrome.action.setTitle({...scope, title: next.title}));
    if (next.color !== previous?.color) writes.push(chrome.action.setBadgeBackgroundColor({...scope, color: next.color}));
    if (tabId == null) writes.push(chrome.action.setBadgeTextColor({color: '#ffffff'}));
    return Promise.all(writes).catch(error => {
      // A tab can disappear between a final report and these calls.
      if (tabId == null) console.warn('Smoother could not update its toolbar status.', error);
    });
  }

  function render(tabId, tab) {
    let best, rank = -1;
    for (const info of tab.frames.values()) {
      if (!info) continue;
      const score = SmootherFrameRank(info);
      if (score > rank) { rank = score; best = info; }
    }
    const next = enabled === false || tab.off ? fallback(false) : appearance(best);
    const update = paint(tabId, next, tab.last);
    tab.last = next;
    return update;
  }

  function refresh(tabId) {
    chrome.tabs.sendMessage(tabId, {type: 'smoother-toolbar-refresh'}).catch(() => {});
  }

  // A closing iframe can wake the worker but disappear before its message is
  // delivered. Rebuild visible tabs once on wake, without keeping idle pages alive.
  async function restore(origins) {
    if (await chrome.action.getBadgeText({}) !== 'ON' || enabled !== undefined) return;
    for (const tab of await chrome.tabs.query({active: true, discarded: false, url: origins})) {
      refresh(tab.id);
    }
  }

  // Ports also notify us when an embedded player is removed without a pause event.
  chrome.runtime.onConnect.addListener(port => {
    const sender = port.sender, tabId = sender?.tab?.id;
    if (port.name !== 'smoother-toolbar' || sender?.id !== chrome.runtime.id || !Number.isInteger(tabId) || tabId < 0) return;
    let tab = tabs.get(tabId);
    if (!tab) {
      tab = {frames: new Map()};
      tabs.set(tabId, tab);
      // When a child reconnects first, include players that haven't changed.
      if (sender.frameId !== 0) refresh(tabId);
    }
    // Reserve the slot before a different frame can disconnect and drop the tab.
    tab.frames.set(port, null);
    port.onMessage.addListener(info => {
      if (sender.frameId === 0) tab.off = info.disabled;
      tab.frames.set(port, info);
      render(tabId, tab);
    });
    port.onDisconnect.addListener(() => {
      // A page entering the back/forward cache closes its port with an error.
      void chrome.runtime.lastError;
      tab.frames.delete(port);
      render(tabId, tab);
      if (!tab.frames.size) tabs.delete(tabId);
    });
  });

  function setPower(on) {
    enabled = on;
    const writes = [paint(null, fallback(on))];
    for (const [tabId, tab] of tabs) writes.push(render(tabId, tab));
    return Promise.all(writes);
  }
  return {setPower, refresh, restore};
})();
