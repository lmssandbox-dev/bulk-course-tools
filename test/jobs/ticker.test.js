'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTicker } = require('../../src/shared/ticker');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('work that is left is continued soon, also without a settling time; then it rests', async () => {
  let turns = 0;
  const ticker = createTicker({ name: 'test', run: async () => ++turns < 5, activeMs: 5, idleMs: 60000, settleMs: 0 });
  ticker.start();
  for (let i = 0; i < 100 && turns < 5; i++) await pause(10);
  assert.equal(turns, 5);
  await pause(60);
  assert.equal(turns, 5);
  ticker.wake();
  await pause(20);
  assert.equal(turns, 6);
  await ticker.stop();
});
