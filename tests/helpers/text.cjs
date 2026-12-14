'use strict';

// The extension's messages as chrome.i18n.getMessage returns them, for the tests' page doubles.
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

function text(locale = 'en') {
  const messages = JSON.parse(readFileSync(join(__dirname, '../..', '_locales', locale, 'messages.json'), 'utf8'));
  return (name, ...parts) => {
    if (!messages[name]) throw new Error('No message is named ' + name);
    return messages[name].message.replace(/\$(\$|\d)/g, (_, n) => n === '$' ? '$' : String(parts[n - 1] ?? ''));
  };
}

module.exports = {text};
