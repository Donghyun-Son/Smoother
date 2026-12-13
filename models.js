'use strict';

const t = SmootherText;
const byId = id => document.getElementById(id);
const error = byId('save-error'), feedback = byId('feedback'), retry = byId('retry');
const rows = [...document.querySelectorAll('[data-model]')];
let revision = 0;
let busy = false;

document.documentElement.lang = t('language');
document.title = t('manageModels') + ' | Smoother';
document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
byId('privacy-link').href = t('privacyPage');

async function refresh() {
  const request = ++revision;
  try {
    const installed = await SmootherModelStore.list();
    if (request !== revision) return;
    for (const row of rows) {
      const model = installed[row.dataset.model];
      const present = Boolean(model);
      const status = row.querySelector('.status');
      status.textContent = model?.width && model.height
        ? t('modelInstalledSize', model.width, model.height)
        : t(present ? 'modelInstalled' : 'modelMissing');
      status.dataset.installed = String(present);
      row.querySelector('.remove').hidden = !present;
      row.querySelector('.import span').textContent = t(present ? 'replaceModel' : 'importModel');
      row.querySelector('.import').disabled = false;
    }
    if (!retry.hidden) error.textContent = '';
    retry.hidden = true;
  } catch {
    if (request !== revision) return;
    error.textContent = t('modelStatusFailed');
    retry.hidden = false;
  }
}

async function update(row, files) {
  if (busy) return;
  busy = true;
  const id = row.dataset.model;
  const name = row.querySelector('h2').textContent;
  error.textContent = '';
  feedback.textContent = t(files ? 'modelImporting' : 'modelRemoving', name);
  const buttons = document.querySelectorAll('section button');
  for (const button of buttons) button.ariaDisabled = 'true';
  try {
    if (files) await SmootherModelStore.install(id, files);
    else await SmootherModelStore.remove(id);
    feedback.textContent = t(files ? 'modelImported' : 'modelRemoved', name);
    await refresh();
    if (!files) row.querySelector('.import').focus({preventScroll: true});
  } catch (problem) {
    feedback.textContent = '';
    error.textContent = problem.message || t('vfgStoreFailed');
    if (files) row.querySelector('details').open = true;
  } finally {
    for (const button of buttons) button.ariaDisabled = 'false';
    busy = false;
  }
}

for (const row of rows) {
  const input = row.querySelector('input');
  row.querySelector('.import').addEventListener('click', () => {
    if (!busy) input.click();
  });
  input.addEventListener('change', () => {
    const files = Array.from(input.files);
    input.value = '';
    if (files.length) update(row, files);
  });
  row.querySelector('.remove').addEventListener('click', () => update(row));
}
retry.addEventListener('click', refresh);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.vfgRevision && !busy) refresh();
});
refresh();
