-- Org library: a local copy of the organizational units that the tools look up by code or id,
-- read from the Brightspace Organizational Units data set. Applied on every start; safe to re-run.
-- Times are epoch milliseconds.

CREATE TABLE IF NOT EXISTS org_library_state (
  namespace           TEXT PRIMARY KEY, -- Brightspace site and OAuth client
  generation          UUID,             -- the published copy in org_library_unit
  full_at             BIGINT,
  as_of               BIGINT,
  live_invalid_before BIGINT NOT NULL DEFAULT 0,
  status              TEXT,
  token               UUID,             -- the running synchronization
  lease_until         BIGINT NOT NULL DEFAULT 0,
  next_run_at         BIGINT NOT NULL DEFAULT 0,
  started_at          BIGINT,
  finished_at         BIGINT,
  manual_requested    BOOLEAN NOT NULL DEFAULT false,
  manual_requested_at BIGINT,
  last_error          JSONB,
  retired             JSONB NOT NULL DEFAULT '[]', -- replaced copies, kept for a day
  summary             JSONB NOT NULL DEFAULT '{}'  -- data set version, files applied, row counts
);

CREATE TABLE IF NOT EXISTS org_library_unit (
  namespace  TEXT NOT NULL,
  generation UUID NOT NULL,
  identifier TEXT NOT NULL,
  code       TEXT NOT NULL,
  record     JSONB NOT NULL,
  staged_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (namespace, generation, identifier)
);
CREATE INDEX IF NOT EXISTS org_library_unit_code_idx ON org_library_unit (namespace, generation, code);

-- Codes checked live in Brightspace, trusted for 15 minutes.
CREATE TABLE IF NOT EXISTS org_library_live (
  namespace   TEXT NOT NULL,
  code_hash   TEXT NOT NULL, -- a code from a CSV can be longer than an index entry
  code        TEXT NOT NULL,
  matches     JSONB NOT NULL,
  verified_at BIGINT NOT NULL,
  PRIMARY KEY (namespace, code_hash)
);

-- Courses made by Course Creator, known before the data set lists them.
CREATE TABLE IF NOT EXISTS org_library_created (
  namespace     TEXT NOT NULL,
  identifier    TEXT NOT NULL,
  code          TEXT NOT NULL,
  name          TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  provenance    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'superseded')),
  superseded_by TEXT,
  PRIMARY KEY (namespace, identifier)
);
CREATE INDEX IF NOT EXISTS org_library_created_code_idx ON org_library_created (namespace, code) WHERE status = 'ready';
