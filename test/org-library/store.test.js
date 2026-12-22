'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testDatabase } = require('../helpers/database');
const { createOrgLibraryStore } = require('../../src/org-library/store');
const { createBrightspaceClient } = require('../../src/api/client');
const { createOrgResolver } = require('../../src/org-library/resolver');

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
    await s.store.remember('GONE', [], s.time);
    assert.ok((await s.store.lookup(['GONE'])).safeCodes.has('GONE'));
    s.time += 16 * 60 * 1000;
    found = await s.store.lookup(['A', 'GONE']);
    assert.ok(!found.safeCodes.has('GONE'));
    assert.deepEqual(found.get('A').map(r => r.Identifier), ['1']); // back to the library
    await s.store.remember('A', [record('9', 'A')], s.time);
    await s.load([record('2', 'A')], { fullAt: s.time + 1 });
    assert.deepEqual((await s.store.lookup(['A'])).get('A').map(r => r.Identifier), ['2']);
  });

  await t.test('codes are checked with few requests, and a new course with the same code is noticed', async st => {
    const DAY = 86400000, codes = Array.from({ length: 5000 }, (_, i) => `C${i}`), type = { Id: 3, Code: 'Course Offering' };
    // A Brightspace that lists org units by id, 100 per page, after the bookmark.
    async function site({ list } = {}) {
      const s = setup(), units = new Map(codes.map((code, i) => [i + 1, code])), asked = [], pages = [];
      s.time = 100 * DAY;
      const at = s.time - DAY;
      await s.load([
        ...codes.map((code, i) => record(String(i + 1), code, at)),
        record('5001', 'TWICE', at), record('5002', 'TWICE', at), record('5003', 'REUSED', at), record('5004', 'REUSED', at, 'deleted'),
        record('5005', 'DELETED', at, 'deleted'), record('5006', 'UNKNOWN', at, 'unknown'),
      ], { fullAt: at });
      for (const [key, code] of [[5001, 'TWICE'], [5002, 'TWICE'], [5003, 'REUSED'], [5006, 'UNKNOWN']]) units.set(key, code);
      const row = ([key, code]) => ({ Identifier: String(key), Code: code, Name: code, Type: type });
      const client = createBrightspaceClient({ leRoot: 'https://tenant.example/d2l/api/le/1.97', get: async href => {
        const url = new URL(href), code = url.searchParams.get('exactOrgUnitCode'), all = [...units].sort((a, b) => a[0] - b[0]);
        if (code !== null) { asked.push(code); return { Items: all.filter(unit => unit[1] === code).map(row), PagingInfo: { HasMoreItems: false } }; }
        pages.push(url.searchParams.get('bookmark'));
        if (list) return list(all.map(row));
        const rest = all.filter(unit => unit[0] > Number(url.searchParams.get('bookmark'))), page = rest.slice(0, 100);
        return { Items: page.map(row), PagingInfo: { HasMoreItems: rest.length > 100, Bookmark: String(page.at(-1)?.[0] ?? '') } };
      } });
      const resolver = createOrgResolver({ store: s.store, api: client, root: 'https://tenant.example/d2l/api/lp/1.60', now: () => s.time });
      const resolveAll = async list => { const session = await resolver.prepare(list); return Promise.all(list.map(code => session.resolve(code).then(r => r.Identifier, e => e.code))); };
      return { s, units, asked, pages, resolver, resolveAll };
    }
    const ids = codes.map((_, i) => String(i + 1));

    await st.test('5,000 known codes: one request', async () => {
      const { resolveAll, asked, pages } = await site();
      assert.deepEqual(await resolveAll(codes), ids);
      assert.deepEqual([asked.length, pages.length], [0, 1]);
    });
    await st.test('a course made today with a known code is refused; the others are not asked', async () => {
      const { resolveAll, units, asked, pages } = await site();
      for (let i = 0; i < 250; i++) units.set(6000 + i, `NEW${i}`);
      units.set(6300, 'C7');
      const result = await resolveAll(codes);
      assert.equal(result[7], 'CODE_NOT_UNIQUE');
      assert.deepEqual(result.toSpliced(7, 1), ids.toSpliced(7, 1));
      assert.deepEqual(asked, ['C7']);
      assert.equal(pages.length, 3);
    });
    await st.test('a small file checks each code, so a changed code is noticed too', async () => {
      const { resolveAll, units, asked, pages } = await site();
      units.set(1, 'RENAMED'); units.set(2, 'C0');
      assert.deepEqual(await resolveAll(['C0', 'C5']), ['2', '6']);
      assert.deepEqual([asked, pages], [['C0', 'C5'], []]);
    });
    await st.test('missing, repeated, deleted and unclear codes are always asked', async () => {
      const { resolver, asked } = await site(), unclear = ['TWICE', 'REUSED', 'DELETED', 'UNKNOWN', 'MISSING'];
      await resolver.lookupMatches([...unclear, ...codes]);
      assert.deepEqual(asked.sort(), [...unclear].sort());
    });
    for (const [name, list] of Object.entries({
      'ignores the bookmark': rows => ({ Items: rows, PagingInfo: { HasMoreItems: false } }),
      'uses another order': rows => ({ Items: rows.slice(-4).reverse(), PagingInfo: { HasMoreItems: false } }),
      'leaves out known units': () => ({ Items: [], PagingInfo: { HasMoreItems: false } }),
      'refuses the request': () => { throw Object.assign(new Error('no'), { response: { status: 400 } }); },
    })) await st.test(`every code is checked when the list ${name}`, async () => {
      const { resolveAll, units, asked } = await site({ list }), some = codes.slice(0, 40);
      units.set(6300, 'C7');
      assert.equal((await resolveAll(some))[7], 'CODE_NOT_UNIQUE');
      assert.equal(asked.length, 40);
    });
    await st.test('not found, then created by hand: the next upload finds it', async () => {
      const { resolveAll, units, asked } = await site();
      assert.deepEqual(await resolveAll(['LATER']), ['CODE_NOT_FOUND']);
      units.set(6000, 'LATER');
      for (let i = 0; i < 2; i++) assert.deepEqual(await resolveAll(['LATER']), ['6000']);
      assert.deepEqual(asked, ['LATER', 'LATER']); // a found course is remembered for 15 minutes
    });
    await st.test('a course made by the Creator counts before the search lists it, and beside a duplicate', async () => {
      const { s, resolveAll, units } = await site();
      await s.store.registerCreated({ Identifier: '7000', Name: 'Mine', Code: 'MINE', createdAt: s.time });
      assert.deepEqual(await resolveAll(['MINE']), ['7000']);
      units.set(7000, 'MINE'); units.set(7001, 'MINE');
      assert.deepEqual(await resolveAll(['MINE']), ['CODE_NOT_UNIQUE']);
    });
    await st.test('a library that stopped refreshing is not trusted', async () => {
      const { s, resolveAll, asked } = await site();
      s.time += 3 * DAY;
      await resolveAll(codes.slice(0, 40));
      assert.equal(asked.length, 40);
    });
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
