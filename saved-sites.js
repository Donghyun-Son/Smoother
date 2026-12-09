// Older entries remain removable under their original spelling.
function savedSiteNames(value) {
  return [...new Set((Array.isArray(value) ? value : []).filter(site => typeof site === 'string' && site))];
}
