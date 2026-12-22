-- Course Deployer: the copy check. Brightspace copies the content after it accepts a deployment, so
-- the result is read from the copy logs later. Applied on every start; safe to re-run.
-- The deployments themselves are ordinary jobs (jobs_job, jobs_item).

CREATE TABLE IF NOT EXISTS tool_deployer_copy_check (
  job_id        UUID PRIMARY KEY REFERENCES jobs_job (id) ON DELETE CASCADE,
  run_id        UUID NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed')),
  target_ids    JSONB NOT NULL, -- replicas in this run, fixed when it starts
  processed     INTEGER NOT NULL DEFAULT 0,
  total         INTEGER NOT NULL,
  requested_at  TIMESTAMPTZ NOT NULL,
  last_batch_at TIMESTAMPTZ,
  completed_at  TIMESTAMPTZ,
  lease_id      UUID,
  lease_until   BIGINT NOT NULL DEFAULT 0 -- epoch milliseconds
);
CREATE INDEX IF NOT EXISTS tool_deployer_copy_check_open_idx ON tool_deployer_copy_check (requested_at) WHERE status <> 'completed';

CREATE TABLE IF NOT EXISTS tool_deployer_copy_result (
  job_id     UUID NOT NULL REFERENCES jobs_job (id) ON DELETE CASCADE,
  replica_id TEXT NOT NULL,
  run_id     UUID NOT NULL,
  status     TEXT NOT NULL,
  details    TEXT NOT NULL DEFAULT '',
  checked_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (job_id, replica_id)
);

-- Finds later deployments of the same source course.
CREATE INDEX IF NOT EXISTS tool_deployer_source_idx ON jobs_item ((data->>'sourceId')) WHERE list = 'tasks' AND data ? 'sourceId';
