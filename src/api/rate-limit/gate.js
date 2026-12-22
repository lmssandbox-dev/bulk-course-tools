'use strict';

// The request budget shared by every instance, kept in api_rate_limit.
//
// Limits: 8 requests in flight in total, 4 of them for ordinary routes; 30,000 credits per minute;
// a pause after HTTP 429 or when Brightspace reports 10,000 credits or fewer.
//
// Reserving is one UPDATE of one row, so it is atomic and holds nothing between statements.

const { createHash, randomUUID } = require('node:crypto');

const LIMIT = 4;
const ELEVATED_LIMIT = 8;
const BUDGET = 30000;
const WINDOW_MS = 60000;
const PERMIT_MS = 45000; // longer than any request timeout: a lost permit frees itself
const DEFAULT_COST = 125; // until a route has reported its real cost
const LOCAL_RESERVATIONS = 2;

const rateLimitKey = (baseUrl, clientId) => createHash('sha256').update(`${new URL(baseUrl).origin}|${clientId}`).digest('hex');

const RESERVE = `
WITH cost AS (
  SELECT GREATEST(1, COALESCE((SELECT max_cost FROM api_route_cost WHERE key = $1 AND route = $2), ${DEFAULT_COST})) AS value
)
UPDATE api_rate_limit g SET
  permits = (SELECT COALESCE(jsonb_agg(p), '[]') FROM jsonb_array_elements(g.permits) p WHERE (p->>'until')::bigint > $3)
            || jsonb_build_array(jsonb_build_object('token', $4::text, 'until', $3 + ${PERMIT_MS}, 'elevated', $5::boolean)),
  next_at = $3 + GREATEST(20, ceil(cost.value * 2)::bigint, g.adaptive_spacing),
  budget_start = CASE WHEN g.budget_start <= $3 - ${WINDOW_MS} THEN $3 ELSE g.budget_start END,
  budget_used = CASE WHEN g.budget_start <= $3 - ${WINDOW_MS} THEN 0 ELSE g.budget_used END + cost.value
FROM cost
WHERE g.key = $1 AND g.next_at <= $3 AND g.pause_until <= $3
  AND (SELECT count(*) FROM jsonb_array_elements(g.permits) p WHERE (p->>'until')::bigint > $3) < ${ELEVATED_LIMIT}
  AND ($5::boolean OR (SELECT count(*) FROM jsonb_array_elements(g.permits) p
        WHERE (p->>'until')::bigint > $3 AND NOT (p->>'elevated')::boolean) < ${LIMIT})
  AND CASE WHEN g.budget_start <= $3 - ${WINDOW_MS} THEN 0 ELSE g.budget_used END + cost.value <= ${BUDGET}
RETURNING g.next_at, g.budget_start, cost.value AS cost`;

// Frees the permit, replaces the estimated cost with the real one, and records the route.
// Nothing is changed when the permit is already gone, so repeating a completion is safe.
const COMPLETE = `
WITH freed AS (
  UPDATE api_rate_limit g SET
    permits = (SELECT COALESCE(jsonb_agg(p), '[]') FROM jsonb_array_elements(g.permits) p WHERE p->>'token' <> $3),
    budget_used = CASE WHEN $4::float8 IS NOT NULL AND g.budget_start = $6 AND $6 + ${WINDOW_MS} > $7
                       THEN GREATEST(0, g.budget_used + $4::float8 - $5::float8) ELSE g.budget_used END,
    adaptive_spacing = $8,
    pause_until = GREATEST(g.pause_until, $9::bigint),
    last_remaining_credits = COALESCE($10::float8, g.last_remaining_credits),
    last_reset_ms = $11,
    rate_limit_responses = g.rate_limit_responses + $12::int
  WHERE g.key = $1 AND g.permits @> jsonb_build_array(jsonb_build_object('token', $3::text))
  RETURNING 1
)
INSERT INTO api_route_cost AS r (key, route, max_cost, total_credits, requests, total_latency_ms, max_latency_ms, total_wait_ms)
SELECT $1, $2, $4::float8, COALESCE($4::float8, 0), 1, $13::bigint, $13::bigint, $14::bigint FROM freed
ON CONFLICT (key, route) DO UPDATE SET
  max_cost = GREATEST(r.max_cost, EXCLUDED.max_cost),
  total_credits = r.total_credits + EXCLUDED.total_credits,
  requests = r.requests + 1,
  total_latency_ms = r.total_latency_ms + EXCLUDED.total_latency_ms,
  max_latency_ms = GREATEST(r.max_latency_ms, EXCLUDED.max_latency_ms),
  total_wait_ms = r.total_wait_ms + EXCLUDED.total_wait_ms,
  last_seen_at = now()`;

function createGate({ database, key, now = Date.now }) {
  let ready;
  let notBefore = 0; // pacing known locally: avoids asking the database before it can say yes
  const slotRetryAt = { ordinary: 0, elevated: 0 };
  let slotWait = 250;
  let reserving = 0;
  const waiting = [];

  const initialize = () => {
    ready ??= database.query('INSERT INTO api_rate_limit (key, budget_start) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, now()])
      .catch(error => { ready = null; throw error; });
    return ready;
  };

  async function attempt(route, elevated) {
    const kind = elevated ? 'elevated' : 'ordinary';
    const deferred = Math.max(notBefore, slotRetryAt[kind]) - now();
    if (deferred > 0) return { wait: deferred };
    await initialize();
    const time = now(), token = randomUUID();
    const { rows: [granted] } = await database.query(RESERVE, [key, route, time, token, elevated]);
    if (granted) {
      notBefore = Math.max(notBefore, granted.next_at);
      slotWait = 250;
      return { token, reservedCost: granted.cost, budgetStart: granted.budget_start };
    }
    const { rows: [row] } = await database.query(
      `SELECT g.permits, g.next_at, g.pause_until, g.budget_start, g.budget_used,
              GREATEST(1, COALESCE(c.max_cost, ${DEFAULT_COST})) AS cost
         FROM api_rate_limit g LEFT JOIN api_route_cost c ON c.key = g.key AND c.route = $2 WHERE g.key = $1`, [key, route]);
    if (!row) { ready = null; return { wait: 20 }; }
    if (row.cost > BUDGET) throw new Error('Observed API cost exceeds the application budget');
    const current = now(), windowEnd = row.budget_start + WINDOW_MS;
    notBefore = Math.max(notBefore, row.next_at, row.pause_until, windowEnd > current && row.budget_used + row.cost > BUDGET ? windowEnd : 0);
    const active = row.permits.filter(p => p.until > current);
    if (active.length >= ELEVATED_LIMIT || (!elevated && active.filter(p => !p.elevated).length >= LIMIT)) {
      slotRetryAt[kind] = current + slotWait;
      slotWait = Math.min(1000, slotWait * 2);
    }
    return { wait: Math.max(20, Math.max(notBefore, slotRetryAt[kind]) - current) };
  }

  return {
    // Resolves with { token, ... } when the request may start, or { wait } in milliseconds.
    async reserve(route, { elevated = false } = {}) {
      if (reserving >= LOCAL_RESERVATIONS) await new Promise(resolve => waiting.push(resolve));
      else reserving++;
      try { return await attempt(route, elevated); }
      finally { const next = waiting.shift(); if (next) next(); else reserving--; }
    },
    async complete(permit, sample) {
      const time = now(), pauseUntil = sample.pauseMs ? time + sample.pauseMs + 1000 : 0;
      notBefore = Math.max(notBefore, pauseUntil); // holds even if the database cannot be told
      slotRetryAt.ordinary = slotRetryAt.elevated = 0;
      slotWait = 250;
      const values = [key, sample.route, permit.token, sample.cost ?? null, permit.reservedCost, permit.budgetStart, time,
        Math.round(sample.adaptiveSpacing || 0), Math.round(pauseUntil), sample.remaining ?? null, Math.round(sample.resetMs || 0), sample.status === 429 ? 1 : 0,
        Math.max(0, Math.round(sample.latencyMs || 0)), Math.max(0, Math.round(sample.waitMs || 0))];
      try { await database.query(COMPLETE, values); } catch { await database.query(COMPLETE, values); }
    },
  };
}

module.exports = { createGate, rateLimitKey, LIMIT, ELEVATED_LIMIT, BUDGET };
