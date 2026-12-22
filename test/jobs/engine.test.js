'use strict';

// The job engine and its tables with a real PostgreSQL, and a simple tool in place of the real ones.

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testDatabase } = require('../helpers/database');
const { createJobStore } = require('../../src/jobs/store');
const { createJobEngine } = require('../../src/jobs/engine');

const NAME = 'course-copy';

test('job engine', async t => {
  const database = await testDatabase(t);

  function setup({ namespace = randomUUID(), now, leaseMs, ...overrides } = {}) {
    const writes = [];
    const tool = {
      timers: ['step2', 'step3'],
      create: ({ rows }) => ({ rows: Array.from({ length: rows }, (_, i) => ({ row: i + 2, status: 'pending' })) }),
      async plan(job, { save, check }) {
        await check();
        job.tasks = job.rows.map(row => { row.status = 'valid'; return { row: row.row }; });
        job.status = 'ready'; job.expiresAt = (now?.() ?? Date.now()) + 60000;
        await save(job);
      },
      async execute(job, { save, renew, isCancelled }) {
        for (const [index, task] of job.tasks.entries()) {
          if (task.result) continue;
          if (await isCancelled(true)) { task.result = { status: 'notAttempted' }; continue; }
          await renew();
          task.result = { status: 'uncertain' };
          await save(job, { tasks: [index] });
          writes.push(task.row);
          await overrides.write?.(task, job);
          task.result = { status: 'done' };
          await save(job, { tasks: [index] });
        }
        job.status = await isCancelled(true) ? 'cancelled' : 'completed';
      },
      interrupt(job) { job.status = job.status === 'planning' ? 'validating' : 'queued'; },
      ...overrides.tool,
    };
    const store = createJobStore({ database, namespace, retryDelayMs: 1, ...(now ? { now } : {}), ...(leaseMs ? { leaseMs } : {}) });
    const engine = createJobEngine({ store, tools: { [NAME]: tool }, ...(now ? { now } : {}) });
    const create = (rows = 3, fileName = 'my courses.csv') => engine.create(NAME, { owner: 'me', createdBy: { fullName: 'Ada' }, fileName, input: { rows } });
    return { namespace, store, engine, tool, writes, create };
  }

  await t.test('upload, preview, confirmation, work; nothing is written before the confirmation', async () => {
    const s = setup(), { id } = await s.create();
    assert.equal(await s.engine.tick(), true);
    assert.equal((await s.store.getStatus(id, 'me')).status, 'ready');
    await s.engine.tick();
    assert.deepEqual(s.writes, []);
    assert.equal(await s.engine.confirm(id, 'someone else'), false);
    assert.equal(await s.engine.confirm(id, 'me'), true);
    assert.equal(await s.engine.confirm(id, 'me'), false); // once
    await s.engine.tick();
    const job = await s.store.get(id, 'me');
    assert.equal(job.status, 'completed');
    assert.deepEqual(job.totals, { total: 3, done: 3 });
    assert.deepEqual(s.writes, [2, 3, 4]);
    assert.equal(job.createdBy.fullName, 'Ada');
    assert.equal(await s.store.get(id, 'someone else'), null);
    assert.equal(await setup().store.get(id, 'me'), null); // another site
    assert.equal(await s.engine.tick(), false);
  });

  await t.test('the database refuses work on a job that was not confirmed', async () => {
    const s = setup(), { id } = await s.create();
    await assert.rejects(database.query(`UPDATE jobs_job SET status = 'queued' WHERE id = $1`, [id]), /jobs_job_confirmed/);
    s.tool.interrupt = job => { job.status = 'queued'; }; // the mistake the constraint guards against
    await database.query(`UPDATE jobs_job SET status = 'planning', worker = $2 WHERE id = $1`, [id, randomUUID()]);
    await assert.rejects(s.engine.tick(), /jobs_job_confirmed/);
    assert.deepEqual(s.writes, []);
  });

  await t.test('an expired preview cannot be confirmed', async () => {
    let time = Date.now();
    const s = setup({ now: () => time }), { id } = await s.create();
    await s.engine.tick();
    time += 60001;
    assert.equal(await s.engine.confirm(id, 'me'), false);
  });

  await t.test('cancelling before, during and after the work', async () => {
    const before = setup(), first = await before.create();
    assert.equal(await before.engine.cancel(first.id, 'me'), true);
    await before.engine.tick();
    assert.equal((await before.store.getStatus(first.id, 'me')).status, 'cancelled');

    const during = setup({ write: async (task, job) => { if (task.row === 3) assert.equal(await during.engine.cancel(job.id, 'me'), true); } });
    const { id } = await during.create(5);
    await during.engine.tick();
    await during.engine.confirm(id, 'me');
    await during.engine.tick();
    const job = await during.store.get(id, 'me');
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(during.writes, [2, 3]);
    assert.deepEqual(job.totals, { total: 5, done: 2, notAttempted: 3 });
    assert.equal(await during.engine.cancel(id, 'me'), false);
  });

  await t.test('cancelling while the preview is prepared', async () => {
    const s = setup({ tool: { async plan(job, { check, save }) { await s.engine.cancel(job.id, 'me'); await check(); job.status = 'ready'; await save(job); } } });
    const { id } = await s.create();
    await s.engine.tick();
    assert.equal((await s.store.getStatus(id, 'me')).status, 'cancelled');
    assert.equal(await s.engine.confirm(id, 'me'), false);
  });

  await t.test('after a restart the work goes on from what was saved, without repeating a write', async () => {
    let time = Date.now();
    const now = () => time;
    const s = setup({ now, write: task => { if (task.row === 4) throw Object.assign(new Error('gone'), { persistenceFailure: true }); } });
    const { id } = await s.create(4);
    await s.engine.tick();
    await s.engine.confirm(id, 'me');
    await assert.rejects(s.engine.tick(), /gone/); // stops in the middle of row 4
    assert.equal((await s.store.getStatus(id, 'me')).status, 'running');
    const next = setup({ namespace: s.namespace, now });
    await next.engine.tick();
    const job = await next.store.get(id, 'me');
    assert.equal(job.status, 'completed');
    assert.deepEqual(next.writes, [5]);
    assert.equal(job.tasks[2].result.status, 'uncertain'); // its outcome is unknown, so it is not sent again
  });

  await t.test('two instances never work at the same time, and a stopped one is replaced', async () => {
    let time = Date.now();
    const now = () => time;
    const a = setup({ now }), b = setup({ now, namespace: a.namespace }), worker = randomUUID(), other = randomUUID();
    await a.create();
    assert.equal(await a.store.acquire(worker), true);
    assert.equal(await b.store.acquire(other), false);
    assert.equal(await b.engine.tick(), true); // work waits, so look again soon
    const job = await a.store.claim(worker);
    time += 121000;
    assert.equal(await b.store.acquire(other), true);
    job.status = 'ready'; job.updatedAt = time;
    await assert.rejects(a.store.save(job, worker), { code: 'WORKER_LEASE_LOST' });
    await assert.rejects(a.store.renew(worker), { code: 'WORKER_LEASE_LOST' });
  });

  await t.test('one list of jobs, filtered by tool, status and file name', async () => {
    const s = setup();
    const ids = [(await s.create(1, 'Spring 100%.csv')).id, (await s.create(1, 'autumn.csv')).id, (await s.create(1, 'spring_2.csv')).id];
    await s.engine.cancel(ids[1], 'me');
    const names = async filter => (await s.store.list('me', filter)).jobs.map(job => job.fileName).sort();
    assert.equal((await s.store.list('me', { limit: 2 })).total, 3);
    assert.deepEqual(await names({ fileName: 'SPRING' }), ['Spring 100%.csv', 'spring_2.csv']);
    assert.deepEqual(await names({ fileName: '%' }), ['Spring 100%.csv']); // not a wildcard
    assert.deepEqual(await names({ status: ['cancelled'] }), ['autumn.csv']);
    assert.deepEqual(await names({ tool: 'activity-dates' }), []);
    assert.equal((await s.store.list('someone else')).total, 0);
  });

  await t.test('items in pages, by state', async () => {
    const s = setup(), { id } = await s.create(25);
    await s.engine.tick();
    const page = await s.store.items(id, 'me', 'rows', { offset: 20, limit: 10 });
    assert.equal(page.total, 25);
    assert.deepEqual(page.items.map(item => item.row), [22, 23, 24, 25, 26]);
    assert.equal((await s.store.items(id, 'me', 'rows', { status: 'invalid' })).total, 0);
    assert.equal((await s.store.items(id, 'someone else', 'rows')).total, 0);
  });

  // The former app kept a job in one MongoDB document, which cannot be larger than 16 MB.
  await t.test('the final result of a very large job is saved completely', async () => {
    const details = 'x'.repeat(2500);
    const s = setup({ tool: { async execute(job) { for (const task of job.tasks) task.result = { status: 'done', details }; job.status = 'completed'; } } });
    const { id } = await s.create(10000);
    await s.engine.tick();
    await s.engine.confirm(id, 'me');
    await s.engine.tick();
    const { rows: [{ bytes }] } = await database.query('SELECT sum(length(data::text))::bigint AS bytes FROM jobs_item WHERE job_id = $1', [id]);
    assert.ok(bytes > 25e6, `${bytes} bytes`);
    const job = await s.store.get(id, 'me');
    assert.equal(job.status, 'completed');
    assert.deepEqual(job.totals, { total: 10000, done: 10000 });
    assert.ok(job.tasks.every(task => task.result.details === details));
  });

  await t.test('a preview is not "ready" for its owner before all of it is saved', async () => {
    const seen = [];
    const s = setup({ tool: { async plan(job, { save }) { job.tasks = [{ row: 2 }]; job.status = 'ready'; job.expiresAt = Date.now() + 60000; await save(job); seen.push((await s.store.getStatus(job.id, 'me')).status, await s.engine.confirm(job.id, 'me')); } } });
    const { id } = await s.create();
    await s.engine.tick();
    assert.deepEqual(seen, ['planning', false]);
    assert.equal((await s.store.getStatus(id, 'me')).status, 'ready');
  });

  await t.test('a tool that keeps failing stops, and the next job still runs', async () => {
    let attempts = 0;
    const s = setup({ write: (_task, job) => { if (job.fileName === 'bad.csv') { attempts++; throw new Error('unexpected'); } }, tool: { interrupt(job) { job.status = 'queued'; for (const task of job.tasks) delete task.result; } } });
    const bad = await s.create(1, 'bad.csv'), good = await s.create(1, 'good.csv');
    await s.engine.tick();
    await s.engine.confirm(bad.id, 'me');
    await s.engine.confirm(good.id, 'me');
    await s.engine.tick();
    assert.equal(attempts, 3);
    assert.equal((await s.store.getStatus(bad.id, 'me')).status, 'interrupted');
    assert.equal((await s.store.getStatus(good.id, 'me')).status, 'completed');
  });
});
