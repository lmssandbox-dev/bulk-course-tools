'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCourseCodes } = require('../../src/course-codes');
const { jobProgress } = require('../../src/jobs/progress');
const { codesFor } = require('../helpers/course-codes');

const context = (saved = []) => ({ check: async () => {}, saveProgress: async fields => { saved.push(structuredClone(fields)); } });

test('every different code is one exact request, and the progress counts codes', async () => {
  const { courseCodes, asked } = codesFor({ A: { id: 7, type: 'Source Course' } }), job = {}, saved = [];
  const found = await courseCodes.find(job, 'step2', ['A', '12', 'A', '', undefined, '00012'], context(saved));
  assert.deepEqual(asked.sort(), ['00012', '12', 'A']);
  assert.deepEqual([found.one('A').Identifier, found.one('A').Type.Code, found.one('12').Identifier], ['7', 'Source Course', '12']);
  assert.deepEqual(saved[0].progress, { phase: 'codes', processed: 0, total: 3 });
  assert.deepEqual(job.progress, { phase: 'codes', processed: 3, total: 3 });
});

test('a missing, shared, failed or incomplete answer says which code it was', async () => {
  const { courseCodes } = codesFor({ NONE: null, TWO: [{ id: 1 }, { id: 2 }], DOWN: Object.assign(new Error('SECRET'), { status: 503 }), LOST: new Error('SECRET'), BAD: { id: 'x' }, OTHER: { id: 5, code: 'other' } });
  const found = await courseCodes.find({}, 'step2', ['NONE', 'TWO', 'DOWN', 'LOST', 'BAD', 'OTHER'], context());
  assert.throws(() => found.one('NONE'), { code: 'CODE_NOT_FOUND', message: 'Code NONE was not found in Brightspace.' });
  assert.throws(() => found.one('OTHER'), { code: 'CODE_NOT_FOUND' }); // the answer was for another spelling
  assert.throws(() => found.one('TWO'), { code: 'CODE_NOT_UNIQUE', message: /^Code TWO belongs to 2 courses/ });
  assert.equal(found.all('TWO').length, 2);
  assert.throws(() => found.all('DOWN'), { code: 'CODE_LOOKUP_FAILED', status: 503, message: /code DOWN \(HTTP 503\)/ });
  assert.throws(() => found.one('LOST'), { code: 'CODE_LOOKUP_FAILED', message: /did not answer for code LOST/ });
  assert.throws(() => found.one('BAD'), { code: 'CODE_LOOKUP_FAILED', message: /incomplete answer for code BAD/ });
});

test('5,000 codes: eight at a time, saved about once a second, with the time that is left', async () => {
  let clock = 1000, active = 0, peak = 0;
  const saved = [], job = { status: 'planning', step2StartedAt: clock }, codes = Array.from({ length: 5000 }, (_, i) => `C${i}`), left = [];
  const api = { async list(url) { peak = Math.max(peak, ++active); await null; active--; clock += 25; return [{ Identifier: '9', Code: new URL(url).searchParams.get('exactOrgUnitCode'), Name: '', Type: { Code: 'x' } }]; } };
  await createCourseCodes({ api, lpRoot: 'https://tenant.example/d2l/api/lp/1.60', now: () => clock }).find(job, 'step2', codes, {
    check: async () => {}, saveProgress: async fields => { saved.push(fields); left.push(jobProgress(job, { jobs: { timers: ['step2', 'step3'] } }, clock)); },
  });
  assert.equal(peak, 8);
  assert.ok(saved.length > 100 && saved.length < 130, `${saved.length} saves in 125 seconds`);
  const half = left[60];
  assert.deepEqual([half.step, half.phase, half.total, half.paused], ['preview', 'codes', 5000, false]);
  assert.ok(half.percent > 40 && half.percent < 60);
  assert.ok(Math.abs(half.remainingMs - (5000 - half.processed) * 25) < 2000);
});

test('a cancelled job, or progress that cannot be saved, stops the lookup', async () => {
  const cancel = Object.assign(new Error('Job cancelled'), { code: 'JOB_CANCELLED' });
  let checks = 0;
  const { courseCodes, asked } = codesFor();
  await assert.rejects(courseCodes.find({}, 'step2', Array.from({ length: 100 }, (_, i) => String(i + 1)), { ...context(), check: async () => { if (++checks > 20) throw cancel; } }), { code: 'JOB_CANCELLED' });
  assert.ok(asked.length < 30);
  await assert.rejects(codesFor().courseCodes.find({}, 'step2', ['1'], { ...context(), saveProgress: async () => { throw cancel; } }), { code: 'JOB_CANCELLED' });
});
