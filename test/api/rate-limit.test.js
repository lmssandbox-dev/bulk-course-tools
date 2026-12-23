'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { testDatabase } = require('../helpers/database');
const { createGate, LIMIT, ELEVATED_LIMIT } = require('../../src/api/rate-limit/gate');
const { createRateLimitedHttp, isElevated, routeOf } = require('../../src/api/rate-limit/http');

const API = 'https://tenant.example';

test('request budget shared through PostgreSQL', async t => {
  const database = await testDatabase(t);
  function setup() {
    const key = randomUUID(), state = { time: 1_000_000 }, now = () => state.time;
    const gate = () => createGate({ database, key, now });
    const row = async () => (await database.query('SELECT * FROM api_rate_limit WHERE key = $1', [key])).rows[0];
    // Reserves n permits one after the other, giving the pacing the time it asks for.
    const take = async (g, n, options) => { const permits = []; for (let i = 0; i < n; i++) { state.time += 250; permits.push(await g.reserve('GET /a', options)); } return permits; };
    return { state, gate, row, take, key };
  }

  await t.test('several instances share eight requests, four of them ordinary', async () => {
    const s = setup(), a = s.gate(), b = s.gate();
    const ordinary = [...await s.take(a, 3), ...await s.take(b, 3)];
    assert.equal(ordinary.filter(p => p.token).length, LIMIT);
    const elevated = [...await s.take(a, 3, { elevated: true }), ...await s.take(b, 3, { elevated: true })];
    assert.equal(elevated.filter(p => p.token).length, ELEVATED_LIMIT - LIMIT);
    await a.complete(ordinary[0], { route: 'GET /a', cost: 1 });
    assert.ok((await s.take(s.gate(), 1))[0].token);
  });

  await t.test('simultaneous reservations never exceed the limit', async () => {
    const s = setup(), gates = Array.from({ length: 6 }, s.gate);
    await database.query('INSERT INTO api_rate_limit (key, budget_start) VALUES ($1, $2)', [s.key, s.state.time]);
    let granted = 0;
    for (let round = 0; round < 12; round++) { s.state.time += 300; granted += (await Promise.all(gates.map(g => g.reserve('GET /a', { elevated: true })))).filter(p => p.token).length; }
    assert.equal(granted, ELEVATED_LIMIT);
  });

  await t.test('a permit that was never returned frees itself', async () => {
    const s = setup(), g = s.gate();
    await s.take(g, 4);
    s.state.time += 46000;
    assert.ok((await s.take(s.gate(), 1))[0].token);
  });

  await t.test('real costs are learned, and the budget of a minute is kept', async () => {
    const s = setup(), g = s.gate();
    const [permit] = await s.take(g, 1);
    await g.complete(permit, { route: 'GET /a', cost: 12000 });
    assert.equal((await s.row()).budget_used, 12000);
    s.state.time += 250;
    const second = await g.reserve('GET /a');
    assert.equal(second.reservedCost, 12000);
    await g.complete(second, { route: 'GET /a', cost: 12000 });
    s.state.time += 25000; // spacing for the costly route is over, the minute is not
    const refused = await s.gate().reserve('GET /a');
    assert.ok(refused.wait > 10000);
    s.state.time += 60000;
    assert.ok((await s.gate().reserve('GET /a')).token);
  });

  await t.test('a pause holds for every instance', async () => {
    const s = setup(), a = s.gate(), [first, second] = await s.take(a, 2);
    await a.complete(first, { route: 'GET /a', status: 429, pauseMs: 60000 });
    await a.complete(second, { route: 'GET /a', status: 200, cost: 1, remaining: 40000 }); // an older success does not lift it
    const other = await s.gate().reserve('GET /a');
    assert.ok(other.wait > 55000);
    s.state.time += 62000;
    assert.ok((await s.gate().reserve('GET /a')).token);
  });

  await t.test('returning a permit twice counts once', async () => {
    const s = setup(), g = s.gate(), [permit] = await s.take(g, 1);
    await g.complete(permit, { route: 'GET /b', cost: 5 });
    await g.complete(permit, { route: 'GET /b', cost: 5 });
    const { rows: [route] } = await database.query('SELECT * FROM api_route_cost WHERE key = $1', [s.key]);
    assert.equal(route.requests, 1);
    assert.equal(route.total_credits, 5);
  });
});

test('transport: only an explicit 429 is sent again', async () => {
  const waits = [], samples = [];
  const gate = { reserve: async () => ({ token: 'x' }), complete: async (_permit, sample) => { samples.push(sample); } };
  const build = http => createRateLimitedHttp({ http, gate, baseUrl: API, delay: async ms => waits.push(ms) });
  let calls = 0;
  const response = await build(async () => { if (++calls === 1) throw { response: { status: 429, headers: { 'retry-after': '75' } } }; return { status: 200, headers: { 'x-request-cost': '3', 'x-rate-limit-remaining': '40000' } }; })({ url: `${API}/d2l/api/lp/1.60/courses/1` });
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
  assert.equal(samples[0].pauseMs, 75000);
  assert.equal(samples[1].cost, 3);

  let posts = 0;
  for (const error of [new Error('timeout'), { response: { status: 503, headers: {} } }]) await assert.rejects(build(async () => { posts++; throw error; })({ method: 'POST', url: `${API}/d2l/api/lp/1.60/sourceCourses/` }));
  assert.equal(posts, 2);
  await assert.rejects(build(assert.fail)({ url: 'https://other.example/d2l/api/lp/1.60/x' }), /tenant API/);
  await assert.rejects(build(assert.fail)({ url: `${API}/d2l/home` }), /tenant API/);
});

test('transport: a lost record of a finished request does not hide its result', async () => {
  const gate = { reserve: async () => ({ token: 'x' }), complete: async () => { throw new Error('database'); } };
  const response = await createRateLimitedHttp({ baseUrl: API, gate, http: async () => ({ status: 200, headers: {}, data: 'created' }) })({ method: 'POST', url: `${API}/d2l/api/lp/1.60/sourceCourses/` });
  assert.equal(response.data, 'created');
});

test('transport: eight at once in total, four for ordinary routes', async () => {
  for (const [path, limit] of [['lp/1.60/courses/1', 8], ['le/1.97/5/quizzes/7', 8], ['le/1.97/5/dropbox/folders/7', 8], ['le/1.97/5/discussions/forums/6/topics/7', 8], ['lp/1.60/organization/info', 4]]) {
    let active = 0, peak = 0;
    const http = createRateLimitedHttp({ baseUrl: API, gate: { reserve: async () => ({ token: 'x' }), complete: async () => {} }, http: async () => { peak = Math.max(peak, ++active); await new Promise(resolve => setImmediate(resolve)); active--; return { status: 200, headers: {} }; } });
    await Promise.all(Array.from({ length: 40 }, () => http({ url: `${API}/d2l/api/${path}` })));
    assert.equal(peak, limit);
  }
  assert.equal(isElevated('PUT', new URL(`${API}/d2l/api/le/1.97/5/quizzes/7`)), true);
  assert.equal(isElevated('DELETE', new URL(`${API}/d2l/api/le/1.97/5/quizzes/7`)), false);
  assert.equal(isElevated('DELETE', new URL(`${API}/d2l/api/le/1.97/import/5/copy/`)), false);
  assert.equal(routeOf('GET', new URL(`${API}/d2l/api/le/1.97/import/5/copy/secret-token`)), 'GET /d2l/api/le/1.97/import/:id/copy/:token');
});
