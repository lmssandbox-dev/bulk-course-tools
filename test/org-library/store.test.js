'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testDatabase } = require('../helpers/database');
const { createOrgLibraryStore } = require('../../src/org-library/store');

const record = (Identifier, Code, observedAt = 1, lifecycle = 'current') => ({ Identifier, Code, Name: `Course ${Code}`, Type: { Id: 3, Code: 'Course Offering' }, lifecycle, deleted: lifecycle !== 'current', observedAt });

test('org library in PostgreSQL', async t => {
  const database = await testDatabase(t);
  function setup() {
    let time = 1_000_000;
    const store = createOrgLibraryStore({ database, namespace: randomUUID(), now: () => time });
    return {
      store, set time(value) { time = value; }, get time() { return time; },
      async load(records, { fullAt = 100, asOf = fullAt, liveInvalidBefore = asOf, generation = randomUUID() } = {}) {
        const token = await store.claim(true);
        await store.stage(generation, records);
        await store.publish(token, generation, fullAt, asOf, { liveInvalidBefore, syncMode: 'full' });
        await store.finish(token, time + 1000);
        return generation;
      },
    };
  }

  await t.test('finds thousands of codes at once and keeps odd codes as they are', async () => {
    const s = setup(), odd = ['$code', "it's", 'a\\b', '{x,"y"}', 'NULL', ' spaced ', 'ação 名'];
    await s.load([...Array.from({ length: 5000 }, (_, i) => record(String(i + 1), `C${i}`)), ...odd.map((code, i) => record(String(9000 + i), code))]);
    const codes = [...Array.from({ length: 5000 }, (_, i) => `C${i}`), ...odd, 'missing'], found = await s.store.lookup(codes);
    assert.equal(found.size, 5007);
    for (const code of odd) assert.equal(found.get(code)[0].Code, code);
    assert.equal((await s.store.lookupByIds(['17'])).get('17').Code, 'C16');
    assert.equal((await setup().store.lookup(['C1'])).size, 0); // another site sees nothing
  });

  await t.test('a live answer is reused while fresh, and gives way to a newer data set', async () => {
    const s = setup();
    await s.load([record('1', 'A')]);
    await s.store.remember('A', [{ ...record('9', 'A'), lifecycle: 'live-verified' }], s.time);
    let found = await s.store.lookup(['A']);
    assert.ok(found.safeCodes.has('A'));
    assert.deepEqual(found.get('A').map(r => r.Identifier), ['9']);
    s.time += 16 * 60 * 1000;
    found = await s.store.lookup(['A']);
    assert.ok(!found.safeCodes.has('A'));
    assert.deepEqual(found.get('A').map(r => r.Identifier), ['1']);
    await s.store.remember('A', [record('9', 'A')], s.time);
    await s.load([record('2', 'A')], { fullAt: s.time + 1 });
    assert.deepEqual((await s.store.lookup(['A'])).get('A').map(r => r.Identifier), ['2']);
  });

  await t.test('a course created here is found until the data set knows better', async () => {
    const s = setup();
    await s.load([record('1', 'A')]);
    const created = { Identifier: '50', Name: 'New', Code: 'NEW', createdAt: 500 };
    await s.store.registerCreated(created);
    await s.store.registerCreated(created); // a repeated registration changes nothing
    assert.equal((await s.store.lookup(['NEW'])).get('NEW')[0].provenance, 'creation');
    await s.load([record('1', 'A')], { fullAt: 400 }); // older than the creation: kept
    assert.equal((await s.store.lookup(['NEW'])).size, 1);
    await s.load([record('1', 'A')], { fullAt: 600 }); // newer, and the course is gone
    assert.equal((await s.store.lookup(['NEW'])).size, 0);
  });

  await t.test('one synchronization at a time; a lost lease cannot publish', async () => {
    const s = setup(), token = await s.store.claim(true);
    assert.ok(token);
    assert.equal(await s.store.claim(true), null);
    s.time += 121000;
    await assert.rejects(s.store.renew(token), { code: 'ORG_LIBRARY_LEASE_LOST' });
    await assert.rejects(s.store.publish(token, randomUUID(), 1, 1, {}), { code: 'ORG_LIBRARY_PUBLISH_REJECTED' });
    assert.equal((await s.store.status()).generation, null);
  });

  await t.test('a replaced copy stays readable for a day, then it is removed', async () => {
    const s = setup(), count = async g => (await database.query('SELECT count(*)::int AS n FROM org_library_unit WHERE generation = $1', [g])).rows[0].n;
    s.time = Date.now();
    const old = await s.load([record('1', 'A')]), current = await s.load([record('1', 'B')], { fullAt: 200 });
    await s.store.cleanup();
    assert.equal(await count(old), 1);
    s.time += 2 * 86400000;
    await s.store.cleanup();
    assert.equal(await count(old), 0);
    assert.equal(await count(current), 1);
    const next = randomUUID();
    await s.store.clone(current, next);
    assert.equal(await count(next), 1);
    await s.store.discard(next); await s.store.discard(current); // never the published one
    assert.deepEqual([await count(next), await count(current)], [0, 1]);
  });

  await t.test('a manual synchronization is queued once a minute', async () => {
    const s = setup();
    assert.equal(await s.store.requestSync(), 'queued');
    const token = await s.store.claim();
    assert.equal(await s.store.requestSync(), 'running');
    await s.store.finish(token, s.time + 99999, Object.assign(new Error('secret text'), { code: 'BAD_ZIP', status: 500 }));
    assert.equal(await s.store.requestSync(), 'cooldown');
    assert.deepEqual((await s.store.status()).lastError, { name: 'Error', code: 'BAD_ZIP', status: 500 });
    s.time += 61000;
    assert.equal(await s.store.requestSync(), 'queued');
  });
});
