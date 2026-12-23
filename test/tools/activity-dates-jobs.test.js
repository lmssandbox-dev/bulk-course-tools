'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { codesFor } = require('../helpers/course-codes');
const { direct } = require('../helpers/run-job');
const { createDatesJobs, create } = require('../../src/tools/activity-dates/jobs');
const { buildReport } = require('../../src/reports');

const UNIFORM = { start: '2027-01-01T08:00', due: '2027-01-02T08:00', end: '2027-01-03T08:00', timeZone: 'UTC' };
const TYPES = ['assignment', 'quiz', 'discussionTopic'];
const csv = rows => `OrgUnitCode\n${rows}`;

function setup({ update, complete = true, writeEnabled = () => true, activities = TYPES.map((type, i) => ({ type, id: String(i + 1), name: `${type} one` })) } = {}) {
  const calls = [];
  const writer = { async updateActivityDates(request) {
    const kind = request.dryRun ? 'preview' : request.reconcileOnly ? 'read' : 'write';
    if (kind === 'write') await request.beforeWrite();
    calls.push({ kind, course: request.orgUnitId, type: request.activity.type, dates: request.dates });
    return (kind !== 'preview' && await update?.(request, kind)) || { status: request.dryRun ? 'ready' : 'updated', verifiedDates: { start: null, due: null, end: null }, writeAttempted: kind === 'write' };
  } };
  const jobs = direct(createDatesJobs({
    writeEnabled, writers: Object.fromEntries(TYPES.map(type => [type, writer])),
    courseCodes: codesFor().courseCodes,
    discovery: { async discover(orgUnitId) { const found = activities.map(a => ({ ...a, orgUnitId, key: `${a.type}:${orgUnitId}:${a.id}` })); return { complete, activities: found, nativeActivities: found.map(a => ({ key: a.key, data: { Id: a.id } })) }; } },
  }));
  const plan = async input => { const job = { id: 'j', tool: 'activity-dates', status: 'planning', courses: [], tasks: [], ...create(input) }; await jobs.plan(job); return job; };
  const kinds = kind => calls.filter(call => call.kind === kind);
  return { jobs, plan, calls, kinds };
}

test('a preview only reads, and repeated courses are planned once', async () => {
  const s = setup(), job = await s.plan({ csv: csv('1\n1\n2'), ...UNIFORM });
  assert.equal(job.status, 'ready');
  assert.deepEqual(job.rows.map(row => row.status), ['valid', 'duplicate', 'valid']);
  assert.equal(job.tasks.length, 6);
  assert.equal(s.kinds('write').length, 0);
  job.status = 'running';
  await s.jobs.execute(job);
  assert.equal(job.status, 'completed');
  assert.equal(s.kinds('write').length, 6);
});

test('the preview counts codes first and then courses, and goes on with the activities after an interruption', async () => {
  const s = setup(), job = { id: 'j', tool: 'activity-dates', status: 'planning', courses: [], tasks: [], ...create({ csv: csv('1\n2'), ...UNIFORM }) }, phases = [];
  await s.jobs.plan(job, async () => { phases.push([job.progress.phase, job.progress.processed, job.progress.total]); }, undefined, async fields => { phases.push([fields.progress.phase, fields.progress.processed, fields.progress.total]); });
  assert.deepEqual([phases[0], phases[1]], [['codes', 0, 2], ['activities', 0, 2]]);
  assert.deepEqual(phases.at(-1), ['activities', 2, 2]);
  job.status = 'planning'; job.tasks = job.tasks.filter(task => task.orgUnitId === '1'); job.courses[1].status = 'pending';
  await s.jobs.plan(job);
  assert.equal(job.status, 'ready');
  assert.equal(job.tasks.length, 6);
});

test('an unknown course, an incomplete list of activities or no activity at all cannot be confirmed', async () => {
  assert.equal((await setup().plan({ csv: csv('1\nNOPE'), ...UNIFORM })).status, 'failed');
  assert.equal((await setup({ complete: false }).plan({ csv: csv('1'), ...UNIFORM })).status, 'failed');
  assert.equal((await setup({ activities: [] }).plan({ csv: csv('1'), ...UNIFORM })).status, 'failed');
});

test('dates in the wrong order, unknown modes and types are refused at the upload', () => {
  assert.throws(() => create({ csv: csv('1'), ...UNIFORM, due: '2026-01-01T08:00' }));
  assert.throws(() => create({ csv: csv('1'), ...UNIFORM, scheduleMode: 'other' }), { code: 'INVALID_SCHEDULING_MODE' });
  assert.throws(() => create({ csv: csv('1'), ...UNIFORM, activityTypes: ['other'] }), { code: 'INVALID_ACTIVITY_TYPES' });
});

test('rules give each activity its own dates; a conflict stops the preview', async () => {
  const rule = (id, pattern, day) => ({ id, label: id, activityTypes: ['quiz', 'assignment'], method: 'contains', pattern, start: `2027-0${day}-01T08:00`, due: `2027-0${day}-02T08:00`, end: `2027-0${day}-03T08:00` });
  const rules = [rule('one', 'quiz one', 1), rule('two', 'assignment one', 2)];
  const s = setup(), job = await s.plan({ csv: csv('1'), timeZone: 'UTC', scheduleMode: 'rules', rules });
  assert.equal(job.status, 'ready', job.message);
  assert.deepEqual(job.tasks.map(task => [task.activity.type, task.dates.start.slice(0, 7)]).sort(), [['assignment', '2027-02'], ['quiz', '2027-01']]);
  assert.equal(job.scheduleCoverage.selected, 3);
  assert.equal(job.scheduleCoverage.unmatched, 1);
  const { csv: report } = buildReport(job);
  assert.match(report, /unmatched activities excluded/);
  const conflict = await setup().plan({ csv: csv('1'), timeZone: 'UTC', scheduleMode: 'rules', rules: [rule('one', 'quiz one', 1), rule('two', 'quiz one', 2)] });
  assert.equal(conflict.status, 'failed');
  assert.equal(conflict.scheduleCoverage.conflicts, 1);
});

test('without the permission for one planned type nothing is written', async () => {
  const s = setup({ writeEnabled: type => type !== 'quiz' }), job = await s.plan({ csv: csv('1'), ...UNIFORM });
  job.status = 'running';
  await s.jobs.execute(job);
  assert.equal(job.status, 'failed');
  assert.equal(s.kinds('write').length, 0);
});

test('after an interruption an activity in flight is only read, and the rest goes on', async () => {
  for (const [answer, expected] of [['unchanged', 'updated'], ['failed', 'uncertain']]) {
    const s = setup({ update: (_request, kind) => (kind === 'read' ? { status: answer } : null) }), job = await s.plan({ csv: csv('1'), ...UNIFORM });
    job.tasks[0].result = { status: 'updated' };
    job.tasks[1].result = { status: 'running', writeAttempted: true };
    job.status = 'running';
    s.jobs.interrupt(job);
    assert.equal(job.status, 'queued');
    await s.jobs.execute(job);
    assert.deepEqual(job.tasks.map(task => task.result.status), ['updated', expected, 'updated']);
    assert.equal(s.kinds('read').length, 1);
    assert.equal(s.kinds('write').length, 1);
  }
});

test('one failed activity does not stop the others; a failing service does', async () => {
  const one = setup({ update: request => (request.activity.type === 'quiz' ? { status: 'failed', writeAttempted: true, error: { category: 'API_FAILURE', httpStatus: 400 } } : null) });
  const job = await one.plan({ csv: csv('1'), ...UNIFORM });
  job.status = 'running';
  await one.jobs.execute(job);
  assert.equal(job.status, 'completedWithErrors');
  assert.equal(one.kinds('write').length, 3);

  const down = setup({ update: () => ({ status: 'failed', writeAttempted: true, error: { category: 'API_FAILURE', httpStatus: 503 } }) });
  const stopped = await down.plan({ csv: csv('1'), ...UNIFORM });
  stopped.status = 'running';
  await down.jobs.execute(stopped);
  assert.equal(down.kinds('write').length, 1);
  assert.deepEqual(stopped.tasks.map(task => task.result.status), ['failed', 'skipped', 'skipped']);
});

test('cancelling lets the current activity finish and leaves the others as they were', async () => {
  let cancelled = false;
  const s = setup({ update: () => { cancelled = true; } }), job = await s.plan({ csv: csv('1'), ...UNIFORM });
  job.status = 'running';
  await s.jobs.execute(job, undefined, undefined, async () => cancelled);
  assert.equal(job.status, 'cancelled');
  assert.equal(s.kinds('write').length, 1);
  assert.deepEqual(job.tasks.map(task => task.result?.status), ['updated', undefined, undefined]);
  assert.match(buildReport(job, { only: 'failed' }).csv, /Not attempted because the job was cancelled/);
});

test('when progress cannot be saved, or the lease is lost, no write is sent', async () => {
  for (const broken of ['save', 'renew']) {
    const s = setup(), job = await s.plan({ csv: csv('1\n2\n3'), ...UNIFORM }), fail = async () => { throw Object.assign(new Error('gone'), { persistenceFailure: true }); };
    job.status = 'running';
    await assert.rejects(s.jobs.execute(job, broken === 'save' ? fail : undefined, broken === 'renew' ? fail : undefined));
    assert.equal(s.kinds('write').length, 0);
  }
});
