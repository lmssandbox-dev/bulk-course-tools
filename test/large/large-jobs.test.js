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
const { createDeploymentJobs } = require('../../src/tools/course-deployer/jobs');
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
    const type = Code => ({ Type: { Code }, lifecycle: 'current' });
    const lookup = async ids => new Map(ids.map(id => [id, id === '50' ? { Identifier: '50', Code: 'D1', Name: LONG, Type: { Id: 7 }, lifecycle: 'current' } : { Identifier: id, Code: `T${id}`, Name: LONG.repeat(3), ...type('CourseTemplate') }]));
    const created = new Set();
    const jobs = createCreationJobs({
      store: { registerCreated: async () => {} },
      orgResolver: { isStandardDepartment: r => r?.Type?.Id === 7, lookupByIds: lookup, prepare: async () => ({ resolve: assert.fail }), lookupMatches: async codes => new Map(codes.map(code => [code, []])) },
      client: {
        async create(task) { assert.ok(!created.has(task.Code)); created.add(task.Code); return { status: 'created', orgUnitId: String(500000 + created.size) }; },
        rootOrgUnitId: async () => 1, parents: assert.fail,
        addParent: async () => ({ status: 'succeeded', diagnostics: { httpStatus: 200, apiMessage: LONG } }), removeParent: async () => ({ status: 'succeeded', diagnostics: { httpStatus: 200, apiMessage: LONG } }),
      },
    });
    const { job, bytes, lines } = await run(st, 'course-creator', jobs, { csv: [HEADERS.join(','), ...range(i => `"${LONG}${i}",CODE-${i},${100000 + i},,50,`)].join('\n') });
    assert.equal(job.status, 'completed');
    assert.equal(created.size, ROWS);
    assert.equal(job.creationSummary.created, ROWS);
    assert.ok(job.templates.every(entry => entry.status === 'Updated'));
    assert.equal(lines, ROWS + 1);
    assert.ok(bytes > 16 * 1024 * 1024, 'large enough to have failed before');
  });

  await t.test('Course Copy', async st => {
    const jobs = createCopyJobs({ client: { resolveCode: assert.fail, origin: async id => ({ orgUnitId: id }), destination: async id => ({ orgUnitId: id }), copy: async (_o, d) => ({ status: 'PENDING', jobToken: `token-${d}` }) } });
    const { job, lines } = await run(st, 'course-copy', jobs, { copyMode: 'all', csv: [COPY_HEADERS.join(','), ...range(i => `1,,${i + 2},`)].join('\n') });
    assert.equal(job.status, 'copiesInProcess');
    assert.equal(job.copySummary.submitted, ROWS);
    assert.equal(lines, ROWS + 1);
  });

  await t.test('Course Deployer', async st => {
    const active = new Map();
    const jobs = createDeploymentJobs({ enabled: () => true, client: {
      async setActive(id, value, before) { await before(); active.set(id, value); return { status: 'updated', verifiedActive: value }; },
      async deploy(_source, targets, before) { await before(); assert.ok(targets.every(id => active.get(id) === false)); return { status: 'submitted', deploymentId: '1', targets: targets.map(orgUnitId => ({ orgUnitId, status: 'submitted' })) }; },
    } });
    const { job, lines } = await run(st, 'course-deployer', jobs, { csv: ['SourceOrgUnitId,SourceOrgUnitCode,ReplicaOrgUnitId,ReplicaOrgUnitCode', ...range(i => `${i % 200 + 1},,${i + 1000},`)].join('\n') });
    assert.equal(job.status, 'activated');
    assert.equal(job.deploymentSummary.submitted, ROWS);
    assert.ok([...active.values()].every(Boolean));
    assert.equal(lines, ROWS + 1);
  });
});
