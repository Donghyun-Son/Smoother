// Smoother's scripts run in web pages only while the effect is on, with access to sites that
// the user granted. Chrome asks for that access when the popup requests it, and showing its
// dialog may close the popup: this script then finishes enabling the effect.
'use strict';
importScripts('/shared/messages.js', '/shared/saved-sites.js', '/engine/model-store.js');
SmootherModelStore.register();
importScripts('/background/toolbar.js');

const sites = {origins: ['https://*/*', 'http://*/*']};
SmootherToolbar.restore(sites.origins).catch(error => console.warn('Smoother could not restore its tab status.', error));

// Both registration and injection into open tabs run these classic scripts in order.
const scripts = [
  'shared/messages.js', 'shared/resolution.js',
  'engine/gpu-timer.js', 'engine/rife.js', 'engine/adapter.js',
  'engine/model-client.js', 'engine/vfg-small.js', 'engine/vfg-high.js', 'engine/vfg.js',
  'content/output/direct-output.js', 'content/output/gpu-frames.js',
  'content/output/canvas-output.js', 'content/output/native-output.js',
  'content/media-sites.js', 'content/cadence.js', 'content/presentation.js',
  'content/stats-overlay.js', 'content/playback.js'
];
const id = 'smoother';
const popupPage = chrome.runtime.getURL('popup.html');
const managerPage = chrome.runtime.getURL('sites.html');
const siteEditors = [popupPage, managerPage];

function isHostname(site) {
  try { return new URL('https://' + site).hostname === site; }
  catch { return false; }
}

async function updateSites({type, id: undoId, site, enabled}) {
  const {disabledSites, siteRestoreUndo: undo} = await chrome.storage.local.get({disabledSites: [], siteRestoreUndo: null});
  const list = Array.isArray(disabledSites) ? disabledSites : [];
  if (type === 'enable-all-sites') {
    const snapshot = savedSiteNames(list);
    if (snapshot.length) {
      await chrome.storage.local.set({disabledSites: [], siteRestoreUndo: {id: crypto.randomUUID(), sites: snapshot}});
    }
    return true;
  }
  if (type === 'undo-enable-all-sites') {
    if (typeof undoId !== 'string' || !undoId || undoId !== undo?.id) return false;
    const snapshot = savedSiteNames(undo.sites);
    if (!snapshot.length) return false;
    const existing = new Set(list);
    const restored = [...list, ...snapshot.filter(name => !existing.has(name))];
    await chrome.storage.local.set({disabledSites: restored, siteRestoreUndo: null});
    return true;
  }
  const changes = {};
  const currentlyEnabled = !list.includes(site);
  if (currentlyEnabled !== enabled) {
    changes.disabledSites = enabled ? list.filter(name => name !== site) : [...list, site];
  }
  // An explicit choice takes precedence, even when the site already has the requested setting.
  if (Array.isArray(undo?.sites) && undo.sites.includes(site)) {
    const remaining = undo.sites.filter(name => name !== site);
    changes.siteRestoreUndo = remaining.length ? {id: undo.id, sites: remaining} : null;
  }
  if (Object.keys(changes).length) await chrome.storage.local.set(changes);
  return true;
}

// Each page sends a single edit. Read the list after all earlier edits have finished.
let siteWrites = Promise.resolve();
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type === 'smoother-toolbar-removed' && sender.id === chrome.runtime.id && sender.tab?.id >= 0) {
    SmootherToolbar.refresh(sender.tab.id);
    return;
  }
  const single = message?.type === 'set-site-enabled';
  if (!single && message?.type !== 'enable-all-sites' && message?.type !== 'undo-enable-all-sites') return;
  const page = sender.url?.split(/[?#]/, 1)[0];
  const {site, enabled} = message;
  // Removing a saved exception also works for its original spelling in older data.
  const allowed = !single ? page === managerPage :
    siteEditors.includes(page) && typeof enabled === 'boolean' &&
    typeof site === 'string' && !!site && (enabled || isHostname(site));
  if (sender.id !== chrome.runtime.id || !allowed) {
    reply({ok: false});
    return;
  }
  siteWrites = siteWrites.then(() => updateSites(message)).catch(() => false);
  siteWrites.then(ok => reply({ok}));
  return true;
});

// A tab can wait for document_idle indefinitely. Do not hold up registration changes
// while waiting for it, and discard late results once power or site access is lost.
let accessRevision = 0;
async function addToTab(tabId, revision) {
  if (revision !== accessRevision) return;
  try {
    const frames = await chrome.scripting.executeScript({target: {tabId, allFrames: true},
      func: () => globalThis.SmootherLoaded === true});
    const missing = frames.filter(frame => frame.result !== true).map(frame => frame.frameId);
    if (missing.length && revision === accessRevision) {
      await chrome.scripting.executeScript({target: {tabId, frameIds: missing}, files: scripts});
    }
  } catch { /* A page that extensions may not touch, or a frame that has gone. */ }
}

async function addToOpenTabs(revision) {
  const tabs = await chrome.tabs.query({url: sites.origins, discarded: false});
  for (const tab of tabs) addToTab(tab.id, revision);
}

// A page cached before first enable has no scripts to handle pageshow. Chrome 132+
// reports a thaw when restoring it. Only check that tab, never ordinary navigations.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.frozen !== false || !/^https?:/.test(tab.url)) return;
  const revision = accessRevision;
  Promise.all([chrome.storage.local.get({interpolationEnabled: false}), chrome.permissions.contains(sites)])
    .then(([prefs, granted]) => {
      if (prefs.interpolationEnabled === true && granted) return addToTab(tabId, revision);
    }).catch(error => console.warn('Smoother could not restore the tab.', error));
});

async function apply({renew = false, checkTabs = false} = {}) {
  const revision = accessRevision;
  const [{interpolationEnabled}, granted, registered] = await Promise.all([
    chrome.storage.local.get({interpolationEnabled: false}),
    chrome.permissions.contains(sites),
    chrome.scripting.getRegisteredContentScripts({ids: [id]})
  ]);
  const wanted = interpolationEnabled === true && granted;
  const toolbarUpdate = SmootherToolbar.setPower(wanted);
  // The effect cannot stay on without access: the user withdrew it, or an update from a
  // version that had access to all sites from installation did not carry it over. The popup
  // says so until the browser restarts.
  if (interpolationEnabled === true && !granted) {
    await chrome.storage.session.set({accessLost: true});
    await chrome.storage.local.set({interpolationEnabled: false});
  }
  if (wanted) {
    await chrome.storage.session.remove('accessLost');
    // On update, replace even a matching registration that may no longer reach pages.
    const changed = renew || registered[0]?.js?.join() !== scripts.join();
    if (changed) {
      const registration = {id, matches: sites.origins, js: scripts, allFrames: true,
        matchOriginAsFallback: true, runAt: 'document_idle', persistAcrossSessions: true};
      if (renew && registered.length) await chrome.scripting.unregisterContentScripts({ids: [id]});
      if (renew || !registered.length) await chrome.scripting.registerContentScripts([registration]);
      else await chrome.scripting.updateContentScripts([registration]);
    }
    // A saved registration covers future navigations. Restored pages can already have
    // loaded with the previous script list, or before registration finished.
    if (changed || checkTabs) await addToOpenTabs(revision);
  } else if (registered.length) {
    await chrome.scripting.unregisterContentScripts({ids: [id]});
  }
  await toolbarUpdate;
}

// One change at a time: events can follow each other faster than a change completes.
let pending = Promise.resolve();
function sync(options) {
  pending = pending.then(() => apply(options))
    .catch(error => console.warn('Smoother could not update its page scripts.', error));
  return pending;
}

// On a version update, an open settings tab can keep the previous worker alive.
// Repair registration on activation even if the startup event already fired.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(sync({checkTabs: true})));

chrome.runtime.onInstalled.addListener(({reason} = {}) => {
  sync({renew: true});
  if (reason !== 'install' && reason !== 'update') return;
  SmootherModelStore.installLocal().then(results => {
    for (const {id, error} of results) {
      if (error) console.warn(`Smoother could not import ${id} from local-models.`, error);
    }
  }, error => console.warn('Smoother could not read local-models.', error));
});
chrome.runtime.onStartup.addListener(() => sync({checkTabs: true}));
chrome.permissions.onRemoved.addListener(() => {
  accessRevision++;
  sync();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.interpolationEnabled) return;
  const enabled = changes.interpolationEnabled.newValue === true;
  if (!enabled) accessRevision++;
  // A quick off/on can cancel pending probes without ever losing the registration.
  sync({checkTabs: enabled});
});
async function toggleSetting(key) {
  const prefs = await chrome.storage.local.get({[key]: false});
  const enable = prefs[key] !== true;
  if (key === 'interpolationEnabled' && enable && !await chrome.permissions.contains(sites)) {
    // First use and revoked access go through the same disclosure and consent as a click.
    try {
      await chrome.action.openPopup();
    } catch {
      // Chrome 125/126 restrict openPopup to policy-installed extensions.
      await chrome.tabs.create({url: popupPage});
    }
    return;
  }
  await chrome.storage.local.set({[key]: enable});
}

// Chrome can deliver a single key press twice. Filter duplicates per command before
// queueing each read and write, so the next press sees the previous saved value.
const lastToggle = new Map();
let commandWrites = Promise.resolve();
chrome.commands.onCommand.addListener(command => {
  const key = command === 'toggle-interpolation' ? 'interpolationEnabled' :
    command === 'toggle-stats' ? 'statsOverlay' : null;
  if (!key) return;
  const now = Date.now();
  if (now - (lastToggle.get(command) ?? -Infinity) < 250) return;
  lastToggle.set(command, now);
  commandWrites = commandWrites.then(() => toggleSetting(key))
    .catch(error => console.warn('Smoother could not run the shortcut.', error));
  return commandWrites;
});
chrome.permissions.onAdded.addListener(async () => {
  // The popup notes when it asks. Access that was granted some other way turns nothing on.
  const {enableRequested} = await chrome.storage.session.get('enableRequested');
  if (Date.now() - enableRequested < 120000 && await chrome.permissions.contains(sites)) {
    await chrome.storage.session.remove('enableRequested');
    await chrome.storage.local.set({interpolationEnabled: true});
  }
  return sync();
});
