'use strict';

// The largest job each tool accepts, 10,000 rows, from the upload to the saved result and its report.
// In the former app a job of this size could not save its final result: it was one document, and
// MongoDB refuses documents above 16 MB. Here every row and task is a row of its own.
// Takes several minutes, because every write is saved before it is sent. Run: npm run test:large

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testDatabase } = require('../helpers/database');
const { createJobStore } = require('../../src/jobs/store');
const { createJobEngine } = require('../../src/jobs/engine');
const { createCreationJobs, HEADERS } = require('../../src/tools/course-creator/jobs');
const { createCopyJobs, HEADERS: COPY_HEADERS } = require('../../src/tools/course-copy/jobs');
const { createDeploymentJobs, HEADERS: DEPLOY_HEADERS } = require('../../src/tools/course-deployer/jobs');
const { createOfferingJobs, HEADERS: OFFERING_HEADERS } = require('../../src/tools/offering-creator/jobs');
const { createUpdateJobs, HEADERS: UPDATE_HEADERS } = require('../../src/tools/offering-updater/jobs');
const { createReofferJobs, HEADERS: REOFFER_HEADERS } = require('../../src/tools/course-reoffer/jobs');
const { codesFor } = require('../helpers/course-codes');
const { buildReport } = require('../../src/reports');

const ROWS = 10000;
const LONG = 'A long course name, as real ones are, with accents: Introdução à Administração de Empresas ';
const range = make => Array.from({ length: ROWS }, (_, i) => make(i));

test('10,000 rows', async t => {
  const database = await testDatabase(t);

  async function run(st, name, jobs, input) {
    const store = createJobStore({ database, namespace: randomUUID() }), engine = createJobEngine({ store, tools: { [name]: jobs } });
    const started = Date.now(), { id } = await engine.create(name, { owner: 'me', createdBy: { fullName: 'Ada' }, fileName: 'large.csv', input });
    await engine.tick();
    const ready = await store.getStatus(id, 'me');
    assert.equal(ready.status, 'ready', ready.message);
    assert.ok(await engine.confirm(id, 'me'));
    await engine.tick();
    const job = await store.get(id, 'me'), { csv } = buildReport(job);
    const { rows: [{ bytes }] } = await database.query('SELECT sum(length(data::text))::bigint AS bytes FROM jobs_item WHERE job_id = $1', [id]);
    st.diagnostic(`${name}: ${((Date.now() - started) / 1000).toFixed(1)} s, ${(bytes / 1024 / 1024).toFixed(1)} MB saved`);
    return { job, bytes, lines: csv.split('\r\n').length };
  }

  await t.test('Course Creator, with 10,000 different templates', async st => {
    const created = new Set(), { courseCodes } = codesFor(Object.fromEntries(range(i => [`T${i}`, { id: 100000 + i, type: 'Course Template', name: LONG.repeat(3) }])));
    const jobs = createCreationJobs({ courseCodes, client: { async create(task) { assert.ok(!created.has(task.Code)); created.add(task.Code); return { status: 'created', orgUnitId: String(500000 + created.size), submissionAttempted: true }; } } });
    const { job, lines } = await run(st, 'course-creator', jobs, { csv: [HEADERS.join(','), ...range(i => `"${LONG}${i}",CODE-${i},T${i}`)].join('\n') });
    assert.equal(job.status, 'completed');
    assert.equal(created.size, ROWS);
    assert.equal(job.creationSummary.created, ROWS);
    assert.equal(lines, ROWS + 1);
  });

  await t.test('Offering Creator, with 5,000 new templates', async st => {
    const { courseCodes } = codesFor({ SCI: { id: 1, type: 'Department' }, TPL: { id: 2, type: 'Course Template', name: 'Template' } }), codes = new Set();
    const create = async task => { assert.ok(!codes.has(task.Code)); codes.add(task.Code); return { status: 'created', orgUnitId: String(500000 + codes.size), submissionAttempted: true }; };
    const jobs = createOfferingJobs({ courseCodes, client: { createTemplate: create, createOffering: (task, templateId) => { assert.ok(templateId); return create(task); } } });
    const { job, lines } = await run(st, 'offering-creator', jobs, { csv: [OFFERING_HEADERS.join(','), ...range(i => `"${LONG}${i}",CODE-${i},${i % 2 ? `NEW-${i}` : 'TPL'},Template,SCI,,2027-02-01-08-00,2027-06-30-23-59,`)].join('\n') });
    assert.equal(job.status, 'completed');
    assert.deepEqual([job.offeringSummary.created, job.templateSummary.created, lines], [ROWS, ROWS / 2, ROWS * 1.5 + 1]);
  });

  await t.test('Offering Updater, with a copy in every tenth row', async st => {
    const units = Object.fromEntries(['S1', 'S2', 'S3'].map((code, i) => [code, { id: 900001 + i, type: 'Semester' }])), parent = (Identifier, Code) => ({ Identifier, Code, Name: Code, Type: { Code: 'Semester' } });
    const jobs = createUpdateJobs({ courseCodes: codesFor(units).courseCodes, can: { semesters: () => true, copies: () => true }, delay: async () => {},
      copyClient: { copy: async (_o, d) => ({ status: 'PENDING', jobToken: `token-${d}` }), check: async () => 'COMPLETE' },
      client: {
        readCourse: async id => ({ Identifier: id, Name: `${LONG}${id}`, IsActive: true, StartDate: null, EndDate: '2027-01-01T00:00:00.000Z', Semester: { Identifier: '900001' } }), readParents: async () => [parent('900001', 'S1')],
        updateCourse: async (_id, _changes, before) => { await before(); return { status: 'updated' }; }, changeSemesters: async (_id, _change, before) => { await before(); return { status: 'updated' }; },
      } });
    const { job, lines } = await run(st, 'offering-updater', jobs, { csv: [UPDATE_HEADERS.join(','), ...range(i => `${i + 2},"${LONG}new ${i}",No,2026-02-01-08-00,2027-06-30-23-59,S2|S3,${i % 10 ? '' : 1},`)].join('\n') });
    assert.equal(job.status, 'completed');
    assert.deepEqual([job.updateSummary.updated, job.updateSummary.copies.done, lines], [ROWS, ROWS / 10, ROWS * 5 + ROWS / 10 + 1]);
  });

  await t.test('Course Re-offer, of 200 source courses', async st => {
    const { courseCodes } = codesFor(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`S${i}`, { id: 1000 + i, type: 'Source Course' }]))), codes = new Set();
    let time = Date.now();
    const jobs = createReofferJobs({ courseCodes, now: () => time, delay: ms => { time += ms; return new Promise(setImmediate); }, client: {
      readTemplate: async () => ({ id: '2', code: 'T', name: 'Template' }), findCopy: async () => '5', readCopy: async () => 'COMPLETE',
      reoffer: async task => { assert.ok(!codes.has(task.Code)); codes.add(task.Code); return { status: 'created', orgUnitId: String(500000 + codes.size), submissionAttempted: true }; },
    } });
    const { job, lines } = await run(st, 'course-reoffer', jobs, { csv: [REOFFER_HEADERS.join(','), ...range(i => `S${i % 200},"${LONG}${i}",CODE-${i},,,,`)].join('\n') });
    assert.equal(job.status, 'completed');
    assert.deepEqual([job.reofferSummary.ready, lines], [ROWS, ROWS + 1]);
  });

  await t.test('Course Copy', async st => {
    const jobs = createCopyJobs({ courseCodes: codesFor().courseCodes, client: { copy: async (_o, d) => ({ status: 'PENDING', jobToken: `token-${d}` }) } });
    const { job, lines } = await run(st, 'course-copy', jobs, { copyMode: 'all', csv: [COPY_HEADERS.join(','), ...range(i => `1,${i + 2}`)].join('\n') });
    assert.equal(job.status, 'copiesInProcess');
    assert.equal(job.copySummary.submitted, ROWS);
    assert.equal(lines, ROWS + 1);
  });

  await t.test('Course Deployer', async st => {
    const active = new Map();
    const jobs = createDeploymentJobs({ courseCodes: codesFor().courseCodes, enabled: () => true, client: {
      async setActive(id, value, before) { await before(); active.set(id, value); return { status: 'updated', verifiedActive: value }; },
      async deploy(_source, targets, before) { await before(); assert.ok(targets.every(id => active.get(id) === false)); return { status: 'submitted', deploymentId: '1', targets: targets.map(orgUnitId => ({ orgUnitId, status: 'submitted' })) }; },
    } });
    const { job, lines } = await run(st, 'course-deployer', jobs, { csv: [DEPLOY_HEADERS.join(','), ...range(i => `${i % 200 + 1},${i + 1000}`)].join('\n') });
    assert.equal(job.status, 'activated');
    assert.equal(job.deploymentSummary.submitted, ROWS);
    assert.ok([...active.values()].every(Boolean));
    assert.equal(lines, ROWS + 1);
  });
});
