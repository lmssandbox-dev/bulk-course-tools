'use strict';

// While someone has a list of jobs or a job open, Brightspace is asked now and then about the copies
// that are still open: after a minute, and less often the older the job is. Every time, a job asks about
// a limited number of copies, those it asked about longest ago first, so a large job neither uses up the
// rate limit nor keeps other jobs waiting. "Check copies now" asks about all of them at once.

const { logFailure } = require('../shared/log');

const MINUTE = 60 * 1000, UNTIL_MS = 24 * 60 * MINUTE;
const COPIES_AT_A_TIME = 200;

const isAutoChecking = job => Boolean(job.copyCheckAuto) && job.operation === 'check' && ['queued', 'running'].includes(job.status);
// How people see a job: an automatic check does not turn a finished job into a running one.
const settled = job => (isAutoChecking(job) ? { ...job, status: 'copiesInProcess' } : job);

// The copies to ask about now. askedAt(item): when Brightspace was last asked about it.
const copiesToAsk = (job, items, askedAt) => (job.copyCheckAuto && items.length > COPIES_AT_A_TIME ? [...items].sort((a, b) => (askedAt(a) ?? 0) - (askedAt(b) ?? 0)).slice(0, COPIES_AT_A_TIME) : items);

function isDue(job, time, lastAt = job.updatedAt) {
  const age = time - job.confirmedAt;
  return age < UNTIL_MS && time - lastAt >= Math.max(MINUTE, age / 10);
}

// tool.autoCheck: { states, lastAt?(job), run({ job, owner, engine }) }. The page never waits for this.
function createAutoCheck({ store, engine, tools, now = Date.now }) {
  const busy = new Set();
  return async function autoCheck(jobs) {
    for (const job of jobs) {
      const { autoCheck: check } = tools[job.tool];
      if (!check?.states.includes(job.status) || !job.confirmedAt || busy.has(job.id) || !isDue(job, now()) || !check.enabled()) continue;
      busy.add(job.id);
      try {
        if (check.lastAt && !isDue(job, now(), await check.lastAt(job) ?? job.updatedAt)) continue;
        const loaded = await store.get(job.id, job.owner);
        if (loaded) await check.run({ job: loaded, owner: job.owner, engine, auto: true });
      } catch (error) { logFailure('auto_check_failed', error, { tool: job.tool, jobId: job.id }); } finally { busy.delete(job.id); }
    }
  };
}

module.exports = { createAutoCheck, settled, copiesToAsk, COPIES_AT_A_TIME };
