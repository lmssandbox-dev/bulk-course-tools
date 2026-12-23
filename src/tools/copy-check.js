'use strict';

// "Check copies now", for tools whose job ends while Brightspace is still copying. The job goes back
// to its worker with the operation 'check': it asks once about every copy that was still going on.

const isChecking = job => job.operation === 'check' && ['queued', 'running'].includes(job.status);
const checkCounts = ({ copyCheckProgress: { processed = 0, total = 0 } = {} }) => ({ processed, total, byStatus: {} });

// open(job): how many copies are still going on.
const checkAction = ({ enabled, open }) => ({
  needsItems: true, enabled,
  async run({ job, owner, engine }) {
    if (isChecking(job)) return true;
    const total = open(job);
    return total > 0 && engine.requeue(job.id, owner, {
      tool: job.tool, from: ['copiesInProcess', 'cancelled', 'interrupted'], operation: 'check',
      data: { copyCheckProgress: { processed: 0, total }, copyCheckElapsedMs: 0, copyCheckStartedAt: null },
    });
  },
});

// Runs ask(item) for every open copy, and counts them for the page.
async function runCheck(job, items, { pool, workers, now, renew, ask }) {
  const startedAt = now();
  job.copyCheckElapsedMs = 0; job.copyCheckStartedAt = job.copyCheckProgressAt = startedAt;
  job.copyCheckProgress = { processed: 0, total: items.length };
  await pool(items, workers, async item => {
    await renew();
    await ask(item, () => { job.copyCheckProgress.processed++; job.copyCheckProgressAt = now(); });
  });
  job.copyCheckElapsedMs = Math.max(0, now() - startedAt); job.copyCheckStartedAt = null;
}

module.exports = { isChecking, checkCounts, checkAction, runCheck };
