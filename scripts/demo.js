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
[['SCI', 'Science'], ['HUM', 'Humanities']].forEach(([code, name], i) => { add(10 + i, `TPL-${code}`, `${name} template`, 4, 'Course Template'); });
[['DEP-SCI', 'School of Science'], ['DEP-HUM', 'School of Humanities']].forEach(([code, name], i) => { add(20 + i, code, name, 203, 'Department'); });
['2027-1', '2027-2'].forEach((code, i) => { add(30 + i, code, `Semester ${code}`, 210, 'Período'); });
SUBJECTS.forEach((name, i) => {
  const code = name.slice(0, 3).toUpperCase();
  add(100 + i, `${code}-SRC`, `${name}, source course`, 2, 'Source Course');
  for (let n = 1; n <= 12; n++) add(1000 + i * 100 + n, `${code}-S${String(n).padStart(2, '0')}`, `${name}, section ${n}`, 3, 'Course Offering');
});
const inactive = new Set(), settings = new Map(), parents = new Map(), quizzes = new Map(), copies = new Map(), filling = new Map(); // filling: a re-offered course -> the copy of its content
let nextId = 9000;
const quizzesOf = id => quizzes.get(id) ?? quizzes.set(id, ['Week 1 quiz', 'Week 2 quiz', 'Final exam'].map((Name, i) => ({ ...structuredClone(require('../test/fixtures/quiz-write.json')), QuizId: Number(id) * 10 + i, Name, StartDate: i === 1 ? null : '2026-08-03T11:00:00.000Z', DueDate: '2026-08-10T02:59:00.000Z', EndDate: '2026-08-12T02:59:00.000Z' }))).get(id);

const lp = '/d2l/api/lp/1.60', le = '/d2l/api/le/1.97';
// Every offering is in its template, a department and, except for the open courses of section 12, a semester.
parents.set('107', new Set(['21'])); // ECO-SRC is in no template, so it cannot be re-offered
const parentsOf = id => parents.get(id) ?? parents.set(id, new Set(['10', '20', ...(Number(id) % 100 === 12 ? [] : ['30'])])).get(id);
const semesterOf = id => { const unit = units.get([...parentsOf(id)].find(parent => units.get(parent)?.Type.Code === 'Período')); return unit ? { Identifier: unit.Identifier, Name: unit.Name, Code: unit.Code } : null; };
const course = id => ({ ...units.get(id), IsActive: !inactive.has(id), StartDate: '2027-02-01T11:00:00.000Z', EndDate: '2027-07-01T02:59:00.000Z', ...settings.get(id), Semester: semesterOf(id), Description: { Html: '', Text: '' }, CanSelfRegister: false, LocaleId: null, ForceLocale: false, ShowAddressBook: true });
const product = (ProductCode, version) => ({ ProductCode, LatestVersion: version, SupportedVersions: [version] });
const routes = {
  [`GET ${lp}/orgstructure/`]: ({ query }) => ({ PagingInfo: { HasMoreItems: false }, Items: [...units.values()].filter(unit => unit.Code === query.get('exactOrgUnitCode')) }),
  // A code with FAIL is refused, and one with LOST gets no clear answer.
  [`POST ${lp}/sourceCourses/`]: ({ data }) => { if (/FAIL/.test(data.Code)) return { httpError: 400 }; if (/LOST/.test(data.Code)) return { httpError: 500 }; add(++nextId, data.Code, data.Name, 2, 'Source Course'); return { OrgUnitId: nextId }; },
  [`POST ${lp}/coursetemplates/`]: ({ data }) => { if (/FAIL/.test(data.Code)) return { httpError: 403 }; add(++nextId, data.Code, data.Name, 4, 'Course Template'); return units.get(String(nextId)); },
  [`POST ${lp}/courses/`]: ({ data }) => { if (/FAIL/.test(data.Code)) return { httpError: 400 }; if (/LOST/.test(data.Code)) return { httpError: 500 }; add(++nextId, data.Code, data.Name, 3, 'Course Offering'); if (!data.IsActive) inactive.add(String(nextId)); return units.get(String(nextId)); },
  [`GET ${lp}/courses/{id}`]: ({ params: [id] }) => (units.has(id) ? course(id) : { httpError: 404 }),
  [`PUT ${lp}/courses/{id}`]: ({ params: [id], data }) => {
    if (/-S11$/.test(units.get(id).Code)) return { httpError: 403 }; // section 11 refuses every update
    if (data.IsActive) inactive.delete(id); else inactive.add(id);
    units.get(id).Name = data.Name;
    settings.set(id, Object.fromEntries(['StartDate', 'EndDate'].filter(key => data[key]).map(key => [key, data[key]])));
    return null;
  },
  [`GET ${lp}/orgstructure/{id}/parents/`]: ({ params: [id] }) => [...parentsOf(id)].map(parent => units.get(parent)),
  [`POST ${lp}/orgstructure/{id}/parents/`]: ({ params: [id], data }) => { parentsOf(id).add(String(data)); return null; },
  [`DELETE ${lp}/orgstructure/{id}/parents/{parent}`]: ({ params: [id, parent] }) => { parentsOf(id).delete(parent); return null; },
  [`POST ${lp}/sourceCourses/{id}/deploy`]: () => ++nextId,
  // As above, and the copy of a code with ERRORS ends with errors. A copy is listed after 3 seconds.
  [`POST ${lp}/sourceCourses/{id}/reofferCourse`]: ({ params: [id], data }) => {
    if (/FAIL/.test(data.Code)) return { httpError: 403, data: { detail: 'Not allowed for this course' } };
    if (/LOST/.test(data.Code)) return { httpError: 500 };
    add(++nextId, data.Code, data.Name, 3, 'Course Offering');
    if (!data.IsActive) inactive.add(String(nextId));
    parents.set(String(nextId), new Set([...parentsOf(id)].filter(parent => parent !== '30').concat((data.Semesters ?? []).map(String))));
    filling.set(String(nextId), { copyId: 50000 + nextId, at: Date.now(), end: /ERRORS/.test(data.Code) ? 'COMPLETE_WITH_ERRORS' : 'COMPLETE' });
    return { OrgUnitId: nextId };
  },
  [`GET ${le}/ccb/logs`]: ({ query }) => (filling.has(query.get('destinationOrgUnitId')) ? { Next: null, Objects: Date.now() - filling.get(query.get('destinationOrgUnitId')).at < 3000 ? [] : [{ CopyCourseJobId: filling.get(query.get('destinationOrgUnitId')).copyId, Message: 'Course copy started' }, ...(filling.get(query.get('destinationOrgUnitId')).end === 'COMPLETE' ? [] : [{ CopyCourseJobId: filling.get(query.get('destinationOrgUnitId')).copyId, Message: 'Error: Rubrics could not be copied' }])] } : { Next: null, Objects: [{ CopyCourseJobId: 5, Message: `All data copied successfully from orgUnitId: ${query.get('sourceOrgUnitId')} to orgUnitId: ${query.get('destinationOrgUnitId')}` }] }),
  [`GET ${lp}/organization/info`]: () => ({ Identifier: '1', Name: 'Demo site', TimeZone: 'America/Sao_Paulo' }),
  [`GET ${le}/import/{id}/copy/{token}`]: ({ params: [id, token] }) => ({ Status: filling.has(id) ? (Date.now() - filling.get(id).at > 10000 ? filling.get(id).end : 'PROCESSING') : !copies.has(token) || Date.now() - copies.get(token) > 15000 ? 'COMPLETE' : 'PROCESSING' }),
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
    if ((config.method ?? 'GET').toUpperCase() !== 'GET' || /\/orgstructure\/$/.test(pathname)) await pause(SLOW);
    if (!/\/copy\/$/.test(pathname)) return site.http(config);
    const token = `copy-${crypto.randomUUID()}`;
    copies.set(token, Date.now());
    return { status: 202, headers: { 'x-request-cost': '1', 'x-rate-limit-remaining': '49000' }, data: { JobToken: token } };
  };
  Object.assign(process.env, {
    PORT: String(PORT), DATABASE_URL: process.env.TEST_DATABASE_URL, DATABASE_SSL: 'false', LTI_PLATFORM_URL: platform.issuer, LTI_CLIENT_ID: 'test-client', LTI_AUTH_ENDPOINT: `${platform.issuer}/auth`,
    LTI_TOKEN_ENDPOINT: `${platform.issuer}/lti-token`, LTI_KEYSET_URL: `${platform.issuer}/jwks`, LTI_DEPLOYMENT_ID: 'deploy-1', D2L_API_URL: API, D2L_TOKEN_URL: `${platform.issuer}/token`, D2L_CLIENT_ID: 's2s-client',
    D2L_SCOPE: 'core:*:* organizations:*:* orgunits:*:* manageCourses:*:* dropbox:*:* quizzing:*:* discussions:*:*', D2L_LP_VERSION: '1.60', D2L_LE_VERSION: '1.97',
    D2L_API_ALLOWED_ROLES: 'Instructor',
    D2L_PRIVATE_KEY: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  const app = await createApp(loadConfig(), { http });
  await app.start();
  closing.unshift(() => app.stop({ waitMs: 500 }));

  const { ltik } = await platform.launch(tool);
  console.log(`\nDemo with invented data. Open:\n${tool}/app/?ltik=${ltik}\n\nCourse codes: TPL-SCI and TPL-HUM (templates), DEP-SCI and DEP-HUM (departments),\n2027-1 and 2027-2 (semesters), ${SUBJECTS.map(name => `${name.slice(0, 3).toUpperCase()}-SRC`).join(', ')} (source courses), BIO-S01 to ECO-S12 (sections).\nPress Ctrl+C to stop.\n`);
}

async function close() {
  for (const fn of closing) await Promise.resolve(fn()).catch(() => {});
  await globalTeardown();
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, close);
main().catch(error => { console.error(error); close(); });
