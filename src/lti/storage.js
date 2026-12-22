'use strict';

// The storage adapter ltijs v7 uses (its `DatabaseManager` interface), on the lti_* tables.

const NONCE_TTL_SECONDS = 600;
const ACCESS_TOKEN_TTL_SECONDS = 3600;
const ID_TOKEN_TTL_SECONDS = 24 * 3600; // matches the ltik lifetime
// Expiry is checked by every query, so this only frees space. It runs rarely because each
// query would wake a suspended Neon compute.
const CLEANUP_INTERVAL_MS = 6 * 3600 * 1000;

// Maps PlatformAttributes keys to table columns.
const PLATFORM_COLUMNS = {
  url: 'url',
  clientId: 'client_id',
  name: 'name',
  authenticationEndpoint: 'authentication_endpoint',
  accessTokenEndpoint: 'access_token_endpoint',
  authorizationServer: 'authorization_server',
  idTokenValidation: 'id_token_validation',
  active: 'active',
};

function toPlatformRecord(row) {
  const record = {
    id: String(row.id),
    url: row.url,
    clientId: row.client_id,
    name: row.name,
    authenticationEndpoint: row.authentication_endpoint,
    accessTokenEndpoint: row.access_token_endpoint,
    idTokenValidation: row.id_token_validation,
    active: row.active,
    keys: { public: row.public_key, private: row.private_key },
  };
  if (row.authorization_server) record.authorizationServer = row.authorization_server;
  return record;
}

// Ids are BIGSERIAL; anything that is not a positive integer string cannot match a row.
function isId(id) {
  return typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id);
}

class PostgresDatabaseManager {
  constructor(pool) {
    this.pool = pool;
    this.cleanupTimer = null;
  }

  async listen() {
    await this.pool.query('SELECT 1');
    await this.cleanup();
    this.cleanupTimer = setInterval(() => this.cleanup().catch(() => {}), CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  async close() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
    // The pool belongs to src/database, which ends it.
  }

  async cleanup() {
    await this.pool.query(
      `DELETE FROM lti_nonce WHERE created_at < now() - make_interval(secs => $1)`,
      [NONCE_TTL_SECONDS]
    );
    await this.pool.query(
      `DELETE FROM lti_access_token WHERE created_at < now() - make_interval(secs => $1)`,
      [ACCESS_TOKEN_TTL_SECONDS]
    );
    await this.pool.query(
      `DELETE FROM lti_id_token WHERE created_at < now() - make_interval(secs => $1)`,
      [ID_TOKEN_TTL_SECONDS]
    );
  }

  // ---------- platforms ----------

  async getPlatforms(filter = {}) {
    const where = [];
    const params = [];
    if (filter.url !== undefined) {
      params.push(filter.url);
      where.push(`url = $${params.length}`);
    }
    if (filter.name !== undefined) {
      params.push(filter.name);
      where.push(`name = $${params.length}`);
    }
    if (filter.clientId !== undefined) {
      params.push(Array.isArray(filter.clientId) ? filter.clientId : [filter.clientId]);
      where.push(`client_id = ANY($${params.length})`);
    }
    const sql = `SELECT * FROM lti_platform${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id`;
    const { rows } = await this.pool.query(sql, params);
    return rows.map(toPlatformRecord);
  }

  async getPlatformById(id) {
    if (!isId(id)) return undefined;
    const { rows } = await this.pool.query('SELECT * FROM lti_platform WHERE id = $1', [id]);
    return rows[0] ? toPlatformRecord(rows[0]) : undefined;
  }

  async getPlatformByUrlAndClientId(url, clientId) {
    const { rows } = await this.pool.query(
      'SELECT * FROM lti_platform WHERE url = $1 AND client_id = $2',
      [url, clientId]
    );
    return rows[0] ? toPlatformRecord(rows[0]) : undefined;
  }

  async savePlatform(p) {
    const { rows } = await this.pool.query(
      `INSERT INTO lti_platform
         (url, client_id, name, authentication_endpoint, access_token_endpoint,
          authorization_server, id_token_validation, active, public_key, private_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        p.url,
        p.clientId,
        p.name,
        p.authenticationEndpoint,
        p.accessTokenEndpoint,
        p.authorizationServer ?? null,
        JSON.stringify(p.idTokenValidation),
        p.active ?? true,
        p.keys.public,
        p.keys.private,
      ]
    );
    return String(rows[0].id);
  }

  async updatePlatformById(id, fields) {
    if (!isId(id)) return;
    const sets = [];
    const params = [];
    for (const [key, column] of Object.entries(PLATFORM_COLUMNS)) {
      if (fields[key] === undefined) continue;
      const value = key === 'idTokenValidation' ? JSON.stringify(fields[key]) : fields[key];
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    }
    if (fields.keys !== undefined) {
      params.push(fields.keys.public);
      sets.push(`public_key = $${params.length}`);
      params.push(fields.keys.private);
      sets.push(`private_key = $${params.length}`);
    }
    if (sets.length === 0) return;
    params.push(id);
    await this.pool.query(`UPDATE lti_platform SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
  }

  async deletePlatformById(id) {
    if (!isId(id)) return;
    await this.pool.query('DELETE FROM lti_platform WHERE id = $1', [id]);
  }

  // ---------- platform access tokens (AGS / NRPS / deep linking) ----------

  async getAccessToken(platformUrl, clientId, scopes) {
    const { rows } = await this.pool.query(
      `SELECT value, created_at FROM lti_access_token
        WHERE platform_url = $1 AND client_id = $2 AND scopes = $3
          AND created_at > now() - make_interval(secs => $4)`,
      [platformUrl, clientId, scopes, ACCESS_TOKEN_TTL_SECONDS]
    );
    if (!rows[0]) return undefined;
    return { ...rows[0].value, createdAt: rows[0].created_at.getTime() };
  }

  async saveAccessToken(platformUrl, clientId, scopes, token) {
    const { createdAt: _ignored, ...value } = token;
    const { rows } = await this.pool.query(
      `INSERT INTO lti_access_token (platform_url, client_id, scopes, value, created_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (platform_url, client_id, scopes)
       DO UPDATE SET value = EXCLUDED.value, created_at = now()
       RETURNING id`,
      [platformUrl, clientId, scopes, JSON.stringify(value)]
    );
    return String(rows[0].id);
  }

  // ---------- launch id_tokens ----------

  async getIdToken(id) {
    if (!isId(id)) return undefined;
    const { rows } = await this.pool.query(
      `SELECT id, claims FROM lti_id_token
        WHERE id = $1 AND created_at > now() - make_interval(secs => $2)`,
      [id, ID_TOKEN_TTL_SECONDS]
    );
    if (!rows[0]) return undefined;
    return { ...rows[0].claims, id: String(rows[0].id) };
  }

  async saveIdToken(token) {
    const { rows } = await this.pool.query(
      'INSERT INTO lti_id_token (claims) VALUES ($1) RETURNING id',
      [JSON.stringify(token)]
    );
    return String(rows[0].id);
  }

  // ---------- OIDC nonces ----------

  async saveNonce(nonce) {
    await this.pool.query(
      'INSERT INTO lti_nonce (nonce) VALUES ($1) ON CONFLICT (nonce) DO NOTHING',
      [nonce]
    );
    return nonce;
  }

  // True only the first time a still-valid nonce is consumed.
  async consumeNonce(nonce) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM lti_nonce
        WHERE nonce = $1 AND created_at > now() - make_interval(secs => $2)`,
      [nonce, NONCE_TTL_SECONDS]
    );
    return rowCount > 0;
  }
}

module.exports = { PostgresDatabaseManager };
