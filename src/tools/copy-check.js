'use strict';

// "Check copies now", for tools whose job ends while Brightspace is still copying. The job goes back
// to its worker with the operation 'check': it asks once about every copy that was still going on.
// The same check runs by itself, for some copies at a time (see ../jobs/auto-check.js).

const { copiesToAsk } = require('../jobs/auto-check');

const isChecking = job => job.operation === 'check' && ['queued', 'running'].includes(job.status);
const checkCounts = ({ copyCheckProgress: { processed = 0, total = 0 } = {} }) => ({ processed, total, byStatus: {} });

// open(job): how many copies are still going on.
const checkAction = ({ enabled, open }) => ({
  needsItems: true, enabled,
  async run({ job, owner, engine, auto = false }) {
    if (isChecking(job)) return true;
    const total = open(job);
    return total > 0 && engine.requeue(job.id, owner, {
      tool: job.tool, from: auto ? ['copiesInProcess'] : ['copiesInProcess', 'cancelled', 'interrupted'], operation: 'check',
      data: { copyCheckProgress: { processed: 0, total }, copyCheckElapsedMs: 0, copyCheckStartedAt: null, copyCheckAuto: auto },
    });
  },
});

// What a tool gives to have its copies checked by itself.
const autoCheck = action => ({ states: ['copiesInProcess'], enabled: action.enabled, run: action.run });

// Runs ask(item) for the open copies, and counts them for the page.
async function runCheck(job, open, { askedAt, pool, workers, now, renew, ask }) {
  const startedAt = now(), items = copiesToAsk(job, open, askedAt);
  job.copyCheckElapsedMs = 0; job.copyCheckStartedAt = job.copyCheckProgressAt = startedAt;
  job.copyCheckProgress = { processed: 0, total: items.length };
  await pool(items, workers, async item => {
    await renew();
    await ask(item, () => { job.copyCheckProgress.processed++; job.copyCheckProgressAt = now(); });
  });
  job.copyCheckElapsedMs = Math.max(0, now() - startedAt); job.copyCheckStartedAt = null;
}

module.exports = { isChecking, checkCounts, checkAction, autoCheck, runCheck };
