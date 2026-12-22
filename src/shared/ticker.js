'use strict';

const { logFailure } = require('./log');

// Repeats run() while there is work, and rests when there is none.
//
// Neon suspends an idle database after five minutes and bills only the time it is awake, so a fixed
// two-second poll would keep it running day and night. New work calls wake(); the slow idle check
// only covers work left by another instance.
function createTicker({ name, run, activeMs, idleMs, settleMs = 3 * 60 * 1000, now = Date.now }) {
  let timer = null, stopped = true, running = null, again = false, lastWork = now(), failures = 0;

  function schedule(delay) {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(tick, delay);
    timer.unref?.();
  }
  function tick() {
    if (running) { again = true; return; }
    running = (async () => {
      let delay;
      try {
        const worked = await run();
        if (worked) lastWork = now();
        failures = 0;
        delay = worked || now() - lastWork < settleMs ? activeMs : idleMs; // settleMs may be 0
      } catch (error) {
        logFailure(`${name}_tick_failed`, error);
        delay = Math.min(60000, activeMs * 2 ** ++failures);
      }
      running = null;
      if (again) { again = false; delay = 0; }
      schedule(delay);
    })();
  }
  return {
    start() { stopped = false; lastWork = now(); tick(); },
    wake() { lastWork = now(); if (!stopped) tick(); },
    async stop() { stopped = true; clearTimeout(timer); await running; },
  };
}

module.exports = { createTicker };
