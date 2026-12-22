'use strict';

// The real code lookup on top of an invented site. A number is the code of the course with that id;
// `units` holds the others: { CODE: { id, type } }, a list of them, null (not found) or an Error.

const { createCourseCodes } = require('../../src/course-codes');

function codesFor(units = {}, { type = 'Course Offering', delay = async () => {} } = {}) {
  const asked = [];
  const api = { async list(url, _raw, { check }) {
    const code = new URL(url).searchParams.get('exactOrgUnitCode');
    asked.push(code);
    await delay(code);
    await check();
    const found = code in units ? units[code] : /^\d+$/.test(code) ? { id: code } : null;
    if (found instanceof Error) throw found;
    return [found ?? []].flat().map(unit => ({ Identifier: String(unit.id), Code: unit.code ?? code, Name: unit.name ?? `Name of ${code}`, Type: { Id: 1, Code: unit.type ?? type } }));
  } };
  return { asked, courseCodes: createCourseCodes({ api, lpRoot: 'https://tenant.example/d2l/api/lp/1.60' }) };
}

module.exports = { codesFor };
