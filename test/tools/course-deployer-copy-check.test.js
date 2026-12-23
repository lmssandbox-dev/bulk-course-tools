'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testDatabase } = require('../helpers/database');
const { createJobStore } = require('../../src/jobs/store');
const { createCopyCheckStore } = require('../../src/tools/course-deployer/copy-check-store');
const { createCopyMonitor } = require('../../src/tools/course-deployer/monitor');

const COPIED = 'Todos os dados copiados com êxito do orgUnitId: 9532 para o orgUnitId: ';

test('copy check of accepted deployments', async t => {
  const database = await testDatabase(t);

  // One accepted deployment of source 9532 to `replicas`, in a namespace of its own.
  async function setup(answer, { replicas = ['8062'], version = '1.99', submittedAt = 1000, state = () => ({ Status: 'COMPLETE' }) } = {}) {
    const namespace = randomUUID(), jobs = createJobStore({ database, namespace }), store = createCopyCheckStore({ database, namespace });
    const insert = (at, targets = replicas) => {
      const job = {
        id: randomUUID(), owner: 'me', tool: 'course-deployer', status: 'activated', createdAt: Date.now(), updatedAt: Date.now(), rows: [], courses: [], templates: [],
        tasks: [{ sourceId: '9532', submittedAt: at, targets: targets.map(orgUnitId => ({ orgUnitId })), result: { status: 'submitted' } }],
      };
      return jobs.insert(job).then(() => job);
    };
    const job = await insert(submittedAt), asked = [], states = [];
    const monitor = createCopyMonitor({
      store, loadJob: jobs.get, leRoot: `https://tenant.example/d2l/api/le/${version}`,
      api: { async read(url) { const [, replica, copy] = /\/import\/(\d+)\/copy\/(\d+)$/.exec(new URL(url).pathname) ?? []; if (copy) { states.push([replica, copy]); return state(replica, copy); } const query = new URL(url).searchParams; asked.push(query); return answer(query.get('destinationOrgUnitId'), query); } },
    });
    const check = async () => { const requested = await store.request(await store.attach(await jobs.get(job.id, 'me'))); while (await monitor.tick()); return requested; };
    const results = async () => (await store.attach({ id: job.id })).copyMonitor;
    return { job, jobs, store, monitor, asked, states, insert, check, results };
  }
  const logs = (...messages) => ({ Objects: messages.map(Message => ({ CopyCourseJobId: 88, Message })), Next: null });

  await t.test('the status of the copy decides, whatever the language of its log', async () => {
    for (const [answer, Status, expected] of [
      [logs('Toda la información se copió correctamente de la orgUnitId: 9532 a la orgUnitId: 8062'), 'COMPLETE', 'Copied successfully'],
      [logs('すべて'), 'COMPLETE', 'Copied successfully'],
      [logs(`${COPIED}8062`), 'COMPLETE_WITH_ERRORS', 'COMPLETE_WITH_ERRORS'],
      [logs('Copy Org Unit Job Created and Queued'), 'PENDING', 'PENDING'],
      [logs('Beginning copy now.'), 'PROCESSING', 'PROCESSING'],
      [logs('a'), 'FAILED', 'FAILED'],
      [logs('a'), 'CANCELLED', 'CANCELLED'],
      [logs('a'), 'SOMETHING_NEW', 'Monitoring unavailable'],
    ]) {
      const s = await setup(() => answer, { state: () => ({ Status }) });
      assert.equal(await s.check(), true);
      assert.equal((await s.results())['8062'].status, expected);
      assert.deepEqual(s.states, [['8062', '88']]);
    }
  });

  await t.test('without exactly one copy there is no status to ask for', async () => {
    for (const [answer, expected] of [
      [logs(), 'Awaiting copy logs'],
      [{ ...logs(`${COPIED}8062`), Next: '/d2l/api/le/1.99/ccb/logs?bookmark=again' }, 'Unable to match copy logs'], // never ends
      [{ Objects: [{ CopyCourseJobId: 1, Message: 'a' }, { CopyCourseJobId: 2, Message: 'a' }] }, 'Unable to match copy logs'],
      [{ unexpected: true }, 'Monitoring unavailable'],
    ]) {
      const s = await setup(() => answer);
      await s.check();
      assert.equal((await s.results())['8062'].status, expected);
      assert.deepEqual(s.states, []);
    }
  });

  await t.test('a copy whose status is refused or not found is not called waiting', async () => {
    for (const status of [403, 404]) {
      const s = await setup(() => logs('a'), { state: () => { throw { status }; } });
      await s.check();
      assert.equal((await s.results())['8062'].status, 'Monitoring unavailable');
    }
  });

  await t.test('a long log is read to the end', async () => {
    const s = await setup((_id, query) => (query.get('bookmark') === '2' ? logs(`${COPIED}8062`) : { ...logs('Rubrics Successfully Copied'), Next: 'https://tenant.example/d2l/api/le/1.99/ccb/logs?bookmark=2&destinationOrgUnitId=8062' }));
    await s.check();
    assert.equal(s.asked.length, 2);
    assert.equal((await s.results())['8062'].status, 'Copied successfully');
  });

  await t.test('no access, no logs and an old API version stay unconfirmed; messages are sanitized', async () => {
    for (const [status, expected] of [[404, 'Awaiting copy logs'], [403, 'Monitoring unavailable']]) {
      const s = await setup(() => { throw { status }; });
      await s.check();
      assert.equal((await s.results())['8062'].status, expected);
    }
    const old = await setup(() => assert.fail('must not ask'), { version: '1.96' });
    await old.check();
    assert.equal((await old.results())['8062'].status, 'Monitoring unavailable');
    const secret = await setup(() => logs('Bearer private-token user@example.com'));
    await secret.check();
    assert.doesNotMatch(JSON.stringify(await secret.results()), /private-token|user@example.com/);
  });

  await t.test('checks every replica, and a second check only the unconfirmed ones', async () => {
    const replicas = Array.from({ length: 230 }, (_, i) => String(i + 1));
    let active = 0, peak = 0;
    const s = await setup(async id => {
      peak = Math.max(peak, ++active); await new Promise(resolve => setImmediate(resolve)); active--;
      return Number(id) <= 200 ? logs(COPIED + id) : logs();
    }, { replicas });
    await s.check();
    assert.equal(s.asked.length, 230);
    assert.ok(peak > 1 && peak <= 8, `${peak} at once`);
    assert.deepEqual(await s.store.summary(s.job.id).then(({ status, processed, total, copied }) => ({ status, processed, total, copied })), { status: 'completed', processed: 230, total: 230, copied: 200 });
    await s.check();
    assert.equal(s.asked.length, 260);
    assert.equal((await s.store.summary(s.job.id)).copied, 200);
  });

  await t.test('logs of a later deployment to the same replica are left out', async () => {
    const s = await setup(() => logs());
    await s.insert(4000);
    await s.check();
    assert.equal(s.asked[0].get('startDate'), new Date(1000).toISOString());
    assert.equal(s.asked[0].get('endDate'), new Date(4000).toISOString());
    assert.equal((await s.results())['8062'].status, 'Unable to confirm');
  });

  await t.test('a check pauses while its job is working again, and goes on afterwards', async () => {
    const replicas = Array.from({ length: 30 }, (_, i) => String(i + 1));
    const s = await setup(async id => { if (id === '12') await database.query(`UPDATE jobs_job SET status = 'running', confirmed_at = now() WHERE id = $1`, [s.job.id]); return logs(COPIED + id); }, { replicas });
    await s.check();
    assert.equal((await s.store.summary(s.job.id)).processed, 10);
    assert.equal(await s.monitor.tick(), false);
    await database.query(`UPDATE jobs_job SET status = 'activated' WHERE id = $1`, [s.job.id]);
    s.asked.length = 0;
    const again = createCopyMonitor({ store: s.store, loadJob: s.jobs.get, leRoot: 'https://tenant.example/d2l/api/le/1.99', api: { read: async url => (/\/copy\/88$/.test(url) ? { Status: 'COMPLETE' } : logs('a')) } });
    await again.tick();
    assert.equal((await s.store.summary(s.job.id)).copied, 30);
  });
});
