// Text in the browser's language, from _locales. After the extension updates, the scripts
// it left in open pages lose its API: they then show the name of a message, not its text.
globalThis.SmootherText = (name, ...parts) => {
  try { return chrome.i18n.getMessage(name, parts.map(String)) || name; } catch { return name; }
};

// The popup and playback both display the bundled model's name.
{
  const id = '4.25';
  globalThis.SmootherModel = Object.freeze({id, name: 'Practical-RIFE v' + id});
}
