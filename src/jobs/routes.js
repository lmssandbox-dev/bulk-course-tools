'use strict';

// The jobs API the pages use, under /app/api. The same routes serve every tool:
//
//   GET  /tools                               the tools, and whether each can be used
//   GET  /jobs?tool=&status=&file=            one list across the tools
//   POST /tools/:tool/jobs                    upload a CSV and prepare a preview
//   GET  /tools/:tool/jobs/:id                status and progress, for polling
//   GET  /tools/:tool/jobs/:id/items/:list    rows, courses or tasks, in pages
//   GET  /tools/:tool/jobs/:id/results       the lines a page shows, by group, in pages
//   GET  /tools/:tool/jobs/:id/retry         the rows to correct, as a CSV to upload again
//   GET  /tools/:tool/jobs/:id/previous      the values the job replaces, as a CSV to upload again
//   POST /tools/:tool/jobs/:id/:action        confirm, cancel, or an action of the tool
//   GET  /tools/:tool/jobs/:id/report         CSV report; only=failed for the rows to look at
//
// A job is visible only to the person who made it.

const express = require('express');
const { createHash } = require('node:crypto');
const { upload } = require('./upload');
const { jobProgress } = require('./progress');
const { createAutoCheck, settled } = require('./auto-check');
const { createResults } = require('./results');
const { LISTS } = require('./store');
const { buildReport, LANGUAGES } = require('../reports');

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const INPUT_ERRORS = ['INVALID_CSV', 'INVALID_DATES', 'INVALID_DATE', 'INVALID_ACTIVITY_TYPES', 'INVALID_SCHEDULING_RULES', 'INVALID_SCHEDULING_MODE'];
const PRIVATE = new Set(['owner', 'namespace', 'worker', 'createdBy', 'performance', 'failures', ...LISTS]);

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code, expose: true });
const ownerOf = lti => createHash('sha256').update(JSON.stringify([lti.platform.url, lti.platform.deploymentId, lti.user.id])).digest('hex');
const text = value => (typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, 256) : '');
const identityOf = lti => ({ fullName: text(lti.user.name), orgDefinedId: text(lti.brightspace.orgDefinedId), email: text(lti.user.email) });
const whole = (value, fallback, max) => (/^\d{1,9}$/.test(String(value ?? '')) ? Math.min(max, Number(value)) : fallback);
const said = value => value === true || value === 'yes' || value === 'true';

function createJobRoutes({ engine, store, tools, now = Date.now }) {
  const routes = express.Router(), results = createResults({ store }), autoCheck = createAutoCheck({ store, engine, tools, now });

  function present(saved) {
    const job = settled(saved), tool = tools[job.tool], view = Object.fromEntries(Object.entries(job).filter(([key]) => !PRIVATE.has(key) && !/^(step\d|copyStep|copyCheck|deploymentStep)/.test(key)));
    for (const key of ['createdAt', 'updatedAt', 'confirmedAt', 'expiresAt', 'cancelRequestedAt']) if (view[key]) view[key] = new Date(view[key]).toISOString();
    return { ...view, expired: job.status === 'ready' && job.expiresAt <= now(), progress: jobProgress(job, tool, now()) };
  }
  const statusOf = async (id, owner) => {
    const job = await store.getStatus(id, owner);
    return { ...present(job), ...await tools[job.tool].extraStatus?.(job) };
  };

  routes.param('tool', (req, _res, next, name) => {
    if (!Object.hasOwn(tools, name)) return next(refuse(404, 'unknown_tool', 'Unknown tool.'));
    req.tool = tools[name];
    next();
  });
  // Another person's job answers exactly like one that does not exist.
  async function findJob(req, _res, next) {
    const job = UUID.test(req.params.id) ? await store.getStatus(req.params.id, ownerOf(req.lti)) : null;
    if (!job || job.tool !== req.tool.id) throw refuse(404, 'job_not_found', 'Job not found.');
    req.job = job;
    next();
  }

  routes.get('/tools', (_req, res) => res.json({
    tools: Object.values(tools).map(tool => ({ id: tool.id, enabled: tool.enabled(), csvHeaders: tool.csvHeaders, confirmation: tool.confirmation, actions: Object.keys(tool.actions), ...(tool.options ?? {}) })),
  }));

  routes.get('/jobs', async (req, res) => {
    const { tool, status, file } = req.query;
    const { total, jobs } = await store.list(ownerOf(req.lti), {
      tool: typeof tool === 'string' && Object.hasOwn(tools, tool) ? tool : undefined,
      status: typeof status === 'string' && status ? status.split(',') : undefined,
      fileName: typeof file === 'string' ? file.replaceAll('\0', '').slice(0, 255) : undefined,
      offset: whole(req.query.offset, 0, 1e6), limit: whole(req.query.limit, 25, 100) || 25,
    });
    res.json({ total, jobs: await Promise.all(jobs.map(async job => ({ ...present(job), ...await tools[job.tool].extraStatus?.(job) }))) });
    autoCheck(jobs);
  });

  routes.post('/tools/:tool/jobs', ...upload, async (req, res) => {
    let job;
    try {
      job = await engine.create(req.tool.id, { owner: ownerOf(req.lti), createdBy: identityOf(req.lti), ...req.upload });
    } catch (error) {
      if (INPUT_ERRORS.includes(error.code)) throw refuse(400, error.code, error.message);
      throw error;
    }
    res.status(201).json(present(job));
  });

  routes.get('/tools/:tool/jobs/:id', findJob, async (req, res) => {
    res.json({ ...present(req.job), ...await req.tool.extraStatus?.(req.job) });
    autoCheck([req.job]);
  });

  routes.get('/tools/:tool/jobs/:id/items/:list', findJob, async (req, res) => {
    if (!LISTS.includes(req.params.list)) throw refuse(404, 'unknown_list', 'Unknown list.');
    const { offset, limit, status } = req.query;
    res.json(await store.items(req.job.id, req.job.owner, req.params.list, {
      offset: whole(offset, 0, 1e6), limit: whole(limit, 50, 500) || 50, status: typeof status === 'string' && status ? status.replaceAll('\0', '') : undefined,
    }));
  });

  routes.get('/tools/:tool/jobs/:id/results', findJob, async (req, res) => {
    const { offset, limit, group, kind } = req.query;
    res.json(await results.page(req.job, req.tool, { group: typeof group === 'string' && group ? group : undefined, kind: typeof kind === 'string' && kind ? kind : undefined, offset: whole(offset, 0, 1e6), limit: whole(limit, 50, 200) || 50 }));
  });

  routes.get('/tools/:tool/jobs/:id/retry', findJob, async (req, res) => {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${req.tool.id}-rows-to-fix.csv"` }).send(await results.retryCsv(req.job, req.tool));
  });

  routes.get('/tools/:tool/jobs/:id/previous', findJob, async (req, res) => {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${req.tool.id}-old-values.csv"` }).send(await results.previousCsv(req.job, req.tool));
  });

  routes.get('/tools/:tool/jobs/:id/report', findJob, async (req, res) => {
    const job = settled(await store.get(req.job.id, req.job.owner));
    await req.tool.beforeReport?.(job);
    const { fileName, csv } = buildReport(job, {
      language: LANGUAGES.includes(req.query.language) ? req.query.language : 'en', only: req.query.only === 'failed' ? 'failed' : undefined,
    });
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${fileName}"` }).send(csv);
  });

  routes.post('/tools/:tool/jobs/:id/:action', findJob, async (req, res) => {
    const { tool, job } = req, { action } = req.params, owner = job.owner;
    const confirmed = name => { if (!said(req.body?.[name])) throw refuse(400, 'confirmation_required', `Send ${name}: true to continue.`); };
    if (action === 'confirm') {
      confirmed(tool.confirmation);
      if (!tool.canConfirm(job)) throw refuse(403, 'scope_unavailable', 'The OAuth application does not have the permissions this job needs.');
      if (!await engine.confirm(job.id, owner)) throw refuse(409, 'not_ready', 'The preview expired, was already confirmed, or is not ready.');
    } else if (action === 'cancel') {
      if (!await engine.cancel(job.id, owner)) throw refuse(409, 'not_cancellable', 'This job can no longer be cancelled.');
    } else {
      const extra = Object.hasOwn(tool.actions, action) ? tool.actions[action] : null;
      if (!extra) throw refuse(404, 'unknown_action', 'Unknown action.');
      if (extra.confirmation) confirmed(extra.confirmation);
      if (!extra.enabled()) throw refuse(403, 'scope_unavailable', 'The OAuth application does not have the permissions this action needs.');
      const loaded = extra.needsItems ? await store.get(job.id, owner) : job;
      if (!await extra.run({ job: loaded, owner, engine })) throw refuse(409, 'not_available', 'There is nothing to do for this job in its current state.');
    }
    res.status(202).json(await statusOf(job.id, owner));
  });

  return routes;
}

module.exports = { createJobRoutes, ownerOf, identityOf };
