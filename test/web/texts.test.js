'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { uiTexts } = require('../helpers/ui-texts');

const catalogs = { 'es-419': require('../../src/web/client/locales/es-419.json'), 'pt-BR': require('../../src/web/client/locales/pt-BR.json') };
const placeholders = text => [...text.matchAll(/\{\d\}/g)].map(String).sort();

test('every text of the pages is in Spanish and Portuguese', () => {
  const texts = uiTexts();
  assert.ok(texts.size > 300);
  for (const [language, catalog] of Object.entries(catalogs)) assert.deepEqual([...texts].filter(text => !catalog[text]), [], language);
});

test('a translation has the same placeholders as the English text', () => {
  for (const [language, catalog] of Object.entries(catalogs)) for (const [text, translation] of Object.entries(catalog)) assert.deepEqual(placeholders(translation), placeholders(text), `${language}: ${text}`);
});

test('server messages with a value inside are translated, and unknown ones stay in English', async () => {
  const esbuild = require('esbuild'), path = require('node:path');
  const { outputFiles: [{ text }] } = await esbuild.build({ entryPoints: [path.join(__dirname, '../../src/web/client/i18n.js')], bundle: true, write: false, format: 'cjs' });
  const target = { exports: {} };
  new Function('module', 'exports', 'document', 'localStorage', text)(target, target.exports, { documentElement: {} }, { setItem() {}, getItem: () => null });
  const { setLanguage, serverText, t } = target.exports;
  setLanguage('pt-BR');
  assert.equal(serverText('A current Source Course already uses this code (Org Unit ID: 100).'), 'Um curso de origem atual já usa este código (ID: 100).');
  assert.equal(serverText('Rule 3 dates must satisfy Start < Due <= End.'), 'As datas da regra 3 devem atender a Início < Entrega <= Término.');
  assert.equal(serverText('Something new.'), 'Something new.');
  assert.equal(t('{0} of {1} courses', 2, 5), '2 de 5 cursos');
  setLanguage('en');
  assert.equal(t('{0} of {1} courses', 2, 5), '2 of 5 courses');
});
