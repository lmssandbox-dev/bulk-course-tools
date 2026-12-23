'use strict';

// The upload of Course Re-offer: seven columns, and what can be checked without Brightspace.

const { parse } = require('csv-parse/sync');
const { readDate, readActive, checkNewCode } = require('../offering-creator/csv');
const { unquoted } = require('../offering-updater/csv');

// column -> property of a row
const COLUMNS = {
  SourceCourseCode: 'sourceCode', OfferingName: 'name', OfferingCode: 'code', SemesterCode: 'semesterCode', StartDate: 'startDate', EndDate: 'endDate', Active: 'active',
};
const HEADERS = Object.keys(COLUMNS);
const MAX_ROWS = 10000, MAX_BYTES = 5 * 1024 * 1024;
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_CSV' });

function parseReofferCsv(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw invalid('Use a UTF-8 CSV of at most 5 MB.');
  let records;
  try { records = parse(text, { bom: true, trim: true, skip_empty_lines: true, info: true }); } catch { throw invalid('Malformed CSV.'); }
  const header = records.shift()?.record;
  if (header?.length !== HEADERS.length || !HEADERS.every(name => header.includes(name))) throw invalid(`Headers must be ${HEADERS.join(',')}.`);
  if (!records.length || records.length > MAX_ROWS) throw invalid('Provide between 1 and 10,000 course offerings.');
  return records.map(({ record, info }) => ({ row: info.lines, ...Object.fromEntries(HEADERS.map((name, i) => [COLUMNS[name], unquoted(record[header.indexOf(name)])])), status: 'pending' }));
}

// Fills in the dates and the state of a row, or throws what is wrong with it.
function readRow(row, zone) {
  if (!row.sourceCode || !row.name || !row.code) throw new Error('The source course code, the offering name and the offering code are required.');
  checkNewCode('OfferingCode', row.code);
  const startsAt = readDate('StartDate', row.startDate, zone), endsAt = readDate('EndDate', row.endDate, zone), isActive = readActive(row.active);
  if (startsAt && endsAt && startsAt >= endsAt) throw new Error('The end date must be after the start date.');
  Object.assign(row, { startsAt, endsAt, isActive });
}

module.exports = { HEADERS, COLUMNS, parseReofferCsv, readRow };
