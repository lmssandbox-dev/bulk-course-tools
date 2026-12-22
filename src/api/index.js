'use strict';

// Brightspace REST API access: OAuth token, rate limit, read client and the API health check.
// Settings: D2L_*. Tables: api_* (schema.sql). It knows nothing about LTI or the tools.

const { createHash } = require('node:crypto');
const { createOauth } = require('./oauth');
const { createGate, rateLimitKey } = require('./rate-limit/gate');
const { createRateLimitedHttp } = require('./rate-limit/http');
const { createBrightspaceClient, createBrightspaceGet, hasScope } = require('./client');
const { createApiHealthService } = require('./health/service');

// The lowest version each tool needs. The API health page compares them with the configured ones.
const MINIMUMS = {
  lp: [
    { minimum: '1.53', endpointId: 'lp-source-course-deploy', tool: 'Course Deployer' },
    { minimum: '1.60', endpointId: 'lp-source-course-create', tool: 'Course Creator' },
  ],
  le: [
    { minimum: '1.90', endpointId: 'le-assignment-list', tool: 'Activity Dates' },
    { minimum: '1.91', endpointId: 'le-ccb-copy-logs', tool: 'Course Deployer copy check' },
    { minimum: '1.97', endpointId: 'le-course-copy-submit', tool: 'Course Copy' },
  ],
};

// config: the `api` part of src/config.js. http: axios, or a stand-in in tests.
function createApi(config, { database, http, oauth = createOauth(config) }) {
  const baseUrl = config.apiUrl;
  const gate = createGate({ database, key: rateLimitKey(baseUrl, config.clientId) });
  const limitedHttp = createRateLimitedHttp({ http, gate, baseUrl });
  const leRoot = `${new URL(baseUrl).origin}/d2l/api/le/${config.leVersion}`;
  const lpRoot = `${new URL(baseUrl).origin}/d2l/api/lp/${config.lpVersion}`;
  return {
    baseUrl, leRoot, lpRoot, oauth, lpVersion: config.lpVersion,
    configured: oauth.configured,
    http: limitedHttp,
    downloadHttp: http, // signed dataset downloads leave the Brightspace site, without the token
    client: createBrightspaceClient({ get: createBrightspaceGet({ http: limitedHttp, oauth, baseUrl, retries: 2 }), leRoot }),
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
