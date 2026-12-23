'use strict';

// Course Re-offer: one new course offering per row, with the content of its source course.
//
// Brightspace creates the offering first and copies the content after that. So a task has a result
// for the offering and, in result.copy, one for its content:
//   WAITING                    the copy is not listed yet
//   PENDING, PROCESSING        Brightspace is copying
//   COMPLETE                   the offering is ready to use
//   COMPLETE_WITH_ERRORS, FAILED, CANCELLED
//   UNCONFIRMED                only in jobs of an earlier version, which waited for the copies
// The job ends when every offering is created. Its status is then 'copiesInProcess', and the copies are
// asked about when someone selects "Check copies now" (see ../copy-check.js).

const { pool } = require('../../shared/pool');
const { DEFAULT_ZONE, validateZone } = require('../../shared/time-zone');
const { NOT_A_SEMESTER, typeOf, isSending } = require('../offering-creator/jobs');
const { runCheck } = require('../copy-check');
const { HEADERS, parseReofferCsv, readRow } = require('./csv');

const WORKERS = 8, CONFIRM_WITHIN_MS = 30 * 60 * 1000, PROGRESS_MS = 1000;
const MAX_PROBLEMS = 5;                    // in a row, before the job starts nothing new
const LOOKUPS = 3, LOOKUP_MS = 2000;       // after an unclear answer, how often the new code is looked for
const LISTED_WITHIN_MS = 10 * 60 * 1000;   // a copy that is not in the copy logs after this long gets a note
const CLOCK_MARGIN_MS = 60 * 60 * 1000;    // the clock of Brightspace may be behind ours

const COPYING = ['WAITING', 'PENDING', 'PROCESSING'];
const isCopying = result => result?.status === 'created' && COPYING.includes(result.copy?.status);
const COPY_MESSAGES = {
  COMPLETE_WITH_ERRORS: 'Brightspace finished the copy of the content with errors. See Copy Course History in Brightspace.',
  FAILED: 'The offering was created, but Brightspace could not copy the content. See Copy Course History in Brightspace.',
  CANCELLED: 'The offering was created, but the copy of the content was cancelled in Brightspace.',
};
const NOT_LISTED = 'The offering was created, but the copy of its content is not in the records of Brightspace yet. See Copy Course History in Brightspace.';

// Counts shown while a job runs, so a page never has to load every row.
function summarize(job) {
  const s = { total: job.tasks.length, created: 0, ready: 0, copying: 0, copyProblems: 0, failed: 0, uncertain: 0, notAttempted: 0, waiting: 0, active: 0, noSemester: 0, invalid: 0 }, sources = new Set();
  for (const { SourceId, IsActive, SemesterId, result } of job.tasks) {
    sources.add(SourceId);
    if (IsActive) s.active++;
    if (!SemesterId) s.noSemester++;
    if (!result || isSending(result)) s.waiting++;
    else s[result.status]++;
    if (result?.status === 'created') s[isCopying(result) ? 'copying' : result.copy.status === 'COMPLETE' ? 'ready' : 'copyProblems']++;
  }
  for (const row of job.rows) if (row.status === 'invalid') s.invalid++;
  job.reofferSummary = { ...s, inactive: s.total - s.active, sources: sources.size };
}

function createReofferJobs({ client, courseCodes, now = Date.now, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  // The one org unit with this code. A problem in the lookup is thrown.
  function only(units, code, what) {
    const found = units.all(code);
    if (found.length > 1) throw new Error(`Code ${code} belongs to ${found.length} courses in Brightspace. Give each one its own code and upload the file again.`);
    if (!found.length) throw new Error(`${what} ${code} was not found in Brightspace.`);
    return found[0];
  }
  const brief = unit => ({ id: unit.Identifier, code: unit.Code, name: unit.Name });

  function check(row, units) {
    const source = only(units, row.sourceCode, 'Source course');
    if (typeOf(source) !== 'sourcecourse') throw new Error(`Code ${row.sourceCode} is not a source course.`);
    row.source = brief(source);
    if (row.semesterCode) {
      const semester = only(units, row.semesterCode, 'Semester');
      if (NOT_A_SEMESTER.includes(typeOf(semester))) throw new Error(`Code ${row.semesterCode} is not a semester.`);
      row.semester = brief(semester);
    }
    if (units.all(row.code).length) throw new Error('This offering code already exists in Brightspace. The existing course is not changed.');
    if (row.endsAt && Date.parse(row.endsAt) <= now()) row.warnings.push({ type: 'ended', date: row.endsAt });
  }

  // Whether an offering exists after an unclear answer. Its code was free at the check, so a course
  // offering that now has this code and this name is the one that was asked for.
  async function findCreated(task) {
    for (let attempt = 1; ; attempt++) {
      let units = [];
      try { units = await courseCodes.search(task.Code, async () => {}); } catch (error) { if (error.persistenceFailure) throw error; }
      if (units.length === 1 && typeOf(units[0]) === 'courseoffering' && units[0].Name.trim() === task.Name) return units[0].Identifier;
      if (units.length || attempt >= LOOKUPS) return null;
      await delay(LOOKUP_MS);
    }
  }

  return {
    timers: ['step2', 'step3', 'copyCheck'], summarize,
    create: ({ csv, timeZone = DEFAULT_ZONE }) => ({ timeZone: validateZone(timeZone), rows: parseReofferCsv(csv) }),

    // A preview starts over from the saved rows. A confirmed job continues, and a creation
    // with an unclear outcome is never sent again.
    interrupt(job) {
      const planning = job.status === 'planning';
      for (const task of job.tasks) if (isSending(task.result)) task.result = { status: 'uncertain', message: 'Creation outcome is unconfirmed after interruption. Inspect Brightspace; the request was not repeated.' };
      job.status = planning ? 'validating' : 'queued'; job.resuming = true;
      job.message = planning ? 'Validation starts again from the saved CSV. Nothing was created.' : 'Processing resumed. Courses already created are not created again.';
    },

    async plan(job, ctx) {
      const startedAt = now(), repeated = new Map();
      job.tasks = []; job.step2ElapsedMs = Number(job.step2ElapsedMs) || 0; job.step2StartedAt = startedAt;
      const reject = (row, message) => { row.status = 'invalid'; row.message = message; };
      for (const row of job.rows) {
        for (const key of ['message', 'source', 'semester', 'template', 'startsAt', 'endsAt', 'isActive']) delete row[key];
        row.status = 'pending'; row.warnings = [];
        repeated.set(row.code, (repeated.get(row.code) ?? 0) + 1);
      }
      for (const row of job.rows) {
        try {
          readRow(row, job.timeZone);
          if (repeated.get(row.code) > 1) throw new Error('This offering code is in more than one row, so all of them are left out.');
        } catch (error) { reject(row, error.message); }
      }
      const waiting = () => job.rows.filter(row => row.status === 'pending');
      const units = await courseCodes.find(job, 'step2', waiting().flatMap(row => [row.sourceCode, row.code, row.semesterCode]), ctx);
      for (const row of waiting()) try { check(row, units); } catch (error) { reject(row, error.message); }

      // Each source course is asked once for its template, however many rows re-offer it.
      const sources = [...Map.groupBy(waiting(), row => row.source.id).values()];
      const progress = done => { job.progress = { phase: 'courses', processed: done, total: sources.length }; job.step2ProgressAt = now(); };
      const save = () => ctx.saveProgress({ progress: job.progress, step2StartedAt: job.step2StartedAt, step2ProgressAt: job.step2ProgressAt });
      let done = 0, savedAt = now();
      progress(0);
      if (sources.length) await save();
      await pool(sources, WORKERS, async rows => {
        const { source } = rows[0];
        let template, problem = null;
        try {
          template = await client.readTemplate(source.id);
          if (!template) problem = `Source course ${source.code} is not in a course template, so Brightspace cannot re-offer it.`;
        } catch (error) {
          if (error.persistenceFailure) throw error;
          problem = `The course template of source course ${source.code} could not be read. Upload the file again later.`;
        }
        for (const row of rows) if (problem) reject(row, problem); else row.template = template;
        progress(++done);
        if (now() - savedAt >= PROGRESS_MS) { savedAt = now(); await save(); }
      }, async () => { await ctx.check(); return true; });

      for (const row of waiting()) {
        row.status = 'eligible';
        job.tasks.push({ row: row.row, SourceId: row.source.id, Name: row.name, Code: row.code, SemesterId: row.semester?.id ?? null, StartDate: row.startsAt, EndDate: row.endsAt, IsActive: row.isActive, result: null });
      }
      job.status = job.tasks.length ? 'ready' : 'completed'; job.expiresAt = now() + CONFIRM_WITHIN_MS;
      if (!job.tasks.length) job.message = 'Validation finished with no eligible rows. Download the results report for skipped and invalid rows.';
      job.step2ElapsedMs += Math.max(0, now() - startedAt); job.step2StartedAt = null; job.step2ProgressAt = now();
    },

    async execute(job, { save, renew, isCancelled }) {
      const record = (index, result) => { job.tasks[index].result = result; job.step3ProgressAt = now(); return save(job, { tasks: [index] }); };
      const finish = async () => {
        const cancelled = await isCancelled(true);
        // Copies that Brightspace has started go on after a stop, so they can still be asked about.
        if (cancelled) { job.cancelRequestedAt ??= now(); job.message = 'Cancelled. Courses already created stay in Brightspace.'; }
        job.status = job.tasks.some(({ result }) => isCopying(result)) ? 'copiesInProcess' : cancelled ? 'cancelled' : job.tasks.every(({ result }) => result?.copy?.status === 'COMPLETE') ? 'completed' : 'completedWithErrors';
      };

      if (job.operation === 'check') {
        const open = [...job.tasks.keys()].filter(index => isCopying(job.tasks[index].result));
        await runCheck(job, open, { askedAt: index => job.tasks[index].result.copy.askedAt, pool, workers: WORKERS, now, renew, ask: async (index, counted) => {
          const { SourceId, result } = job.tasks[index], since = result.sentAt - CLOCK_MARGIN_MS;
          let { status, copyId } = result.copy, message, log;
          try {
            copyId ??= await client.findCopy(SourceId, result.CreatedOrgUnitId, since) ?? undefined;
            if (copyId) status = await client.readCopy(result.CreatedOrgUnitId, copyId);
            else if (now() - result.sentAt >= LISTED_WITHIN_MS) message = NOT_LISTED;
          } catch (error) {
            if (error.persistenceFailure) throw error;
            message = 'Status check unavailable. Saved results retained; try checking again.';
          }
          // The status says only that there were errors. Without the messages the outcome stays the same.
          if (COPY_MESSAGES[status]) try { log = await client.readLog(SourceId, result.CreatedOrgUnitId, copyId, since); } catch (error) { if (error.persistenceFailure) throw error; }
          counted();
          await record(index, { ...result, copy: { status, copyId, askedAt: now(), message: COPY_MESSAGES[status] ?? message, ...log } });
        } });
        return finish();
      }

      const startedAt = now();
      let stop = false, problems = 0;
      job.step3ElapsedMs = Number(job.step3ElapsedMs) || 0; job.step3StartedAt = job.step3ProgressAt = startedAt;
      await pool(job.tasks, WORKERS, async (task, index) => {
        if (task.result) return;
        // Nothing was sent for these, so the last save stores them.
        if (stop || problems >= MAX_PROBLEMS || await isCancelled()) { task.result = { status: 'notAttempted', message: 'Not started because processing was stopped.' }; return; }
        await renew();
        const sentAt = now();
        await record(index, { status: 'uncertain', submissionIntent: true, message: 'Creation outcome unconfirmed. Check Brightspace before retrying.' });
        const { orgUnitId: answered, fatal, problem, ...result } = await client.reoffer(task, () => renew());
        const orgUnitId = answered ?? (result.status === 'uncertain' ? await findCreated(task) : null);
        if (orgUnitId) {
          problems = 0;
          await record(index, { status: 'created', submissionAttempted: true, CreatedOrgUnitId: orgUnitId, said: result.said, foundByCode: !answered, sentAt, copy: { status: 'WAITING' } });
          return;
        }
        stop ||= Boolean(fatal);
        if (problem) problems++;
        await record(index, { ...result, submissionIntent: result.status === 'uncertain', submissionAttempted: Boolean(result.submissionAttempted) });
      });
      await finish();
      job.step3ElapsedMs += Math.max(0, now() - startedAt); job.step3StartedAt = null; job.step3ProgressAt = now();
    },
  };
}

module.exports = { HEADERS, createReofferJobs, isCopying };
