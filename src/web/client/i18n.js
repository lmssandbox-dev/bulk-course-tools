// English text is the key. The other languages are in locales/, and so are the messages the server
// writes about a row. A text without a translation is shown in English.
import es from './locales/es-419.json';
import pt from './locales/pt-BR.json';

export const LANGUAGES = [['en', 'English'], ['es-419', 'Español (Latinoamérica)'], ['pt-BR', 'Português (Brasil)']];
const catalogs = { en: {}, 'es-419': es, 'pt-BR': pt }, STORAGE = 'bulk-course-tools-language';

// The longest text first, so "Rule {0}" does not take a message such as "Rule {0} dates must…".
const fixed = key => key.replace(/\{\d\}/g, '').length;
const patterns = Object.keys(pt).filter(key => /\{\d\}/.test(key) && fixed(key) > 12).sort((a, b) => fixed(b) - fixed(a)).map(key => ({
  key, order: [...key.matchAll(/\{(\d)\}/g)].map(match => Number(match[1])),
  expression: new RegExp(`^${key.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\d\}/g, '(.+?)')}$`, 'u'),
}));

export let language = 'en';
export function startLanguage(locale) {
  let wanted = null;
  try { wanted = localStorage.getItem(STORAGE); } catch { /* storage is blocked in some frames */ }
  if (!catalogs[wanted]) wanted = /^pt/i.test(locale ?? '') ? 'pt-BR' : /^es/i.test(locale ?? '') ? 'es-419' : 'en';
  setLanguage(wanted);
}
export function setLanguage(value) {
  language = value;
  document.documentElement.lang = { 'es-419': 'es', 'pt-BR': 'pt-br' }[value] ?? 'en';
  try { localStorage.setItem(STORAGE, value); } catch { /* the choice then lasts for this page */ }
}

const fill = (text, values) => text.replace(/\{(\d)\}/g, (_, i) => values[i] ?? '');
export const t = (english, ...values) => fill(catalogs[language][english] ?? english, values);

// A message from the server, which may have a number or a name inside.
export function serverText(english) {
  if (!english || language === 'en') return english ?? '';
  if (catalogs[language][english]) return catalogs[language][english];
  for (const { key, order, expression } of patterns) {
    const match = expression.exec(english);
    if (match) { const values = []; order.forEach((n, i) => { values[n] = match[i + 1]; }); return fill(catalogs[language][key], values); }
  }
  return english;
}

export const number = value => new Intl.NumberFormat(language).format(value ?? 0);
export const count = (value, one, many) => t(value === 1 ? one : many, number(value));
export const dateTime = (value, timeZone) => (value ? new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(value)) : '');
export function duration(ms) {
  const seconds = Math.round(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
  return hours ? t('{0} h {1} min', hours, minutes % 60) : minutes ? t('{0} min {1} s', minutes, seconds % 60) : t('{0} s', seconds);
}
