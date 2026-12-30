'use strict';

// The whole app, from the LTI launch to the report: a real PostgreSQL, a real HTTP server, and a
// stand-in for Brightspace.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const { testDatabase } = require('./helpers/database');
const { startPlatform, createBrightspaceApi, API } = require('./helpers/brightspace');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { HEADERS } = require('../src/tools/course-creator/jobs');

const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const DEPLOY = 'SourceOrgUnitCode,ReplicaOrgUnitCode\n', COPY = 'OriginOrgUnitCode,DestinationOrgUnitCode\n', DATES = 'OrgUnitCode\n';
const OFFERINGS = require('../src/tools/offering-creator/csv').HEADERS.join(',');
const UPDATES = require('../src/tools/offering-updater/csv').HEADERS.join(',');
const REOFFERS = require('../src/tools/course-reoffer/csv').HEADERS.join(',');
const SCOPE = 'organizations:organization:create,delete orgunits:course:create orgunits:coursetemplate:create orgunits:sourcecourses:write organizations:organization:read manageCourses:deploy:manage orgunits:course:read,update dropbox:folders:read,write quizzing:quizzes:read,write discussions:topics:read,manage discussions:forums:read';

test('Bulk Course Tools', async t => {
  const database = await testDatabase(t, { schema: false }), port = await freePort(), tool = `http://127.0.0.1:${port}`;
  const platform = await startPlatform(t, { toolKeys: async () => (await fetch(`${tool}/d2l-api/jwks`)).json() });

  // ---- what this Brightspace holds ----
  const units = { 10: ['T1', 4, 'Course Template'], 100: ['SRC', 2, 'Source Course'], 201: ['R1', 3, 'Course Offering'], 202: ['R2', 3, 'Course Offering'], 300: ['SCI', 5, 'Department'], 301: ['2027-1', 6, 'Semester'], 302: ['2027-2', 6, 'Semester'], 401: ['U1', 3, 'Course Offering'], 402: ['U2', 3, 'Course Offering'] };
  const parents = { 100: new Set(['10', '300']), 401: new Set(['10', '300', '301']) }, changed = {};
  const unit = id => units[id] && { Identifier: String(id), Code: units[id][0], Name: `Unit ${id}`, Type: { Id: units[id][1], Code: units[id][2] } };
  const active = { 201: true, 202: true, 401: true, 402: false }, created = [], offered = [], reoffered = [];
  const quiz = { QuizId: 7, Name: 'Final exam', StartDate: null, DueDate: null, EndDate: null, ...require('./fixtures/quiz-write.json'), };
  let copyStatus = 'PROCESSING', nextFailure = null;
  const lp = '/d2l/api/lp/1.60', le = '/d2l/api/le/1.97';
  const course = id => ({ ...unit(id), IsActive: active[id], StartDate: null, EndDate: null, Description: { Html: '', Text: '' }, CanSelfRegister: false, LocaleId: null, ForceLocale: false, ShowAddressBook: true, Semester: parents[id]?.has('301') ? { Identifier: '301', Code: '2027-1', Name: 'Unit 301' } : null, ...changed[id] });
  const api = createBrightspaceApi({ tokens: platform.tokens, routes: {
    [`GET ${lp}/orgstructure/`]: ({ query }) => ({ PagingInfo: { HasMoreItems: false }, Items: Object.keys(units).map(unit).filter(u => u.Code === query.get('exactOrgUnitCode')) }),
    [`POST ${lp}/sourceCourses/`]: ({ data }) => { if (nextFailure) { const httpError = nextFailure; nextFailure = null; return { httpError }; } created.push(data); const id = 900 + created.length; units[id] = [data.Code, 2, 'Source Course']; return { OrgUnitId: id }; },
    [`POST ${lp}/coursetemplates/`]: ({ data }) => { units[800] = [data.Code, 4, 'Course Template']; return unit(800); },
    [`POST ${lp}/courses/`]: ({ data }) => { const id = 810 + offered.push(data); units[id] = [data.Code, 3, 'Course Offering']; return unit(id); },
    [`GET ${lp}/courses/{id}`]: ({ params: [id] }) => course(id),
    [`PUT ${lp}/courses/{id}`]: ({ params: [id], data }) => { active[id] = data.IsActive; if (id === '401') changed[id] = { Name: data.Name, EndDate: data.EndDate }; return null; },
    [`GET ${lp}/orgstructure/{id}/parents/`]: ({ params: [id] }) => [...parents[id]].map(unit),
    [`POST ${lp}/orgstructure/{id}/parents/`]: ({ params: [id], data }) => { parents[id].add(String(data)); return null; },
    [`DELETE ${lp}/orgstructure/{id}/parents/{parent}`]: ({ params: [id, parent] }) => { parents[id].delete(parent); return null; },
    [`POST ${lp}/sourceCourses/{id}/deploy`]: ({ data }) => { assert.ok(data.TargetCourseOfferingIds.every(id => active[id] === false)); return 77; },
    [`POST ${lp}/sourceCourses/{id}/reofferCourse`]: ({ params: [source], data }) => { const id = 850 + reoffered.push({ source, ...data }); units[id] = [data.Code, 3, 'Course Offering']; return { OrgUnitId: id }; },
    [`GET ${le}/ccb/logs`]: ({ query }) => ({ Next: null, Objects: [{ CopyCourseJobId: 5, Message: `All data copied successfully from orgUnitId: ${query.get('sourceOrgUnitId')} to orgUnitId: ${query.get('destinationOrgUnitId')}` }] }),
    [`GET ${lp}/organization/info`]: () => ({ Identifier: '6606', Name: 'Test site', TimeZone: 'America/Sao_Paulo' }),
    [`GET ${le}/import/{id}/copy/{token}`]: ({ params: [, token] }) => ({ Status: token === '5' ? 'COMPLETE' : copyStatus }),
    [`GET ${le}/{id}/dropbox/folders/`]: () => [],
    [`GET ${le}/{id}/discussions/forums/`]: () => [],
    [`GET ${le}/{id}/quizzes/`]: () => ({ Next: null, Objects: [quiz] }),
    [`GET ${le}/{id}/quizzes/{quiz}`]: () => structuredClone(quiz),
    [`PUT ${le}/{id}/quizzes/{quiz}`]: ({ data }) => { Object.assign(quiz, { StartDate: data.StartDate, DueDate: data.DueDate, EndDate: data.EndDate }); return null; },
  } });
  const accept = api.http; // a copy is answered with 202
  const http = async config => (/\/copy\/$/.test(new URL(config.url).pathname) ? (api.calls.push({ method: 'POST', path: new URL(config.url).pathname, data: config.data }), { status: 202, headers: {}, data: { JobToken: 'copy-1' } }) : accept(config));

  // ---- the tool, configured like on Render ----
  const settings = {
    PORT: port, DATABASE_URL: database.databaseUrl, LTI_PLATFORM_URL: platform.issuer, LTI_CLIENT_ID: 'test-client', LTI_AUTH_ENDPOINT: `${platform.issuer}/auth`,
    LTI_TOKEN_ENDPOINT: `${platform.issuer}/lti-token`, LTI_KEYSET_URL: `${platform.issuer}/jwks`, LTI_DEPLOYMENT_ID: 'deploy-1', D2L_API_URL: API, D2L_TOKEN_URL: `${platform.issuer}/token`,
    D2L_CLIENT_ID: 's2s-client', D2L_SCOPE: SCOPE, D2L_API_ALLOWED_ROLES: 'Administrator, Instructor',
    D2L_PRIVATE_KEY: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).trim().replace(/\n/g, '\\n'),
  };
  for (const [key, value] of Object.entries(settings)) process.env[key] = String(value);
  let app = await createApp(loadConfig(), { http });
  await app.start();
  t.after(() => app.stop());

  const { ltik } = await platform.launch(tool);
  const call = (path, { as = ltik, ...options } = {}) => fetch(`${tool}/app/api${path}`, { ...options, headers: { authorization: `Bearer ${as}`, ...options.headers } });
  const read = async path => { const res = await call(path); assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`); return res.json(); };
  const send = (path, body = {}, options) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...options });
  const upload = (id, csv, fields = {}, options = {}) => {
    const form = new FormData();
    form.set('file', new Blob([csv]), options.fileName ?? 'my courses.csv');
    for (const [key, value] of Object.entries(fields)) for (const item of [value].flat()) form.append(key, item);
    return call(`/tools/${id}/jobs`, { method: 'POST', body: form, ...options });
  };
  const wait = async (path, done, from = null) => {
    for (let i = 0; i < 600; i++) {
      const job = await read(path);
      if (done.includes(job.status) && job.status !== from) return job;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`${path} stayed ${(await read(path)).status}`);
  };
  async function prepare(id, csv, fields) {
    const res = await upload(id, csv, fields);
    assert.equal(res.status, 201, await res.clone().text());
    const path = `/tools/${id}/jobs/${(await res.json()).id}`;
    return { path, job: await wait(path, ['ready', 'failed', 'completed']) };
  }
  const report = async (path, query = '') => (await (await call(`${path}/report${query}`)).text()).split('\r\n');

  await t.test('launch and session', async () => {
    const { res, replay } = await platform.launch(tool);
    assert.equal(res.status, 302);
    assert.equal(new URL(res.headers.get('location'), tool).pathname, '/app/');
    assert.notEqual((await replay()).status, 302); // the same launch cannot be used twice
    assert.equal((await platform.launch(tool, { deployment: 'other' })).res.status, 403);
    assert.match(await (await fetch(`${tool}/app/`)).text(), /Bulk Course Tools/);
    assert.equal((await call('/tools', { as: 'nope' })).status, 401);
    assert.equal((await fetch(`${tool}/app/api/jobs`)).status, 401);
    assert.equal((await read('/context')).user.name, 'Ada Lovelace');
    assert.equal((await read('/copy-history')).url, `${new URL(API).origin}/d2l/le/conversion/copy/history/View?ou=6606`);
    assert.deepEqual((await read('/tools')).tools.map(x => [x.id, x.enabled]), [['course-creator', true], ['offering-creator', true], ['offering-updater', true], ['course-copy', true], ['course-deployer', true], ['activity-dates', true], ['course-reoffer', true]]);
    assert.equal((await call('/nothing')).status, 404);
    assert.equal((await call('/d2l/lp/1.60/users/whoami')).status, 404); // no open door to the API
  });

  await t.test('only the allowed roles can use the tools', async () => {
    const learner = await platform.launch(tool, { roles: ['Learner'], sub: 'user-9' });
    const res = await call('/jobs', { as: learner.ltik });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'role_not_allowed');
    assert.equal((await upload('course-creator', 'x', {}, { as: learner.ltik })).status, 403);
  });

  await t.test('health answers without the database; keys and separate tables', async () => {
    const health = await fetch(`${tool}/health`, { headers: { origin: 'https://brightspace.example' } });
    assert.deepEqual(await health.json(), { ok: true });
    assert.equal(health.headers.get('access-control-allow-origin'), '*'); // the waiting page in Brightspace reads it
    assert.equal((await fetch(`${tool}/app/api/jobs`)).headers.get('access-control-allow-origin'), null); // and nothing else
    assert.equal((await fetch(`${tool}/health/database`)).status, 200);
    const [key] = (await (await fetch(`${tool}/d2l-api/jwks`)).json()).keys;
    assert.equal(key.d, undefined);
    const { rows } = await database.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`);
    assert.ok(rows.length > 10);
    for (const { table_name: name } of rows) assert.match(name, /^(lti|api|jobs|tool)_/);
    const [saved] = (await database.query('SELECT * FROM lti_platform')).rows;
    assert.ok(saved);
  });

  await t.test('Course Creator: preview, confirmation, creation, report', async () => {
    const before = api.writes().length;
    const { path, job } = await prepare('course-creator', `${HEADERS.join(',')}\nBiology,BIO-1,T1\n=Chemistry,CHE-1,T1\nNo template,NOPE-1,MISSING`);
    assert.equal(job.status, 'ready', job.message);
    assert.equal(api.writes().length, before);
    assert.equal(job.creationSummary.eligible, 2);
    assert.equal(job.owner, undefined);
    const invalid = await read(`${path}/items/rows?status=invalid`);
    assert.equal(invalid.total, 1);
    assert.match(invalid.items[0].message, /not found/);
    assert.equal((await send(`${path}/confirm`)).status, 400); // without the explicit confirmation
    assert.equal(created.length, 0);
    assert.equal((await send(`${path}/confirm`, { confirmCreation: true })).status, 202);
    const done = await wait(path, ['completed', 'completedWithErrors']);
    assert.equal(done.status, 'completed', JSON.stringify(done));
    assert.deepEqual(created.map(c => [c.Code, c.Name, c.TemplateId]).sort(), [['BIO-1', 'Biology', 10], ['CHE-1', '=Chemistry', 10]]);
    assert.equal(done.progress.percent, 100);
    assert.equal((await send(`${path}/confirm`, { confirmCreation: true })).status, 409);
    const lines = await report(path, '?language=pt-BR');
    assert.equal(lines.length, 4);
    assert.match(lines[2], /"'=Chemistry"/); // text, not a formula
    assert.match(lines[1], /"Ada Lovelace","S123","ada@example.edu"$/);
    assert.equal((await report(path, '?only=failed')).length, 2);
    // What the page shows, and the rows to correct in the format of the upload.
    const shown = await read(`${path}/results?group=done&limit=1`);
    assert.deepEqual([shown.counts, shown.total, shown.retry, shown.items.length], [{ done: 2, out: 1 }, 2, 1, 1]);
    assert.equal(shown.items[0].input, undefined);
    const retry = await (await call(`${path}/retry`)).text();
    assert.match(retry, /NOPE-1/);
    assert.doesNotMatch(retry, /BIO-1|CHE-1/);
  });

  await t.test('a course that was just made is found by its code', async () => {
    const { job } = await prepare('course-creator', `${HEADERS.join(',')}\nBiology again,BIO-1,T1`);
    assert.equal(job.status, 'completed');
    assert.equal(job.creationSummary.skipped, 1);
  });

  await t.test('Course Creator: an unclear answer is never sent again', async () => {
    nextFailure = 500;
    const { path } = await prepare('course-creator', `${HEADERS.join(',')}\nPhysics,PHY-1,T1`);
    await send(`${path}/confirm`, { confirmCreation: true });
    const done = await wait(path, ['completedWithErrors']);
    assert.equal(done.creationSummary.uncertain, 1);
    const shown = await read(`${path}/results`);
    assert.deepEqual([shown.counts, shown.states.attention, shown.retry], [{ attention: 1 }, { uncertain: 1 }, 0]); // never offered for another upload
    assert.equal(api.calls.filter(c => c.method === 'POST' && c.data?.Code === 'PHY-1').length, 1);
  });

  await t.test('Offering Creator: a new template first, then the offerings in it', async () => {
    const { path, job } = await prepare('offering-creator', `${OFFERINGS}\nClass A,DAT-A,DAT,Data,SCI,2027-1,2027-02-01-08-00,2027-06-30-23-59,\nClass B,BIO-B,T1,Another name,SCI,,,,No\nClass C,R1,T1,,SCI,,,,`, { timeZone: 'America/Sao_Paulo' });
    assert.equal(job.status, 'ready', JSON.stringify(job));
    assert.deepEqual([job.timeZone, job.offeringSummary.total, job.templateSummary.total], ['America/Sao_Paulo', 2, 1]);
    assert.deepEqual((await read(`${path}/results`)).counts, { templates: 1, ready: 2, warnings: 1, out: 1 });
    assert.match((await read(`${path}/results?group=warnings`)).items[0].warnings[0], /Another name/);
    assert.equal(offered.length, 0);
    assert.equal((await send(`${path}/confirm`, { confirmCreation: true })).status, 202);
    const done = await wait(path, ['completed', 'completedWithErrors']);
    assert.equal(done.status, 'completed', JSON.stringify(done));
    assert.deepEqual([done.progress.total, done.progress.counts.created], [2, 2]);
    assert.deepEqual(offered.map(x => [x.Code, x.CourseTemplateId, x.SemesterId, x.StartDate, x.IsActive]).sort(), [['BIO-B', 10, null, null, false], ['DAT-A', 800, 301, '2027-02-01T11:00:00.000Z', true]]);
    assert.deepEqual((await read(`${path}/results`)).counts, { templates: 1, done: 2, out: 1 });
    assert.equal((await report(path)).length, 5);
    assert.equal((await upload('offering-creator', `${OFFERINGS}\na,b,c,,d,,,,`, { timeZone: 'Mars' })).status, 400);
  });

  await t.test('Offering Updater: old and new values, the update, and a file to go back', async () => {
    const { path, job } = await prepare('offering-updater', `${UPDATES}\nU1,New name,No,,2027-06-30-23-59,2027-2|2027-1,,\nU2,,No,,,,,\nNOPE,,No,,,,,`, { timeZone: 'America/Sao_Paulo' }), before = api.writes().length;
    assert.equal(job.status, 'ready', JSON.stringify(job));
    assert.deepEqual([job.updateSummary.inactive, job.updateSummary.semester], [1, 1]);
    assert.deepEqual((await read(`${path}/results`)).counts, { ready: 1, warnings: 1, unchanged: 1, out: 1 });
    const { items: [line] } = await read(`${path}/results?group=ready&kind=semester`);
    assert.deepEqual([line.changes.map(change => change.key), line.previous], [['status', 'name', 'endDate', 'semester'], undefined]);
    assert.equal((await read(`${path}/results?group=ready&kind=look`)).total, 0);
    assert.equal((await send(`${path}/confirm`, { confirmUpdate: true })).status, 202);
    const done = await wait(path, ['completed', 'completedWithErrors']);
    assert.equal(done.status, 'completed', JSON.stringify(await read(`${path}/results`)));
    assert.deepEqual([done.progress.counts.updated, done.progress.total], [1, 1]);
    assert.deepEqual([active[401], changed[401], [...parents[401]]], [false, { Name: 'New name', EndDate: '2027-07-01T02:59:00.000Z' }, ['10', '300', '301', '302']]);
    assert.deepEqual(api.writes().slice(before).map(call => call.method), ['PUT', 'POST']);
    assert.match(await (await call(`${path}/previous`)).text(), /"U1","Unit 401","Yes","","","2027-1","",""$/);
    assert.equal((await report(path)).length, 7); // one line per change, and the two other rows
    assert.equal((await upload('offering-updater', 'OfferingCode,Semester\nU1,x')).status, 400);
  });

  await t.test('Course Re-offer: the offerings, then their content', async () => {
    const { path, job } = await prepare('course-reoffer', `${REOFFERS}\nSRC,Class A,RE-A,2027-1,2027-02-01-08-00,,\nSRC,Class B,RE-B,,,2020-01-01-08-00,No\nR1,Class C,RE-C,,,,`, { timeZone: 'America/Sao_Paulo' });
    assert.equal(job.status, 'ready', JSON.stringify(job));
    assert.deepEqual((await read(`${path}/results`)).counts, { ready: 2, warnings: 1, out: 1 });
    assert.equal(reoffered.length, 0);
    assert.equal((await send(`${path}/confirm`, { confirmReoffer: true })).status, 202);
    const copying = await wait(path, ['copiesInProcess']);
    assert.deepEqual([copying.progress.counts.inProgress, copying.progress.processed], [2, 2]);
    assert.deepEqual((await read(`${path}/results`)).counts, { progress: 2, out: 1 });
    assert.equal((await send(`${path}/check-copies`)).status, 202);
    const done = await wait(path, ['completed', 'completedWithErrors']);
    assert.equal(done.status, 'completed', JSON.stringify(await read(`${path}/results`)));
    assert.deepEqual([done.progress.counts.created, done.progress.total, done.progress.percent], [2, 2, 100]);
    assert.deepEqual(reoffered.map(x => [x.source, x.Code, x.Semesters, x.StartDate, x.IsActive]).sort(), [['100', 'RE-A', [301], '2027-02-01T11:00:00.000Z', true], ['100', 'RE-B', null, null, false]]);
    assert.deepEqual((await read(`${path}/results`)).counts, { done: 2, out: 1 });
    assert.equal(reoffered.length, 2);
    assert.equal((await send(`${path}/check-copies`)).status, 409); // nothing is left to ask about
    assert.match((await report(path))[1], /"RE-A","Class A","10","T1","Unit 10","2027-1",.*"created","COMPLETE"/);
  });

  await t.test('a database from before this tool accepts it after a start', async () => {
    await database.query("ALTER TABLE jobs_job DROP CONSTRAINT jobs_job_tool_check");
    await database.query("ALTER TABLE jobs_job ADD CONSTRAINT jobs_job_tool_check CHECK (tool IN ('course-creator', 'offering-creator', 'offering-updater', 'course-copy', 'course-deployer', 'activity-dates')) NOT VALID");
    await database.applySchema([require.resolve('../src/jobs/schema.sql')]);
    const { rows: [{ definition }] } = await database.query("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'jobs_job_tool_check'");
    assert.match(definition, /course-reoffer/);
    await database.applySchema([require.resolve('../src/jobs/schema.sql')]); // and again, as at every start
  });

  await t.test('Course Deployer: deactivate, deploy, activate, then check the copy', async () => {
    const { path, job } = await prepare('course-deployer', `${DEPLOY}SRC,R1\nSRC,R2\nSRC,NOPE`);
    assert.equal(job.status, 'ready');
    assert.equal((await send(`${path}/confirm`, { confirmReset: 'yes' })).status, 202);
    const done = await wait(path, ['activated', 'activationWithErrors', 'failed']);
    assert.equal(done.status, 'activated', JSON.stringify(done));
    assert.equal(done.deploymentSummary.submitted, 2);
    assert.deepEqual([active[201], active[202]], [true, true]);
    assert.deepEqual((await read(`${path}/results`)).counts, { progress: 2, out: 1 });
    assert.equal((await send(`${path}/check-copies`)).status, 202);
    for (let i = 0; i < 100 && (await read(path)).copyCheck?.status !== 'completed'; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal((await read(path)).copyCheck.copied, 2);
    const [listed] = (await read('/jobs?tool=course-deployer')).jobs;
    assert.deepEqual([listed.copyCheck.copied, listed.copyCheck.problems], [2, 0]);
    const shown = await read(`${path}/results?group=done`);
    assert.deepEqual([shown.counts, shown.items.map(line => line.copy)], [{ done: 2, out: 1 }, ['Copied successfully', 'Copied successfully']]);
    const lines = await report(path);
    assert.match(lines[1], /Copied successfully/);
    assert.match(lines[3], /"invalid","notAttempted"/);
    assert.equal((await send(`${path}/review`, { confirmReviewed: true })).status, 409);
    assert.equal((await send(`${path}/unknown`)).status, 404);
  });

  await t.test('Course Copy: chosen components, then a status check', async () => {
    const { path, job } = await prepare('course-copy', `${COPY}R1,R2`, { copyMode: 'selected', components: ['Content', 'Quizzes'] });
    assert.deepEqual(job.components, ['Content', 'Quizzes']);
    await send(`${path}/confirm`, { confirmCopy: true });
    assert.equal((await wait(path, ['copiesInProcess', 'copyNeedsAttention'])).status, 'copiesInProcess');
    assert.deepEqual(api.calls.find(c => c.path.endsWith('/202/copy/')).data, { SourceOrgUnitId: 201, Components: ['Content', 'Quizzes'], CallbackUrl: null });
    assert.deepEqual((await read(`${path}/results`)).counts, { progress: 1 });
    copyStatus = 'COMPLETE';
    assert.equal((await send(`${path}/check-copies`)).status, 202);
    const { progress } = await wait(path, ['copiesConcluded']);
    assert.deepEqual([progress.counts.complete, progress.total], [1, 1]); // what the job lists show after a check
    assert.deepEqual((await read(`${path}/results`)).counts, { done: 1 });
    assert.equal((await send(`${path}/check-copies`)).status, 409);
    assert.match((await report(path))[1], /"COMPLETE","copy-1","Content;Quizzes"/);
    assert.equal((await upload('course-copy', `${COPY}R1,R2`, { copyMode: 'selected' })).status, 400);
  });

  await t.test('open copies are asked about while someone looks at them', async () => {
    const seen = new Set(), later = path => database.query("UPDATE jobs_job SET updated_at = updated_at - interval '2 minutes' WHERE id = $1", [path.split('/').at(-1)]);
    const until = async (path, done) => { for (let i = 0; i < 200; i++) { const job = await read(path); seen.add(job.status); if (done(job)) return job; await new Promise(resolve => setTimeout(resolve, 50)); } return assert.fail(`${path} stayed open`); };
    copyStatus = 'PROCESSING';
    const { path } = await prepare('course-copy', `${COPY}R1,R2`, { copyMode: 'all' });
    await send(`${path}/confirm`, { confirmCopy: true });
    await wait(path, ['copiesInProcess']);
    copyStatus = 'COMPLETE';
    await read(path); await read('/jobs'); await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal((await read(path)).status, 'copiesInProcess'); // too early to ask
    await later(path); await read('/jobs');
    await until(path, job => job.status === 'copiesConcluded');
    assert.deepEqual([...seen].filter(status => ['queued', 'running'].includes(status)), []);

    const deploy = await prepare('course-deployer', `${DEPLOY}SRC,R1`);
    await send(`${deploy.path}/confirm`, { confirmReset: 'yes' });
    await wait(deploy.path, ['activated']);
    await later(deploy.path);
    await until(deploy.path, job => job.copyCheck?.copied === 1);
  });

  await t.test('Activity Dates: current and new dates before the change', async () => {
    const { path, job } = await prepare('activity-dates', `${DATES}R1\n`, { timeZone: 'America/Sao_Paulo', scheduleMode: 'uniform', activityTypes: 'quiz', start: '2027-02-01T08:00', due: '2027-02-10T23:59', end: '2027-02-12T23:59' });
    assert.equal(job.status, 'ready', JSON.stringify(job));
    const { items: [task] } = await read(`${path}/items/tasks`);
    assert.equal(task.name, quiz.Name);
    const [line] = (await read(`${path}/results?group=ready`)).items;
    assert.deepEqual([line.name, line.type, line.after.start], [quiz.Name, 'quiz', '2027-02-01T11:00:00.000Z']);
    assert.equal(quiz.StartDate, require('./fixtures/quiz-write.json').StartDate);
    await send(`${path}/confirm`, { confirmDates: true });
    const done = await wait(path, ['completed', 'completedWithErrors', 'failed']);
    assert.equal(done.status, 'completed', JSON.stringify(done));
    assert.equal(quiz.StartDate, '2027-02-01T11:00:00.000Z');
    assert.match((await report(path))[2], /"updated"/);
  });

  await t.test('jobs of all tools in one list; other people see none of them', async () => {
    const mine = await read('/jobs?limit=2');
    assert.equal(mine.total, 11);
    assert.equal(mine.jobs.length, 2);
    assert.equal((await read('/jobs?tool=course-creator')).total, 3);
    assert.equal((await read('/jobs?status=activated,completed&file=COURSES')).total, 8);
    const other = await platform.launch(tool, { sub: 'user-2' }), { id } = mine.jobs[0];
    assert.equal((await (await call('/jobs', { as: other.ltik })).json()).total, 0);
    for (const path of ['', '/items/tasks', '/results', '/retry', '/previous', '/report']) assert.equal((await call(`/tools/activity-dates/jobs/${id}${path}`, { as: other.ltik })).status, 404);
    assert.equal((await send(`/tools/activity-dates/jobs/${id}/cancel`, {}, { as: other.ltik })).status, 404);
    assert.equal((await call('/tools/course-copy/jobs/not-an-id')).status, 404);
    assert.equal((await call(`/tools/course-copy/jobs/${id}`)).status, 404); // the job of another tool
  });

  await t.test('a file of almost 5 MB with 10,000 rows is accepted by every tool', async () => {
    const pad = 'x'.repeat(440), rows = make => Array.from({ length: 10000 }, (_, i) => make(i)).join('\n');
    const files = {
      'course-creator': `${HEADERS.join(',')}\n${rows(i => `N${i}${pad},LARGE-${i},T1`)}`,
      'offering-creator': `${OFFERINGS}\n${rows(i => `N${i}${pad},LARGE-${i},T1,,SCI,,,,`)}`,
      'offering-updater': `OfferingCode,NewName\n${rows(i => `LARGE-${i},N${pad}`)}`,
      'course-copy': COPY + rows(i => `A,${pad}${i}`),
      'course-deployer': DEPLOY + rows(i => `A,${pad}${i}`),
      'activity-dates': DATES + rows(i => `${pad}${i}`),
      'course-reoffer': `${REOFFERS}\n${rows(i => `SRC,N${i}${pad},LARGE-${i},,,,`)}`,
    };
    for (const [id, csv] of Object.entries(files)) {
      assert.ok(csv.length > 4.2 * 1024 * 1024 && csv.length <= 5 * 1024 * 1024, `${id}: ${csv.length}`);
      const res = await upload(id, csv, { copyMode: 'all', start: '2027-02-01T08:00', due: '2027-02-10T23:59', end: '2027-02-12T23:59' }), body = await res.json();
      assert.equal(res.status, 201, `${id}: ${JSON.stringify(body)}`);
      assert.equal((await read(`/tools/${id}/jobs/${body.id}/items/rows?limit=1`)).total, 10000);
      assert.equal((await send(`/tools/${id}/jobs/${body.id}/cancel`)).status, 202);
      assert.equal((await read(`/tools/${id}/jobs/${body.id}`)).status, 'cancelled');
    }
  });

  await t.test('a checked job can be cancelled in every tool, and then never runs', async () => {
    const dates = { timeZone: 'America/Sao_Paulo', scheduleMode: 'uniform', activityTypes: 'quiz', start: '2028-02-01T08:00', due: '2028-02-10T23:59', end: '2028-02-12T23:59' };
    const files = {
      'course-creator': [`${HEADERS.join(',')}\nWaiting,WAIT-1,T1`, {}], 'offering-creator': [`${OFFERINGS}\nWaiting,WAIT-2,T1,,,,,,`, {}], 'offering-updater': ['OfferingCode,Active\nU2,Yes', {}],
      'course-copy': [`${COPY}R1,R2`, { copyMode: 'all' }], 'course-deployer': [`${DEPLOY}SRC,R1`, {}], 'activity-dates': [`${DATES}R1\n`, dates], 'course-reoffer': [`${REOFFERS}\nSRC,Waiting,WAIT-3,,,,`, {}],
    };
    const { tools } = await read('/tools'), writes = () => api.calls.filter(call => ['POST', 'PUT', 'DELETE'].includes(call.method)).length;
    for (const [id, [csv, fields]] of Object.entries(files)) {
      const { path, job } = await prepare(id, csv, fields), before = writes();
      assert.equal(job.status, 'ready', `${id}: ${JSON.stringify(job)}`);
      const res = await send(`${path}/cancel`);
      assert.deepEqual([res.status, (await res.json()).status], [202, 'cancelled'], id);
      assert.equal((await send(`${path}/confirm`, { [tools.find(tool => tool.id === id).confirmation]: true })).status, 409, id);
      assert.equal((await send(`${path}/cancel`)).status, 409, id);
      assert.ok((await read('/jobs?status=cancelled&limit=100')).jobs.some(x => path.endsWith(x.id)), id);
      assert.equal(writes(), before, id);
    }
  });

  await t.test('uploads that cannot be used get a clear answer', async () => {
    const expected = async (res, status, message) => { assert.equal(res.status, status); assert.match((await res.json()).message, message); };
    await expected(await upload('course-creator', 'x'.repeat(5 * 1024 * 1024 + 1)), 413, /5 MB/);
    await expected(await upload('course-creator', 'x'.repeat(7 * 1024 * 1024)), 413, /5 MB/);
    await expected(await upload('course-creator', 'wrong,headers\n1,2'), 400, /SourceCourseName/i);
    await expected(await upload('course-creator', Buffer.from([0x43, 0xe9, 0x2c])), 400, /UTF-8/);
    await expected(await upload('course-creator', 'a\0b'), 400, /plain-text/);
    await expected(await send('/tools/course-creator/jobs', { csv: 'x' }), 415, /multipart/);
    assert.equal((await upload('nothing', 'x')).status, 404);
  });

  await t.test('after a restart a session goes on, and a preview is still there', async () => {
    const { path } = await prepare('course-copy', `${COPY}R1,R2`, { copyMode: 'all' });
    await app.stop();
    app = await createApp(loadConfig(), { http });
    await app.start();
    assert.equal((await read(path)).status, 'ready');
    assert.equal((await send(`${path}/cancel`)).status, 202);
    assert.equal((await send(`${path}/confirm`, { confirmCopy: true })).status, 409);
  });

  await t.test('without the API settings the tool starts, serves its keys and refuses work', async () => {
    await app.stop();
    process.env.D2L_CLIENT_ID = '';
    app = await createApp(loadConfig(), { http });
    await app.start();
    assert.equal((await (await fetch(`${tool}/d2l-api/jwks`)).json()).keys.length, 1);
    assert.ok((await read('/tools')).tools.every(x => !x.enabled));
    assert.equal((await read('/context')).apiConfigured, false);
  });

  await t.test('before the LTI registration the tool starts, serves its keys and refuses launches', async () => {
    await app.stop();
    process.env.LTI_CLIENT_ID = '';
    process.env.LTI_PLATFORM_URL = 'https://new-site.example';
    for (const key of ['LTI_AUTH_ENDPOINT', 'LTI_KEYSET_URL', 'LTI_TOKEN_ENDPOINT', 'D2L_API_URL']) delete process.env[key];
    const config = loadConfig();
    assert.equal(config.lti.platform.authenticationEndpoint, 'https://new-site.example/d2l/lti/authenticate');
    assert.equal(config.lti.platform.keysetUrl, 'https://new-site.example/d2l/.well-known/jwks');
    assert.equal(config.api.apiUrl, 'https://new-site.example');
    app = await createApp(config, { http });
    await app.start();
    assert.equal((await fetch(`${tool}/health/database`)).status, 200);
    assert.equal((await (await fetch(`${tool}/d2l-api/jwks`)).json()).keys.length, 1);
    const login = await fetch(`${tool}/lti/login?${new URLSearchParams({ iss: 'https://new-site.example', login_hint: 'x', target_link_uri: `${tool}/lti/launch`, client_id: 'any' })}`, { redirect: 'manual' });
    assert.ok(login.status >= 400, `login answered ${login.status}`);
  });

  assert.deepEqual([...api.problems, ...platform.problems], []);
});
