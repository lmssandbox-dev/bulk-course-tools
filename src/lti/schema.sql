-- LTI: tables for ltijs v7 (see storage.js). Applied on every start; safe to re-run.

CREATE TABLE IF NOT EXISTS lti_platform (
  id                      BIGSERIAL PRIMARY KEY,
  url                     TEXT NOT NULL,
  client_id               TEXT NOT NULL,
  name                    TEXT NOT NULL,
  authentication_endpoint TEXT NOT NULL,
  access_token_endpoint   TEXT NOT NULL,
  authorization_server    TEXT,
  id_token_validation     JSONB NOT NULL,
  active                  BOOLEAN NOT NULL DEFAULT TRUE,
  public_key              TEXT NOT NULL,
  private_key             TEXT NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (url, client_id)
);

-- Platform-issued OAuth2 access tokens (client credentials), used by AGS, NRPS and deep linking.
CREATE TABLE IF NOT EXISTS lti_access_token (
  id           BIGSERIAL PRIMARY KEY,
  platform_url TEXT NOT NULL,
  client_id    TEXT NOT NULL,
  scopes       TEXT NOT NULL,
  value        JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (platform_url, client_id, scopes)
);

-- Validated launch id_tokens. An ltik points at one of these rows.
CREATE TABLE IF NOT EXISTS lti_id_token (
  id         BIGSERIAL PRIMARY KEY,
  claims     JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lti_id_token_created_at_idx ON lti_id_token (created_at);

-- OIDC nonces, consumed once.
CREATE TABLE IF NOT EXISTS lti_nonce (
  nonce      TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
