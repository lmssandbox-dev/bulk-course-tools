'use strict';

// The upload of Offering Updater: one row per offering, and a column for each thing that can change.
// Only OfferingCode must be there. An empty cell, like a missing column, leaves the value as it is.

const { parse } = require('csv-parse/sync');
const { readDate } = require('../offering-creator/csv');

// column -> property of a row
const COLUMNS = {
  OfferingCode: 'code', NewName: 'name', Active: 'active', StartDate: 'startDate', EndDate: 'endDate',
  SemesterCode: 'semesterCode', HomepageOriginCode: 'homepageCode', NavbarOriginCode: 'navbarCode',
};
const HEADERS = Object.keys(COLUMNS);
const MAX_ROWS = 10000, MAX_BYTES = 5 * 1024 * 1024;
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_CSV' });

// A name such as "=A" is written as "'=A" in the files this app makes (src/reports/csv.js).
const unquoted = value => value.replace(/^'(?=\s*[=+\-@])/, '');

function parseUpdateCsv(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw invalid('Use a UTF-8 CSV of at most 5 MB.');
  let records;
  try { records = parse(text, { bom: true, trim: true, skip_empty_lines: true, info: true }); } catch { throw invalid('Malformed CSV.'); }
  const header = records.shift()?.record ?? [];
  if (!header.includes('OfferingCode')) throw invalid('The column OfferingCode is missing.');
  // A mistyped column would otherwise be ignored without a word.
  const unknown = header.find(name => !HEADERS.includes(name));
  if (unknown !== undefined) throw invalid(`The file has a column this tool does not know: "${unknown.slice(0, 60)}". Use the names in the list of columns.`);
  if (new Set(header).size !== header.length) throw invalid('A column is in the file twice.');
  if (header.length === 1) throw invalid('The file has no column with something to change.');
  if (!records.length || records.length > MAX_ROWS) throw invalid('Provide between 1 and 10,000 course offerings.');
  return records.map(({ record, info }) => ({
    row: info.lines, ...Object.fromEntries(HEADERS.map(name => [COLUMNS[name], header.includes(name) ? unquoted(record[header.indexOf(name)]) : ''])), status: 'pending',
  }));
}

// Fills in the dates and the state a row asks for (null: no change), or throws what is wrong with it.
function readRow(row, zone) {
  if (!row.code) throw new Error('The offering code is required.');
  row.startsAt = readDate('StartDate', row.startDate, zone);
  row.endsAt = readDate('EndDate', row.endDate, zone);
  if (row.active && !/^(yes|no)$/i.test(row.active)) throw new Error('Active must be Yes, No or empty.');
  row.isActive = row.active ? /^yes$/i.test(row.active) : null;
  // Several semesters are separated by |, which no code can contain.
  row.semesterCodes = [...new Set(row.semesterCode.split('|').map(code => code.trim()).filter(Boolean))];
  if (row.semesterCode && !row.semesterCodes.length) throw new Error('SemesterCode has no code in it.');
  if (row.startsAt && row.endsAt && row.startsAt >= row.endsAt) throw new Error('The end date must be after the start date.');
}

module.exports = { unquoted, HEADERS, COLUMNS, parseUpdateCsv, readRow };
