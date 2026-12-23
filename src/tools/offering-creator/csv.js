'use strict';

// The upload of Offering Creator: nine columns, and what can be checked without Brightspace.

const { parse } = require('csv-parse/sync');
const { localDateToUtc } = require('../../shared/time-zone');

// column -> property of a row
const COLUMNS = {
  OfferingName: 'name', OfferingCode: 'code', TemplateCode: 'templateCode', TemplateName: 'templateName', DepartmentCode: 'departmentCode',
  SemesterCode: 'semesterCode', StartDate: 'startDate', EndDate: 'endDate', Active: 'active',
};
const HEADERS = Object.keys(COLUMNS);
const MAX_ROWS = 10000, MAX_BYTES = 5 * 1024 * 1024;
const MAX_CODE = 50, NOT_IN_A_CODE = /[\\:*?"<>|'#,%&\r\n]/; // D2L's rule for the code of a new org unit
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_CSV' });

function parseOfferingCsv(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw invalid('Use a UTF-8 CSV of at most 5 MB.');
  let records;
  try { records = parse(text, { bom: true, trim: true, skip_empty_lines: true, info: true }); } catch { throw invalid('Malformed CSV.'); }
  const header = records.shift()?.record;
  if (header?.length !== HEADERS.length || !HEADERS.every(name => header.includes(name))) throw invalid(`Headers must be ${HEADERS.join(',')}.`);
  if (!records.length || records.length > MAX_ROWS) throw invalid('Provide between 1 and 10,000 course offerings.');
  return records.map(({ record, info }) => ({ row: info.lines, ...Object.fromEntries(HEADERS.map((name, i) => [COLUMNS[name], record[header.indexOf(name)]])), status: 'pending' }));
}

// The one accepted format, yyyy-mm-dd-hh-mm, read in the zone of the job. Empty means no date.
// With hyphens only, Excel and Google Sheets see text and do not rewrite it.
function readDate(column, value, zone) {
  if (!value) return null;
  const match = /^(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error(`${column} "${value.slice(0, 60)}" is not in the right format. Write it as yyyy-mm-dd-hh-mm, such as 2027-02-01-08-00.`);
  try { return localDateToUtc(`${match[1]}T${match[2]}:${match[3]}`, zone); } catch (error) {
    if (/because the clocks change/.test(error.message)) throw new Error(`${column} "${value}" is not a clear time in ${zone}, because the clocks change then. Choose another time.`);
    throw new Error(`${column} "${value}" is not a date and time that exists.`);
  }
}
function readActive(value) {
  if (!value || /^yes$/i.test(value)) return true;
  if (/^no$/i.test(value)) return false;
  throw new Error('Active must be Yes, No or empty.');
}
function checkNewCode(column, code) {
  if (code.length > MAX_CODE || NOT_IN_A_CODE.test(code)) throw new Error(`${column} can have at most 50 characters, and none of these: \\ : * ? " < > | ' # , % &`);
}

// Fills in the dates and the state of a row, or throws what is wrong with it.
function readRow(row, zone) {
  if (!row.name || !row.code || !row.templateCode) throw new Error('The offering name, its code and the template code are required.');
  checkNewCode('OfferingCode', row.code);
  const startsAt = readDate('StartDate', row.startDate, zone), endsAt = readDate('EndDate', row.endDate, zone), isActive = readActive(row.active);
  if (startsAt && endsAt && startsAt >= endsAt) throw new Error('The end date must be after the start date.');
  Object.assign(row, { startsAt, endsAt, isActive });
}

module.exports = { HEADERS, COLUMNS, parseOfferingCsv, readDate, readActive, readRow, checkNewCode };
