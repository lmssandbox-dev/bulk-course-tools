'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCreationCsv, createCreationJobs, HEADERS } = require('../../src/tools/course-creator/jobs');
const { createCreationClient } = require('../../src/tools/course-creator/client');
const { view } = require('../../src/tools/course-creator/view');
const { buildReport } = require('../../src/reports');
const { codesFor } = require('../helpers/course-codes');
const { direct } = require('../helpers/run-job');

const csv = (...lines) => [HEADERS.join(','), ...lines].join('\n'), named = lines => lines.map(line => `Name of ${line.split(',')[0]},${line}`);
const report = job => buildReport({ tool: 'course-creator', ...job }).csv;
const SITE = { T1: { id: 10, type: 'Course Template', name: 'Science' }, T2: { id: 11, type: 'CourseTemplate' } };

function setup({ units, create = async () => ({ status: 'created', orgUnitId: '999', submissionAttempted: true }) } = {}) {
  const { courseCodes, asked } = codesFor({ ...SITE, ...units });
  const jobs = direct(createCreationJobs({ client: { create }, courseCodes }));
  const plan = async (...lines) => { const job = { status: 'planning', tasks: [], ...jobs.create({ csv: csv(...named(lines)) }) }; await jobs.plan(job); return job; };
  const confirmed = async (...lines) => Object.assign(await plan(...lines), { status: 'running', confirmedAt: 1 });
  return { jobs, plan, confirmed, asked };
}

test('the CSV has the name, the code and the template code, in any order', () => {
  assert.deepEqual(HEADERS, ['SourceCourseName', 'SourceCourseCode', 'TemplateCode']);
  assert.deepEqual(parseCreationCsv('\uFEFFTemplateCode,SourceCourseCode,SourceCourseName\r\nT1, 00123 ,"Biology, I"\r\n'), [{ row: 2, name: 'Biology, I', code: '00123', templateCode: 'T1', status: 'pending' }]);
  for (const text of ['SourceCourseCode,TemplateCode\nA,T1', 'SourceCourseCode,SourceCourseCode,TemplateCode\nA,B,T1', 'SourceCourseName,SourceCourseCode,TemplateId,TemplateCode,DepartmentIds,DepartmentCodes\nA,A,1,,2,', csv(), csv('A'), csv('A,"A,T1'), csv(...Array.from({ length: 10001 }, (_, i) => `N,C${i},T1`)), 'x'.repeat(5 * 1024 * 1024 + 1)]) assert.throws(() => parseCreationCsv(text), { code: 'INVALID_CSV' });
});

test('a new code with a template is ready', async () => {
  const s = setup(), job = await s.plan('BIO,T1', 'CHE,T2', 'PHY,T1');
  assert.equal(job.status, 'ready');
  assert.deepEqual(job.tasks.map(({ row, Name, Code, TemplateId }) => [row, Name, Code, TemplateId]), [[2, 'Name of BIO', 'BIO', '10'], [3, 'Name of CHE', 'CHE', '11'], [4, 'Name of PHY', 'PHY', '10']]);
  assert.deepEqual(s.asked.sort(), ['BIO', 'CHE', 'PHY', 'T1', 'T2']); // a template once, however many rows use it
  assert.deepEqual(view(job, { finished: false })[0].template, { code: 'T1', name: 'Science' });
});

test('codes in use, wrong templates and incomplete or repeated rows are left out with a reason', async () => {
  const job = await setup({ units: { HAND: { id: 88, type: 'Source Course' }, TWICE: [{ id: 1, type: 'Source Course' }, { id: 2, type: 'Source Course' }], OFFER: { id: 89 }, MIXED: [{ id: 3, type: 'Source Course' }, { id: 4 }], DOWN: Object.assign(new Error('x'), { status: 500 }), TT: [{ id: 5, type: 'Course Template' }, { id: 6, type: 'Course Template' }] } })
    .plan('HAND,T1', 'TWICE,T1', 'OFFER,T1', 'MIXED,T1', 'DOWN,T1', 'A,OFFER', 'B,NOPE', 'C,TT', 'DUP,T1', 'DUP,T2', ',T1', 'D,', 'FREE,T1');
  assert.deepEqual(job.rows.map(row => row.status), ['skipped', 'skipped', ...Array(10).fill('invalid'), 'eligible']);
  const expected = [/already uses this code \(Org Unit ID: 88\)/, /\(Org Unit IDs: 1, 2\)/, /another current/, /another current/, /code DOWN \(HTTP 500\)/, /OFFER is not a course template/, /NOPE was not found/, /TT belongs to 2/, /Duplicate/, /Duplicate/, /required/, /required/];
  expected.forEach((message, i) => assert.match(job.rows[i].message, message));
  assert.deepEqual(job.tasks.map(task => task.Code), ['FREE']);
});

test('a row without a name is left out', async () => {
  const { jobs } = setup(), job = { status: 'planning', tasks: [], ...jobs.create({ csv: csv(',A,T1', 'B,B,T1') }) };
  await jobs.plan(job);
  assert.deepEqual(job.rows.map(row => row.status), ['invalid', 'eligible']);
  assert.match(job.rows[0].message, /name.*required/);
});

test('without any new code there is nothing to confirm', async () => {
  const job = await setup({ units: { OLD: { id: 5, type: 'Source Course' } } }).plan('OLD,T1');
  assert.equal(job.status, 'completed');
  assert.match(job.message, /no eligible rows/);
});

test('eight at a time; the intention of every creation is saved before it is sent', async () => {
  let active = 0, peak = 0;
  const saved = new Map(), sent = [];
  const s = setup({ create: async task => { assert.equal(saved.get(task.Code), 'uncertain'); peak = Math.max(peak, ++active); await new Promise(setImmediate); active--; sent.push(task.Code); return { status: 'created', orgUnitId: String(1000 + task.row), submissionAttempted: true }; } });
  const job = await s.confirmed(...Array.from({ length: 200 }, (_, i) => `C${i},T1`));
  await s.jobs.execute(job, async (target, { tasks: [index] }) => { saved.set(target.tasks[index].Code, target.tasks[index].result.status); });
  assert.deepEqual([peak, sent.length, new Set(sent).size, job.status], [8, 200, 200, 'completed']);
  assert.ok([...saved.values()].every(status => status === 'created'));
  s.jobs.summarize(job);
  assert.equal(job.creationSummary.created, 200);
  assert.match(report(job), /"1002","C0","Name of C0","10","T1","Science","created"/);
});

test('one rejected course does not stop the others; an unclear answer or a missing permission does', async () => {
  for (const [result, created] of [[{ status: 'failed', submissionAttempted: true }, 19], [{ status: 'failed', systemic: true, submissionAttempted: true }, 7], [{ status: 'uncertain', submissionAttempted: true }, 7]]) {
    let sent = 0;
    const s = setup({ create: async () => { const first = ++sent === 1; await null; return first ? result : { status: 'created', orgUnitId: '9', submissionAttempted: true }; } });
    const job = await s.confirmed(...Array.from({ length: 20 }, (_, i) => `C${i},T1`));
    await s.jobs.execute(job);
    s.jobs.summarize(job);
    assert.equal(job.status, 'completedWithErrors');
    assert.equal(job.creationSummary.created, created);
    assert.equal(job.creationSummary.notAttempted, 19 - created);
  }
});

test('cancelling keeps what was created and starts nothing new', async () => {
  let cancelled = false;
  const s = setup({ create: async () => { cancelled = true; return { status: 'created', orgUnitId: '101', submissionAttempted: true }; } }), job = await s.confirmed(...Array.from({ length: 20 }, (_, i) => `C${i},T1`));
  await s.jobs.execute(job, undefined, undefined, async () => cancelled);
  s.jobs.summarize(job);
  assert.equal(job.status, 'cancelled');
  assert.ok(job.creationSummary.created >= 1 && job.creationSummary.created <= 8);
  assert.equal(job.creationSummary.created + job.creationSummary.notAttempted, 20);
});

test('when the intention cannot be saved, the course is not sent', async () => {
  const s = setup({ create: () => assert.fail('must not be sent') }), job = await s.confirmed('A,T1');
  await assert.rejects(s.jobs.execute(job, async () => { throw Object.assign(new Error('gone'), { persistenceFailure: true }); }), { persistenceFailure: true });
});

test('after an interruption a preview starts again, and nothing that may have been sent is repeated', async () => {
  const sent = [], s = setup({ create: async task => { sent.push(task.Code); return { status: 'created', orgUnitId: '9', submissionAttempted: true }; } });
  const planning = await s.plan('A,T1');
  planning.status = 'planning';
  s.jobs.interrupt(planning);
  assert.equal(planning.status, 'validating');
  await s.jobs.plan(planning);
  assert.equal(planning.tasks.length, 1);

  const job = await s.confirmed('A,T1', 'B,T1', 'C,T1');
  job.tasks[0].result = { status: 'created', CreatedOrgUnitId: '5' };
  job.tasks[1].result = { status: 'uncertain', submissionIntent: true };
  s.jobs.interrupt(job);
  assert.equal(job.status, 'queued');
  await s.jobs.execute(job);
  assert.deepEqual(sent, ['C']);
  assert.deepEqual(job.tasks.map(task => task.result.status), ['created', 'uncertain', 'created']);
  assert.deepEqual(view(job, { finished: true }).map(line => [line.group, line.retry]), [['done', false], ['attention', false], ['done', false]]);
});

test('the client sends one creation and tells a refusal from an unclear answer', async () => {
  const client = (http, lpVersion = '1.60') => createCreationClient({ http, oauth: { getAccessToken: async () => 'token' }, baseUrl: 'https://tenant.example', lpVersion }), task = { Name: 'BIO', Code: 'BIO', TemplateId: '10' };
  let request;
  assert.deepEqual(await client(async config => { request = config; return { status: 200, data: { OrgUnitId: 123 } }; }).create(task, async () => {}), { status: 'created', orgUnitId: '123', submissionAttempted: true });
  assert.deepEqual([request.method, request.url, request.data, request.headers.Authorization, request.maxRedirects], ['POST', 'https://tenant.example/d2l/api/lp/1.60/sourceCourses/', { Name: 'BIO', Code: 'BIO', TemplateId: 10 }, 'Bearer token', 0]);
  for (const [status, expected, systemic] of [[400, 'failed', false], [403, 'failed', true], [429, 'failed', true], [500, 'uncertain', true], [undefined, 'uncertain', true]]) {
    const result = await client(async () => { throw { response: status && { status } }; }).create(task, async () => {});
    assert.deepEqual([result.status, result.systemic], [expected, systemic], String(status));
  }
  assert.equal((await client(async () => ({ status: 200, data: {} })).create(task, async () => {})).status, 'uncertain');
  await assert.rejects(client(assert.fail, '1.59').create(task, async () => {}), { code: 'LP_VERSION_UNSUPPORTED' });
});
