'use strict';

// Offering Updater: changes offerings that already exist, one row each.
//
// job.tasks holds the offerings that will change. A task has up to four parts, each with a result
// of its own, because Brightspace needs a separate request for each:
//   course    name, state and dates, in one update
//   semester  the new semesters are added, then the old ones are removed
//   copy      homepage and navigation bar, copied from another offering (one part per origin)

const { pool } = require('../../shared/pool');
const { DEFAULT_ZONE, validateZone } = require('../../shared/time-zone');
const { NOT_A_SEMESTER, typeOf } = require('../offering-creator/jobs');
const { HEADERS, parseUpdateCsv, readRow } = require('./csv');

const WORKERS = 8, CONFIRM_WITHIN_MS = 30 * 60 * 1000, PROGRESS_MS = 1000;
const MAX_PROBLEMS = 5;                    // in a row, before the job starts nothing new
const COPY_QUIET_MS = 10 * 60 * 1000;      // no copy has ended for this long: stop waiting
const COPYING = ['PENDING', 'PROCESSING'];
const COMPONENT = { homepage: 'Homepages', navbar: 'Navbars' };
const KIND = { status: 'status', name: 'name', startDate: 'dates', endDate: 'dates', semester: 'semester', homepage: 'look', navbar: 'look' };

const minute = value => (value ? Math.floor(Date.parse(value) / 60000) : null);
const isCopying = part => COPYING.includes(part.result?.status);
const isOpen = part => !part.result || part.result.status === 'running' || isCopying(part);

// The state of an offering from its parts, or null while one is still open.
function outcome(parts) {
  if (parts.some(isOpen)) return null;
  const states = new Set(parts.map(part => part.result.status));
  if (states.size === 1) return [...states][0];
  return ['updated', 'uncertain', 'failed'].find(state => states.has(state)) === 'updated' ? 'partly' : states.has('uncertain') ? 'uncertain' : 'failed';
}

// Counts shown while a job runs, so a page never has to load every row.
function summarize(job) {
  const s = { total: job.tasks.length, updated: 0, partly: 0, failed: 0, uncertain: 0, notAttempted: 0, inactive: 0, active: 0, status: 0, name: 0, dates: 0, semester: 0, look: 0 };
  const copies = { total: 0, done: 0, bad: 0 }, origins = new Map();
  for (const task of job.tasks) {
    if (task.result?.status in s) s[task.result.status]++;
    for (const kind of new Set(task.changes.map(change => KIND[change.key]))) s[kind]++;
    const state = task.changes.find(change => change.key === 'status');
    if (state) s[state.to ? 'active' : 'inactive']++;
    for (const { key, to } of task.changes) if (KIND[key] === 'look') origins.set(to.code, to.name);
    const parts = task.parts.filter(part => part.kind === 'copy');
    if (!parts.length) continue;
    copies.total++;
    if (parts.every(part => !isOpen(part))) copies[parts.every(part => part.result.status === 'updated') ? 'done' : 'bad']++;
  }
  job.updateSummary = { ...s, copies, originCount: origins.size, origins: [...origins].slice(0, 3).map(([code, name]) => ({ code, name })) };
}

// can: { semesters(), copies() }: what the app is allowed to do besides updating courses.
function createUpdateJobs({ client, copyClient, courseCodes, can, now = Date.now, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  // The one org unit with this code. A problem in the lookup is thrown.
  function only(units, code, what) {
    const found = units.all(code);
    if (found.length > 1) throw new Error(`Code ${code} belongs to ${found.length} courses in Brightspace. Give each one its own code and upload the file again.`);
    if (!found.length) throw new Error(`${what} ${code} was not found in Brightspace.`);
    return found[0];
  }
  const brief = unit => ({ id: unit.Identifier, code: unit.Code, name: unit.Name });
  function offering(units, code) {
    const unit = only(units, code, 'Offering');
    if (typeOf(unit) !== 'courseoffering') throw new Error(`Code ${code} is not a course offering.`);
    return brief(unit);
  }
  function find(row, units) {
    row.course = offering(units, row.code);
    if (row.semesterCodes.length) {
      row.semesters = row.semesterCodes.map(code => {
        const semester = only(units, code, 'Semester');
        if (NOT_A_SEMESTER.includes(typeOf(semester))) throw new Error(`Code ${code} is not a semester.`);
        return { ...brief(semester), type: semester.Type.Code };
      });
    }
    for (const key of ['homepage', 'navbar']) {
      const code = row[`${key}Code`];
      if (!code) continue;
      if (code === row.code) throw new Error('An offering cannot get the homepage or navigation bar from itself.');
      row[key] = offering(units, code);
    }
  }

  // The semesters among the parents of a course. The course itself tells only one. A site can have a
  // type of its own for them, so the type of the semesters in the file is what says which ones are.
  function semestersIn(parents, row, current) {
    const types = new Set(['Semester', ...row.semesters.map(semester => semester.type)]), one = String(current.Semester?.Identifier ?? '');
    return parents.filter(parent => String(parent.Identifier) === one || types.has(parent.Type?.Code)).map(parent => ({ id: String(parent.Identifier), code: parent.Code ?? '', name: parent.Name ?? '' }));
  }

  // What is different from the present course. parents: read only when the row has semesters.
  function compare(row, current, parents) {
    const changes = [], change = (key, from, to) => changes.push({ key, from, to });
    row.course.name = current.Name;
    if (row.isActive !== null && row.isActive !== current.IsActive) change('status', current.IsActive, row.isActive);
    if (row.name && row.name !== current.Name) change('name', current.Name, row.name);
    // The file has no seconds, so a course that ends at 23:59:59 already ends at 23:59.
    if (row.startsAt && minute(row.startsAt) !== minute(current.StartDate)) change('startDate', current.StartDate ?? null, row.startsAt);
    if (row.endsAt && minute(row.endsAt) !== minute(current.EndDate)) change('endDate', current.EndDate ?? null, row.endsAt);
    if (row.semesters) {
      const semesters = semestersIn(parents, row, current), ids = new Set(semesters.map(semester => semester.id));
      if (ids.size !== row.semesters.length || row.semesters.some(semester => !ids.has(semester.id))) change('semester', semesters.length ? semesters : null, row.semesters.map(({ type: _type, ...semester }) => semester));
    }
    for (const key of ['homepage', 'navbar']) if (row[key]) change(key, null, row[key]); // the present one cannot be read

    const to = key => changes.find(item => item.key === key)?.to, startsAt = to('startDate') ?? current.StartDate, endsAt = to('endDate') ?? current.EndDate;
    if ((to('startDate') || to('endDate')) && startsAt && endsAt && Date.parse(startsAt) >= Date.parse(endsAt)) throw new Error('With this change the offering would end before it starts. Correct the date, or change the other date too.');
    row.changes = changes;
    if (to('status') === false && endsAt && Date.parse(endsAt) > now()) row.warnings.push({ type: 'endsLater', date: endsAt });
    if (to('status') === true && endsAt && Date.parse(endsAt) <= now()) row.warnings.push({ type: 'ended', date: endsAt });
    else if (to('endDate') && Date.parse(to('endDate')) <= now()) row.warnings.push({ type: 'newEndPassed', date: endsAt });
  }

  function partsOf(changes) {
    const parts = [], fields = changes.filter(({ key }) => ['status', 'name', 'startDate', 'endDate'].includes(key));
    if (fields.length) parts.push({ kind: 'course', keys: fields.map(change => change.key), result: null });
    if (changes.some(change => change.key === 'semester')) parts.push({ kind: 'semester', keys: ['semester'], result: null });
    const look = changes.filter(change => change.key in COMPONENT);
    for (const [originId, same] of Map.groupBy(look, change => change.to.id)) parts.push({ kind: 'copy', originId, keys: same.map(change => change.key), result: null });
    return parts;
  }

  return {
    timers: ['step2', 'step3'], summarize,
    create: ({ csv, timeZone = DEFAULT_ZONE }) => ({ timeZone: validateZone(timeZone), rows: parseUpdateCsv(csv) }),

    // A preview starts over from the saved rows. A confirmed job continues: a course update and a
    // semester change read the course again first, so they can go on. A copy that was being sent is
    // never sent again, because it could leave a second homepage.
    interrupt(job) {
      const planning = job.status === 'planning';
      if (!planning) {
        for (const task of job.tasks) {
          for (const part of task.parts) {
            if (part.kind === 'copy' && part.result?.status === 'running') part.result = { status: 'uncertain', message: 'The work was interrupted while this copy was being sent. Look at the course in Brightspace; the copy is not repeated.' };
          }
          const status = outcome(task.parts);
          if (status) task.result = { status };
        }
      }
      job.status = planning ? 'validating' : 'queued'; job.resuming = true;
      job.message = planning ? 'Validation starts again from the saved CSV. Nothing was changed.' : 'Processing resumed. Changes already made are not repeated.';
    },

    async plan(job, ctx) {
      const startedAt = now(), repeated = new Map();
      job.tasks = []; job.step2ElapsedMs = Number(job.step2ElapsedMs) || 0; job.step2StartedAt = startedAt;
      const reject = (row, message) => { row.status = 'invalid'; row.message = message; };
      for (const row of job.rows) {
        for (const key of ['message', 'course', 'semesters', 'homepage', 'navbar', 'changes', 'startsAt', 'endsAt', 'isActive']) delete row[key];
        row.status = 'pending'; row.warnings = [];
        repeated.set(row.code, (repeated.get(row.code) ?? 0) + 1);
      }
      for (const row of job.rows) {
        try {
          readRow(row, job.timeZone);
          if (repeated.get(row.code) > 1) throw new Error('This offering code is in more than one row, so all of them are left out.');
          if (row.semesterCodes.length && !can.semesters()) throw new Error('The app has no permission to change semesters yet. Leave SemesterCode empty, or ask the administrator of the app.');
          if ((row.homepageCode || row.navbarCode) && !can.copies()) throw new Error('The app cannot copy homepages and navigation bars with its current settings.');
        } catch (error) { reject(row, error.message); }
      }
      const waiting = () => job.rows.filter(row => row.status === 'pending');
      const units = await courseCodes.find(job, 'step2', waiting().flatMap(row => [row.code, ...row.semesterCodes, row.homepageCode, row.navbarCode]), ctx);
      for (const row of waiting()) try { find(row, units); } catch (error) { reject(row, error.message); }
      // Whether the origin has its old or its new homepage would depend on the order of the copies.
      const changing = new Set(waiting().filter(row => row.homepage || row.navbar).map(row => row.course.id));
      for (const row of waiting()) if ([row.homepage, row.navbar].some(origin => origin && changing.has(origin.id))) reject(row, 'The origin of the homepage or navigation bar gets a new one in the same file. Use two files, one after the other.');

      const readable = waiting(), progress = done => { job.progress = { phase: 'courses', processed: done, total: readable.length }; job.step2ProgressAt = now(); };
      const save = () => ctx.saveProgress({ progress: job.progress, step2StartedAt: job.step2StartedAt, step2ProgressAt: job.step2ProgressAt });
      let done = 0, savedAt = now();
      progress(0);
      if (readable.length) await save();
      await pool(readable, WORKERS, async row => {
        let current, parents;
        try {
          current = await client.readCourse(row.course.id);
          if (row.semesters) parents = await client.readParents(row.course.id);
        } catch (error) {
          if (error.persistenceFailure) throw error;
          current = null;
          reject(row, error.status ? `Brightspace could not read this course (HTTP ${error.status}). Upload the file again later.` : 'Brightspace did not give the present values of this course. Upload the file again later.');
        }
        if (current) try { compare(row, current, parents); } catch (error) { reject(row, error.message); }
        progress(++done);
        if (now() - savedAt >= PROGRESS_MS) { savedAt = now(); await save(); }
      }, async () => { await ctx.check(); return true; });

      for (const row of waiting()) {
        row.status = row.changes.length ? 'eligible' : 'unchanged';
        if (row.changes.length) job.tasks.push({ row: row.row, orgUnitId: row.course.id, changes: row.changes, parts: partsOf(row.changes), result: null });
      }
      job.status = job.tasks.length ? 'ready' : 'completed'; job.expiresAt = now() + CONFIRM_WITHIN_MS;
      if (!job.tasks.length) job.message = 'The offerings already have the values in the file. There is nothing to change.';
      job.step2ElapsedMs += Math.max(0, now() - startedAt); job.step2StartedAt = null; job.step2ProgressAt = now();
    },

    async execute(job, { save, renew, isCancelled }) {
      const startedAt = now();
      let stop = false, problems = 0;
      job.step3ElapsedMs = Number(job.step3ElapsedMs) || 0; job.step3StartedAt = job.step3ProgressAt = startedAt;

      const record = (index, part, result) => {
        const task = job.tasks[index], status = (part.result = result, outcome(task.parts));
        task.result = status ? { status } : { status: 'running' };
        job.step3ProgressAt = now();
        return save(job, { tasks: [index] });
      };
      // A run of problems without a success between them is about the site, not about one course.
      const count = ({ status, fatal, problem }) => { stop ||= Boolean(fatal); if (status === 'updated') problems = 0; else if (problem) problems++; };
      const run = {
        course: ({ orgUnitId, changes }, _part, before) => {
          const field = { status: 'IsActive', name: 'Name', startDate: 'StartDate', endDate: 'EndDate' };
          return client.updateCourse(orgUnitId, Object.fromEntries(changes.filter(change => field[change.key]).map(change => [field[change.key], change.to])), before);
        },
        semester: ({ orgUnitId, changes }, _part, before) => {
          const { from, to } = changes.find(change => change.key === 'semester');
          return client.changeSemesters(orgUnitId, { from: (from ?? []).map(semester => semester.id), to: to.map(semester => semester.id) }, before);
        },
        copy: async ({ orgUnitId }, part, before) => {
          const { status, systemic, jobToken, message } = await copyClient.copy(part.originId, orgUnitId, part.keys.map(key => COMPONENT[key]), before);
          return jobToken ? { status, jobToken } : { status, problem: systemic, message };
        },
      };

      await pool(job.tasks, WORKERS, async (task, index) => {
        for (const part of task.parts) {
          if (part.result && part.result.status !== 'running') continue; // 'running' here was interrupted
          if (stop || problems >= MAX_PROBLEMS || await isCancelled()) { part.result = { status: 'notAttempted', message: 'Not started because processing was stopped.' }; continue; }
          await renew();
          await record(index, part, { status: 'running' });
          const { fatal, problem, ...result } = await run[part.kind](task, part, () => renew());
          count({ ...result, fatal, problem });
          await record(index, part, result);
        }
        const status = outcome(task.parts); // nothing was sent for the parts left out: the last save stores them
        if (status) task.result = { status };
      });

      // Brightspace copies in the background: ask until every copy has ended.
      const copying = () => job.tasks.flatMap((task, index) => task.parts.filter(isCopying).map(part => ({ index, part })));
      const ended = { COMPLETE: { status: 'updated' }, FAILED: { status: 'failed', message: 'Brightspace could not make this copy.' }, CANCELLED: { status: 'failed', message: 'The copy was cancelled in Brightspace.' },
        COMPLETE_WITH_ERRORS: { status: 'uncertain', message: 'Brightspace finished the copy with errors. Look at the course in Brightspace.' } };
      let wait = 2000, movedAt = now();
      for (let open = copying(); open.length; open = copying()) {
        if (await isCancelled(true) || now() - movedAt >= COPY_QUIET_MS) {
          for (const { index, part } of open) await record(index, part, { status: 'uncertain', jobToken: part.result.jobToken, message: 'Brightspace accepted this copy but had not finished it when this job ended. See Copy Course History in Brightspace.' });
          break;
        }
        await delay(wait);
        wait = Math.min(15000, wait * 1.5);
        await renew();
        await pool(open, WORKERS, async ({ index, part }) => {
          let status;
          try { status = await copyClient.check(job.tasks[index].orgUnitId, part.result.jobToken); } catch (error) { if (error.persistenceFailure) throw error; return; } // asked again in the next round
          if (!ended[status]) return;
          movedAt = now();
          await record(index, part, { ...ended[status], jobToken: part.result.jobToken });
        });
        job.step3ProgressAt = now();
        await save(job, { tasks: [] }); // the page sees that the job is alive
      }

      if (await isCancelled(true)) {
        job.status = 'cancelled'; job.message = 'Cancelled. Offerings that were already updated keep their new values.';
      } else job.status = job.tasks.every(task => task.result.status === 'updated') ? 'completed' : 'completedWithErrors';
      job.step3ElapsedMs += Math.max(0, now() - startedAt); job.step3StartedAt = null; job.step3ProgressAt = now();
    },
  };
}

module.exports = { HEADERS, KIND, createUpdateJobs };
