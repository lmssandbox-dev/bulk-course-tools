'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const endpoints = require('../../src/api/health/endpoints.json').endpoints;
const lifecycle = require('../../src/api/health/lifecycle.json');
const { assess } = require('../../src/api/health/assessment');
const { createApiHealthService, STALE_MS, HISTORY_LIMIT } = require('../../src/api/health/service');
const { testDatabase } = require('../helpers/database');
const { execFileSync } = require('node:child_process');

test('inventory covers registered source call sites and has unique documented IDs', () => {
  assert.match(execFileSync(process.execPath, ['scripts/check-endpoints.js'], { encoding: 'utf8' }), /Validated \d+ endpoints/);
  assert.equal(new Set(endpoints.map(row => row.id)).size, endpoints.length);
  assert.ok(endpoints.some(row => row.method === 'PUT'));
  assert.ok(endpoints.some(row => row.component === 'external'));
});
test('parent-add endpoint inventory records the numeric JSON request contract',()=>{
  const endpoint=endpoints.find(row=>row.id==='lp-orgstructure-parent-add');
  assert.equal(endpoint.method,'POST');
  assert.equal(endpoint.contract.request,'Content-Type: application/json; body is a single JSON number containing the parent Org Unit ID');
  assert.match(endpoint.contractVerification.summary,/numeric parent ID body/);
  assert.ok(endpoint.docs.includes('https://docs.valence.desire2learn.com/res/orgunit.html'));
});
test('optional Creator live recheck type lookup has the documented permission and response contract',()=>{
  const endpoint=endpoints.find(row=>row.id==='lp-orgunit-types-list');
  assert.equal(endpoint.pattern,'/d2l/api/lp/{LP}/outypes/');assert.equal(endpoint.contract.scope,'organizations:organizationtypes:read');assert.equal(endpoint.contractVerification.status,'verified');
});
const base = { configured: { lp: { version: '1.60', source: 'environment' }, le: { version: '1.99', source: 'environment' } }, checks: { components: { lp: { supported: true, latestVersion: '1.65' }, le: { supported: true, latestVersion: '1.99' } } }, lifecycle, endpoints, minimums: { lp: [], le: [] } };
test('assessment distinguishes supported from latest and reports tenant unsupported versions', () => {
  assert.equal(assess(base).components.lp.status, 'update_available');
  const unsupported = structuredClone(base); unsupported.checks.components.lp.supported = false;
  assert.equal(assess(unsupported).components.lp.status, 'critical');
});
test('assessment flags app minimum violations and verified lifecycle bands; unknown evidence stays unknown', () => {
  const minimum = structuredClone(base); minimum.configured.le.version = '1.96'; minimum.minimums.le = [{ minimum: '1.97', endpointId: 'le-course-copy-submit', tool: 'Bulk Course Copy' }];
  assert.equal(assess(minimum).status, 'critical');
  const deprecated = structuredClone(base); deprecated.configured.lp.version = '1.48'; deprecated.checks.components.lp = { supported: true, latestVersion: '1.65' };
  assert.equal(assess(deprecated).components.lp.status, 'at_risk');
  const obsolete = structuredClone(base); obsolete.configured.lp.version = '1.45'; obsolete.checks.components.lp = { supported: true, latestVersion: '1.65' };
  assert.equal(assess(obsolete).components.lp.status, 'critical');
  const eol = structuredClone(base); eol.configured.lp.version = '1.55'; eol.checks.components.lp = { supported: true, latestVersion: '1.65' };
  eol.lifecycle.components.lp.ranges.unshift({ status: 'eol', max: '1.56' });
  assert.equal(assess(eol).components.lp.status, 'critical');
  const unknown = assess({ ...base, lifecycle: { sources: [], components: {} } });
  assert.equal(unknown.status, 'unknown');
  const staleEvidence = assess({ ...base, checkedAt: '2028-01-01T00:00:00.000Z' });
  assert.equal(staleEvidence.components.lp.lifecycleEvidenceStatus, 'stale');
  assert.equal(staleEvidence.components.lp.lifecycleStatus, 'unknown');
});

test('endpoint version health is independent from contract verification and preserves endpoint risks', () => {
  const unverified = endpoints.find(row => row.id === 'lp-reoffered-courses');
  const healthy = assess({ ...base, endpoints: [unverified] });
  assert.equal(healthy.endpoints[0].versionHealth, 'update_available');
  assert.equal(healthy.endpoints[0].contractVerification, 'not_verified');

  const unsupported = structuredClone(base); unsupported.checks.components.lp.supported = false;
  assert.equal(assess({ ...unsupported, endpoints: [unverified] }).endpoints[0].versionHealth, 'critical');

  const belowMinimum = { ...unverified, minimumVersion: '1.61' };
  assert.equal(assess({ ...base, endpoints: [belowMinimum] }).endpoints[0].versionHealth, 'critical');

  const deprecated = structuredClone(base); deprecated.configured.lp.version = '1.48';
  deprecated.checks.components.lp = { supported: true, latestVersion: '1.65' };
  assert.equal(assess({ ...deprecated, endpoints: [unverified] }).endpoints[0].versionHealth, 'at_risk');

  const latestSame = structuredClone(base); latestSame.checks.components.lp.latestVersion = '1.60';
  assert.equal(assess({ ...latestSame, endpoints: [unverified] }).endpoints[0].versionHealth, 'healthy');

  const missingEvidence = assess({ ...base, lifecycle: { sources: [], components: {} }, endpoints: [unverified] });
  assert.equal(missingEvidence.endpoints[0].versionHealth, 'unknown');

  const incompatible = { ...unverified, versionRisks: [{ status: 'critical', min: '1.60', message: 'Verified route incompatibility.' }] };
  const routeRisk = assess({ ...base, endpoints: [incompatible] });
  assert.equal(routeRisk.endpoints[0].versionHealth, 'critical');
  assert.match(routeRisk.endpoints[0].finding, /Verified route incompatibility/);
});


test('health check, stored in PostgreSQL', async t => {
  const database = await testDatabase(t);
  function healthService(namespace, options = {}) {
    let { fail = false, malformed = false, time = Date.parse('2026-10-11T00:00:00Z') } = options;
    const { before = () => {} } = options;
    const calls = [];
    const service = createApiHealthService({
      database, namespace, endpoints, lifecycle, now: () => time, baseUrl: 'https://tenant.example',
      versions: { lp: { version: '1.60', source: 'environment' }, le: { version: '1.99', source: 'environment' } },
      async http(config) {
        calls.push(config);
        await before();
        if (fail) throw Object.assign(new Error('private'), { response: { status: 503 } });
        if (config.method === 'POST') return { data: { Supported: true, Versions: [{ ProductCode: 'lp', Version: '1.60', Supported: true, LatestVersion: '1.65' }, { ProductCode: 'le', Version: '1.99', Supported: true, LatestVersion: '1.99' }] } };
        if (malformed) return { data: { unexpected: true } };
        const code = new URL(config.url).pathname.includes('/lp/') ? 'lp' : 'le';
        return { data: { ProductCode: code, LatestVersion: code === 'lp' ? '1.65' : '1.99', SupportedVersions: [code === 'lp' ? '1.60' : '1.99'] } };
      },
    });
    return { service, calls, set fail(value) { fail = value; }, set time(value) { time = value; }, get time() { return time; } };
  }

  await t.test('asks only the documented version routes', async () => {
    const { service, calls } = healthService('routes');
    assert.equal((await service.checkNow()).state, 'success');
    assert.deepEqual(calls.map(call => call.method), ['GET', 'GET', 'POST']);
    assert.deepEqual(calls[2].data, [{ ProductCode: 'lp', Version: '1.60' }, { ProductCode: 'le', Version: '1.99' }]);
    assert.ok(calls.every(call => new URL(call.url).origin === 'https://tenant.example' && call.maxRedirects === 0));
    assert.equal((await service.getLatest()).state, 'success');
  });

  await t.test('a failure keeps the last good result, without its details', async () => {
    const s = healthService('failure');
    await s.service.checkNow();
    s.fail = true; s.time += 1000;
    const result = await s.service.checkNow();
    assert.equal(result.state, 'failed');
    assert.doesNotMatch(JSON.stringify(result), /private/);
    const latest = await s.service.getLatest();
    assert.equal(latest.state, 'failed_since_success');
    assert.equal(latest.assessment.status, 'unknown');
    assert.equal(latest.failure.status, 503);
    assert.equal((await healthService('malformed', { malformed: true }).service.checkNow()).error.code, 'INVALID_RESPONSE');
  });

  await t.test('goes stale, runs daily, once at a time, and keeps a short history', async () => {
    const s = healthService('daily');
    assert.equal((await s.service.tick()).state, 'success');
    assert.equal((await s.service.tick()).state, 'not_due');
    s.time += STALE_MS + 1;
    assert.equal((await s.service.getLatest()).state, 'stale');
    let release, asked;
    const waiting = new Promise(resolve => { asked = resolve; }), blocked = new Promise(resolve => { release = resolve; });
    const slow = healthService('daily', { time: s.time, before: () => { asked(); return blocked; } });
    const first = slow.service.checkNow();
    await waiting;
    assert.equal((await s.service.checkNow()).state, 'already_running'); // another instance is on it
    release();
    assert.equal((await first).state, 'success');
    for (let i = 0; i < HISTORY_LIMIT + 3; i++) { s.time += 1000; await s.service.checkNow(); }
    const { rows: [{ count }] } = await database.query(`SELECT count(*)::int AS count FROM api_health_history WHERE namespace = 'daily'`);
    assert.equal(count, HISTORY_LIMIT);
  });
});
