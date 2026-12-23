'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOfferingJobs, HEADERS } = require('../../src/tools/offering-creator/jobs');
const { parseOfferingCsv } = require('../../src/tools/offering-creator/csv');
const { createOfferingClient } = require('../../src/tools/offering-creator/client');
const { view } = require('../../src/tools/offering-creator/view');
const { buildReport } = require('../../src/reports');
const { codesFor } = require('../helpers/course-codes');
const { direct } = require('../helpers/run-job');

const made = id => ({ status: 'created', orgUnitId: String(id), submissionAttempted: true });
const SITE = {
  SCI: { id: 50, type: 'Department', name: 'Science' }, HUM: { id: 51, type: 'Faculty', name: 'Humanities' }, '2027-1': { id: 60, type: 'Semester' },
  BIO: { id: 10, type: 'Course Template', name: 'Biology' }, MAT: { id: 11, type: 'Course Template', name: 'Maths' }, OLD: { id: 200, name: 'Old course' },
};
// A row from its fields; what a test leaves out has a good value.
const line = fields => HEADERS.map(name => `"${String({ OfferingName: 'A course', OfferingCode: 'NEW-1', TemplateCode: 'BIO', DepartmentCode: 'SCI', ...fields }[name] ?? '').replaceAll('"', '""')}"`).join(',');
const csv = rows => [HEADERS.join(','), ...rows.map((fields, i) => line({ OfferingCode: `NEW-${i + 1}`, ...fields }))].join('\n');

function setup({ units, client = {} } = {}) {
  const { courseCodes, asked } = codesFor({ ...SITE, ...units }, { }), sent = [];
  // Codes that are only numbers exist in the helper; every other unknown code is free.
  let next = 900;
  const jobs = direct(createOfferingJobs({ courseCodes, client: {
    parents: async () => [{ id: '50', code: 'SCI', name: 'Science' }],
    createTemplate: async task => { sent.push(`template ${task.Code}`); return made(++next); },
    createOffering: async (task, templateId) => { sent.push(`offering ${task.Code} in ${templateId}`); return made(++next); }, ...client,
  } }));
  const plan = async (rows, fields = {}) => { const job = { tool: 'offering-creator', status: 'planning', tasks: [], ...jobs.create({ csv: csv(rows), ...fields }) }; await jobs.plan(job); jobs.summarize(job); return job; };
  const confirmed = async rows => Object.assign(await plan(rows), { status: 'running', confirmedAt: 1 });
  return { jobs, plan, confirmed, asked, sent };
}

test('the CSV has nine columns, in any order', () => {
  assert.deepEqual(HEADERS, ['OfferingName', 'OfferingCode', 'TemplateCode', 'TemplateName', 'DepartmentCode', 'SemesterCode', 'StartDate', 'EndDate', 'Active']);
  const [row] = parseOfferingCsv(`\uFEFF${[...HEADERS].reverse().join(',')}\r\nNo,,,2027-1,SCI,"Biology, I",BIO, 001 ,Class A\r\n`);
  assert.deepEqual([row.row, row.name, row.code, row.templateCode, row.templateName, row.semesterCode, row.active], [2, 'Class A', '001', 'BIO', 'Biology, I', '2027-1', 'No']);
  for (const text of ['OfferingName,OfferingCode\na,b', csv([]), `${HEADERS.join(',')},Extra\n${line({})},x`, csv(Array(10001).fill({}))]) assert.throws(() => parseOfferingCsv(text), { code: 'INVALID_CSV' });
});

test('a complete row and one with only what is required are ready; an empty Active means active', async () => {
  const s = setup(), job = await s.plan([{ TemplateName: ' biology ', SemesterCode: '2027-1', StartDate: '2027-02-01 08:00', EndDate: '2027-06-30 23:59', Active: 'no' }, {}, { Active: 'YES' }]);
  assert.equal(job.status, 'ready');
  const [full, bare, yes] = job.tasks;
  assert.deepEqual([full.TemplateId, full.SemesterId, full.StartDate, full.EndDate, full.IsActive], ['10', '60', '2027-02-01T11:00:00.000Z', '2027-07-01T02:59:00.000Z', false]);
  assert.deepEqual([bare.SemesterId, bare.StartDate, bare.EndDate, bare.IsActive, yes.IsActive], [null, null, null, true, true]);
  assert.deepEqual(job.rows.map(row => row.warnings), [[], [], []]); // capitals and spaces are no difference in a name
  const { active, inactive, noSemester, total } = job.offeringSummary;
  assert.deepEqual([active, inactive, noSemester, total, job.templateSummary.total], [2, 1, 2, 3, 0]);
});

test('dates are read in the chosen time zone', async () => {
  const job = await setup().plan([{ StartDate: '2027-02-01 08:00' }], { timeZone: 'America/Manaus' });
  assert.equal(job.tasks[0].StartDate, '2027-02-01T12:00:00.000Z');
  assert.throws(() => setup().jobs.create({ csv: csv([{}]), timeZone: 'Mars' }), { code: 'INVALID_DATE' });
});

test('every row that cannot be created is left out with its reason', async () => {
  const cases = [
    [{ OfferingName: '' }, /required/], [{ TemplateCode: '' }, /required/],
    [{ OfferingCode: 'OLD' }, /already exists/], [{ OfferingCode: 'A/B:C' }, /at most 50 characters/], [{ OfferingCode: 'x'.repeat(51) }, /at most 50/],
    [{ DepartmentCode: 'NOPE' }, /^Department NOPE was not found/], [{ DepartmentCode: 'OLD' }, /OLD is not a department/], [{ SemesterCode: '2027-9' }, /^Semester 2027-9 was not found/], [{ SemesterCode: 'SCI' }, /SCI is not a semester/],
    [{ TemplateCode: 'OLD' }, /not a course template/], [{ TemplateCode: 'TPL' }, /TPL does not exist, and the row has no template name/], [{ TemplateCode: 'TPL', TemplateName: 'T', DepartmentCode: '' }, /TPL does not exist, and the row has no department code/], [{ TemplateCode: 'T#1', TemplateName: 'T' }, /TemplateCode can have/],
    [{ StartDate: '01/02/2027' }, /StartDate "01\/02\/2027" is not in the right format/], [{ StartDate: '2027-02-01' }, /right format/], [{ EndDate: '2027-02-30 08:00' }, /EndDate .* exists/], [{ StartDate: '2027-02-01 24:00' }, /exists/],
    [{ StartDate: '2027-02-02 08:00', EndDate: '2027-02-02 08:00' }, /after the start/], [{ Active: 'maybe' }, /Yes, No or empty/],
    [{ OfferingCode: 'TWICE' }, /more than one row/], [{ OfferingCode: 'TWICE' }, /more than one row/], [{ TemplateCode: 'DOWN' }, /DOWN \(HTTP 500\)/], [{ TemplateCode: 'TT' }, /TT belongs to 2/],
  ];
  const s = setup({ units: { DOWN: Object.assign(new Error('x'), { status: 500 }), TT: [{ id: 5, type: 'Course Template' }, { id: 6, type: 'Course Template' }] } }), job = await s.plan([...cases.map(([fields]) => fields), {}]);
  cases.forEach(([fields, reason], i) => { assert.equal(job.rows[i].status, 'invalid', JSON.stringify(fields)); assert.match(job.rows[i].message, reason); });
  assert.deepEqual(job.tasks.map(task => task.kind), ['offering']);
  assert.equal((await setup().plan([{ OfferingCode: 'OLD' }])).status, 'completed');
});

test('a template that does not exist is created once, for all its rows', async () => {
  const fields = { TemplateCode: 'DAT', TemplateName: 'Data' }, s = setup(), job = await s.confirmed([fields, {}, fields]);
  assert.deepEqual(job.tasks.map(task => [task.kind, task.Code]), [['template', 'DAT'], ['offering', 'NEW-1'], ['offering', 'NEW-2'], ['offering', 'NEW-3']]);
  assert.equal(job.tasks[0].DepartmentId, '50');
  await s.jobs.execute(job);
  assert.equal(s.sent[0], 'template DAT'); // before every offering
  assert.deepEqual(s.sent.slice(1).sort(), ['offering NEW-1 in 901', 'offering NEW-2 in 10', 'offering NEW-3 in 901']);
  assert.equal(job.status, 'completed');
});

test('rows that disagree about a new template are all left out', async () => {
  const job = await setup().plan([
    { TemplateCode: 'ROB', TemplateName: 'Robotics' }, { TemplateCode: 'ROB', TemplateName: 'Robots' }, { TemplateCode: 'ART', TemplateName: 'Art' }, { TemplateCode: 'ART', TemplateName: 'Art', DepartmentCode: 'HUM' },
    { TemplateCode: 'SAME', TemplateName: 'Same' }, { OfferingCode: 'SAME' }, { TemplateCode: 'OK', TemplateName: 'Fine' }, { TemplateCode: 'OK', TemplateName: 'Other', Active: 'wrong' },
  ]);
  assert.deepEqual(job.rows.map(row => row.status), ['invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'eligible', 'eligible', 'invalid']);
  [/more than one name/, /more than one name/, /more than one department/, /more than one department/, /new template and to a new offering/].forEach((reason, i) => assert.match(job.rows[i].message, reason));
});

test('another name or department of an existing template is a warning, not a refusal', async () => {
  const s = setup({ client: { parents: async id => { if (id === '11') throw new Error('no'); return [{ id: '50', code: 'SCI', name: 'Science' }]; } } });
  const job = await s.plan([{ TemplateName: 'Botany' }, { DepartmentCode: 'HUM' }, { TemplateCode: 'MAT' }, {}]);
  assert.deepEqual(job.rows.map(row => row.warnings), [['The file says "Botany". The template keeps its name.'], ['The file says department HUM, but the template is in SCI. It stays there.'], ['Brightspace did not say in which department this template is.'], []]);
  assert.equal(job.offeringSummary.total, 4);
  assert.deepEqual(view(job, { finished: false }).map(x => [x.group, x.also]), [['ready', 'warnings'], ['ready', 'warnings'], ['ready', 'warnings'], ['ready', undefined]]);
});

test('a template in several departments accepts each of them without a warning', async () => {
  const s = setup({ units: { ENG: { id: 52, type: 'Department', name: 'Engineering' } }, client: { parents: async () => [{ id: '50', code: 'SCI', name: 'Science' }, { id: '51', code: 'HUM', name: 'Humanities' }] } });
  const job = await s.plan([{ DepartmentCode: 'SCI' }, { DepartmentCode: 'HUM' }, { DepartmentCode: 'ENG' }]);
  assert.deepEqual(job.rows.map(row => row.warnings), [[], [], ['The file says department ENG, but the template is in SCI, HUM. It stays there.']]);
});

test('the department can be empty when the template exists', async () => {
  const asked = [], s = setup({ client: { parents: async id => { asked.push(id); return [{ id: '50', code: 'SCI', name: 'Science' }]; } } });
  const job = await s.confirmed([{ DepartmentCode: '' }, { TemplateCode: 'MAT' }]);
  assert.deepEqual(job.rows.map(row => [row.status, row.department?.id, row.warnings]), [['eligible', undefined, []], ['eligible', '50', []]]);
  assert.deepEqual(asked, ['11']); // nothing to compare for the first row
  await s.jobs.execute(job);
  assert.deepEqual(s.sent.sort(), ['offering NEW-1 in 10', 'offering NEW-2 in 11']);
  assert.equal(buildReport(job, { language: 'en' }).csv.split('\r\n').length, 3);
  assert.equal(view(job, { finished: true }).length, 2);
});

test('when a template fails, its offerings are not started and the others go on', async () => {
  const s = setup({ client: { createTemplate: async task => (task.Code === 'BAD' ? { status: 'failed', submissionAttempted: true, problem: true, message: 'No.' } : task.Code === 'LOST' ? { status: 'uncertain', submissionAttempted: true, problem: true } : made(77)) } });
  const job = await s.confirmed([{ TemplateCode: 'BAD', TemplateName: 'Bad' }, { TemplateCode: 'LOST', TemplateName: 'Lost' }, { TemplateCode: 'GOOD', TemplateName: 'Good' }, {}]);
  await s.jobs.execute(job);
  s.jobs.summarize(job);
  assert.deepEqual(s.sent.sort(), ['offering NEW-3 in 77', 'offering NEW-4 in 10']);
  assert.equal(job.status, 'completedWithErrors');
  assert.deepEqual([job.offeringSummary.created, job.offeringSummary.failed, job.templateSummary.created], [2, 2, 1]);
  const lines = view(job, { finished: true });
  assert.deepEqual(lines.map(x => [x.group, x.status, x.retry]), [['templates', 'failed', false], ['templates', 'uncertain', false], ['templates', 'created', false], ['attention', 'notAttempted', true], ['attention', 'notAttempted', true], ['done', 'created', false], ['done', 'created', false]]);
  assert.match(lines[3].detail, /not created/);
  assert.match(lines[4].detail, /not clear/);
  assert.deepEqual(lines[3].input, ['A course', 'NEW-1', 'BAD', 'Bad', 'SCI', '', '', '', '']);
  const report = buildReport(job, { language: 'pt-BR' }).csv.split('\r\n');
  assert.equal(report.length, 1 + 3 + 4);
  assert.match(report[0], /Código do departamento/);
  assert.match(report[6], /"Course offering","901|"Course offering","\d+","NEW-3","A course","77"/);
});

test('a few refusals or unclear answers do not stop a job, many do; an ended session does at once', async () => {
  for (const [result, bad, least, most] of [[{ status: 'uncertain', submissionAttempted: true, problem: true }, 2, 98, 98], [{ status: 'uncertain', submissionAttempted: true, problem: true }, 100, 0, 0], [{ status: 'failed', submissionAttempted: true, fatal: true }, 1, 7, 7], [{ status: 'failed', submissionAttempted: true }, 50, 50, 50]]) {
    let sent = 0;
    const s = setup({ client: { createOffering: async () => { const n = ++sent; await null; return n <= bad ? { ...result } : made(1000 + n); } } }), job = await s.confirmed(Array(100).fill({}));
    await s.jobs.execute(job);
    s.jobs.summarize(job);
    const { created } = job.offeringSummary;
    assert.ok(created >= least && created <= most, `${JSON.stringify(result)}: ${created}`);
    if (bad === 100) assert.ok(sent <= 12, `${sent} sent`);
  }
});

test('after an interruption nothing that may have been sent is repeated', async () => {
  const s = setup(), job = await s.confirmed([{ TemplateCode: 'DAT', TemplateName: 'Data' }, {}, {}]);
  job.tasks[0].result = { status: 'created', CreatedOrgUnitId: '71' };
  job.tasks[2].result = { status: 'uncertain', submissionIntent: true };
  s.jobs.interrupt(job);
  assert.equal(job.status, 'queued');
  await s.jobs.execute(job);
  assert.deepEqual(s.sent.sort(), ['offering NEW-1 in 71', 'offering NEW-3 in 10']);
});

test('cancelling starts nothing new, and an unsaved intention is not sent', async () => {
  const s = setup(), job = await s.confirmed([{ TemplateCode: 'DAT', TemplateName: 'Data' }, {}]);
  await s.jobs.execute(job, undefined, undefined, async () => true);
  assert.equal(job.status, 'cancelled');
  assert.deepEqual([s.sent, job.tasks.map(task => task.result.status)], [[], ['notAttempted', 'notAttempted', 'notAttempted']]);
  const other = await s.confirmed([{}]);
  await assert.rejects(s.jobs.execute(other, async () => { throw Object.assign(new Error('gone'), { persistenceFailure: true }); }), { persistenceFailure: true });
  assert.deepEqual(s.sent, []);
});

test('the client sends what D2L documents and tells a refusal from an unclear answer', async () => {
  const client = (http, lpVersion = '1.60') => createOfferingClient({ http, api: { read: async () => [{ Identifier: 50, Code: null, Name: 'Science' }] }, oauth: { getAccessToken: async () => 'token' }, lpRoot: 'https://tenant.example/d2l/api/lp/1.60', lpVersion }), before = async () => {};
  const requests = [], good = client(async config => { requests.push(config); return { status: 200, data: { Identifier: '123' } }; });
  assert.deepEqual(await good.createTemplate({ Name: 'Data', Code: 'DAT', DepartmentId: '50' }, before), made(123));
  const task = { Name: 'A', Code: 'A-1', SemesterId: null, StartDate: '2027-02-01T11:00:00.000Z', EndDate: null, IsActive: false };
  await good.createOffering(task, '10', before);
  assert.deepEqual(requests.map(x => [x.method, new URL(x.url).pathname]), [['POST', '/d2l/api/lp/1.60/coursetemplates/'], ['POST', '/d2l/api/lp/1.60/courses/']]);
  assert.deepEqual(requests[0].data, { Name: 'Data', Code: 'DAT', Path: '', ParentOrgUnitIds: [50] });
  assert.deepEqual(requests[1].data, { Name: 'A', Code: 'A-1', Path: '', CourseTemplateId: 10, SemesterId: null, StartDate: '2027-02-01T11:00:00.000Z', EndDate: null, LocaleId: null, ForceLocale: false, ShowAddressBook: true, Description: { Content: '', Type: 'Html' }, CanSelfRegister: false, IsActive: false });
  // 404 means that the new course could not be read back, so it may exist.
  for (const [status, expected, fatal, problem] of [[400, 'failed', false, false], [401, 'failed', true, false], [403, 'failed', false, true], [404, 'uncertain', false, true], [429, 'failed', true, false], [500, 'uncertain', false, true], [undefined, 'uncertain', false, true]]) {
    const result = await client(async () => { throw { response: status && { status } }; }).createOffering(task, '10', before);
    assert.deepEqual([result.status, result.fatal, result.problem], [expected, fatal, problem], String(status));
  }
  assert.equal((await client(async () => ({ status: 200, data: {} })).createOffering(task, '10', before)).status, 'uncertain');
  await assert.rejects(client(assert.fail, '1.58').createOffering(task, '10', before), { code: 'LP_VERSION_UNSUPPORTED' });
  assert.deepEqual(await good.parents('10'), [{ id: '50', code: '', name: 'Science' }]);
});
