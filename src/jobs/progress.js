'use strict';

// Progress of a job for a page that polls it: numbers only, the page writes the words.

const STALLED_MS = 3 * 60 * 1000;

// clocks: the tool's timers, [preview, execution, copy check].
function jobProgress(job, tool, time = Date.now()) {
  const planning = !job.confirmedAt;
  const checking = job.operation === 'check';
  const prefix = tool.jobs.timers[planning ? 0 : checking && tool.jobs.timers[2] ? 2 : 1];
  const counts = planning ? null : tool.counts(job);
  const processed = planning ? Number(job.progress?.processed) || 0 : counts.processed;
  const total = planning ? Number(job.progress?.total) || 0 : counts.total;

  const active = ['planning', 'running'].includes(job.status);
  const startedAt = job[`${prefix}StartedAt`], lastAt = job[`${prefix}ProgressAt`];
  const until = active ? time : Number.isFinite(lastAt) ? lastAt : startedAt;
  const elapsedMs = (Number(job[`${prefix}ElapsedMs`]) || 0) + (Number.isFinite(startedAt) ? Math.max(0, until - startedAt) : 0);
  const paused = job.status === 'interrupted' || (active && Number.isFinite(lastAt) && time - lastAt >= STALLED_MS);

  // No estimate from the first few items: it would jump around.
  let remainingMs = null;
  if (active && !paused && processed < total && elapsedMs >= 15000) {
    // Reading activities takes a different time for each course, so Activity Dates measures its own rate.
    const measured = planning && job.progress.phase !== 'codes';
    const rate = measured ? (Number(job[`${prefix}SampleCount`]) >= 3 ? Number(job[`${prefix}RatePerMs`]) || 0 : 0) : processed >= 20 ? processed / elapsedMs : 0;
    if (rate > 0) remainingMs = Math.round((total - processed) / rate);
  }
  return {
    step: planning ? 'preview' : checking ? 'check' : job.operation || 'execution',
    phase: job.progress?.phase ?? null, processed, total,
    percent: total ? Math.min(100, Math.floor(processed * 100 / total)) : 0,
    counts: counts?.byStatus ?? null, elapsedMs, remainingMs, paused,
  };
}

module.exports = { jobProgress };
