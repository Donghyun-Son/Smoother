'use strict';

const byId = id => document.getElementById(id);
const t = SmootherText;
const list = byId('sites-list');
const pending = new Set();
let sites, powerOn;

document.documentElement.lang = t('language');
document.title = t('manageSites') + ' | Smoother';
document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
byId('privacy-link').href = t('privacyPage');

function showPowerNote() {
  byId('power-note').hidden = powerOn !== false || !sites?.length;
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
  if (pending.has(site)) button.ariaDisabled = 'true';
  const icon = document.createElement('span');
  icon.className = 'power-mark';
  icon.setAttribute('aria-hidden', 'true');
  button.append(icon, t('enableSite'));
  row.append(initial, hostname, button);
  return row;
}

function showSites(value) {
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
  const rows = document.createDocumentFragment();
  for (const site of sites) rows.append(makeRow(site));
  list.replaceChildren(rows);
  const feedback = byId('feedback'), error = byId('save-error');
  if (sites.includes(feedback.dataset.site)) feedback.textContent = '';
  if (!sites.includes(error.dataset.site)) error.textContent = '';
  showPowerNote();

  // Keep keyboard users at the same site, or at its neighbour after removal.
  if (previousIndex !== -1) {
    const index = sites.includes(focused) ? sites.indexOf(focused) : Math.min(previousIndex, sites.length - 1);
    const next = list.children[index]?.querySelector('button') || byId('list-title');
    next.focus({preventScroll: true});
  }
}

list.addEventListener('click', async event => {
  const button = event.target.closest('button[data-site]');
  if (!button) return;
  const site = button.dataset.site;
  if (pending.has(site)) return;
  pending.add(site);
  button.ariaDisabled = 'true';
  byId('feedback').textContent = '';
  byId('save-error').textContent = '';
  const before = sites;
  try {
    const result = await chrome.runtime.sendMessage({type: 'set-site-enabled', site, enabled: true});
    if (!result?.ok) throw new Error();
    // The storage event may arrive before or after the reply. Never overwrite a newer edit.
    if (sites === before) showSites(sites.filter(entry => entry !== site));
    if (!sites.includes(site)) {
      byId('feedback').dataset.site = site;
      byId('feedback').textContent = t('siteRestored', site);
    }
  } catch {
    if (sites.includes(site)) {
      byId('save-error').dataset.site = site;
      byId('save-error').textContent = t('restoreSiteFailed', site);
    }
  } finally {
    pending.delete(site);
    const index = sites.indexOf(site);
    if (index !== -1) list.children[index].querySelector('button').removeAttribute('aria-disabled');
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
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
    const prefs = await chrome.storage.local.get({disabledSites: [], interpolationEnabled: false});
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
