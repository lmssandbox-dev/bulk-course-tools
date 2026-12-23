'use strict';

// LTI 1.3: registration, login, launch and verified sessions (ltijs v7). Settings: LTI_*.
// It knows nothing about the tools. Its tables are lti_* (schema.sql).

const { Provider } = require('ltijs');
const { PostgresDatabaseManager } = require('./storage');
const { buildContext, requireLaunch } = require('./context');

// ---------- platform registration (safe to run on every start) ----------

async function ensurePlatform(provider, p) {
  const desired = {
    url: p.url,
    clientId: p.clientId,
    name: p.name,
    authenticationEndpoint: p.authenticationEndpoint,
    accessTokenEndpoint: p.accessTokenEndpoint,
    idTokenValidation: { method: 'JWK_SET', key: p.keysetUrl },
    ...(p.authorizationServer ? { authorizationServer: p.authorizationServer } : {}),
  };
  const pm = provider.platformManager;
  const existing = await pm.getPlatformByUrlAndClientId(p.url, p.clientId);
  if (!existing) {
    await pm.registerPlatform(desired);
    console.log(`[lti] registered platform ${p.url}`);
    return;
  }
  const changed =
    existing.name !== desired.name ||
    existing.authenticationEndpoint !== desired.authenticationEndpoint ||
    existing.accessTokenEndpoint !== desired.accessTokenEndpoint ||
    existing.idTokenValidation.key !== desired.idTokenValidation.key ||
    (desired.authorizationServer !== undefined && existing.authorizationServer !== desired.authorizationServer);
  if (changed) {
    const { url: _u, clientId: _c, ...update } = desired;
    await pm.updatePlatform(existing, update);
    console.log(`[lti] updated platform ${p.url}`);
  }
}

// ltijs logs: warnings and errors always, debug only with LTIJS_DEBUG=true.
const logger = {
  debug: (c, m) => process.env.LTIJS_DEBUG === 'true' && console.debug(`[ltijs:${c}] ${m}`),
  warn: (c, m) => console.warn(`[ltijs:${c}] ${m}`),
  error: (c, m) => console.error(`[ltijs:${c}] ${m}`),
};

// config: { port, platform, deploymentIds }. Returns the Express app and the session check.
function createLti(config, { pool }) {
  const provider = new Provider({
    databaseManager: new PostgresDatabaseManager(pool),
    server: { port: config.port, cors: false },
    logger,
  });
  const allowed = id => config.deploymentIds.length === 0 || config.deploymentIds.includes(id);

  // ltijs has validated the id_token; check the deployment and open the app.
  provider.onResourceLink(async (launch, _req, res) => {
    const ctx = buildContext(launch);
    if (!allowed(ctx.platform.deploymentId)) {
      console.warn(`[lti] refused launch from unknown deployment ${ctx.platform.deploymentId}`);
      return res.status(403).html('<p>This tool is not enabled for this deployment.</p>');
    }
    launch.redirect(res, '/app/', {});
  });
  provider.onUnregisteredPlatform(async (_req, res) => {
    res.status(400).html('<p>This LMS is not registered with the tool.</p>');
  });

  return {
    app: provider.httpHandler.app,
    requireLaunch: requireLaunch(provider, allowed), // sets req.lti (see context.js)
    async start() {
      await provider.listen({ silent: true });
      if (config.platform.clientId) await ensurePlatform(provider, config.platform);
      else console.warn('[lti] LTI_CLIENT_ID is missing: Brightspace cannot open the tool yet. Register it in LTI Advantage first.');
      console.log(`[lti] listening on port ${config.port} (/lti/login, /lti/launch, /lti/keys)`);
    },
    stop: () => provider.close(),
  };
}

module.exports = { createLti };
