'use strict';

const { readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '../../src/web/client');

// Every English text of the pages: quoted, and starting with a capital letter or a placeholder.
// Identifiers, addresses, component names and CSV columns are not texts.
function uiTexts() {
  const texts = new Set();
  for (const file of readdirSync(root, { recursive: true }).filter(name => name.endsWith('.js'))) {
    const source = readFileSync(path.join(root, file), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/^import .*$/gm, '');
    for (const [, text] of source.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)) {
      if (/^(\{0\}|[A-Z][a-z ]|about |ID \{|LTI |API|FAQ|UTF)/.test(text) && !/^[A-Z][a-z]+([A-Z][A-Za-z0-9]*)+$|\/(Sao|Bah)|^English$|^(Copied successfully|Awaiting copy logs|Copy logs available .*|Monitoring unavailable)$|^Bearer/.test(text)) texts.add(text);
    }
  }
  return texts;
}

module.exports = { uiTexts };
