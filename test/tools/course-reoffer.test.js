'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createReofferJobs, HEADERS } = require('../../src/tools/course-reoffer/jobs');
const { parseReofferCsv } = require('../../src/tools/course-reoffer/csv');
const { createReofferClient } = require('../../src/tools/course-reoffer/client');
const { view } = require('../../src/tools/course-reoffer/view');
const { buildReport } = require('../../src/reports');
const { codesFor } = require('../helpers/course-codes');
const { direct } = require('../helpers/run-job');

const START = Date.parse('2026-12-01T12:00:00Z');
const SITE = {
  SRC: { id: 100, type: 'Source Course', name: 'Biology' }, SRC2: { id: 101, type: 'Source Course', name: 'Maths' }, LOOSE: { id: 102, type: 'Source Course' }, DOWN: { id: 103, type: 'Source Course' },
  '2027-1': { id: 60, type: 'Período' }, OLD: { id: 200, name: 'Old course' }, TT: [{ id: 5, type: 'Source Course' }, { id: 6, type: 'Source Course' }],
};
const csv = rows => [HEADERS.join(','), ...rows.map((fields, i) => HEADERS.map(name => `"${{ SourceCourseCode: 'SRC', OfferingName: 'A class', OfferingCode: `NEW-${i + 1}`, ...fields }[name] ?? ''}"`).join(','))].join('\n');

// A site with a clock of its own. copies: what each new offering's copy answers, one state per question.
function setup({ client = {}, copies = () => ['PROCESSING', 'COMPLETE'] } = {}) {
  const site = { ...SITE }, { courseCodes } = codesFor(site), sent = [], asked = [], states = new Map();
  let time = START, next = 900;
  const jobs = direct(createReofferJobs({ courseCodes, now: () => time, delay: ms => { time += ms; return new Promise(setImmediate); }, client: {
    readTemplate: async id => { asked.push(id); if (id === '103') throw new Error('down'); return id === '102' ? null : { id: '10', code: 'TPL', name: 'Science' }; },
    reoffer: async task => { sent.push(task.Code); states.set(String(++next), [...copies(task)]); return { status: 'created', orgUnitId: String(next), submissionAttempted: true }; },
    findCopy: async (_source, id) => (states.get(id)[0] === null ? (states.get(id).length > 1 && states.get(id).shift(), null) : `7${id}`),
    readLog: async (_source, id) => { if (id === '903') throw new Error('down'); return { problems: ['Rubrics failed'], log: 'Started | Rubrics failed' }; },
    readCopy: async id => (states.get(id).length > 1 ? states.get(id).shift() : states.get(id)[0]), ...client,
  } }));
  const plan = async (rows, fields = {}) => { const job = { tool: 'course-reoffer', status: 'planning', tasks: [], ...jobs.create({ csv: csv(rows), ...fields }) }; await jobs.plan(job); jobs.summarize(job); return job; };
  const confirmed = async rows => Object.assign(await plan(rows), { status: 'running', confirmedAt: 1 });
  const run = async (job, ...more) => { await jobs.execute(job, ...more); jobs.summarize(job); return job; };
  const check = async (job, ...more) => { job.operation = 'check'; return run(job, ...more); };
  // Creates the offerings, then asks about the copies until each one has ended.
  const finish = async (job, times = 5) => { await run(job); while (job.status === 'copiesInProcess' && times--) await check(job); return job; };
  return { jobs, plan, confirmed, run, check, finish, wait: ms => { time += ms; }, site, sent, asked, states };
}

test('the CSV has seven columns, in any order', () => {
  assert.deepEqual(HEADERS, ['SourceCourseCode', 'OfferingName', 'OfferingCode', 'SemesterCode', 'StartDate', 'EndDate', 'Active']);
  const [row] = parseReofferCsv(`\uFEFF${[...HEADERS].reverse().join(',')}\r\nNo,,,2027-1, 001 ,"'=A, b",SRC\r\n`);
  assert.deepEqual([row.row, row.sourceCode, row.name, row.code, row.semesterCode, row.active], [2, 'SRC', '=A, b', '001', '2027-1', 'No']);
  for (const text of ['SourceCourseCode\na', csv([]), `${HEADERS.join(',')},Template\na,b,c,,,,,d`, csv(Array(10001).fill({}))]) assert.throws(() => parseReofferCsv(text), { code: 'INVALID_CSV' });
});

test('a source course can be re-offered many times, and is asked once for its template', async () => {
  const s = setup(), job = await s.plan([{ SemesterCode: '2027-1', StartDate: '2027-02-01-08-00', EndDate: '2027-06-30-23-59', Active: 'no' }, {}, { SourceCourseCode: 'SRC2' }]);
  assert.equal(job.status, 'ready');
  assert.deepEqual(s.asked.sort(), ['100', '101']);
  const [{ row: _row, result: _result, ...full }, bare] = job.tasks;
  assert.deepEqual(full, { SourceId: '100', Name: 'A class', Code: 'NEW-1', SemesterId: '60', StartDate: '2027-02-01T11:00:00.000Z', EndDate: '2027-07-01T02:59:00.000Z', IsActive: false });
  assert.deepEqual([bare.SemesterId, bare.StartDate, bare.EndDate, bare.IsActive], [null, null, null, true]);
  const { sources, active, inactive, noSemester } = job.reofferSummary;
  assert.deepEqual([sources, active, inactive, noSemester], [2, 2, 1, 2]);
  assert.deepEqual(view(job, { finished: false })[0].template, { code: 'TPL', name: 'Science' });
});

test('every row that cannot be re-offered is left out with its reason', async () => {
  const cases = [
    [{ SourceCourseCode: '' }, /required/], [{ OfferingName: '' }, /required/], [{ OfferingCode: 'OLD' }, /already exists/], [{ OfferingCode: 'A/B:C' }, /at most 50 characters/],
    [{ SourceCourseCode: 'NOPE' }, /^Source course NOPE was not found/], [{ SourceCourseCode: 'OLD' }, /OLD is not a source course/], [{ SourceCourseCode: 'TT' }, /TT belongs to 2/],
    [{ SourceCourseCode: 'LOOSE' }, /LOOSE is not in a course template/], [{ SourceCourseCode: 'DOWN' }, /DOWN could not be read/], [{ SemesterCode: '2027-9' }, /^Semester 2027-9 was not found/], [{ SemesterCode: 'SRC' }, /SRC is not a semester/],
    [{ StartDate: '01/02/2027' }, /right format/], [{ StartDate: '2027-02-02-08-00', EndDate: '2027-02-02-08-00' }, /after the start/], [{ Active: 'maybe' }, /Yes, No or empty/], [{ OfferingCode: 'TWICE' }, /more than one row/], [{ OfferingCode: 'TWICE' }, /more than one row/],
  ];
  const job = await setup().plan([...cases.map(([fields]) => fields), {}]);
  cases.forEach(([fields, reason], i) => { assert.equal(job.rows[i].status, 'invalid', JSON.stringify(fields)); assert.match(job.rows[i].message, reason); });
  assert.equal(job.tasks.length, 1);
  assert.equal((await setup().plan([{ SourceCourseCode: 'LOOSE' }])).status, 'completed');
});

test('an end date in the past is a warning', async () => {
  const job = await setup().plan([{ EndDate: '2026-06-30-23-59' }, { EndDate: '2027-06-30-23-59' }]);
  assert.deepEqual(view(job, { finished: false }).map(line => [line.group, line.also, line.warnings?.[0].type]), [['ready', 'warnings', 'ended'], ['ready', undefined, undefined]]);
});

test('the job ends when the offerings exist, and an offering is ready only when its content is copied', async () => {
  const s = setup({ copies: task => ({ 'NEW-1': [null, 'PENDING', 'COMPLETE'], 'NEW-2': ['COMPLETE_WITH_ERRORS'], 'NEW-3': ['FAILED'], 'NEW-4': ['COMPLETE'] })[task.Code] }), job = await s.run(await s.confirmed([{}, {}, {}, {}]));
  assert.deepEqual([job.status, job.reofferSummary.created, job.reofferSummary.copying, job.reofferSummary.ready], ['copiesInProcess', 4, 4, 0]);
  assert.deepEqual(view(job, { finished: true }).map(line => [line.group, line.content]), Array(4).fill(['progress', 'WAITING']));
  assert.equal(buildReport(job, { only: 'failed' }).csv.split('\r\n').length, 1);
  await s.check(job);
  assert.deepEqual([job.status, job.reofferSummary.copying, job.copyCheckProgress], ['copiesInProcess', 1, { processed: 4, total: 4 }]);
  await s.check(job); await s.check(job);
  assert.equal(s.sent.length, 4);
  assert.equal(job.status, 'completedWithErrors');
  const { created, ready, copyProblems, copying, waiting } = job.reofferSummary;
  assert.deepEqual([created, ready, copyProblems, copying, waiting], [4, 2, 2, 0, 0]);
  const lines = view(job, { finished: true });
  assert.deepEqual(lines.map(line => [line.group, line.status, line.content, line.retry]), [['done', 'created', 'COMPLETE', false], ['attention', 'created', 'COMPLETE_WITH_ERRORS', false], ['attention', 'created', 'FAILED', false], ['done', 'created', 'COMPLETE', false]]);
  assert.match(lines[2].detail, /could not copy/);
  assert.deepEqual(lines.map(line => [line.problems, line.log]), [[[], undefined], [['Rubrics failed'], undefined], [[], undefined], [[], undefined]]); // a log that cannot be read changes nothing
  assert.match(buildReport(job).csv, /"COMPLETE_WITH_ERRORS",.*"Started \| Rubrics failed"/);
  assert.equal(buildReport(job, { only: 'failed' }).csv.split('\r\n').length, 3);
  assert.match(buildReport(job).csv, /"TPL","Science",.*"created","FAILED"/);
  assert.equal((await setup().finish(await setup().confirmed([{}]))).status, 'completed');
});

test('a copy that is not listed after a while gets a note, and can still be asked about', async () => {
  const s = setup({ copies: () => [null] }), job = await s.finish(await s.confirmed([{}]), 1);
  assert.equal(job.tasks[0].result.copy.message, undefined);
  s.wait(11 * 60000); await s.check(job);
  assert.match(job.tasks[0].result.copy.message, /not in the records of Brightspace yet/);
  assert.equal(job.status, 'copiesInProcess');
  s.states.set('901', ['COMPLETE']); await s.check(job);
  assert.deepEqual([job.status, job.tasks[0].result.copy.message], ['completed', undefined]);
});

test('a problem while asking about a copy is not its end', async () => {
  let calls = 0;
  const s = setup({ client: { readCopy: async () => { if (++calls < 3) throw Object.assign(new Error('x'), { status: 500 }); return 'COMPLETE'; } } }), job = await s.finish(await s.confirmed([{}]), 1);
  assert.match(job.tasks[0].result.copy.message, /Status check unavailable/);
  await s.check(job); await s.check(job);
  assert.equal(job.status, 'completed');
});

test('problems in a row stop the job, single ones do not; an ended session stops it at once', async () => {
  const problem = { status: 'uncertain', submissionAttempted: true, problem: true };
  for (const [result, bad, most] of [[problem, n => n % 3 === 0, 100], [problem, () => true, 12], [{ status: 'failed', submissionAttempted: true, fatal: true }, () => true, 8], [{ status: 'failed', submissionAttempted: true }, () => true, 100]]) {
    let sent = 0;
    const s = setup({ client: { reoffer: async () => { const n = ++sent; await null; return bad(n) ? { ...result } : { status: 'created', orgUnitId: '901' }; }, findCopy: async () => '5', readCopy: async () => 'COMPLETE' } });
    const job = await s.run(await s.confirmed(Array(100).fill({})));
    assert.ok(most === 100 ? sent === 100 : sent <= most, `${sent} sent`);
    assert.equal(job.reofferSummary.waiting, 0);
  }
});

test('after an unclear answer the new offering is looked for, and never asked for again', async () => {
  const unclear = { status: 'uncertain', submissionAttempted: true, problem: true, message: 'Unclear.', said: 'HTTP 200: {}' };
  let sent = 0;
  const appears = { 'NEW-1': { id: 901, name: 'A class' }, 'NEW-2': { id: 902, name: 'Of someone else' }, 'NEW-3': { id: 903, type: 'Course Template', name: 'A class' } };
  const s = setup({ client: { reoffer: async task => { sent++; if (appears[task.Code]) s.site[task.Code] = appears[task.Code]; return { ...unclear }; }, findCopy: async () => '5', readCopy: async () => 'COMPLETE' } });
  const job = await s.finish(await s.confirmed([{}, {}, {}, {}]));
  assert.equal(sent, 4);
  assert.deepEqual(job.tasks.map(({ result }) => [result.status, result.CreatedOrgUnitId, result.copy?.status]), [['created', '901', 'COMPLETE'], ['uncertain', undefined, undefined], ['uncertain', undefined, undefined], ['uncertain', undefined, undefined]]);
  assert.equal(view(job, { finished: true })[3].said, 'HTTP 200: {}');
  assert.match(buildReport(job).csv, /"created","COMPLETE","","HTTP 200: \{\}"[^\n]*\r\n(?:.*\r\n)*.*"Unclear\.","HTTP 200: \{\}"/); // the answer is kept for every row
  assert.deepEqual(view(job, { finished: true }).map(line => line.foundByCode), [true, undefined, undefined, undefined]);
});

test('after an interruption copies can be asked about and nothing sent is repeated', async () => {
  const s = setup(), job = await s.confirmed([{}, {}, {}]);
  s.states.set('71', ['COMPLETE']);
  job.tasks[0].result = { status: 'created', CreatedOrgUnitId: '71', sentAt: START, copy: { status: 'PROCESSING', copyId: '5' } };
  job.tasks[1].result = { status: 'uncertain', submissionIntent: true };
  s.jobs.interrupt(job);
  assert.equal(job.status, 'queued');
  await s.finish(job);
  assert.deepEqual(s.sent, ['NEW-3']);
  assert.deepEqual(job.tasks.map(task => [task.result.status, task.result.copy?.status]), [['created', 'COMPLETE'], ['uncertain', undefined], ['created', 'COMPLETE']]);
  assert.deepEqual(view(job, { finished: true }).map(line => line.retry), [false, false, false]);
});

test('cancelling starts nothing new, and copies that were started can still be asked about', async () => {
  const s = setup(), job = await s.confirmed([{}, {}]);
  await s.run(job, undefined, undefined, async () => true);
  assert.deepEqual([job.status, s.sent, job.tasks.map(task => task.result.status)], ['cancelled', [], ['notAttempted', 'notAttempted']]);
  const late = setup({ copies: () => ['COMPLETE'] }), other = await late.confirmed([{}]);
  await late.run(other, undefined, undefined, async () => late.sent.length > 0);
  assert.equal(other.status, 'copiesInProcess');
  assert.ok(other.cancelRequestedAt);
  await late.check(other);
  assert.equal(other.reofferSummary.ready, 1);
});

test('when progress cannot be saved, nothing is sent and the job stops', async () => {
  const lost = Object.assign(new Error('gone'), { persistenceFailure: true }), s = setup(), job = await s.confirmed([{}]);
  await assert.rejects(s.jobs.execute(job, async () => { throw lost; }), { persistenceFailure: true });
  assert.deepEqual(s.sent, []);
  const copying = setup({ client: { findCopy: async () => { throw lost; } } });
  await assert.rejects(copying.finish(await copying.confirmed([{}])), { persistenceFailure: true });
});

test('the client sends what D2L documents and tells a refusal from an unclear answer', async () => {
  const base = { oauth: { getAccessToken: async () => 'token' }, lpRoot: 'https://tenant.example/d2l/api/lp/1.60', leRoot: 'https://tenant.example/d2l/api/le/1.97' }, before = async () => {};
  const client = (http, lpVersion = '1.60') => createReofferClient({ ...base, http, lpVersion });
  const task = { SourceId: '100', Name: 'A', Code: 'A-1', SemesterId: '60', StartDate: '2027-02-01T11:00:00.000Z', EndDate: null, IsActive: false }, requests = [];
  for (const data of [123, '123', { OrgUnitId: 123 }, { orgUnitId: 123 }, { Identifier: '123' }]) assert.deepEqual(await client(async config => { requests.push(config); return { status: 200, data }; }).reoffer(task, before), { status: 'created', orgUnitId: '123', submissionAttempted: true, said: `HTTP 200: ${JSON.stringify(data)}` });
  assert.deepEqual([requests[0].method, new URL(requests[0].url).pathname], ['POST', '/d2l/api/lp/1.60/sourceCourses/100/reofferCourse']);
  assert.deepEqual(requests[0].data, { Name: 'A', Code: 'A-1', IsActive: false, StartDate: '2027-02-01T11:00:00.000Z', EndDate: null, Semesters: [60] });
  await client(async config => { requests.push(config); return { status: 200, data: 1 }; }).reoffer({ ...task, SemesterId: null }, before);
  assert.equal(requests.at(-1).data.Semesters, null);
  for (const [status, expected, fatal, problem] of [[400, 'failed', false, false], [401, 'failed', true, false], [403, 'failed', false, true], [404, 'uncertain', false, true], [429, 'failed', true, false], [500, 'uncertain', false, true], [undefined, 'uncertain', false, true]]) {
    const result = await client(async () => { throw { response: status && { status, data: { detail: 'Because' } } }; }).reoffer(task, before);
    assert.deepEqual([result.status, result.fatal, result.problem, result.said], [expected, fatal, problem, status ? `HTTP ${status}: Because` : 'No HTTP answer'], String(status));
  }
  // An answer the app cannot read is shown as it came, without the token.
  const odd = await client(async () => ({ status: 200, data: { Result: { NewCourse: 5 }, note: 'token' } })).reoffer(task, before);
  assert.deepEqual([odd.status, odd.said], ['uncertain', 'HTTP 200: {"Result":{"NewCourse":5},"note":"[REDACTED]"}']);
  assert.equal((await client(async () => ({ status: 201, data: { OrgUnitId: 7 } })).reoffer(task, before)).orgUnitId, '7');
  assert.equal((await client(async () => { throw Object.assign(new Error('x'), { code: 'ECONNABORTED' }); }).reoffer(task, before)).said, 'No HTTP answer (ECONNABORTED)');
  await assert.rejects(client(assert.fail, '1.59').reoffer(task, before), { code: 'LP_VERSION_UNSUPPORTED' });
});

test('the client finds the template and the copy', async () => {
  const urls = [], client = answer => createReofferClient({ lpRoot: 'https://tenant.example/d2l/api/lp/1.60', leRoot: 'https://tenant.example/d2l/api/le/1.97', lpVersion: '1.60', api: { read: async url => { urls.push(new URL(url)); if (answer instanceof Error) throw answer; return answer; } } });
  assert.deepEqual(await client([{ Identifier: '20', Type: { Code: 'Department' } }, { Identifier: '10', Code: 'T', Name: 'Tpl', Type: { Code: 'Course Template' } }]).readTemplate('100'), { id: '10', code: 'T', name: 'Tpl' });
  assert.equal(await client([]).readTemplate('100'), null);
  assert.equal(await client({ Objects: [{ CopyCourseJobId: 12 }, { CopyCourseJobId: 9 }, { CopyCourseJobId: 9 }] }).findCopy('100', '901', START), '9'); // the first copy is the re-offering's
  assert.deepEqual(Object.fromEntries(urls.at(-1).searchParams), { sourceOrgUnitId: '100', destinationOrgUnitId: '901', startDate: '2026-12-01T12:00:00.000Z', pageSize: '100' });
  assert.equal(await client({ Objects: [] }).findCopy('100', '901', START), null);
  assert.equal(await client(Object.assign(new Error('x'), { status: 404 })).findCopy('100', '901', START), null);
  await assert.rejects(client(Object.assign(new Error('x'), { status: 403 })).findCopy('100', '901', START));
  const entry = (LogId, Message, CopyCourseJobId = 9) => ({ LogId, Message, CopyCourseJobId }), pages = [{ Objects: [entry(3, 'Erro ao copiar Rubricas'), entry(2, 'Conteúdo copiado com sucesso')], Next: '/d2l/api/le/1.97/ccb/logs?bookmark=2' }, { Objects: [entry(1, 'Início'), entry(4, 'Failed', 12)], Next: null }];
  const paged = createReofferClient({ lpRoot: 'https://tenant.example/d2l/api/lp/1.60', leRoot: 'https://tenant.example/d2l/api/le/1.97', lpVersion: '1.60', api: { read: async () => pages.shift() } });
  assert.deepEqual(await paged.readLog('100', '901', '9', START), { problems: ['Erro ao copiar Rubricas'], log: 'Início | Conteúdo copiado com sucesso | Erro ao copiar Rubricas' });
  // From a real copy that ended with errors. The line about groups is in error-free copies too.
  const real = ['Starting copy of orgUnitId: 9784 to orgUnitId: 9797', 'Skipped copying unknown tool: LearningOutcomes', 'Rubrics Successfully Copied', 'One or more Group Categories were not copied because their parent Group was not copied.', 'The following file was overwritten in the destination course: banner-home-2.png', 'Release Conditions Successfully Copied', 'Data copy completed from orgUnitId: 9784 to orgUnitId: 9797, but there were errors.', 'Copy is now complete.'];
  const { problems, log } = await client({ Objects: real.map((text, i) => entry(i, text)), Next: null }).readLog('100', '901', '9', START);
  assert.deepEqual([problems, log], [['Skipped copying unknown tool: LearningOutcomes'], real.join(' | ')]);
  assert.equal(await client({ Status: 'COMPLETE' }).readCopy('901', '9'), 'COMPLETE');
  await assert.rejects(client({ Status: 'New' }).readCopy('901', '9'));
});
