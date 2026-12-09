'use strict';

const byId = id => document.getElementById(id);
const t = SmootherText;
const list = byId('sites-list');
const enableAll = byId('enable-all');
const undo = byId('undo-enable-all');
const pending = new Set();
let sites, powerOn, undoId, bulkPending = false;

document.documentElement.lang = t('language');
document.title = t('manageSites') + ' | Smoother';
document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
byId('privacy-link').href = t('privacyPage');

function showPowerNote() {
  byId('power-note').hidden = powerOn !== false || !sites?.length;
}

function showUndo(record) {
  const hasSites = Array.isArray(record?.sites) && record.sites.length > 0;
  const id = hasSites && typeof record.id === 'string' && record.id ? record.id : null;
  if (id === undoId) return;
  const focused = document.activeElement === undo;
  undoId = id;
  byId('undo-panel').hidden = !id;
  byId('undo-note').textContent = id ? t('undoBulkAvailable') : '';
  if (focused && !id) byId('list-title').focus({preventScroll: true});

  const error = byId('save-error');
  if (error.dataset.undoId) error.textContent = '';
  if (id) byId('feedback').textContent = '';
}

function makeRow(site) {
  const row = document.createElement('li');
  row.className = 'site-row';
  const initial = document.createElement('span');
  initial.className = 'initial';
  initial.setAttribute('aria-hidden', 'true');
  initial.textContent = (site.replace(/^www\./i, '')[0] || site[0]).toLocaleUpperCase();
  const hostname = document.createElement('bdi');
  hostname.className = 'hostname';
  hostname.textContent = site;
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.site = site;
  button.setAttribute('aria-label', t('enableNamedSite', site));
  const icon = document.createElement('span');
  icon.className = 'power-mark';
  icon.setAttribute('aria-hidden', 'true');
  button.append(icon, t('enableSite'));
  row.append(initial, hostname, button);
  return row;
}

function showSites(value) {
  const bulkFocused = document.activeElement === enableAll;
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.site : null;
  const previousIndex = sites?.indexOf(focused) ?? -1;
  sites = [...new Set((Array.isArray(value) ? value : []).filter(site => typeof site === 'string' && site))];
  sites.sort((a, b) => a.localeCompare(b));
  byId('loading').hidden = true;
  byId('load-error').hidden = true;
  byId('site-count').textContent = String(sites.length);
  byId('site-count').hidden = false;
  byId('empty').hidden = sites.length > 0;
  list.hidden = !sites.length;
  enableAll.hidden = !sites.length;
  const rows = document.createDocumentFragment();
  for (const site of sites) rows.append(makeRow(site));
  list.replaceChildren(rows);
  updateRestoreButtons();
  const feedback = byId('feedback'), error = byId('save-error');
  if ('site' in feedback.dataset && !isRestored(feedback.dataset.site)) feedback.textContent = '';
  if ('site' in error.dataset && isRestored(error.dataset.site)) error.textContent = '';
  showPowerNote();

  // Keep keyboard users at the same site, or at its neighbour after removal.
  if (bulkFocused && !sites.length) {
    byId('list-title').focus({preventScroll: true});
  } else if (previousIndex !== -1) {
    const index = sites.includes(focused) ? sites.indexOf(focused) : Math.min(previousIndex, sites.length - 1);
    const next = list.children[index]?.querySelector('button') || byId('list-title');
    next.focus({preventScroll: true});
  }
}

function updateRestoreButtons() {
  enableAll.ariaDisabled = undo.ariaDisabled = String(bulkPending || pending.size > 0);
  for (const button of list.querySelectorAll('button')) {
    button.ariaDisabled = String(bulkPending || pending.has(button.dataset.site));
  }
}

function isRestored(site) {
  return site ? !sites.includes(site) : sites.length === 0;
}

async function restore(button) {
  if (!sites?.length || button.ariaDisabled === 'true') return;
  const site = button.dataset.site;
  const all = button === enableAll;
  if (all) bulkPending = true;
  else pending.add(site);
  updateRestoreButtons();
  byId('feedback').textContent = '';
  byId('save-error').textContent = '';
  const before = sites;
  try {
    const message = all ? {type: 'enable-all-sites'} : {type: 'set-site-enabled', site, enabled: true};
    const result = await chrome.runtime.sendMessage(message);
    if (!result?.ok) throw new Error();
    // The storage event may arrive before or after the reply. Never overwrite a newer edit.
    if (sites === before) showSites(all ? [] : sites.filter(entry => entry !== site));
    if (!all && isRestored(site)) {
      byId('feedback').dataset.site = site;
      byId('feedback').textContent = t('siteRestored', site);
    }
  } catch {
    if (!isRestored(site)) {
      delete byId('save-error').dataset.undoId;
      byId('save-error').dataset.site = site || '';
      byId('save-error').textContent = all ? t('restoreAllFailed') : t('restoreSiteFailed', site);
    }
  } finally {
    if (all) bulkPending = false;
    else pending.delete(site);
    updateRestoreButtons();
  }
}

enableAll.addEventListener('click', () => restore(enableAll));
undo.addEventListener('click', async () => {
  if (!undoId || undo.ariaDisabled === 'true') return;
  const id = undoId;
  const feedback = byId('feedback'), error = byId('save-error');
  bulkPending = true;
  updateRestoreButtons();
  feedback.textContent = error.textContent = '';
  try {
    const result = await chrome.runtime.sendMessage({type: 'undo-enable-all-sites', id});
    if (!result?.ok) throw new Error();
    // A newer bulk change may already be visible here. Keep its undo action intact.
    if (undoId === id) showUndo(null);
    if (!undoId) {
      delete feedback.dataset.site;
      feedback.textContent = t('bulkActionUndone');
    }
  } catch {
    if (undoId === id) {
      delete error.dataset.site;
      error.dataset.undoId = id;
      error.textContent = t('undoBulkFailed');
    }
  } finally {
    bulkPending = false;
    updateRestoreButtons();
  }
});
list.addEventListener('click', event => {
  const button = event.target.closest('button[data-site]');
  if (button) restore(button);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.siteRestoreUndo) showUndo(changes.siteRestoreUndo.newValue);
  if (changes.interpolationEnabled) {
    powerOn = changes.interpolationEnabled.newValue === true;
    showPowerNote();
  }
  if (changes.disabledSites) showSites(changes.disabledSites.newValue);
});

async function load() {
  byId('loading').hidden = false;
  byId('load-error').hidden = true;
  try {
    const prefs = await chrome.storage.local.get({disabledSites: [], interpolationEnabled: false, siteRestoreUndo: null});
    if (undoId === undefined) showUndo(prefs.siteRestoreUndo);
    if (powerOn === undefined) powerOn = prefs.interpolationEnabled === true;
    if (sites === undefined) showSites(prefs.disabledSites);
    showPowerNote();
  } catch {
    if (sites === undefined) {
      byId('loading').hidden = true;
      byId('load-error').hidden = false;
    }
  }
}

byId('retry').addEventListener('click', load);
load();
