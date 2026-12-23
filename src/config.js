'use strict';

// Every setting, read once from the environment and grouped by the module that uses it.
// See .env.example for what each one means.

function env(name, fallback) {
  const value = process.env[name]?.trim();
  if (value) return value;
  if (fallback === undefined) throw new Error(`Missing setting: ${name}`);
  return fallback;
}
const list = value => value.split(',').map(item => item.trim()).filter(Boolean);
function flag(name, fallback) {
  const value = env(name, String(fallback)).toLowerCase();
  if (!['true', 'false'].includes(value)) throw new Error(`${name} must be true or false`);
  return value === 'true';
}
function wholeNumber(name, fallback, min, max) {
  const value = Number(env(name, String(fallback)));
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}
function version(name, fallback) {
  const value = env(name, fallback);
  if (!/^\d+\.\d+$/.test(value)) throw new Error(`${name} must look like ${fallback}`);
  return value;
}

function loadConfig() {
  const platformUrl = env('LTI_PLATFORM_URL').replace(/\/+$/, '');
  const apiUrl = env('D2L_API_URL', platformUrl).replace(/\/+$/, '');
  if (!apiUrl.startsWith('https://')) throw new Error('D2L_API_URL must start with https://');
  return {
    database: { databaseUrl: env('DATABASE_URL'), databaseSsl: flag('DATABASE_SSL', false) },
    lti: {
      port: wholeNumber('PORT', 3000, 1, 65535),
      platform: {
        url: platformUrl, // Issuer
        name: env('LTI_PLATFORM_NAME', 'Brightspace'),
        clientId: env('LTI_CLIENT_ID', ''), // empty: the app starts, and refuses launches
        authenticationEndpoint: env('LTI_AUTH_ENDPOINT', `${platformUrl}/d2l/lti/authenticate`),
        accessTokenEndpoint: env('LTI_TOKEN_ENDPOINT', 'https://auth.brightspace.com/core/connect/token'),
        authorizationServer: env('LTI_AUDIENCE', '') || undefined,
        keysetUrl: env('LTI_KEYSET_URL', `${platformUrl}/d2l/.well-known/jwks`),
      },
      deploymentIds: list(env('LTI_DEPLOYMENT_ID', '')), // empty: every deployment
    },
    api: {
      apiUrl,
      clientId: env('D2L_CLIENT_ID', ''), // empty: the app starts, and the tools are unavailable
      privateKey: env('D2L_PRIVATE_KEY', ''),
      scope: env('D2L_SCOPE', ''),
      tokenUrl: env('D2L_TOKEN_URL', 'https://auth.brightspace.com/core/connect/token'),
      lpVersion: version('D2L_LP_VERSION', '1.60'),
      leVersion: version('D2L_LE_VERSION', '1.97'),
    },
    allowedRoles: list(env('D2L_API_ALLOWED_ROLES', '')).map(role => role.toLowerCase()), // empty: everyone who can launch
  };
}

module.exports = { loadConfig };
