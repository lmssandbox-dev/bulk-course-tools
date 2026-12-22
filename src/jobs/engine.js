'use strict';

// Runs the jobs of every tool, one at a time per namespace. It knows no tool: each one gives
//
//   create(input)       validates the upload; returns { rows, ...settings }
//   plan(job, ctx)      prepares the preview; ends with status 'ready' (or 'failed', 'completed')
//   execute(job, ctx)   does the confirmed work
//   interrupt(job)      what a job becomes when its worker stopped half way
//   cancelled(job)      optional: the message of a job cancelled while running
//   timers              prefixes of its <prefix>ElapsedMs / StartedAt / ProgressAt clocks
//
// ctx: save(job, dirty), saveProgress(fields), renew(), isCancelled(force), check().
//
// Rules every tool relies on:
//   - Nothing runs before its owner confirms it (the database refuses it as well).
//   - A write to Brightspace is recorded before it is sent, and an unclear outcome is never resent.
//   - When progress cannot be saved the job stops, and later continues from what was saved.

const { randomUUID } = require('node:crypto');
const { createCheckpointQueue } = require('./checkpoint-queue');
const { logFailure } = require('../shared/log');

const CANCEL_POLL_MS = 1000;
const HEARTBEAT_MS = 10000;
const MAX_FAILURES = 3;

const countResults = tasks => tasks.reduce((totals, task) => {
  const status = task.result?.status || 'pending';
  totals[status] = (totals[status] || 0) + 1;
  return totals;
}, { total: tasks.length });

function createJobEngine({ store, tools, now = Date.now, onWork = () => {} }) {
  const worker = randomUUID();
  const cancelledHere = new Set(); // cancelled through this process: known without asking the database
  let busy = false;

  const toolOf = name => {
    if (!Object.hasOwn(tools, name)) throw new Error('Unknown tool');
    return tools[name];
  };

  // Totals follow the tasks. Only changed tasks are recounted.
  const counted = new WeakMap();
  function updateTotals(job, dirty) {
    let seen = counted.get(job);
    if (!dirty || !seen || seen.length !== job.tasks.length) {
      job.totals = countResults(job.tasks);
      counted.set(job, job.tasks.map(task => task.result?.status || 'pending'));
      return;
    }
    for (const index of dirty.tasks ?? []) {
      const before = seen[index], after = job.tasks[index].result?.status || 'pending';
      if (before === after) continue;
      job.totals[before]--;
      if (!job.totals[before]) delete job.totals[before];
      job.totals[after] = (job.totals[after] || 0) + 1;
      seen[index] = after;
    }
  }

  // status: what the row says; the job's own status unless the step is still going on.
  function persist(job, dirty, status = job.status) {
    updateTotals(job, dirty);
    toolOf(job.tool).summarize?.(job);
    job.updatedAt = now();
    return store.save(job, worker, dirty, status);
  }

  // The time after the last saved progress is not counted: the worker may have been down.
  function stopClocks(job) {
    for (const prefix of toolOf(job.tool).timers ?? []) {
      const started = job[`${prefix}StartedAt`], progress = job[`${prefix}ProgressAt`];
      if (!Number.isFinite(started)) continue;
      job[`${prefix}ElapsedMs`] = (Number(job[`${prefix}ElapsedMs`]) || 0) + (Number.isFinite(progress) ? Math.max(0, progress - started) : 0);
      job[`${prefix}StartedAt`] = null;
    }
  }

  async function recover() {
    for (const row of await store.abandoned()) {
      const job = await store.adopt(row, worker);
      if (!job) continue;
      toolOf(job.tool).interrupt(job);
      stopClocks(job);
      await persist(job);
    }
  }

  function contextFor(job) {
    // A tool sets the outcome before its last checkpoints. The row keeps saying planning or running
    // until everything is saved: a preview that already said "ready" could be confirmed too early.
    const during = job.status;
    let finished = false;
    const save = createCheckpointQueue((target, dirty) => persist(target, dirty, finished ? target.status : during));
    let checkedAt = -Infinity, answer = Promise.resolve(false);
    const isCancelled = async (force = false) => {
      if (cancelledHere.has(job.id) || job.cancelRequestedAt) return true;
      if (force || now() - checkedAt >= CANCEL_POLL_MS) { checkedAt = now(); answer = store.isCancelled(job.id); }
      return answer;
    };
    const stopped = () => Object.assign(new Error('Job cancelled'), { code: 'JOB_CANCELLED' });
    return {
      save: (target, dirty) => save(target, dirty),
      finish: () => { finished = true; return save(job); },
      renew: () => store.renew(worker),
      isCancelled,
      check: async () => { if (await isCancelled()) throw stopped(); },
      saveProgress: async fields => { if (!await store.saveProgress(job, worker, fields)) throw stopped(); },
    };
  }

  async function run(job) {
    const tool = toolOf(job.tool), planning = job.status === 'planning', context = contextFor(job);
    job.performance ??= {};
    const phase = planning ? 'preparation' : job.operation || 'execution', startedAt = now();
    try {
      await (planning ? tool.plan(job, context) : tool.execute(job, context));
      job.performance[`${phase}Ms`] = now() - startedAt;
      await context.finish();
    } catch (error) {
      if (error.code === 'JOB_CANCELLED') {
        if (planning) return; // the row already says cancelled, and nothing was sent
        job.status = 'cancelled';
        job.cancelRequestedAt ??= now();
        job.message = 'Job cancelled. Saved results are retained.';
        tool.cancelled?.(job);
        stopClocks(job);
        return persist(job); // not through the queue, which is closed after a refused save
      }
      logFailure('job_failed', error, { tool: job.tool, jobId: job.id });
      if (error.persistenceFailure) throw error; // memory may be ahead of the database: recover() goes on from what is saved
      job.failures = (job.failures || 0) + 1;
      if (planning) {
        job.status = 'failed';
        job.message = 'Validation stopped because of an unexpected problem. Nothing was changed in Brightspace. Upload the file again.';
      } else {
        tool.interrupt(job);
        if (job.status === 'queued' && job.failures >= MAX_FAILURES) {
          job.status = 'interrupted';
          job.message = 'Processing stopped after repeated problems. Saved results are retained; download the report before starting again.';
        }
      }
      stopClocks(job);
      await persist(job);
    }
  }

  return {
    async create(name, { owner, createdBy, fileName, input }) {
      const fields = toolOf(name).create(input), time = now();
      const job = {
        id: randomUUID(), owner, tool: name, status: 'validating', createdAt: time, updatedAt: time, totals: { total: 0 },
        ...(createdBy ? { createdBy } : {}), ...(fileName ? { fileName } : {}), ...fields, courses: [], tasks: [], templates: [],
      };
      await store.insert(job);
      onWork();
      return job;
    },
    async confirm(id, owner) {
      const confirmed = await store.confirm(id, owner);
      if (confirmed) onWork();
      return confirmed;
    },
    async requeue(id, owner, change) {
      const queued = await store.requeue(id, owner, change);
      if (queued) { cancelledHere.delete(id); onWork(); }
      return queued;
    },
    async cancel(id, owner) {
      const cancelled = await store.cancel(id, owner);
      if (cancelled) cancelledHere.add(id);
      return cancelled;
    },
    // Runs everything that is waiting. True when there was, or still is, something to do.
    async tick() {
      if (busy) return true;
      busy = true;
      let heartbeat, held = false, worked = false;
      try {
        held = await store.acquire(worker);
        if (!held) return store.hasOpenJobs(); // another instance is working: look again soon
        heartbeat = setInterval(() => { store.renew(worker).catch(() => {}); }, HEARTBEAT_MS);
        heartbeat.unref?.();
        await recover();
        for (let job; (job = await store.claim(worker));) {
          worked = true;
          try { await run(job); } finally { cancelledHere.delete(job.id); }
        }
        return worked;
      } finally {
        clearInterval(heartbeat);
        if (held) await store.release(worker).catch(() => {});
        busy = false;
      }
    },
  };
}

module.exports = { createJobEngine, countResults };
