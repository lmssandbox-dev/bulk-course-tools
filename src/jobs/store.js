'use strict';

// Jobs in PostgreSQL (jobs_job, jobs_item, jobs_worker_lease).
//
// In memory a job is one object: its columns, everything in `data`, and four lists (rows, courses,
// tasks, templates). In the database each list item is its own row. save() writes the items that
// changed since the last save, in one transaction with the status, so a checkpoint is all or nothing
// and no job is too large to save.

const { createHash } = require('node:crypto');
const { toJson } = require('../database');

const LISTS = ['rows', 'courses', 'tasks', 'templates'];
const COLUMNS = { // job property -> column
  status: 'status', operation: 'operation', worker: 'worker',
  createdAt: 'created_at', updatedAt: 'updated_at', expiresAt: 'expires_at', confirmedAt: 'confirmed_at', cancelRequestedAt: 'cancel_requested_at',
};
const DATES = ['createdAt', 'updatedAt', 'expiresAt', 'confirmedAt', 'cancelRequestedAt'];
const OPEN = ['validating', 'planning', 'ready', 'queued', 'running'];
const BATCH_ITEMS = 2000, BATCH_BYTES = 4 * 1024 * 1024, READ_ITEMS = 5000;

const at = ms => (ms == null ? null : new Date(ms));
const fingerprint = text => createHash('md5').update(text).digest('base64');

function leaseLost(message = 'Worker lease lost.') {
  return Object.assign(new Error(message), { code: 'WORKER_LEASE_LOST', workerLease: true, persistenceFailure: true });
}

function fromRow(row) {
  if (!row) return null;
  const job = { ...row.data, id: row.id, namespace: row.namespace, owner: row.owner, tool: row.tool, status: row.status };
  if (row.operation != null) job.operation = row.operation;
  if (row.worker != null) job.worker = row.worker;
  if (row.created_by != null) job.createdBy = row.created_by;
  if (row.file_name != null) job.fileName = row.file_name;
  for (const key of DATES) if (row[COLUMNS[key]] != null) job[key] = row[COLUMNS[key]].getTime();
  return job;
}

// Everything that is not a column, a list or fixed at creation.
function dataOf(job) {
  const { id: _i, namespace: _n, owner: _o, tool: _t, createdBy: _c, fileName: _f, ...data } = job;
  for (const key of [...Object.keys(COLUMNS), ...LISTS]) delete data[key];
  return data;
}

function createJobStore({ database, namespace, now = Date.now, leaseMs = 120000, retryDelayMs = 500 }) {
  const saved = new WeakMap(); // job -> { list: [fingerprint per position] }
  const leases = new Map();

  // Serializes what changed right away, because workers go on changing the job while it is saved.
  function changes(job, dirty) {
    const known = saved.get(job) ?? {}, items = [], next = {}, trimmed = [];
    for (const list of LISTS) {
      const values = job[list] ?? [], prior = known[list] ?? [], marks = prior.slice(0, values.length);
      const positions = dirty
        ? new Set([...(dirty[list] ?? []), ...Array.from({ length: Math.max(0, values.length - prior.length) }, (_, i) => prior.length + i)])
        : values.keys();
      for (const position of positions) {
        const text = toJson(values[position]), mark = fingerprint(text);
        if (marks[position] === mark) continue;
        marks[position] = mark;
        items.push({ list, position, text });
      }
      if (prior.length > values.length) trimmed.push([list, values.length]);
      next[list] = marks;
    }
    return { items, trimmed, next };
  }

  async function writeItems(db, id, { items, trimmed }) {
    for (const [list, length] of trimmed) await db.query('DELETE FROM jobs_item WHERE job_id = $1 AND list = $2 AND position >= $3', [id, list, length]);
    for (let i = 0; i < items.length;) {
      const batch = [];
      for (let bytes = 0; i < items.length && batch.length < BATCH_ITEMS && (!batch.length || bytes + items[i].text.length <= BATCH_BYTES); i++) {
        batch.push(items[i]);
        bytes += items[i].text.length;
      }
      await db.query(
        `INSERT INTO jobs_item (job_id, list, position, data)
         SELECT $1, i.list, i.position, i.data::jsonb FROM unnest($2::text[], $3::int[], $4::text[]) AS i (list, position, data)
         ON CONFLICT (job_id, list, position) DO UPDATE SET data = EXCLUDED.data`,
        [id, batch.map(x => x.list), batch.map(x => x.position), batch.map(x => x.text)]);
    }
  }

  // track: remember what is stored, so the next save() writes only what differs.
  async function readItems(db, job, track) {
    const marks = {};
    for (const list of LISTS) {
      const values = [];
      marks[list] = [];
      for (;;) {
        const { rows } = await db.query('SELECT data FROM jobs_item WHERE job_id = $1 AND list = $2 AND position >= $3 ORDER BY position LIMIT $4', [job.id, list, values.length, READ_ITEMS]);
        for (const { data } of rows) { values.push(data); if (track) marks[list].push(fingerprint(toJson(data))); }
        if (rows.length < READ_ITEMS) break;
      }
      job[list] = values;
    }
    if (track) saved.set(job, marks);
    return job;
  }

  const load = row => database.transaction(async db => readItems(db, fromRow(row), true), { readOnly: true });
  const one = async (text, params) => (await database.query(text, params)).rows[0];
  const changed = async (text, params) => (await database.query(text, params)).rowCount === 1;

  // Locks the lease and the job, checks that this worker still owns both, then runs fn(db, row).
  async function owned(job, worker, statuses, fn) {
    return database.transaction(async db => {
      const lease = await db.query('SELECT 1 FROM jobs_worker_lease WHERE namespace = $1 AND worker = $2 AND until > $3 FOR SHARE', [namespace, worker, now()]);
      if (!lease.rowCount) throw leaseLost();
      const { rows: [row] } = await db.query('SELECT status, worker, updated_at, cancel_requested_at FROM jobs_job WHERE id = $1 AND namespace = $2 FOR UPDATE', [job.id, namespace]);
      if (!row || row.worker !== worker) throw leaseLost('Job is no longer owned by this worker.');
      return fn(db, row, statuses.includes(row.status));
    });
  }

  // A dropped connection is common when Neon suspends or restarts. The transaction either committed
  // or did not; `already` recognizes a commit whose answer was lost.
  async function retrying(operation) {
    for (let attempt = 0; ; attempt++) {
      try { return await operation(attempt > 0); } catch (error) {
        const connection = error.persistenceFailure && !error.workerLease && !/^(22|23|42)/.test(String(error.code ?? ''));
        if (!connection || attempt >= 3) throw error;
        await new Promise(resolve => setTimeout(resolve, retryDelayMs * 2 ** attempt));
      }
    }
  }

  const store = {
    namespace,

    // ---------- requests ----------

    async insert(job) {
      const pending = changes(job);
      await database.transaction(async db => {
        await db.query(
          `INSERT INTO jobs_job (id, namespace, owner, tool, status, operation, created_by, data, created_at, updated_at, file_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [job.id, namespace, job.owner, job.tool, job.status, job.operation ?? null, job.createdBy ? toJson(job.createdBy) : null, toJson(dataOf(job)), at(job.createdAt), at(job.updatedAt), job.fileName ?? null]);
        await writeItems(db, job.id, pending);
      });
      saved.set(job, pending.next);
    },
    // The whole job, for reports. getStatus() is enough for a page that shows progress.
    get: (id, owner) => database.transaction(async db => {
      const { rows: [row] } = await db.query('SELECT * FROM jobs_job WHERE id = $1 AND owner = $2 AND namespace = $3', [id, owner, namespace]);
      return row ? readItems(db, fromRow(row), false) : null;
    }, { readOnly: true }),
    async getStatus(id, owner) {
      return fromRow(await one('SELECT * FROM jobs_job WHERE id = $1 AND owner = $2 AND namespace = $3', [id, owner, namespace]));
    },
    async items(id, owner, list, { offset = 0, limit = 100, status } = {}) {
      const state = `COALESCE(i.data->'result'->>'status', i.data->>'status', 'pending')`;
      const { rows } = await database.query(
        `SELECT i.position, i.data, count(*) OVER () AS total FROM jobs_item i JOIN jobs_job j ON j.id = i.job_id
          WHERE j.id = $1 AND j.owner = $2 AND j.namespace = $3 AND i.list = $4 AND ($5::text IS NULL OR ${state} = $5)
          ORDER BY i.position OFFSET $6 LIMIT $7`, [id, owner, namespace, list, status ?? null, offset, limit]);
      return { total: rows[0]?.total ?? 0, items: rows.map(row => ({ position: row.position, ...row.data })) };
    },
    // One list for all tools, newest first. Every filter is optional.
    async list(owner, { tool, status, fileName, offset = 0, limit = 100 } = {}) {
      const { rows } = await database.query(
        `SELECT *, data - ARRAY['performance', 'rules'] AS data, count(*) OVER () AS total FROM jobs_job
          WHERE namespace = $1 AND owner = $2 AND ($3::text IS NULL OR tool = $3) AND ($4::text[] IS NULL OR status = ANY($4))
            AND ($5::text IS NULL OR strpos(lower(file_name), lower($5)) > 0)
          ORDER BY created_at DESC, id OFFSET $6 LIMIT $7`, [namespace, owner, tool ?? null, status?.length ? status : null, fileName || null, offset, limit]);
      return { total: rows[0]?.total ?? 0, jobs: rows.map(fromRow) };
    },
    confirm: (id, owner) => changed(
      `UPDATE jobs_job SET status = 'queued', confirmed_at = $4, updated_at = $4
        WHERE id = $1 AND owner = $2 AND namespace = $3 AND status = 'ready' AND expires_at > $4`, [id, owner, namespace, at(now())]),
    // Queues a follow-up on a confirmed job, for a status the tool allows. `data` is merged.
    requeue: (id, owner, { tool, from, operation, data = {} }) => changed(
      `UPDATE jobs_job SET status = 'queued', operation = $6, data = data || $7::jsonb, updated_at = $8, expires_at = NULL, cancel_requested_at = NULL
        WHERE id = $1 AND owner = $2 AND namespace = $3 AND tool = $4 AND status = ANY($5) AND confirmed_at IS NOT NULL`,
      [id, owner, namespace, tool, from, operation, toJson(data), at(now())]),
    setStatus: (id, owner, { tool, from, to, data = {} }) => changed(
      `UPDATE jobs_job SET status = $6, data = data || $7::jsonb, updated_at = $8
        WHERE id = $1 AND owner = $2 AND namespace = $3 AND tool = $4 AND status = ANY($5)`,
      [id, owner, namespace, tool, from, to, toJson(data), at(now())]),
    // Before confirmation a job is cancelled at once. A running job gets a request, which its worker
    // honours between two writes. `running`: the tool supports that.
    async cancel(id, owner, { running = true } = {}) {
      const row = await one(
        `UPDATE jobs_job SET
           status = CASE WHEN status = 'running' THEN status ELSE 'cancelled' END,
           cancel_requested_at = CASE WHEN status = 'running' THEN COALESCE(cancel_requested_at, $4) ELSE cancel_requested_at END,
           updated_at = $4
          WHERE id = $1 AND owner = $2 AND namespace = $3
            AND (status IN ('validating', 'planning', 'ready') OR (operation IS NULL AND (status = 'queued' OR ($5 AND status = 'running'))))
          RETURNING status`, [id, owner, namespace, at(now()), running]);
      return Boolean(row);
    },
    async isCancelled(id) {
      return Boolean(await one(`SELECT 1 FROM jobs_job WHERE id = $1 AND namespace = $2 AND (status = 'cancelled' OR cancel_requested_at IS NOT NULL)`, [id, namespace]));
    },
    async hasOpenJobs() {
      return Boolean(await one(`SELECT 1 FROM jobs_job WHERE namespace = $1 AND status IN ('validating', 'planning', 'queued', 'running') LIMIT 1`, [namespace]));
    },

    // ---------- the worker ----------

    async acquire(worker) {
      leases.delete(worker);
      return changed(
        `INSERT INTO jobs_worker_lease AS l (namespace, worker, until) VALUES ($1, $2, $3)
         ON CONFLICT (namespace) DO UPDATE SET worker = EXCLUDED.worker, until = EXCLUDED.until WHERE l.until <= $4`, [namespace, worker, now() + leaseMs, now()]);
    },
    // Jobs a stopped worker left behind. Call it only while holding the lease.
    async abandoned() {
      const { rows } = await database.query(`SELECT * FROM jobs_job WHERE namespace = $1 AND status IN ('planning', 'running') ORDER BY created_at`, [namespace]);
      return rows;
    },
    adopt: async (row, worker) => {
      if (!await changed('UPDATE jobs_job SET worker = $3 WHERE id = $1 AND namespace = $2 AND status IN (\'planning\', \'running\')', [row.id, namespace, worker])) return null;
      return load({ ...row, worker });
    },
    // Asked before every write to Brightspace, so a recent answer is reused for a few seconds.
    renew(worker) {
      let lease = leases.get(worker);
      if (lease?.failed) return Promise.reject(lease.failed);
      if (lease?.pending) return lease.pending;
      if (lease && now() - lease.confirmedAt < Math.min(10000, leaseMs / 4)) return Promise.resolve();
      lease ??= {};
      leases.set(worker, lease);
      const started = now();
      lease.pending = retrying(() => changed('UPDATE jobs_worker_lease SET until = $3 WHERE namespace = $1 AND worker = $2 AND until > $4', [namespace, worker, started + leaseMs, now()]))
        .then(ok => { if (!ok) throw leaseLost(); lease.confirmedAt = started; })
        .catch(error => { lease.failed = error; throw error; })
        .finally(() => { lease.pending = null; });
      return lease.pending;
    },
    async claim(worker) {
      const next = (from, to, extra = '') => one(
        `UPDATE jobs_job SET status = $3, worker = $4, updated_at = $5
          WHERE id = (SELECT id FROM jobs_job WHERE namespace = $1 AND status = $2 ${extra} ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,
        [namespace, from, to, worker, at(now())]);
      const row = await next('queued', 'running', 'AND confirmed_at IS NOT NULL') ?? await next('validating', 'planning');
      return row ? load(row) : null;
    },
    // Progress only, while a preview is being prepared. False when the job was cancelled meanwhile.
    saveProgress: (job, worker, fields) => retrying(() => changed(
      `UPDATE jobs_job SET data = data || $4::jsonb, updated_at = $5 WHERE id = $1 AND namespace = $2 AND worker = $3 AND status = 'planning'`,
      [job.id, namespace, worker, toJson(fields), at(now())])),
    // dirty: { list: [positions] } that changed. Without it every item is compared.
    async save(job, worker, dirty, status = job.status) {
      const pending = changes(job, dirty), data = toJson(dataOf(job));
      const { operation = null } = job, updatedAt = job.updatedAt, expiresAt = job.expiresAt;
      await retrying(again => owned(job, worker, ['planning', 'running'], async (db, row, open) => {
        if (again && row.status === status && row.updated_at.getTime() === updatedAt) return; // the lost answer was a commit
        if (!open) {
          if (row.status === 'cancelled') throw Object.assign(new Error('Job was cancelled.'), { code: 'JOB_CANCELLED' });
          throw leaseLost('Job is no longer owned by this worker.');
        }
        // A cancellation that arrives during the last step wins over "completed".
        if (row.cancel_requested_at && !['planning', 'running', 'cancelled', 'queued'].includes(status) && !job.cancelRequestedAt) {
          throw Object.assign(new Error('Cancellation was requested before completion.'), { code: 'JOB_CANCELLED' });
        }
        await writeItems(db, job.id, pending);
        await db.query(
          'UPDATE jobs_job SET status = $3, operation = $4, data = $5, updated_at = $6, expires_at = $7 WHERE id = $1 AND namespace = $2',
          [job.id, namespace, status, operation, data, at(updatedAt), at(expiresAt)]);
      }));
      saved.set(job, pending.next);
    },
    async release(worker) {
      leases.delete(worker);
      await database.query('UPDATE jobs_worker_lease SET until = 0 WHERE namespace = $1 AND worker = $2', [namespace, worker]);
    },
  };
  return store;
}

module.exports = { createJobStore, LISTS, OPEN };
