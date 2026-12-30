'use strict';

// Puts the modules together. Each module knows only what it is given here:
//
//   database ── lti            who is asking
//      │
//      ├────── api            calls to Brightspace
//      │        └── course-codes   finds courses by their code
//      ├────── jobs           stores and runs the work of every tool
//      │        └── tools     course-creator, course-copy, course-deployer, activity-dates
//      └────── reports        built from the saved jobs

const path = require('node:path');
const { createHash } = require('node:crypto');
const axios = require('axios');
const express = require('express');
const { createDatabase } = require('./database');
const { createLti } = require('./lti');
const { createApi } = require('./api');
const { createCourseCodes } = require('./course-codes');
const { createJobStore } = require('./jobs/store');
const { createJobEngine } = require('./jobs/engine');
const { createJobRoutes } = require('./jobs/routes');
const { createTools } = require('./tools');
const { createTicker } = require('./shared/ticker');
const { logFailure } = require('./shared/log');

const SCHEMAS = ['lti', 'api', 'jobs', 'tools/course-deployer'].map(folder => path.join(__dirname, folder, 'schema.sql'));
const MINUTE = 60 * 1000;

// "http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor" -> "instructor"
const roleName = role => role.split(/[#/]/).pop().toLowerCase();

function requireRole(allowed) {
  return (req, res, next) => {
    if (!allowed.length || req.lti.user.roles.some(role => allowed.includes(roleName(role)))) return next();
    res.status(403).json({ error: 'role_not_allowed', message: 'Your role in this course cannot use these tools.' });
  };
}

// http: stands in for axios in tests.
async function createApp(config, { http = axios } = {}) {
  const database = createDatabase(config.database);
  await database.applySchema(SCHEMAS);

  const lti = createLti(config.lti, database);
  const api = createApi(config.api, { database, http });
  const courseCodes = createCourseCodes({ api: api.client, lpRoot: api.lpRoot });

  const jobStore = createJobStore({ database, namespace: createHash('sha256').update(config.lti.platform.url).digest('hex') });
  const tools = createTools({ api, courseCodes, database, jobStore, onCopyCheck: () => tickers.copyCheck.wake() });
  const engine = createJobEngine({ store: jobStore, tools: Object.fromEntries(Object.values(tools).map(tool => [tool.id, tool.jobs])), onWork: () => tickers.jobs.wake() });

  const tickers = {
    jobs: createTicker({ name: 'jobs', run: async () => { const worked = await engine.tick(); if (!worked) return false; tickers.copyCheck.wake(); return true; }, activeMs: 2000, idleMs: 30 * MINUTE }),
    copyCheck: createTicker({ name: 'copy_check', run: () => tools['course-deployer'].copyMonitor.tick(), activeMs: 2000, idleMs: 30 * MINUTE, settleMs: 0 }),
    apiHealth: createTicker({ name: 'api_health', run: async () => { await api.health.tick(); return false; }, activeMs: MINUTE, idleMs: 60 * MINUTE, settleMs: 0 }),
  };

  const { app } = lti;
  // No database: Render asks often, and Neon must be able to sleep. Any site may read the answer, because the
  // waiting page in Brightspace asks here until the app is awake; it says nothing but "ok".
  app.get('/health', (_req, res) => res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }).json({ ok: true }));
  app.get('/health/database', async (_req, res) => {
    try { await database.query('SELECT 1'); res.json({ ok: true }); } catch { res.status(503).json({ ok: false }); }
  });
  app.get('/d2l-api/jwks', (_req, res) => res.json(api.oauth.jwks()));
  app.use('/app', express.static(path.join(__dirname, 'web/public'), { extensions: ['html'] }));

  const routes = express.Router();
  routes.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  routes.use(lti.requireLaunch, requireRole(config.allowedRoles));
  routes.get('/context', (req, res) => res.json({ user: { name: req.lti.user.name }, locale: req.lti.launch.locale, returnUrl: req.lti.launch.returnUrl, apiConfigured: api.configured }));
  routes.get('/copy-history', async (_req, res) => {
    try { res.json({ url: api.configured ? await api.copyHistoryUrl() : null }); } catch (error) { logFailure('copy_history_link', error); res.json({ url: null }); } // the pages work without the link
  });
  routes.use(createJobRoutes({ engine, store: jobStore, tools }));
  routes.get('/api-health', async (_req, res) => res.json(await api.health.getLatest()));
  routes.post('/api-health/check', async (_req, res) => {
    const result = await api.health.checkNow();
    res.status(result.state === 'already_running' ? 409 : 200).json(result);
  });
  routes.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  routes.use((error, req, res, _next) => {
    if (error.type === 'entity.too.large') error = Object.assign(new Error('The CSV file is larger than 5 MB. Split it into smaller files.'), { status: 413, code: 'file_too_large', expose: true });
    if (error.expose && error.status) return res.status(error.status).json({ error: error.code ?? 'bad_request', message: error.message });
    logFailure('request_failed', error, { action: req.method });
    if (error.persistenceFailure) return res.status(503).json({ error: 'storage_unavailable', message: 'The database did not answer. Nothing was lost; try again in a moment.' });
    res.status(500).json({ error: 'unexpected', message: 'Something went wrong. Try again.' });
  });
  app.use('/app/api', routes);

  return {
    app, database, api, jobStore, tools, engine, tickers,
    async start() {
      await lti.start();
      if (!config.allowedRoles.length) console.warn('[app] D2L_API_ALLOWED_ROLES is empty: everyone who can launch the tool can use it.');
      if (!api.configured) { console.warn('[app] D2L_CLIENT_ID or D2L_PRIVATE_KEY is missing: the tools stay unavailable. Register /d2l-api/jwks in Brightspace first.'); return; }
      for (const ticker of Object.values(tickers)) ticker.start();
    },
    // Lets the current step finish. A longer job is continued by the next start.
    async stop({ waitMs = 5000 } = {}) {
      const stopping = Promise.all(Object.values(tickers).map(ticker => ticker.stop()));
      await Promise.race([stopping, new Promise(resolve => setTimeout(resolve, waitMs).unref())]);
      await lti.stop();
      await database.close();
    },
  };
}

module.exports = { createApp, SCHEMAS };
