'use strict';

// Brightspace REST API access: OAuth token, rate limit, read client and the API health check.
// Settings: D2L_*. Tables: api_* (schema.sql). It knows nothing about LTI or the tools.

const { createHash } = require('node:crypto');
const { createOauth } = require('./oauth');
const { createGate, rateLimitKey } = require('./rate-limit/gate');
const { createRateLimitedHttp } = require('./rate-limit/http');
const { createBrightspaceClient, createBrightspaceGet, hasScope } = require('./client');
const { createApiHealthService } = require('./health/service');
const { id } = require('../shared/id');

// The lowest version each tool needs. The API health page compares them with the configured ones.
const MINIMUMS = {
  lp: [
    { minimum: '1.59', endpointId: 'lp-course-offering-create', tool: 'Offering Creator' },
    { minimum: '1.53', endpointId: 'lp-course-status-put', tool: 'Offering Updater' },
    { minimum: '1.53', endpointId: 'lp-source-course-deploy', tool: 'Course Deployer' },
    { minimum: '1.60', endpointId: 'lp-source-course-create', tool: 'Course Creator' },
    { minimum: '1.60', endpointId: 'lp-source-course-reoffer', tool: 'Course Re-offer' },
  ],
  le: [
    { minimum: '1.90', endpointId: 'le-assignment-list', tool: 'Activity Dates' },
    { minimum: '1.97', endpointId: 'le-ccb-copy-logs', tool: 'Course Deployer copy check' },
    { minimum: '1.97', endpointId: 'le-ccb-copy-logs', tool: 'Course Re-offer' },
    { minimum: '1.97', endpointId: 'le-course-copy-submit', tool: 'Course Copy' },
    { minimum: '1.97', endpointId: 'le-course-copy-submit', tool: 'Offering Updater homepages and navigation bars' },
  ],
};

// config: the `api` part of src/config.js. http: axios, or a stand-in in tests.
function createApi(config, { database, http, oauth = createOauth(config) }) {
  const baseUrl = config.apiUrl;
  const gate = createGate({ database, key: rateLimitKey(baseUrl, config.clientId) });
  const limitedHttp = createRateLimitedHttp({ http, gate, baseUrl });
  const leRoot = `${new URL(baseUrl).origin}/d2l/api/le/${config.leVersion}`;
  let historyUrl = null;
  const lpRoot = `${new URL(baseUrl).origin}/d2l/api/lp/${config.lpVersion}`;
  const client = createBrightspaceClient({ get: createBrightspaceGet({ http: limitedHttp, oauth, baseUrl, retries: 2 }), leRoot });
  return {
    baseUrl, leRoot, lpRoot, oauth, lpVersion: config.lpVersion,
    configured: oauth.configured,
    http: limitedHttp,
    client,
    // Brightspace's own page about all copies. It only lists them when it gets the id of the organization.
    async copyHistoryUrl() {
      historyUrl ??= `${new URL(baseUrl).origin}/d2l/le/conversion/copy/history/View?ou=${id((await client.read(`${lpRoot}/organization/info`)).Identifier)}`;
      return historyUrl;
    },
    can: scope => oauth.configured && hasScope(config.scope, scope),
    health: createApiHealthService({
      http: limitedHttp, baseUrl, database, minimums: MINIMUMS,
      versions: { lp: { version: config.lpVersion, source: 'environment' }, le: { version: config.leVersion, source: 'environment' } },
      namespace: createHash('sha256').update(`${new URL(baseUrl).origin}|${config.clientId}`).digest('hex'),
      endpoints: require('./health/endpoints.json').endpoints, lifecycle: require('./health/lifecycle.json'),
      buildVersion: process.env.RENDER_GIT_COMMIT || 'unknown',
    }),
  };
}

module.exports = { createApi, MINIMUMS };
