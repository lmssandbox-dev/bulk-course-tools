'use strict';

// Org library: finds organizational units by code or id for every tool, and keeps the local copy
// up to date from the Brightspace data set. Settings: ORG_LIBRARY_*, D2L_DEPARTMENT_TYPE_ID.

const express = require('express');
const { createHash } = require('node:crypto');
const { createOrgLibraryStore } = require('./store');
const { createOrgResolver } = require('./resolver');
const { createExtractReader } = require('./extract');
const { createDirectorySync } = require('./sync');

// config: the `orgLibrary` part of src/config.js.
function createOrgLibrary(config, { api, database, clientId, onSyncRequested = () => {} }) {
  const namespace = createHash('sha256').update(`${new URL(api.baseUrl).origin}|${clientId}`).digest('hex');
  const store = createOrgLibraryStore({ database, namespace });
  const resolver = createOrgResolver({
    store, api: api.client, root: api.lpRoot, departmentTypeId: config.departmentTypeId,
    departmentConfigurationError: 'Set D2L_DEPARTMENT_TYPE_ID to the organizational unit type ID of your Departments.',
  });
  const sync = createDirectorySync({
    store, api: api.client, root: api.lpRoot,
    readExtract: createExtractReader({ http: api.http, downloadHttp: api.downloadHttp, oauth: api.oauth, baseUrl: api.baseUrl }),
    schemaId: config.schemaId, hour: config.syncHourUtc, enabled: config.syncEnabled, departmentTypeId: config.departmentTypeId,
  });

  const routes = express.Router();
  routes.get('/', async (_req, res) => {
    const state = await store.status();
    res.json({
      status: state?.status ?? 'empty', asOf: state?.asOf ? new Date(state.asOf).toISOString() : null,
      finishedAt: state?.finishedAt ? new Date(state.finishedAt).toISOString() : null,
      lastError: state?.lastError ?? null, syncEnabled: config.syncEnabled, departmentTypeConfigured: config.departmentTypeId !== null,
    });
  });
  routes.post('/sync', async (_req, res) => {
    const state = await store.requestSync();
    if (state === 'queued') onSyncRequested();
    res.status(state === 'cooldown' ? 429 : 202).json({ state });
  });

  return { store, resolver, sync, routes };
}

module.exports = { createOrgLibrary };
