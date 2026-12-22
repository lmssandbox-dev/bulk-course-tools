'use strict';

// The org library in PostgreSQL (org_library_*).
//
// A synchronization writes a new generation next to the published one and switches to it in one
// statement, so a job never reads a half-loaded library.

const { createHash, randomUUID } = require('node:crypto');
const { toJson } = require('../database');
const { LIVE_TTL_MS } = require('./resolver');

const LEASE_MS = 120000;
const DAY_MS = 86400000;
// Older than this, the library is not trusted alone: the synchronization is off or keeps failing.
const TRUST_MS = 3 * DAY_MS;
const hash = text => createHash('sha256').update(text).digest('hex');

// Live answers win over the data set until the data set has something newer.
function mergeMatches(code, base, overlay, byId, fullAt) {
  if (!overlay || overlay.verifiedAt <= fullAt) return base.filter(r => r.Code === code);
  const records = new Map();
  for (const record of overlay.matches) {
    const newer = byId.get(record.Identifier);
    if (newer && newer.observedAt > overlay.verifiedAt) { if (newer.Code === code) records.set(newer.Identifier, newer); }
    else records.set(record.Identifier, record);
  }
  for (const record of base) if (record.observedAt > overlay.verifiedAt && record.Code === code) records.set(record.Identifier, record);
  return [...records.values()];
}

const fromRow = row => row && {
  ...row.summary,
  generation: row.generation, fullAt: row.full_at, asOf: row.as_of, liveInvalidBefore: row.live_invalid_before,
  status: row.status, leaseUntil: row.lease_until, nextRunAt: row.next_run_at, startedAt: row.started_at, finishedAt: row.finished_at,
  manualRequested: row.manual_requested, manualRequestedAt: row.manual_requested_at, lastError: row.last_error,
};

function createOrgLibraryStore({ database, namespace, now = Date.now }) {
  const ensureState = () => database.query('INSERT INTO org_library_state (namespace) VALUES ($1) ON CONFLICT DO NOTHING', [namespace]);
  const readState = async (db = database) => fromRow((await db.query('SELECT * FROM org_library_state WHERE namespace = $1', [namespace])).rows[0]);

  const store = {
    status: () => readState(),

    // ---------- lookups ----------

    // Returns Map(code -> records) with
    //   safeCodes     codes checked live a moment ago: they need no other check
    //   libraryCodes  codes with exactly one, current match in a recent library: the resolver still
    //                 makes sure that no newer course has the same code
    //   newestIds     the newest current org units of the library, newest first, for that check
    // Missing, repeated, deleted and unclear codes are in neither set, and are checked live.
    lookup: codes => database.transaction(async db => {
      const found = new Map(), safeCodes = new Set(), libraryCodes = new Set(), state = await readState(db);
      Object.assign(found, { safeCodes, libraryCodes, newestIds: [] });
      if (!codes.length) return found;
      const { rows: overlays } = await db.query(
        'SELECT code, matches, verified_at AS "verifiedAt" FROM org_library_live WHERE namespace = $1 AND code_hash = ANY($2) AND verified_at > $3',
        [namespace, codes.map(hash), Math.max(state?.liveInvalidBefore ?? 0, state?.fullAt ?? 0, now() - LIVE_TTL_MS)]);
      const ids = overlays.flatMap(o => o.matches.map(r => r.Identifier));
      const records = state?.generation ? (await db.query(
        `SELECT record FROM org_library_unit WHERE namespace = $1 AND generation = $2 AND code = ANY($3)
         UNION SELECT record FROM org_library_unit WHERE namespace = $1 AND generation = $2 AND identifier = ANY($4)`,
        [namespace, state.generation, codes, ids])).rows.map(row => row.record) : [];
      const { rows: created } = await db.query(
        `SELECT identifier, code, name, created_at FROM org_library_created WHERE namespace = $1 AND code = ANY($2) AND status = 'ready'`, [namespace, codes]);

      const byId = new Map(records.map(r => [r.Identifier, r])), byCode = Map.groupBy(records, r => r.Code);
      const live = new Map(overlays.map(o => [o.code, o])), createdByCode = Map.groupBy(created, r => r.code);
      for (const code of codes) {
        const overlay = live.get(code);
        const matches = new Map(mergeMatches(code, byCode.get(code) ?? [], overlay, byId, state?.fullAt ?? 0).map(r => [r.Identifier, r]));
        for (const row of createdByCode.get(code) ?? []) {
          const known = byId.get(row.identifier);
          matches.set(row.identifier, known && known.observedAt > row.created_at ? known : {
            Identifier: row.identifier, Code: row.code, Name: row.name, Type: { Code: 'Source Course' },
            lifecycle: 'current', deleted: false, observedAt: row.created_at, provenance: 'creation',
          });
        }
        if (matches.size) found.set(code, [...matches.values()]);
        const [only] = matches.values();
        const trusted = matches.size === 1 && only.lifecycle === 'current' && now() - Math.max(state?.asOf ?? 0, only.observedAt ?? 0) <= TRUST_MS;
        if (overlay) safeCodes.add(code);
        else if (trusted) libraryCodes.add(code);
      }
      if (libraryCodes.size && state?.generation) {
        found.newestIds = (await db.query(
          `SELECT identifier FROM org_library_unit WHERE namespace = $1 AND generation = $2 AND record->>'lifecycle' = 'current'
            ORDER BY identifier::numeric DESC LIMIT 6`, [namespace, state.generation])).rows.map(row => row.identifier);
      }
      return found;
    }, { readOnly: true }),

    async lookupByIds(identifiers) {
      const { rows } = await database.query(
        `SELECT u.identifier, u.record FROM org_library_unit u JOIN org_library_state s ON s.namespace = u.namespace AND s.generation = u.generation
          WHERE u.namespace = $1 AND u.identifier = ANY($2)`, [namespace, [...new Set(identifiers.map(String))]]);
      return new Map(rows.map(row => [row.identifier, row.record]));
    },

    async remember(code, matches, verifiedAt) {
      await database.query(
        `INSERT INTO org_library_live AS l (namespace, code_hash, code, matches, verified_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (namespace, code_hash) DO UPDATE SET matches = EXCLUDED.matches, verified_at = EXCLUDED.verified_at WHERE l.verified_at <= EXCLUDED.verified_at`,
        [namespace, hash(code), code, toJson(matches), verifiedAt]);
    },

    async registerCreated({ Identifier, Name, Code, createdAt, provenance }) {
      await database.query(
        `INSERT INTO org_library_created (namespace, identifier, code, name, created_at, provenance) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
        [namespace, String(Identifier), String(Code), String(Name), Number(createdAt) || now(), String(provenance || 'course-creator')]);
    },

    // ---------- synchronization ----------

    async requestSync() {
      await ensureState();
      const { rowCount } = await database.query(
        `UPDATE org_library_state SET manual_requested = true, manual_requested_at = $2, next_run_at = 0
          WHERE namespace = $1 AND lease_until <= $2 AND (manual_requested_at IS NULL OR manual_requested_at <= $2 - 60000)`, [namespace, now()]);
      if (rowCount) return 'queued';
      const state = await readState();
      return state.leaseUntil > now() || state.manualRequested ? 'running' : 'cooldown';
    },
    async claim(force = false) {
      await ensureState();
      const token = randomUUID();
      const { rowCount } = await database.query(
        `UPDATE org_library_state SET token = $2, lease_until = $3::bigint + ${LEASE_MS}, started_at = $3, status = 'running'
          WHERE namespace = $1 AND lease_until <= $3 AND ($4 OR next_run_at <= $3)`, [namespace, token, now(), force]);
      return rowCount ? token : null;
    },
    async renew(token) {
      const { rowCount } = await database.query(
        `UPDATE org_library_state SET lease_until = $3::bigint + ${LEASE_MS} WHERE namespace = $1 AND token = $2 AND lease_until > $3`, [namespace, token, now()]);
      if (!rowCount) throw Object.assign(new Error('Sync lease lost'), { code: 'ORG_LIBRARY_LEASE_LOST' });
    },
    async stage(generation, records) {
      if (!records.length) return;
      await database.query(
        `INSERT INTO org_library_unit (namespace, generation, identifier, code, record)
         SELECT $1, $2, r.identifier, r.code, r.record::jsonb FROM unnest($3::text[], $4::text[], $5::text[]) AS r (identifier, code, record)
         ON CONFLICT (namespace, generation, identifier) DO UPDATE SET code = EXCLUDED.code, record = EXCLUDED.record`,
        [namespace, generation, records.map(r => r.Identifier), records.map(r => String(r.Code ?? '').replaceAll('\0', '')), records.map(toJson)]);
    },
    async remove(generation, identifiers) {
      if (identifiers.length) await database.query('DELETE FROM org_library_unit WHERE namespace = $1 AND generation = $2 AND identifier = ANY($3)', [namespace, generation, identifiers]);
    },
    async clone(source, generation, check = async () => {}) {
      if (source === generation) throw new Error('Directory staging must be separate');
      await check();
      await database.query(
        `INSERT INTO org_library_unit (namespace, generation, identifier, code, record)
         SELECT namespace, $3, identifier, code, record FROM org_library_unit WHERE namespace = $1 AND generation = $2`, [namespace, source, generation]);
      await check();
    },
    publish: (token, generation, fullAt, asOf, { liveInvalidBefore = asOf, ...summary }) => database.transaction(async db => {
      const { rowCount } = await db.query(
        `UPDATE org_library_state SET generation = $3, full_at = $4, as_of = $5, live_invalid_before = $6, summary = $7,
                retired = CASE WHEN generation IS NULL OR generation = $3 THEN retired
                               ELSE retired || jsonb_build_array(jsonb_build_object('generation', generation, 'retiredAt', $8::bigint)) END
          WHERE namespace = $1 AND token = $2 AND lease_until > $8::bigint AND (as_of IS NULL OR as_of <= $5)`,
        [namespace, token, generation, fullAt, asOf, liveInvalidBefore, toJson(summary), now()]);
      if (!rowCount) throw Object.assign(new Error('Snapshot not published'), { code: 'ORG_LIBRARY_PUBLISH_REJECTED' });
      // The data set now knows these courses, or shows that they are gone.
      await db.query(
        `UPDATE org_library_created c SET status = 'superseded', superseded_by = 'dataset' FROM org_library_unit u
          WHERE c.namespace = $1 AND c.status = 'ready' AND u.namespace = $1 AND u.generation = $2 AND u.identifier = c.identifier
            AND (u.record->>'observedAt')::bigint > c.created_at`, [namespace, generation]);
      await db.query(
        `UPDATE org_library_created c SET status = 'superseded', superseded_by = 'authoritative-absence'
          WHERE c.namespace = $1 AND c.status = 'ready' AND c.created_at < $3
            AND NOT EXISTS (SELECT 1 FROM org_library_unit u WHERE u.namespace = $1 AND u.generation = $2 AND u.identifier = c.identifier)`, [namespace, generation, asOf]);
    }),
    async finish(token, nextRunAt, error) {
      const status = error?.status ?? error?.response?.status;
      const failure = error ? {
        name: /^[A-Za-z0-9_]{1,80}$/.test(error.name || '') ? error.name : 'Error',
        code: /^[A-Za-z0-9_:-]{1,100}$/.test(String(error.code || '')) ? String(error.code) : '',
        status: Number.isInteger(status) ? status : null,
      } : null;
      await database.query(
        `UPDATE org_library_state SET status = $3, last_error = $4, finished_at = $5, next_run_at = $6, lease_until = 0, token = NULL, manual_requested = false
          WHERE namespace = $1 AND token = $2`, [namespace, token, error ? 'failed' : 'ready', failure && toJson(failure), now(), nextRunAt]);
    },
    // A replaced generation stays for a day, because a running job may still read it.
    async cleanup() {
      const cutoff = now() - DAY_MS;
      await database.transaction(async db => {
        const { rows: [state] } = await db.query(
          `UPDATE org_library_state SET retired = (SELECT COALESCE(jsonb_agg(r), '[]') FROM jsonb_array_elements(retired) r WHERE (r->>'retiredAt')::bigint >= $2)
            WHERE namespace = $1 RETURNING generation, retired, live_invalid_before, full_at`, [namespace, cutoff]);
        const keep = [state.generation, ...state.retired.map(r => r.generation)].filter(Boolean);
        await db.query('DELETE FROM org_library_unit WHERE namespace = $1 AND generation <> ALL($2::uuid[]) AND staged_at < $3', [namespace, keep, new Date(cutoff)]);
        await db.query('DELETE FROM org_library_live WHERE namespace = $1 AND verified_at <= $2', [namespace, Math.max(state.full_at ?? 0, state.live_invalid_before, now() - LIVE_TTL_MS)]);
      });
    },
    async discard(generation) {
      await database.query(
        `DELETE FROM org_library_unit WHERE namespace = $1 AND generation = $2
           AND NOT EXISTS (SELECT 1 FROM org_library_state WHERE namespace = $1 AND generation = $2)`, [namespace, generation]);
    },
  };
  return store;
}

module.exports = { createOrgLibraryStore, mergeMatches };
