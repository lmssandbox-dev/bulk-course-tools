'use strict';

// The copy check in PostgreSQL (tool_deployer_copy_check, tool_deployer_copy_result).

const { randomUUID } = require('node:crypto');
const { copiesToAsk } = require('../../jobs/auto-check');
const { targetStatus } = require('./outcomes');

const LEASE_MS = 10 * 60 * 1000; // a batch can wait out a rate-limit pause
const BUSY = ['validating', 'planning', 'queued', 'running'];
const COPIED = 'Copied successfully';
// A copy with one of these answers can still end well. The last one was saved by an earlier version.
const OPEN = ['PENDING', 'PROCESSING', 'Awaiting copy logs', 'Monitoring unavailable', 'Copy logs available — completion unconfirmed'];
const clean = text => String(text ?? '').replaceAll('\0', '').toWellFormed();

const pendingReplicas = job => job.tasks.flatMap(task => task.targets
  .filter(target => ['submitted', 'uncertain'].includes(targetStatus(task, target)) && job.copyMonitor?.[target.orgUnitId]?.status !== COPIED)
  .map(target => String(target.orgUnitId)));

// The copies an automatic check asks about: those that can still end well, the oldest answers first.
function openReplicas(job) {
  const last = replica => job.copyMonitor?.[replica];
  const open = pendingReplicas(job).filter(replica => !last(replica) || OPEN.includes(last(replica).status));
  return copiesToAsk({ copyCheckAuto: true }, open, replica => last(replica)?.checkedAt);
}

function createCopyCheckStore({ database, namespace, now = Date.now }) {
  const date = ms => new Date(ms);
  return {
    // Adds the check to a loaded job: copyCheck (the last run) and copyMonitor (result per replica).
    async attach(job) {
      const [{ rows: [check] }, { rows: results }] = await Promise.all([
        database.query('SELECT * FROM tool_deployer_copy_check WHERE job_id = $1', [job.id]),
        database.query('SELECT * FROM tool_deployer_copy_result WHERE job_id = $1', [job.id]),
      ]);
      job.copyMonitor = Object.fromEntries(results.map(r => [r.replica_id, { status: r.status, details: r.details, checkedAt: r.checked_at.getTime(), runId: r.run_id }]));
      if (check) job.copyCheck = { runId: check.run_id, status: check.status, processed: check.processed, total: check.total };
      return job;
    },
    async summary(jobId) {
      const { rows: [row] } = await database.query(
        `SELECT c.status, c.processed, c.total, c.last_batch_at,
                (SELECT count(*) FROM tool_deployer_copy_result r WHERE r.job_id = c.job_id AND r.status = $2) AS copied,
                (SELECT count(*) FROM tool_deployer_copy_result r WHERE r.job_id = c.job_id AND r.status <> $2 AND r.status <> ALL($3)) AS problems
           FROM tool_deployer_copy_check c WHERE c.job_id = $1`, [jobId, COPIED, OPEN]);
      return row ? { status: row.status, processed: row.processed, total: row.total, copied: row.copied, problems: row.problems, lastCheckedAt: row.last_batch_at?.toISOString() ?? null } : null;
    },
    // job: loaded and attached. False when the deployment is still running or has nothing to check.
    async request(job, { auto = false } = {}) {
      if (BUSY.includes(job.status)) return false;
      if (['queued', 'running'].includes(job.copyCheck?.status)) return true;
      const targets = auto ? openReplicas(job) : pendingReplicas(job);
      if (!targets.length) return false;
      await database.query(
        `INSERT INTO tool_deployer_copy_check AS c (job_id, run_id, status, target_ids, total, requested_at) VALUES ($1, $2, 'queued', $3, $4, $5)
         ON CONFLICT (job_id) DO UPDATE SET run_id = EXCLUDED.run_id, status = 'queued', target_ids = EXCLUDED.target_ids, total = EXCLUDED.total,
           processed = 0, requested_at = EXCLUDED.requested_at, last_batch_at = NULL, completed_at = NULL, lease_until = 0
         WHERE c.status = 'completed'`, [job.id, randomUUID(), JSON.stringify(targets), targets.length, date(now())]);
      return true;
    },
    async claim() {
      const { rows: [row] } = await database.query(
        `UPDATE tool_deployer_copy_check SET status = 'running', lease_id = $2, lease_until = $3::bigint + ${LEASE_MS}
          WHERE job_id = (SELECT c.job_id FROM tool_deployer_copy_check c JOIN jobs_job j ON j.id = c.job_id
                           WHERE j.namespace = $1 AND j.status <> ALL($4) AND c.status <> 'completed' AND c.lease_until <= $3
                           ORDER BY c.last_batch_at NULLS FIRST, c.requested_at LIMIT 1 FOR UPDATE OF c SKIP LOCKED)
          RETURNING *, (SELECT owner FROM jobs_job WHERE id = job_id) AS owner`, [namespace, randomUUID(), now(), BUSY]);
      return row ? { jobId: row.job_id, owner: row.owner, runId: row.run_id, leaseId: row.lease_id, targetIds: row.target_ids, processed: row.processed, total: row.total } : null;
    },
    // Stores a batch and renews the lease. False when this worker lost it or the job is busy again.
    save: (check, results, processed, { release = false } = {}) => database.transaction(async db => {
      const done = processed >= check.total;
      const { rowCount } = await db.query(
        `UPDATE tool_deployer_copy_check c SET processed = $3, status = $4, last_batch_at = $5, completed_at = $6, lease_until = $7
           FROM jobs_job j WHERE c.job_id = $1 AND c.lease_id = $2 AND c.status = 'running' AND j.id = c.job_id AND j.status <> ALL($8)`,
        [check.jobId, check.leaseId, processed, done ? 'completed' : release ? 'queued' : 'running', date(now()), done ? date(now()) : null, done || release ? 0 : now() + LEASE_MS, BUSY]);
      if (!rowCount) return false;
      const ids = Object.keys(results);
      if (ids.length) await db.query(
        `INSERT INTO tool_deployer_copy_result (job_id, replica_id, run_id, status, details, checked_at)
         SELECT $1, r.id, $2, r.status, r.details, r.checked_at FROM unnest($3::text[], $4::text[], $5::text[], $6::timestamptz[]) AS r (id, status, details, checked_at)
         ON CONFLICT (job_id, replica_id) DO UPDATE SET run_id = EXCLUDED.run_id, status = EXCLUDED.status, details = EXCLUDED.details, checked_at = EXCLUDED.checked_at`,
        [check.jobId, check.runId, ids, ids.map(id => results[id].status), ids.map(id => clean(results[id].details)), ids.map(id => date(results[id].checkedAt))]);
      return true;
    }),
    // The job went to work again (for example a new activation): the check goes on afterwards.
    async putBack(check) {
      await database.query(`UPDATE tool_deployer_copy_check SET status = 'queued', lease_until = 0 WHERE job_id = $1 AND lease_id = $2 AND status = 'running'`, [check.jobId, check.leaseId]);
    },
    // When the same replica was deployed again later, its newer logs belong to that deployment.
    async nextSubmission(jobId, sourceId, targetId, since) {
      const { rows: [row] } = await database.query(
        `SELECT min((i.data->>'submittedAt')::bigint) AS at FROM jobs_item i JOIN jobs_job j ON j.id = i.job_id
          WHERE i.list = 'tasks' AND i.data ? 'sourceId' AND i.data->>'sourceId' = $1 AND i.job_id <> $2 AND j.namespace = $3
            AND (i.data->>'submittedAt')::bigint > $4 AND i.data->'targets' @> $5::jsonb`,
        [sourceId, jobId, namespace, since, JSON.stringify([{ orgUnitId: targetId }])]);
      return row.at;
    },
  };
}

module.exports = { createCopyCheckStore, COPIED, OPEN };
