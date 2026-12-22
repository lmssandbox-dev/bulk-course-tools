'use strict';

// OAuth 2.0 server to server (client credentials grant with a private key JWT). Settings: D2L_*.
//
// Calls run as the Brightspace service user linked to the OAuth 2.0 app. The access token stays on
// the server: it is never sent to the browser, logged or stored.

const crypto = require('node:crypto');

// ---------- the key ----------

// Reads D2L_PRIVATE_KEY however it was pasted: real line breaks, "\n" for them, spaces for them,
// in quotes, or base64 of the PEM.
function readPrivateKey(raw) {
  const fail = why => new Error(`D2L_PRIVATE_KEY: ${why}. Paste the whole private key, from -----BEGIN PRIVATE KEY----- to -----END PRIVATE KEY----- (\`npm run make-key\` makes one)`);
  let text = raw.trim().replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
  if (/REPLACE_ME/.test(text)) throw fail('still the placeholder');
  if (!text.includes('-----BEGIN')) text = Buffer.from(text, 'base64').toString('utf8');
  const pem = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(text.replace(/\\r|\\n/g, '\n'));
  if (!pem) throw fail('no BEGIN and END lines');
  if (!/PRIVATE KEY$/.test(pem[1])) throw fail(`this is a ${pem[1]}, not a private key`);
  const body = pem[2].replace(/\s+/g, '').match(/.{1,64}/g)?.join('\n') ?? '';
  let key;
  try {
    key = crypto.createPrivateKey(`-----BEGIN ${pem[1]}-----\n${body}\n-----END ${pem[1]}-----\n`);
  } catch {
    throw fail('the key text is damaged or encrypted');
  }
  if (key.asymmetricKeyType !== 'rsa') throw fail('it must be an RSA key');
  return key;
}

// The public half, as served at /d2l-api/jwks. The kid is the key's own thumbprint (RFC 7638).
function publicJwk(privateKey) {
  const { e, kty, n } = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
  const kid = crypto.createHash('sha256').update(JSON.stringify({ e, kty, n })).digest('base64url');
  return { kty, n, e, kid, alg: 'RS256', use: 'sig' };
}

function b64url(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

// ---------- the module ----------

const RENEW_MARGIN_MS = 60 * 1000; // get a new token a minute before the old one expires

function createOauth(config) {
  const key = config.privateKey ? readPrivateKey(config.privateKey) : null; // a bad key stops the start
  const jwk = key ? publicJwk(key) : null;
  const jwks = () => ({ keys: jwk ? [jwk] : [] });

  // The short-lived JWT that proves who we are to the Brightspace token endpoint.
  function clientAssertion() {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url({ alg: 'RS256', typ: 'JWT', kid: jwk.kid });
    const body = b64url({ iss: config.clientId, sub: config.clientId, aud: config.tokenUrl, iat: now, exp: now + 60, jti: crypto.randomUUID() });
    const sig = crypto.sign('SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url');
    return `${head}.${body}.${sig}`;
  }

  let cached = null; // { token, expiresAt }
  let pending = null; // one token request at a time

  async function requestToken() {
    if (!config.clientId || !key) throw Object.assign(new Error('Set D2L_CLIENT_ID and D2L_PRIVATE_KEY.'), { code: 'D2L_NOT_CONFIGURED' });
    const res = await fetch(config.tokenUrl, {
      signal: AbortSignal.timeout(15000),
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: clientAssertion(),
        scope: config.scope,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) {
      console.error(`[api] token request failed: ${res.status} ${body.error ?? ''}`);
      throw Object.assign(new Error('Brightspace refused the access token request.'), { code: 'D2L_TOKEN_FAILED', status: res.status });
    }
    const expiresAt = Date.now() + Number(body.expires_in ?? 1800) * 1000;
    console.log(`[api] new access token, valid until ${new Date(expiresAt).toISOString()}`);
    return { token: body.access_token, expiresAt };
  }

  async function getAccessToken(renew = false) {
    if (!renew && cached && cached.expiresAt - RENEW_MARGIN_MS > Date.now()) return cached.token;
    pending ??= requestToken().finally(() => { pending = null; });
    cached = await pending;
    return cached.token;
  }

  return { jwks, getAccessToken, configured: Boolean(config.clientId && key && config.apiUrl) };
}

module.exports = { createOauth, readPrivateKey };
