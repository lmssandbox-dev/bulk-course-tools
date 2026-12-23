'use strict';

// An axios-shaped transport for the Brightspace site that asks the gate before every request.
// Only an explicit HTTP 429 is retried here: a timeout may mean the write went through.

const { logFailure } = require('../../shared/log');
const { LIMIT, ELEVATED_LIMIT } = require('./gate');

// Routes that may use all eight slots: code lookups, copies, deployments, and reading and dating activities.
const ELEVATED = [
  ['GET', /^\/d2l\/api\/lp\/[^/]+\/orgstructure\/$/, url => Boolean(url.searchParams.get('exactOrgUnitCode'))],
  ['POST', /^\/d2l\/api\/le\/[^/]+\/import\/[1-9]\d*\/copy\/$/],
  ['GET', /^\/d2l\/api\/le\/[^/]+\/import\/[1-9]\d*\/copy\/[^/]+$/],
  ['GET', /^\/d2l\/api\/(?:lp\/[^/]+\/(?:courses\/[1-9]\d*|orgstructure\/[1-9]\d*|sourceCourses\/[1-9]\d*\/reofferedCourses)|le\/[^/]+\/ccb\/logs)$/],
  ['PUT', /^\/d2l\/api\/lp\/[^/]+\/courses\/[1-9]\d*$/],
  ['POST', /^\/d2l\/api\/lp\/[^/]+\/sourceCourses\/[1-9]\d*\/deploy$/],
  ['GET', /^\/d2l\/api\/le\/[^/]+\/[1-9]\d*\/(?:dropbox\/folders\/|quizzes\/|discussions\/forums\/|discussions\/forums\/[1-9]\d*\/topics\/)$/],
  ...['GET', 'PUT'].map(method => [method, /^\/d2l\/api\/le\/[^/]+\/[1-9]\d*\/(?:dropbox\/folders|quizzes|discussions\/forums\/[1-9]\d*\/topics)\/[1-9]\d*$/]),
];
const isElevated = (method, url) => ELEVATED.some(([m, path, extra]) => m === method && path.test(url.pathname) && (!extra || extra(url)));

// Ids and copy tokens are removed, so a route can be stored and logged.
const routeOf = (method, url) => `${method} ${url.pathname.replace(/(\/copy\/)[^/]+$/, '$1:token').replace(/\/\d+(?=\/|$)/g, '/:id')}`;

function milliseconds(value, now) {
  if (value == null) return 0;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return n * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

function createRateLimitedHttp({ http, gate, baseUrl, now = Date.now, delay = ms => new Promise(r => setTimeout(r, ms)), maxRetries = 5 }) {
  const origin = new URL(baseUrl).origin;
  let active = 0, ordinaryActive = 0;
  const queue = [];

  function drain() {
    for (let i = 0; i < queue.length && active < ELEVATED_LIMIT;) {
      const entry = queue[i];
      if (!entry.elevated && ordinaryActive >= LIMIT) { i++; continue; }
      queue.splice(i, 1);
      active++;
      if (!entry.elevated) ordinaryActive++;
      entry.resolve();
    }
  }

  async function run(config, method, url, elevated) {
    const route = routeOf(method, url);
    for (let attempt = 0; ; attempt++) {
      const queuedAt = now();
      let permit;
      while (!(permit = await gate.reserve(route, { elevated })).token) await delay(permit.wait);
      const startedAt = now();
      let response, error;
      try { response = await http({ ...config, timeout: Math.min(config.timeout || 15000, 30000), maxRedirects: 0 }); } catch (e) { error = e; }
      const headers = (response ?? error?.response)?.headers ?? {};
      const read = name => headers.get?.(name) ?? headers[name] ?? Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
      const status = error?.response?.status ?? response?.status;
      const resetMs = Math.max(milliseconds(read('retry-after'), now()), milliseconds(read('x-rate-limit-reset'), now()));
      const cost = Number(read('x-request-cost') ?? NaN), remaining = Number(read('x-rate-limit-remaining') ?? NaN);
      const known = Number.isFinite(cost) && cost >= 0;
      const pauseMs = status === 429 || (Number.isFinite(remaining) && remaining <= Math.max(10000, known ? cost : 125)) ? Math.max(60000, resetMs) : 0;
      try {
        await gate.complete(permit, {
          route, status, resetMs, pauseMs, cost: known ? cost : null, remaining: Number.isFinite(remaining) ? remaining : null,
          latencyMs: now() - startedAt, waitMs: startedAt - queuedAt,
          adaptiveSpacing: known && remaining > 10000 && resetMs > 0 ? Math.ceil(cost * resetMs / (remaining - 10000)) : 0,
        });
      } catch (e) {
        // Brightspace has already answered. Losing the accounting must not turn a known outcome
        // into an unknown one; the permit expires by itself.
        logFailure('api_rate_limit_completion_failed', e);
      }
      if (!error) return response;
      if (status !== 429 || attempt >= maxRetries) throw error;
    }
  }

  return async config => {
    const url = new URL(config.url), method = String(config.method || 'GET').toUpperCase();
    if (url.origin !== origin || !url.pathname.startsWith('/d2l/api/')) throw new Error('Rate-limited transport only accepts tenant API URLs');
    const elevated = isElevated(method, url);
    await new Promise(resolve => { queue.push({ elevated, resolve }); drain(); });
    try { return await run(config, method, url, elevated); }
    finally { active--; if (!elevated) ordinaryActive--; drain(); }
  };
}

module.exports = { createRateLimitedHttp, isElevated, routeOf };
