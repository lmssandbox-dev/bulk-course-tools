-- API: tables used to call the Brightspace REST API. Applied on every start; safe to re-run.

-- Shared request budget, one row per Brightspace site and OAuth client.
-- Times are epoch milliseconds. permits holds the requests in flight (at most 8).
CREATE TABLE IF NOT EXISTS api_rate_limit (
  key                    TEXT PRIMARY KEY,
  permits                JSONB  NOT NULL DEFAULT '[]',
  next_at                BIGINT NOT NULL DEFAULT 0,
  pause_until            BIGINT NOT NULL DEFAULT 0,
  budget_start           BIGINT NOT NULL DEFAULT 0,
  budget_used            DOUBLE PRECISION NOT NULL DEFAULT 0,
  adaptive_spacing       BIGINT NOT NULL DEFAULT 0,
  last_remaining_credits DOUBLE PRECISION,
  last_reset_ms          BIGINT,
  rate_limit_responses   BIGINT NOT NULL DEFAULT 0
);

-- What each API route costs and how fast it answers. Ids and tokens are never part of a route.
CREATE TABLE IF NOT EXISTS api_route_cost (
  key              TEXT NOT NULL,
  route            TEXT NOT NULL,
  max_cost         DOUBLE PRECISION,
  total_credits    DOUBLE PRECISION NOT NULL DEFAULT 0,
  requests         BIGINT NOT NULL DEFAULT 0,
  total_latency_ms BIGINT NOT NULL DEFAULT 0,
  max_latency_ms   BIGINT NOT NULL DEFAULT 0,
  total_wait_ms    BIGINT NOT NULL DEFAULT 0,
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (key, route)
);

-- Daily check of the configured LP and LE versions.
CREATE TABLE IF NOT EXISTS api_health (
  namespace          TEXT PRIMARY KEY,
  latest_successful  JSONB,
  last_successful_at TIMESTAMPTZ,
  last_attempt_at    TIMESTAMPTZ,
  failure            JSONB,
  lock_until         BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS api_health_history (
  id         BIGSERIAL PRIMARY KEY,
  namespace  TEXT NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL,
  assessment JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS api_health_history_idx ON api_health_history (namespace, id DESC);
