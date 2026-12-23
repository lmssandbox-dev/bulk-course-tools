'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('csv-parse/sync');
const { createUpdateJobs, HEADERS } = require('../../src/tools/offering-updater/jobs');
const { parseUpdateCsv } = require('../../src/tools/offering-updater/csv');
const { createUpdateClient } = require('../../src/tools/offering-updater/client');
const { view } = require('../../src/tools/offering-updater/view');
const { createCopyClient } = require('../../src/tools/course-copy/client');
const { buildReport } = require('../../src/reports');
const { toCsv } = require('../../src/reports/csv');
const { codesFor } = require('../helpers/course-codes');
const { direct } = require('../helpers/run-job');

const NOW = Date.parse('2026-12-23T18:00:00Z');
const http4 = status => Object.assign(new Error(`HTTP ${status}`), { status, response: { status } });

// A small Brightspace: four offerings, two semesters, and every write in `sent`.
// answer(method, path, data) can throw, or return a value, to replace the normal answer.
function site({ answer = () => undefined, copyStatus = () => 'COMPLETE' } = {}) {
  const courses = Object.fromEntries([[1, 'A', 'Class A'], [2, 'B', 'Class B'], [3, 'C', 'Class C'], [9, 'MODEL', 'Model']].map(([id, Code, Name]) => [id, {
    Identifier: String(id), Code, Name, IsActive: true, StartDate: '2026-08-01T11:00:00.000Z', EndDate: '2027-01-31T02:59:59.000Z', Path: '/x/', Semester: { Identifier: '60', Code: 'S1', Name: 'Semester 1' },
    Description: { Html: '<p>Keep me</p>', Text: 'Keep me' }, CanSelfRegister: true, LocaleId: 7, ForceLocale: true, ShowAddressBook: false,
  }]));
  const parents = Object.fromEntries(Object.keys(courses).map(id => [id, new Set(['10', '50', '60'])])), sent = [];
  async function handle(method, url, data) {
    const path = new URL(url).pathname.replace(/^\/d2l\/api\/l.\/[\d.]+\//, '');
    if (method !== 'GET') sent.push([method, path, data]);
    const other = answer(method, path, data);
    if (other !== undefined) return other;
    let match;
    if ((match = /^courses\/(\d+)$/.exec(path))) {
      const course = courses[match[1]];
      if (method === 'GET') return structuredClone(course);
      const { Description, ...rest } = data;
      // A null date keeps the old one, as D2L documents.
      Object.assign(course, Object.fromEntries(Object.entries(rest).filter(([key, value]) => !(/Date$/.test(key) && value === null))), { Description: { Html: Description.Content, Text: '' } });
      return null;
    }
    if ((match = /^orgstructure\/(\d+)\/parents\/(\d+)?$/.exec(path))) {
      if (method === 'GET') return [...parents[match[1]]].map(id => ({ Identifier: id, ...PARENTS[id] }));
      if (method === 'POST') { assert.match(data, /^\d+$/); parents[match[1]].add(data); } else parents[match[1]].delete(match[2]);
      return null;
    }
    if ((match = /^import\/(\d+)\/copy\/(.+)?$/.exec(path))) return method === 'POST' ? { JobToken: `t${sent.length}` } : { Status: copyStatus(match[1], match[2]) };
    throw http4(404);
  }
  const http = async ({ method, url, data }) => { const body = await handle(method, url, data); return { status: /copy/.test(url) ? 202 : 200, data: body }; };
  const shared = { http, oauth: { getAccessToken: async () => 'x' }, api: { read: url => handle('GET', url) } };
  return {
    courses, parents, sent,
    client: createUpdateClient({ ...shared, lpRoot: 'https://t.example/d2l/api/lp/1.60', lpVersion: '1.60' }),
    copyClient: createCopyClient({ ...shared, leRoot: 'https://t.example/d2l/api/le/1.97' }),
  };
}
const PARENTS = { 10: { Code: 'TPL', Type: { Code: 'Course Template' } }, 50: { Code: 'FAC', Type: { Code: 'Faculty' } }, 60: { Code: 'S1', Type: { Code: 'Semester' } }, 61: { Code: 'S2', Type: { Code: 'Período' } }, 62: { Code: 'S3', Type: { Code: 'Período' } } };
const UNITS = {
  A: { id: 1 }, B: { id: 2 }, C: { id: 3 }, MODEL: { id: 9, name: 'Model' }, S1: { id: 60, type: 'Semester' }, S2: { id: 61, type: 'Período', name: 'Semester 2' }, S3: { id: 62, type: 'Período' }, TPL: { id: 10, type: 'Course Template' }, TWO: [{ id: 70 }, { id: 71 }],
};
const file = rows => toCsv([HEADERS, ...rows.map(row => HEADERS.map(name => row[name] ?? ''))]);

function setup({ can = {}, ...options } = {}) {
  const brightspace = site(options);
  const jobs = direct(createUpdateJobs({ ...brightspace, courseCodes: codesFor(UNITS).courseCodes, can: { semesters: () => true, copies: () => true, ...can }, now: () => NOW }));
  const plan = async (rows, csv = file(rows)) => { const job = { tool: 'offering-updater', status: 'planning', tasks: [], ...jobs.create({ csv }) }; await jobs.plan(job); jobs.summarize(job); return job; };
  const run = async (job, ...context) => { Object.assign(job, { status: 'running', confirmedAt: 1 }); await jobs.execute(job, ...context); jobs.summarize(job); return job; };
  // The updates, then one question about the copies.
  const finish = async job => { await run(job); return job.status === 'copiesInProcess' ? run(Object.assign(job, { operation: 'check' })) : job; };
  return { ...brightspace, jobs, plan, run, finish };
}
const lines = (job, finished = true) => view(job, { finished });

test('only OfferingCode must be in the file, and a column with an unknown name is refused', () => {
  assert.deepEqual(HEADERS, ['OfferingCode', 'NewName', 'Active', 'StartDate', 'EndDate', 'SemesterCode', 'HomepageOriginCode', 'NavbarOriginCode']);
  const [row] = parseUpdateCsv('\uFEFFActive,OfferingCode\r\nNo, 001 \r\n');
  assert.deepEqual([row.row, row.code, row.active, row.name, row.navbarCode], [2, '001', 'No', '', '']);
  for (const [text, reason] of [['Active\nNo', /OfferingCode is missing/], ['OfferingCode,SemesterCod\na,b', /"SemesterCod"/], ['OfferingCode,Active,Active\na,No,No', /twice/], ['OfferingCode\na', /nothing|no column/], ['OfferingCode,Active', /10,000/], ['OfferingCode,Active\na,No,x', /Malformed/]]) assert.throws(() => parseUpdateCsv(text), { code: 'INVALID_CSV', message: reason });
});

test('the check compares every value with the present one, and sends nothing', async () => {
  const s = setup(), job = await s.plan([
    { OfferingCode: 'A', NewName: 'New A', Active: 'No', StartDate: '2026-08-01-08-00', EndDate: '2027-02-10-23-59', SemesterCode: 'S2', HomepageOriginCode: 'MODEL', NavbarOriginCode: 'MODEL' },
    { OfferingCode: 'B', NewName: 'Class B', Active: 'yes', EndDate: '2027-01-30-23-59', SemesterCode: 'S1' }, { OfferingCode: 'C' },
  ]);
  assert.equal(job.status, 'ready');
  assert.deepEqual(job.rows.map(row => row.status), ['eligible', 'unchanged', 'unchanged']); // 23:59:59 is 23:59 for the file
  assert.deepEqual(job.rows[0].changes.map(({ key, from, to }) => [key, from?.[0]?.code ?? from, to[0]?.code ?? to.code ?? to]), [
    ['status', true, false], ['name', 'Class A', 'New A'], ['endDate', '2027-01-31T02:59:59.000Z', '2027-02-11T02:59:00.000Z'], ['semester', 'S1', 'S2'], ['homepage', null, 'MODEL'], ['navbar', null, 'MODEL'],
  ]);
  assert.deepEqual(job.tasks[0].parts.map(part => [part.kind, part.keys]), [['course', ['status', 'name', 'endDate']], ['semester', ['semester']], ['copy', ['homepage', 'navbar']]]);
  assert.deepEqual(s.sent, []);
  const { total, inactive, active, name, dates, semester, look, origins } = job.updateSummary;
  assert.deepEqual([total, inactive, active, name, dates, semester, look, origins], [1, 1, 0, 1, 1, 1, 1, [{ code: 'MODEL', name: 'Model' }]]);
  assert.deepEqual(lines(job, false).map(line => [line.group, line.kinds, line.same]), [['ready', ['status', 'name', 'dates', 'semester', 'look'], undefined], ['unchanged', undefined, ['status', 'name', 'endDate', 'semester']], ['unchanged', undefined, []]]);
});

test('every row that cannot be updated is left out with its reason', async () => {
  const cases = [
    [{ OfferingCode: '', Active: 'No' }, /code is required/], [{ OfferingCode: 'NOPE', Active: 'No' }, /^Offering NOPE was not found/], [{ OfferingCode: 'TWO', Active: 'No' }, /belongs to 2 courses/], [{ OfferingCode: 'TPL', Active: 'No' }, /not a course offering/],
    [{ OfferingCode: 'A', Active: 'maybe' }, /Yes, No or empty/], [{ OfferingCode: 'A', StartDate: '01/02/2027' }, /not in the right format/], [{ OfferingCode: 'A', StartDate: '2027-02-02-08-00', EndDate: '2027-02-01-08-00' }, /after the start/],
    [{ OfferingCode: 'A', EndDate: '2026-07-01-08-00' }, /end before it starts/], [{ OfferingCode: 'A', StartDate: '2027-07-01-08-00' }, /end before it starts/],
    [{ OfferingCode: 'A', SemesterCode: 'S9' }, /^Semester S9 was not found/], [{ OfferingCode: 'A', SemesterCode: 'S2|S9' }, /^Semester S9 was not found/], [{ OfferingCode: 'A', SemesterCode: ' | ' }, /no code in it/], [{ OfferingCode: 'A', SemesterCode: 'TPL' }, /TPL is not a semester/],
    [{ OfferingCode: 'A', HomepageOriginCode: 'A' }, /from itself/], [{ OfferingCode: 'A', NavbarOriginCode: 'NOPE' }, /^Offering NOPE was not found/], [{ OfferingCode: 'A', NavbarOriginCode: 'TPL' }, /TPL is not a course offering/],
  ];
  for (const [fields, reason] of cases) {
    const { rows: [row], status } = await setup().plan([fields]);
    assert.deepEqual([row.status, status], ['invalid', 'completed'], JSON.stringify(fields));
    assert.match(row.message, reason);
  }
  const twice = await setup().plan([{ OfferingCode: 'A', Active: 'No' }, { OfferingCode: 'A', NewName: 'x' }, { OfferingCode: 'B', HomepageOriginCode: 'C' }, { OfferingCode: 'C', NavbarOriginCode: 'MODEL' }]);
  assert.deepEqual(twice.rows.map(row => row.message?.slice(0, 40)), ['This offering code is in more than one r', 'This offering code is in more than one r', 'The origin of the homepage or navigation', undefined]);
  const denied = await setup({ can: { semesters: () => false, copies: () => false } }).plan([{ OfferingCode: 'A', SemesterCode: 'S2' }, { OfferingCode: 'B', NavbarOriginCode: 'MODEL' }, { OfferingCode: 'C', Active: 'No' }]);
  assert.deepEqual(denied.rows.map(row => row.status), ['invalid', 'invalid', 'eligible']);
  const unread = await setup({ answer: (method, path) => { if (path === 'courses/1') throw http4(500); } }).plan([{ OfferingCode: 'A', Active: 'No' }, { OfferingCode: 'B', Active: 'No' }]);
  assert.deepEqual(unread.rows.map(row => row.message), ['Brightspace could not read this course (HTTP 500). Upload the file again later.', undefined]);
});

test('warnings for students who lose access early, and for dates that have passed', async () => {
  const s = setup();
  s.courses[2].IsActive = false; s.courses[2].EndDate = '2026-06-30T12:00:00.000Z'; s.courses[2].StartDate = null;
  const job = await s.plan([{ OfferingCode: 'A', Active: 'No' }, { OfferingCode: 'B', Active: 'Yes' }, { OfferingCode: 'C', EndDate: '2026-12-01-08-00' }]);
  assert.deepEqual(job.rows.map(row => row.warnings.map(warning => warning.type)), [['endsLater'], ['ended'], ['newEndPassed']]);
  assert.deepEqual(lines(job, false).map(line => [line.group, line.also]), Array(3).fill(['ready', 'warnings']));
});

test('an update changes what the file says and keeps every other setting of the course', async () => {
  const s = setup(), old = structuredClone(s.courses[1]);
  const job = await s.finish(await s.plan([{ OfferingCode: 'A', NewName: 'New A', Active: 'No', EndDate: '2027-02-10-23-59', SemesterCode: 'S2', HomepageOriginCode: 'MODEL', NavbarOriginCode: 'MODEL' }]));
  assert.equal(job.status, 'completed', JSON.stringify(job.tasks));
  assert.deepEqual(s.courses[1], { ...old, Name: 'New A', IsActive: false, EndDate: '2027-02-11T02:59:00.000Z', Description: { Html: '<p>Keep me</p>', Text: '' } });
  assert.deepEqual([...s.parents[1]], ['10', '50', '61']); // template and department stay
  assert.deepEqual(s.sent.map(([method, path]) => `${method} ${path}`), ['PUT courses/1', 'POST orgstructure/1/parents/', 'DELETE orgstructure/1/parents/60', 'POST import/1/copy/']);
  assert.deepEqual(s.sent[3][2], { SourceOrgUnitId: 9, Components: ['Homepages', 'Navbars'], CallbackUrl: null });
  const [line] = lines(job);
  assert.deepEqual([line.group, line.status, line.changed, line.retry], ['done', 'updated', ['status', 'name', 'endDate', 'semester', 'homepage', 'navbar'], false]);
});

test('two origins make two copies, and one column copies only its own component', async () => {
  const s = setup();
  await s.run(await s.plan([{ OfferingCode: 'A', HomepageOriginCode: 'MODEL', NavbarOriginCode: 'B' }]));
  assert.deepEqual(s.sent.map(([, , data]) => [data.SourceOrgUnitId, data.Components]), [[9, ['Homepages']], [2, ['Navbars']]]);
});

test('the file with the old values puts them back', async () => {
  const s = setup();
  s.courses[1].Name = '=Class A'; s.courses[2].Semester = null; s.courses[2].StartDate = null;
  const before = structuredClone([s.courses[1], s.courses[2]]).map(({ Name, IsActive }) => [Name, IsActive]);
  const job = await s.run(await s.plan([{ OfferingCode: 'A', NewName: 'New', Active: 'No', EndDate: '2027-02-10-23-59' }, { OfferingCode: 'B', Active: 'No', StartDate: '2026-09-01-08-00', NavbarOriginCode: 'MODEL' }]));
  const csv = toCsv([HEADERS, ...lines(job).map(line => line.previous)]);
  assert.deepEqual(parse(csv, { bom: true }).slice(1), [['A', "'=Class A", 'Yes', '', '2027-01-30-23-59', '', '', ''], ['B', '', 'Yes', '', '', '', '', '']]);
  await s.run(await s.plan(null, csv));
  assert.deepEqual([s.courses[1], s.courses[2]].map(({ Name, IsActive }) => [Name, IsActive]), before);
  assert.equal(s.courses[1].EndDate, '2027-01-31T02:59:00.000Z');
});

test('a part that fails leaves the others done, and only that part is offered again', async () => {
  const s = setup({ answer: (method, path) => { if (method === 'POST' && /^orgstructure/.test(path)) throw http4(400); }, copyStatus: id => (id === '2' ? 'FAILED' : 'COMPLETE_WITH_ERRORS') });
  const job = await s.finish(await s.plan([
    { OfferingCode: 'A', Active: 'No', SemesterCode: 'S2' }, { OfferingCode: 'B', Active: 'No', HomepageOriginCode: 'MODEL' }, { OfferingCode: 'C', Active: 'No', NavbarOriginCode: 'MODEL' },
  ]));
  assert.equal(job.status, 'completedWithErrors');
  assert.deepEqual([...s.parents[1]], ['10', '50', '60']); // still in its semester
  const shown = lines(job);
  assert.deepEqual(shown.map(line => [line.status, line.changed, line.problems.map(problem => [problem.keys, problem.status]), line.retry]), [
    ['partly', ['status'], [[['semester'], 'failed']], true], ['partly', ['status'], [[['homepage'], 'failed']], true], ['partly', ['status'], [[['navbar'], 'uncertain']], false], // a second copy could leave a duplicate
  ]);
  assert.deepEqual(shown[0].input, ['A', '', '', '', '', 'S2', '', '']);
  const { csv } = buildReport(job, { only: 'failed' }), cells = parse(csv, { bom: true });
  assert.deepEqual(cells.slice(1).map(row => [row[2], row[4], row[5], row[6], row[7]]), [['A', 'Semester', 'S1', 'S2', 'failed'], ['B', 'Homepage', 'Not known', 'Copied from MODEL', 'failed'], ['C', 'Navigation bar', 'Not known', 'Copied from MODEL', 'uncertain']]);
});

test('an old semester that stays is reported, and a semester changed after the check is not touched', async () => {
  const stuck = setup({ answer: method => { if (method === 'DELETE') throw http4(403); } });
  const job = await stuck.run(await stuck.plan([{ OfferingCode: 'A', SemesterCode: 'S2' }]));
  assert.deepEqual([...stuck.parents[1]], ['10', '50', '60', '61']);
  assert.match(lines(job)[0].problems[0].detail, /old one was not removed/);

  const moved = setup(), planned = await moved.plan([{ OfferingCode: 'A', SemesterCode: 'S2' }]);
  moved.parents[1] = new Set(['10', '50', '62']);
  await moved.run(planned);
  assert.deepEqual([moved.sent, lines(planned)[0].status], [[], 'failed']);
});

test('a refusal is shown in the words of Brightspace, without the token', async () => {
  const refusal = Object.assign(new Error('HTTP 403'), { response: { status: 403, headers: {}, data: { Errors: [{ Message: 'Insufficient scope for Bearer secret-token' }] } } });
  const s = setup({ answer: (method, path) => { if (method === 'POST' && /parents/.test(path)) throw refusal; } }), job = await s.run(await s.plan([{ OfferingCode: 'A', SemesterCode: 'S2' }]));
  const [problem] = lines(job)[0].problems;
  assert.deepEqual([problem.status, problem.said], ['failed', 'HTTP 403: Insufficient scope for Bearer [REDACTED]']);
  assert.deepEqual([...s.parents[1]], ['10', '50', '60']);
  assert.match(buildReport(job).csv, /No semester was removed\. Brightspace: HTTP 403: Insufficient scope/);
});

test('several semesters replace all the present ones, and the file to go back has all of them', async () => {
  const s = setup();
  s.parents[1] = new Set(['10', '50', '60', '61']); // the course itself says only S1
  const job = await s.plan([{ OfferingCode: 'A', SemesterCode: 'S2 | S3|S2' }, { OfferingCode: 'B', SemesterCode: 'S1|S2' }, { OfferingCode: 'C', SemesterCode: 'S1' }]);
  assert.deepEqual(job.rows.map(row => row.changes.map(({ from, to }) => [from, to].map(list => list.map(semester => semester.code).join('|')))), [[['S1|S2', 'S2|S3']], [['S1', 'S1|S2']], []]);
  await s.run(job);
  assert.equal(job.status, 'completed');
  assert.deepEqual([[...s.parents[1]], [...s.parents[2]]], [['10', '50', '61', '62'], ['10', '50', '60', '61']]); // a faculty is no semester
  assert.equal(lines(job)[0].previous[5], 'S1|S2');
  s.courses[1].Semester = { Identifier: '61' };
  await s.run(await s.plan([{ OfferingCode: 'A', SemesterCode: 'S1|S2|S3' }]));
  assert.deepEqual([...s.parents[1]].sort(), ['10', '50', '60', '61', '62']); // three work like two
  const same = await s.plan([{ OfferingCode: 'A', SemesterCode: 'S3|S2|S1' }]);
  assert.equal(same.rows[0].status, 'unchanged');

  const half = setup({ answer: (method, _path, data) => { if (method === 'POST' && data === '62') throw http4(400); } }), done = await half.run(await half.plan([{ OfferingCode: 'A', SemesterCode: 'S2|S3' }]));
  assert.deepEqual([[...half.parents[1]], lines(done)[0].status], [['10', '50', '60', '61'], 'uncertain']); // nothing removed
});

test('an answer that got lost is settled by reading the course again', async () => {
  let lose = true;
  const s = setup({ answer: (method, path, data) => { if (method === 'PUT') { if (lose) { lose = false; Object.assign(s.courses[1], { IsActive: data.IsActive }); } throw new Error('socket hang up'); } } });
  const job = await s.run(await s.plan([{ OfferingCode: 'A', Active: 'No' }]));
  assert.equal(job.tasks[0].result.status, 'updated');
  const unclear = await s.run(await s.plan([{ OfferingCode: 'B', Active: 'No' }]));
  assert.deepEqual([unclear.tasks[0].result.status, lines(unclear)[0].retry, s.sent.length], ['uncertain', false, 2]);
});

test('a job stops after five problems in a row, and not when only some courses refuse', async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ OfferingCode: String(1000 + i), Active: 'No' }));
  const job = refuse => setup({ answer: (method, path) => { const id = path.split('/')[1]; if (method === 'PUT') { if (refuse(Number(id))) throw http4(403); changed.add(id); return null; } return { Identifier: id, Code: id, Name: 'x', IsActive: !changed.has(id), StartDate: null, EndDate: null, Semester: null, Description: { Html: '' }, CanSelfRegister: false, LocaleId: null, ForceLocale: false, ShowAddressBook: true }; } });
  let changed = new Set(), s = job(() => true), done = await s.run(await s.plan(many));
  assert.ok(done.updateSummary.failed < 15 && done.updateSummary.notAttempted > 25, JSON.stringify(done.updateSummary));
  changed = new Set(); s = job(id => id % 4 === 0); done = await s.run(await s.plan(many));
  assert.deepEqual([done.updateSummary.updated, done.updateSummary.failed, done.updateSummary.notAttempted], [30, 10, 0]);
});

test('after an interruption a course is read again, and a copy that was being sent is not repeated', async () => {
  const s = setup(), job = await s.plan([{ OfferingCode: 'A', Active: 'No' }, { OfferingCode: 'B', HomepageOriginCode: 'MODEL' }, { OfferingCode: 'C', HomepageOriginCode: 'MODEL' }]);
  Object.assign(job, { status: 'running', confirmedAt: 1 });
  s.courses[1].IsActive = false; // the update went through before the stop
  job.tasks[0].parts[0].result = job.tasks[1].parts[0].result = { status: 'running' };
  job.tasks[2].parts[0].result = { status: 'PENDING', jobToken: 't' };
  s.jobs.interrupt(job);
  assert.equal(job.status, 'queued');
  await s.finish(job);
  assert.deepEqual([s.sent, job.tasks.map(task => task.result.status)], [[], ['updated', 'uncertain', 'updated']]);
});

test('cancelling starts nothing new, and a copy that never ends does not hold the job', async () => {
  const s = setup(), rows = [{ OfferingCode: 'A', Active: 'No' }, { OfferingCode: 'B', NavbarOriginCode: 'MODEL' }];
  const cancelled = await s.run(await s.plan(rows), undefined, undefined, async () => true);
  assert.deepEqual([cancelled.status, s.sent, lines(cancelled).map(line => [line.status, line.retry])], ['cancelled', [], [['notAttempted', true], ['notAttempted', true]]]);
  let copy = 'PROCESSING';
  const slow = setup({ copyStatus: () => copy }), job = await slow.run(await slow.plan(rows));
  assert.deepEqual([job.status, job.updateSummary.updated, job.updateSummary.copying], ['copiesInProcess', 1, 1]);
  assert.deepEqual(view(job, { finished: true }).map(line => [line.group, line.status, line.copying]), [['done', 'updated', undefined], ['progress', 'PROCESSING', ['navbar']]]);
  assert.match(buildReport(job).csv, /"Navigation bar",.*"PROCESSING"/);
  const sent = slow.sent.length;
  job.operation = 'check'; copy = 'COMPLETE';
  await slow.run(job);
  assert.deepEqual([job.status, slow.sent.length, job.tasks.map(task => task.result.status)], ['completed', sent, ['updated', 'updated']]);
});
