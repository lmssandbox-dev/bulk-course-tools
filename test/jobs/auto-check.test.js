'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAutoCheck, settled, copiesToAsk, COPIES_AT_A_TIME } = require('../../src/jobs/auto-check');

const MINUTE = 60000, NOW = Date.parse('2026-12-23T12:00:00Z');
const job = fields => ({ id: 'j', owner: 'me', tool: 'copy', status: 'copiesInProcess', confirmedAt: NOW - 5 * MINUTE, updatedAt: NOW - 2 * MINUTE, ...fields });

test('only an open job that was not asked about for a while is checked', async () => {
  const cases = [
    [{}, true], [{ status: 'copiesConcluded' }, false], [{ status: 'running' }, false], [{ tool: 'other' }, false], [{ updatedAt: NOW - 30000 }, false],
    [{ confirmedAt: NOW - 60 * MINUTE, updatedAt: NOW - 5 * MINUTE }, false], [{ confirmedAt: NOW - 60 * MINUTE, updatedAt: NOW - 7 * MINUTE }, true], // less often as time goes by
    [{ confirmedAt: NOW - 25 * 60 * MINUTE, updatedAt: NOW - 24 * 60 * MINUTE }, false],
  ];
  for (const [fields, expected] of cases) {
    const ran = [], check = createAutoCheck({ now: () => NOW, engine: {}, store: { get: async id => ({ id }) }, tools: { other: {}, copy: { autoCheck: { states: ['copiesInProcess'], enabled: () => true, run: async ({ auto }) => { ran.push(auto); } } } } });
    await check([job(fields)]);
    assert.deepEqual(ran, expected ? [true] : [], JSON.stringify(fields));
  }
});

test('a check that is already being started is not started twice, and a problem stays inside', async () => {
  let ran = 0;
  const check = createAutoCheck({ now: () => NOW, engine: {}, store: { get: async () => job() }, tools: { copy: { autoCheck: { states: ['copiesInProcess'], enabled: () => true, run: async () => { ran++; await new Promise(setImmediate); throw new Error('down'); } } } } });
  await Promise.all([check([job()]), check([job()])]);
  assert.equal(ran, 1);
});

test('an automatic check asks about a limited number of copies, the longest waiting first', () => {
  const items = Array.from({ length: 1000 }, (_, i) => ({ i, askedAt: i < 500 ? NOW + i : undefined })), askedAt = item => item.askedAt;
  const chosen = copiesToAsk({ copyCheckAuto: true }, items, askedAt);
  assert.equal(chosen.length, COPIES_AT_A_TIME);
  assert.ok(chosen.every(item => item.i >= 500));
  assert.equal(copiesToAsk({}, items, askedAt).length, 1000); // "Check copies now"
});

test('an automatic check does not show a job as running', () => {
  assert.equal(settled(job({ status: 'running', operation: 'check', copyCheckAuto: true })).status, 'copiesInProcess');
  assert.equal(settled(job({ status: 'running', operation: 'check', copyCheckAuto: false })).status, 'running');
  assert.equal(settled(job({ status: 'running', copyCheckAuto: true })).status, 'running');
});
