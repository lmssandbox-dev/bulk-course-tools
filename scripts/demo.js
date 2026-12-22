'use strict';

// Tries the whole tool without Brightspace: `npm run demo`, then open the address it prints.
// It uses a throwaway PostgreSQL and a small invented Brightspace site. Nothing leaves this computer.

const crypto = require('node:crypto');
const { globalSetup, globalTeardown } = require('../test/helpers/postgres');
const { startPlatform, createBrightspaceApi, API } = require('../test/helpers/brightspace');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');

const PORT = Number(process.env.PORT) || 3100, tool = `http://localhost:${PORT}`;
const closing = [], pause = ms => new Promise(resolve => setTimeout(resolve, ms)), SLOW = Number(process.env.DEMO_DELAY_MS ?? 250);

// ---- the invented site ----
const units = new Map(), add = (id, code, name, typeId, type) => units.set(String(id), { Identifier: String(id), Code: code, Name: name, Type: { Id: typeId, Code: type } });
const SUBJECTS = ['Biology', 'Chemistry', 'Physics', 'Algebra', 'World History', 'Statistics', 'Music Theory', 'Economics'];
[['SCI', 'Science'], ['HUM', 'Humanities']].forEach(([code, name], i) => { add(50 + i, `DEP-${code}`, `${name} Department`, 170, 'Department'); add(10 + i, `TPL-${code}`, `${name} template`, 4, 'Course Template'); });
SUBJECTS.forEach((name, i) => {
  const code = name.slice(0, 3).toUpperCase();
  add(100 + i, `${code}-SRC`, `${name}, source course`, 2, 'Source Course');
  for (let n = 1; n <= 12; n++) add(1000 + i * 100 + n, `${code}-S${String(n).padStart(2, '0')}`, `${name}, section ${n}`, 3, 'Course Offering');
});
const inactive = new Set(), parents = new Map(), quizzes = new Map(), copies = new Map();
let nextId = 9000;
const quizzesOf = id => quizzes.get(id) ?? quizzes.set(id, ['Week 1 quiz', 'Week 2 quiz', 'Final exam'].map((Name, i) => ({ ...structuredClone(require('../test/fixtures/quiz-write.json')), QuizId: Number(id) * 10 + i, Name, StartDate: i === 1 ? null : '2026-08-03T11:00:00.000Z', DueDate: '2026-08-10T02:59:00.000Z', EndDate: '2026-08-12T02:59:00.000Z' }))).get(id);

const lp = '/d2l/api/lp/1.60', le = '/d2l/api/le/1.97';
const course = id => ({ ...units.get(id), IsActive: !inactive.has(id), StartDate: null, EndDate: null, Description: { Html: '', Text: '' }, CanSelfRegister: false, LocaleId: null, ForceLocale: false, ShowAddressBook: true });
const product = (ProductCode, version) => ({ ProductCode, LatestVersion: version, SupportedVersions: [version] });
const routes = {
  [`GET ${lp}/orgstructure/`]: ({ query }) => ({ PagingInfo: { HasMoreItems: false }, Items: [...units.values()].filter(unit => unit.Code === query.get('exactOrgUnitCode')) }),
  [`GET ${lp}/orgstructure/{id}`]: ({ params: [id] }) => units.get(id) ?? { httpError: 404 },
  [`GET ${lp}/outypes/`]: () => [{ Id: 2, Code: 'Source Course', Name: 'Source Course' }],
  [`GET ${lp}/organization/info`]: () => ({ Identifier: '6606' }),
  [`GET ${lp}/orgstructure/{id}/parents/`]: ({ params: [id] }) => [...parents.get(id) ?? ['6606']].map(Identifier => ({ Identifier })),
  [`POST ${lp}/orgstructure/{id}/parents/`]: ({ params: [id], data }) => { parents.set(id, new Set([...parents.get(id) ?? ['6606'], String(data)])); return null; },
  [`DELETE ${lp}/orgstructure/{id}/parents/{parent}`]: ({ params: [id, parent] }) => { parents.get(id)?.delete(parent); return null; },
  // A code with FAIL is refused, and one with LOST gets no clear answer.
  [`POST ${lp}/sourceCourses/`]: ({ data }) => { if (/FAIL/.test(data.Code)) return { httpError: 400 }; if (/LOST/.test(data.Code)) return { httpError: 500 }; add(++nextId, data.Code, data.Name, 2, 'Source Course'); return { OrgUnitId: nextId }; },
  [`GET ${lp}/courses/{id}`]: ({ params: [id] }) => (units.has(id) ? course(id) : { httpError: 404 }),
  [`PUT ${lp}/courses/{id}`]: ({ params: [id], data }) => { if (data.IsActive) inactive.delete(id); else inactive.add(id); return null; },
  [`POST ${lp}/sourceCourses/{id}/deploy`]: () => ++nextId,
  [`GET ${le}/ccb/logs`]: ({ query }) => ({ Next: null, Objects: [{ CopyCourseJobId: 5, Message: `Todos os dados copiados com êxito do orgUnitId: ${query.get('sourceOrgUnitId')} para o orgUnitId: ${query.get('destinationOrgUnitId')}` }] }),
  [`GET ${le}/import/{id}/copy/{token}`]: ({ params: [, token] }) => ({ Status: Date.now() - copies.get(token) > 15000 ? 'COMPLETE' : 'PROCESSING' }),
  [`GET ${le}/{id}/dropbox/folders/`]: () => [],
  [`GET ${le}/{id}/discussions/forums/`]: () => [],
  [`GET ${le}/{id}/quizzes/`]: ({ params: [id] }) => ({ Next: null, Objects: quizzesOf(id) }),
  [`GET ${le}/{id}/quizzes/{quiz}`]: ({ params: [id, quiz] }) => structuredClone(quizzesOf(id).find(item => item.QuizId === Number(quiz))),
  [`PUT ${le}/{id}/quizzes/{quiz}`]: ({ params: [id, quiz], data }) => { const { StartDate, DueDate, EndDate } = data; Object.assign(quizzesOf(id).find(item => item.QuizId === Number(quiz)), { StartDate, DueDate, EndDate }); return null; },
  'GET /d2l/api/lp/versions/': () => product('lp', '1.60'),
  'GET /d2l/api/le/versions/': () => product('le', '1.98'),
  'POST /d2l/api/versions/check': ({ data }) => ({ Supported: true, Versions: data.map(({ ProductCode, Version }) => ({ ProductCode, Version, Supported: true, LatestVersion: ProductCode === 'lp' ? '1.60' : '1.98' })) }),
};

async function main() {
  await globalSetup();
  const platform = await startPlatform({ after: fn => closing.push(fn) }, { toolKeys: async () => (await fetch(`${tool}/d2l-api/jwks`)).json() });
  const site = createBrightspaceApi({ tokens: platform.tokens, routes });
  const http = async config => {
    const { pathname } = new URL(config.url);
    if ((config.method ?? 'GET').toUpperCase() !== 'GET') await pause(SLOW);
    if (!/\/copy\/$/.test(pathname)) return site.http(config);
    const token = `copy-${crypto.randomUUID()}`;
    copies.set(token, Date.now());
    return { status: 202, headers: { 'x-request-cost': '1', 'x-rate-limit-remaining': '49000' }, data: { JobToken: token } };
  };
  Object.assign(process.env, {
    PORT: String(PORT), DATABASE_URL: process.env.TEST_DATABASE_URL, DATABASE_SSL: 'false', LTI_PLATFORM_URL: platform.issuer, LTI_CLIENT_ID: 'test-client', LTI_AUTH_ENDPOINT: `${platform.issuer}/auth`,
    LTI_TOKEN_ENDPOINT: `${platform.issuer}/lti-token`, LTI_KEYSET_URL: `${platform.issuer}/jwks`, LTI_DEPLOYMENT_ID: 'deploy-1', D2L_API_URL: API, D2L_TOKEN_URL: `${platform.issuer}/token`, D2L_CLIENT_ID: 's2s-client',
    D2L_SCOPE: 'core:*:* organizations:*:* orgunits:*:* manageCourses:*:* datasets:*:* dropbox:*:* quizzing:*:* discussions:*:*', D2L_LP_VERSION: '1.60', D2L_LE_VERSION: '1.97',
    D2L_DEPARTMENT_TYPE_ID: '170', D2L_API_ALLOWED_ROLES: 'Instructor', ORG_LIBRARY_SYNC_ENABLED: 'false',
    D2L_PRIVATE_KEY: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  const app = await createApp(loadConfig(), { http });
  await app.start();
  closing.unshift(() => app.stop({ waitMs: 500 }));

  const library = app.orgLibrary.store, token = await library.claim(true), generation = crypto.randomUUID();
  await library.stage(generation, [...units.values()].map(unit => ({ ...unit, lifecycle: 'current', deleted: false, observedAt: 1 })));
  await library.publish(token, generation, 1, Date.now(), { syncMode: 'full' });
  await library.finish(token, Date.now() + 86400000);

  const { ltik } = await platform.launch(tool);
  console.log(`\nDemo with invented data. Open:\n${tool}/app/?ltik=${ltik}\n\nCourse codes: TPL-SCI and TPL-HUM (templates), DEP-SCI and DEP-HUM (departments),\n${SUBJECTS.map(name => `${name.slice(0, 3).toUpperCase()}-SRC`).join(', ')} (source courses), BIO-S01 to ECO-S12 (sections).\nPress Ctrl+C to stop.\n`);
}

async function close() {
  for (const fn of closing) await Promise.resolve(fn()).catch(() => {});
  await globalTeardown();
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, close);
main().catch(error => { console.error(error); close(); });
