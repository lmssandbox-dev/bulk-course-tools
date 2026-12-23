-- Jobs: every upload in any of the seven tools is one job. Applied on every start; safe to re-run.
-- The `tool` column says which tool a job belongs to.

CREATE TABLE IF NOT EXISTS jobs_job (
  id                  UUID PRIMARY KEY,
  namespace           TEXT NOT NULL, -- Brightspace site (hash of its address)
  owner               TEXT NOT NULL, -- hash of the LTI user; only the owner can open a job
  tool                TEXT NOT NULL CONSTRAINT jobs_job_tool_check CHECK (tool IN ('course-creator', 'offering-creator', 'offering-updater', 'course-copy', 'course-deployer', 'activity-dates', 'course-reoffer')),
  file_name           TEXT,
  status              TEXT NOT NULL,
  operation           TEXT,          -- a follow-up on a finished job, such as 'check' or 'activate'
  worker              UUID,
  created_by          JSONB,         -- name, Org Defined ID and email for the report; written once
  data                JSONB NOT NULL DEFAULT '{}', -- totals, progress and the tool's settings
  created_at          TIMESTAMPTZ NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL,
  expires_at          TIMESTAMPTZ,   -- a preview must be confirmed before this
  confirmed_at        TIMESTAMPTZ,
  cancel_requested_at TIMESTAMPTZ,
  -- Nothing is ever sent to Brightspace for a job its owner has not confirmed.
  CONSTRAINT jobs_job_confirmed CHECK (status NOT IN ('queued', 'running') OR confirmed_at IS NOT NULL)
);
-- A database from before a tool was added has the shorter list.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'jobs_job'::regclass AND conname = 'jobs_job_tool_check' AND pg_get_constraintdef(oid) LIKE '%course-reoffer%') THEN
    ALTER TABLE jobs_job DROP CONSTRAINT IF EXISTS jobs_job_tool_check;
    ALTER TABLE jobs_job ADD CONSTRAINT jobs_job_tool_check CHECK (tool IN ('course-creator', 'offering-creator', 'offering-updater', 'course-copy', 'course-deployer', 'activity-dates', 'course-reoffer'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS jobs_job_owner_idx ON jobs_job (namespace, owner, tool, created_at DESC);
CREATE INDEX IF NOT EXISTS jobs_job_open_idx ON jobs_job (namespace, created_at)
  WHERE status IN ('validating', 'planning', 'queued', 'running');

-- One row per CSV row, course, task or template, so a job has no size limit and a checkpoint
-- writes only what changed.
CREATE TABLE IF NOT EXISTS jobs_item (
  job_id   UUID NOT NULL REFERENCES jobs_job (id) ON DELETE CASCADE,
  list     TEXT NOT NULL CHECK (list IN ('rows', 'courses', 'tasks')),
  position INTEGER NOT NULL,
  data     JSONB NOT NULL,
  PRIMARY KEY (job_id, list, position)
);

-- One worker at a time per namespace. A stopped worker's lease runs out by itself.
CREATE TABLE IF NOT EXISTS jobs_worker_lease (
  namespace  TEXT PRIMARY KEY,
  worker     UUID NOT NULL,
  until      BIGINT NOT NULL -- epoch milliseconds
);
