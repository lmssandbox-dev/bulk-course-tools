'use strict';
const { parse } = require('csv-parse/sync');
const HEADERS = ['OrgUnitCode'];
const invalid = message => Object.assign(new Error(message), {code:'INVALID_CSV'});
const MAX_ROWS = 10000, MAX_BYTES = 5 * 1024 * 1024;
function parseCourseCsv(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw invalid('CSV must be UTF-8 text, at most 5 MB.');
  let records;
  try { records = parse(text, { bom:true, trim:true, relax_column_count:true, skip_empty_lines:false, info:true, max_record_size:MAX_BYTES }); }
  catch { throw invalid('Malformed CSV. Check quotes and comma-separated columns.'); }
  const header = records.shift()?.record;
  if (header?.length !== HEADERS.length || header[0] !== HEADERS[0]) {
    throw invalid('The CSV must have one column: OrgUnitCode.');
  }
  if (records.length > MAX_ROWS) throw invalid('CSV supports at most 10,000 data rows.');
  const seen = new Map();
  const rows = records.map(({record,info}) => {
    const row = { row:info.lines, orgUnitCode:'', status:'pending' };
    if (record.every(v=>!v.trim())) return {...row,status:'ignored',message:'Blank row ignored.'};
    if (record.length !== HEADERS.length) return {...row,status:'invalid',message:'Expected one column.'};
    row.orgUnitCode = record[0].trim();
    if (row.orgUnitCode.length > 50 || /[\r\n\x00-\x1f]/.test(row.orgUnitCode)) return {...row,status:'invalid',message:'Invalid course code.'};
    if (seen.has(row.orgUnitCode)) return {...row,status:'duplicate',duplicateOf:seen.get(row.orgUnitCode),message:'Repeated input; processed once.'};
    seen.set(row.orgUnitCode,row.row);return row;
  });
  if (!rows.some(r=>['pending','invalid'].includes(r.status))) throw invalid('CSV must contain at least one valid course identifier.');
  return rows;
}
module.exports = { HEADERS, parseCourseCsv, MAX_ROWS, MAX_BYTES };
