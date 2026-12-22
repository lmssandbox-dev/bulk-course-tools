'use strict';

// A stand-in for Brightspace: the LTI platform and the token endpoint on a real local HTTP server,
// and the REST API as a replacement for axios, injected in the app.

const http = require('node:http');
const crypto = require('node:crypto');

const API = 'https://tenant.example';
const ROLE = 'http://purl.imsglobal.org/vocab/lis/v2/membership#';
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

function signJwt(payload, privateKey, kid) {
  const text = `${encode({ alg: 'RS256', typ: 'JWT', kid })}.${encode(payload)}`;
  return `${text}.${crypto.sign('RSA-SHA256', Buffer.from(text), privateKey).toString('base64url')}`;
}
function verifyJwt(jwt, { keys }) {
  const [head, body, signature] = jwt.split('.'), jwk = keys.find(key => key.kid === JSON.parse(Buffer.from(head, 'base64url')).kid);
  if (!jwk) return null;
  const valid = crypto.verify('SHA256', Buffer.from(`${head}.${body}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'));
  return valid ? JSON.parse(Buffer.from(body, 'base64url')) : null;
}

// toolKeys: reads the tool's own public keys, as Brightspace does from the registered address.
async function startPlatform(t, { toolKeys }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }), kid = 'platform-key';
  const tokens = [], problems = [];
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url !== '/token') return send(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] });
    let text = '';
    for await (const chunk of req) text += chunk;
    const form = new URLSearchParams(text), claims = verifyJwt(form.get('client_assertion') ?? '', await toolKeys());
    if (form.get('grant_type') !== 'client_credentials' || claims?.sub !== 's2s-client' || claims.aud !== `${issuer}/token`) { problems.push('client assertion'); return send(400, { error: 'invalid_client' }); }
    tokens.push(`token-${tokens.length + 1}`);
    send(200, { access_token: tokens.at(-1), token_type: 'Bearer', expires_in: 3600 });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const issuer = `http://127.0.0.1:${server.address().port}`;

  // A full launch: OIDC login, then a signed id_token. Returns the response and a way to repeat it.
  async function launch(tool, { roles = ['Instructor'], sub = 'user-1', deployment = 'deploy-1', name = 'Ada Lovelace' } = {}) {
    const form = body => ({ method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
    const login = await fetch(`${tool}/lti/login`, form({ iss: issuer, client_id: 'test-client', login_hint: sub, target_link_uri: `${tool}/lti/launch`, lti_message_hint: 'hint' }));
    const data = JSON.parse(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/.exec(await login.text())[1]);
    const query = new URL(data.targetUrl).searchParams, now = Math.floor(Date.now() / 1000), claim = 'https://purl.imsglobal.org/spec/lti/claim/';
    const idToken = signJwt({
      iss: issuer, sub, aud: 'test-client', azp: 'test-client', iat: now, exp: now + 300, nonce: query.get('nonce'), name, email: 'ada@example.edu',
      [`${claim}message_type`]: 'LtiResourceLinkRequest', [`${claim}version`]: '1.3.0', [`${claim}deployment_id`]: deployment,
      [`${claim}target_link_uri`]: `${tool}/lti/launch`, [`${claim}resource_link`]: { id: 'rl-1' }, [`${claim}roles`]: roles.map(role => ROLE + role),
      [`${claim}context`]: { id: '6606', label: 'BIO101', title: 'Biology 101' }, 'http://www.brightspace.com': { org_defined_id: 'S123', user_id: 42, username: 'ada' },
    }, privateKey, kid);
    const post = () => fetch(`${tool}/lti/launch`, form({ id_token: idToken, state: query.get('state'), ltijs_recovered_state: data.recoveryToken }));
    const res = await post(), location = res.headers.get('location');
    return { res, replay: post, ltik: location && new URL(location, tool).searchParams.get('ltik') };
  }
  return { issuer, launch, tokens, problems };
}

// routes: { 'GET /d2l/api/...': (request) => data }. A key may hold {id} parts.
function createBrightspaceApi({ routes, tokens }) {
  const calls = [], problems = [];
  const table = Object.entries(routes).map(([key, answer]) => {
    const [method, pattern] = key.split(' ');
    return { method, expression: new RegExp(`^${pattern.replace(/[.]/g, '\\.').replace(/\{\w+\}/g, '([^/]+)')}$`), answer };
  });
  const fail = (status, data = {}) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data, headers: {} } });

  async function http(config) {
    const url = new URL(config.url), method = (config.method ?? 'GET').toUpperCase();
    calls.push({ method, path: url.pathname, query: url.searchParams, data: config.data });
    if (url.origin !== API) problems.push(`left the site: ${url.origin}`);
    if (!tokens.includes(config.headers?.Authorization?.replace(/^Bearer /, '')) && !url.pathname.includes('version')) problems.push(`no token: ${url.pathname}`);
    for (const { method: m, expression, answer } of table) {
      const match = m === method && expression.exec(url.pathname);
      if (match) {
        const data = await answer({ params: match.slice(1), query: url.searchParams, data: config.data });
        if (Number.isInteger(data?.httpError)) throw fail(data.httpError, data.data);
        return { status: 200, headers: { 'x-request-cost': '1', 'x-rate-limit-remaining': '49000' }, data };
      }
    }
    throw fail(404);
  }
  return { http, calls, problems, writes: () => calls.filter(call => call.method !== 'GET' && !call.path.includes('version')) };
}

module.exports = { startPlatform, createBrightspaceApi, API };
