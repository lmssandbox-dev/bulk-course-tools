'use strict';

const { id } = require('../../shared/id');
const { courseStatusPayload } = require('../course-deployer/client');
const { deploymentDiagnostics } = require('../course-deployer/diagnostics');

// The answers with which Brightspace says that it changed nothing.
const REJECTED = [400, 401, 403, 404, 429];
const statusOf = error => error.response?.status ?? error.status ?? null;

const sameTime = (a, b) => a === b || (Boolean(a) && Boolean(b) && Date.parse(a) === Date.parse(b));
const has = (course, changes) => Object.entries(changes).every(([key, value]) => (/Date$/.test(key) ? sameTime(course[key], value) : course[key] === value));

// Every change reads the present value first, so repeating one that went through sends nothing.
//
// Results: { status: 'updated' | 'failed' | 'uncertain', message }, and
//   said     the answer in Brightspace's own words, without secrets: 'HTTP 403: …'
//   fatal    the next requests would have the same problem
//   problem  they might: the job stops after a few of these in a row
function saidBy(error, token) {
  const { httpStatus, responseDetails } = deploymentDiagnostics(error.response, token);
  return httpStatus ? `HTTP ${httpStatus}${responseDetails ? `: ${responseDetails.slice(0, 500)}` : ''}` : undefined;
}

function createUpdateClient({ api, http, oauth, lpRoot, lpVersion }) {
  const courseUrl = value => `${lpRoot}/courses/${id(value)}`;
  const parentsUrl = value => `${lpRoot}/orgstructure/${id(value)}/parents/`;

  async function readCourse(orgUnitId) {
    const course = await api.read(courseUrl(orgUnitId));
    if (id(course?.Identifier) !== id(orgUnitId) || typeof course.IsActive !== 'boolean') throw new Error('Unexpected course');
    return course;
  }
  async function readParents(orgUnitId) {
    const parents = await api.read(parentsUrl(orgUnitId));
    if (!Array.isArray(parents)) throw new Error('Unexpected parents');
    return parents;
  }
  const unread = (what, error) => {
    if (error.persistenceFailure) throw error; // the rate limit could not be saved: not an answer of Brightspace
    const status = statusOf(error);
    return { status: 'failed', fatal: [401, 429].includes(status), problem: true, message: status ? `Brightspace could not read ${what} (HTTP ${status}). Nothing was sent.` : `Brightspace did not answer. ${what[0].toUpperCase()}${what.slice(1)} could not be read, and nothing was sent.` };
  };
  // Sends one write, once. Returns null when it was accepted or its outcome must be read back.
  async function send(config, words, beforeSend) {
    let token;
    try { token = await oauth.getAccessToken(); } catch { return { status: 'failed', fatal: true, message: 'Authentication failed; the change was not sent.' }; }
    await beforeSend();
    try {
      await http({ timeout: 30000, maxRedirects: 0, ...config, headers: { Authorization: `Bearer ${token}`, ...config.headers } });
      return null;
    } catch (error) {
      if (error.persistenceFailure) throw error;
      const status = statusOf(error);
      if (!REJECTED.includes(status)) return null;
      return { status: 'failed', fatal: [401, 429].includes(status), problem: status === 403, message: words[status] ?? `Brightspace refused the request (HTTP ${status}).`, said: saidBy(error, token) };
    }
  }

  return {
    readCourse,

    // changes: any of Name, IsActive, StartDate, EndDate. The PUT replaces all the settings of the
    // course, so the others are read just before and sent back as they are.
    async updateCourse(orgUnitId, changes, beforeSend) {
      let payload;
      try {
        const course = await readCourse(orgUnitId);
        if (has(course, changes)) return { status: 'updated' };
        payload = { ...courseStatusPayload(course, course.IsActive, lpVersion), ...changes };
      } catch (error) { return unread('this course', error); }
      const refused = await send({ method: 'PUT', url: courseUrl(orgUnitId), data: payload }, {
        400: 'Brightspace refused the new values (HTTP 400).', 403: 'The service user has no permission to change this course.', 404: 'Brightspace no longer has this course.',
      }, beforeSend);
      if (refused) return refused;
      try {
        const course = await readCourse(orgUnitId), now = courseStatusPayload(course, course.IsActive, lpVersion);
        const kept = Object.keys(payload).every(key => (/Date$/.test(key) ? sameTime(now[key], payload[key]) : JSON.stringify(now[key]) === JSON.stringify(payload[key])));
        if (kept) return { status: 'updated' };
        return { status: 'uncertain', problem: true, message: has(course, changes) ? 'The new values are there, but another setting of the course looks different. Look at the course in Brightspace.' : 'Brightspace does not show the new values. Look at the course in Brightspace.' };
      } catch (error) {
        if (error.persistenceFailure) throw error;
        return { status: 'uncertain', problem: true, message: 'No clear answer from Brightspace. Look at the course there first.' };
      }
    },

    // The org units a course is directly in: its template and its semesters, each with its type.
    readParents,

    // A course is in a semester because the semester is one of its parents. All the new ones are added
    // before an old one is removed, so a refusal never leaves the course without a semester.
    async changeSemesters(orgUnitId, { from, to }, beforeSend) {
      const read = async () => new Set((await readParents(orgUnitId)).map(parent => id(parent.Identifier)));
      const again = async () => { try { return await read(); } catch (error) { if (error.persistenceFailure) throw error; return null; } };
      const wanted = to.map(id), old = from.map(id);
      let parents;
      try { parents = await read(); } catch (error) { return unread('the semesters of this course', error); }
      const missing = wanted.filter(semester => !parents.has(semester));
      if (missing.length) {
        // Old ones go last, so while a new one is missing all of them must still be there.
        if (old.some(semester => !parents.has(semester))) return { status: 'failed', message: 'The semesters of this course changed after the check, so they were left as they are. Upload the file again.' };
        for (const semester of missing) {
          const refused = await send({ method: 'POST', url: parentsUrl(orgUnitId), data: semester, headers: { 'Content-Type': 'application/json' } }, { // the body is only the number
            // D2L documents 400 as a lack of permission to attach org units.
            400: 'Brightspace did not add the new semester (HTTP 400). The service user probably has no permission to attach courses to a semester. No semester was removed.', 403: 'Brightspace did not allow the semester change. Either the service user may not edit the organization structure, or the access of the app has no scope for it. No semester was removed.', 404: 'Brightspace no longer has this course or semester.',
          }, beforeSend);
          if (refused && semester === missing[0]) return { ...refused, problem: true };
          if (refused) return { ...refused, status: 'uncertain', message: 'Only some of the new semesters were added, and no old one was removed. Look at the course in Brightspace.' };
        }
        parents = await again();
        if (!parents || wanted.some(semester => !parents.has(semester))) return { status: 'uncertain', problem: true, message: 'It is not clear whether the new semesters were added. Look at the course in Brightspace.' };
      }
      const leaving = old.filter(semester => !wanted.includes(semester) && parents.has(semester));
      if (!leaving.length) return { status: 'updated' };
      let fatal = false, said;
      for (const semester of leaving) {
        const refused = await send({ method: 'DELETE', url: `${parentsUrl(orgUnitId)}${semester}` }, {}, beforeSend);
        fatal ||= Boolean(refused?.fatal);
        said ??= refused?.said;
      }
      parents = await again();
      if (parents && wanted.every(semester => parents.has(semester)) && !leaving.some(semester => parents.has(semester))) return { status: 'updated' };
      return { status: 'uncertain', fatal, problem: true, said, message: 'The course is in the new semesters, but an old one was not removed. Remove it in Brightspace.' };
    },
  };
}

module.exports = { createUpdateClient, saidBy };
