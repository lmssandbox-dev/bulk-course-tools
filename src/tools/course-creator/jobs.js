'use strict';

// Course Creator: one Source Course per row, from the template of that row.

const { parse } = require('csv-parse/sync');
const { pool } = require('../../shared/pool');

const HEADERS = ['SourceCourseName', 'SourceCourseCode', 'TemplateCode'];
const MAX_ROWS = 10000, MAX_BYTES = 5 * 1024 * 1024, WORKERS = 8, CONFIRM_WITHIN_MS = 30 * 60 * 1000;
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_CSV' });

function parseCreationCsv(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw invalid('Use a UTF-8 CSV of at most 5 MB.');
  let records;
  try { records = parse(text, { bom: true, trim: true, skip_empty_lines: true, info: true }); } catch { throw invalid('Malformed CSV.'); }
  const header = records.shift()?.record;
  if (header?.length !== HEADERS.length || !HEADERS.every(name => header.includes(name))) throw invalid(`Headers must be ${HEADERS.join(',')}.`);
  if (!records.length || records.length > MAX_ROWS) throw invalid('Provide between 1 and 10,000 source courses.');
  return records.map(({ record, info }) => ({ row: info.lines, name: record[header.indexOf('SourceCourseName')], code: record[header.indexOf('SourceCourseCode')], templateCode: record[header.indexOf('TemplateCode')], status: 'pending' }));
}

const typeOf = unit => String(unit.Type.Code ?? '').replace(/[^a-z]/gi, '').toLowerCase();

// Sent, and without an answer so far.
const isSending = result => result?.status === 'uncertain' && result.submissionIntent && result.submissionAttempted === undefined;

// Counts shown while a job runs, so a page never has to load every row.
function summarize(job) {
  const counts = { eligible: 0, skipped: 0, invalid: 0, created: 0, inProgress: 0, failed: 0, uncertain: 0, notAttempted: 0, total: job.tasks.length };
  for (const row of job.rows) if (row.status in counts) counts[row.status]++;
  for (const { result } of job.tasks) if (result) counts[isSending(result) ? 'inProgress' : result.status]++;
  job.creationSummary = counts;
}

function createCreationJobs({ client, courseCodes, now = Date.now }) {
  // What to create for a row, or null when its Source Course exists already.
  function check(row, courses) {
    const template = courses.one(row.templateCode);
    if (typeOf(template) !== 'coursetemplate') throw new Error(`Code ${row.templateCode} is not a course template.`);
    row.templateName = template.Name;
    const existing = courses.all(row.code), sources = existing.filter(unit => typeOf(unit) === 'sourcecourse');
    if (sources.length < existing.length) throw new Error('This code belongs to another current organizational-unit type.');
    if (!sources.length) return { row: row.row, Name: row.name, Code: row.code, TemplateId: template.Identifier, result: null };
    row.message = `A current Source Course already uses this code (Org Unit ID${sources.length === 1 ? '' : 's'}: ${sources.map(unit => unit.Identifier).join(', ')}).`;
    return null;
  }

  return {
    timers: ['step2', 'step3'], summarize,
    create: ({ csv }) => ({ rows: parseCreationCsv(csv) }),

    // A preview starts over from the saved rows. A confirmed job continues, and a creation with an
    // unclear outcome is never sent again.
    interrupt(job) {
      const planning = job.status === 'planning';
      for (const task of job.tasks) if (isSending(task.result)) task.result = { status: 'uncertain', message: 'Creation outcome is unconfirmed after interruption. Inspect Brightspace; the request was not repeated.' };
      job.status = planning ? 'validating' : 'queued'; job.resuming = true;
      job.message = planning ? 'Validation starts again from the saved CSV. Nothing was created.' : 'Processing resumed. Courses already created are not created again.';
    },

    async plan(job, ctx) {
      const startedAt = now(), rowsWithCode = new Map();
      job.tasks = []; job.step2ElapsedMs = Number(job.step2ElapsedMs) || 0; job.step2StartedAt = startedAt;
      for (const row of job.rows) {
        row.status = 'pending'; delete row.message; delete row.templateName;
        rowsWithCode.set(row.code, (rowsWithCode.get(row.code) || 0) + 1);
      }
      const reject = (row, message) => { row.status = 'invalid'; row.message = message; };
      for (const row of job.rows) {
        if (!row.name || !row.code || !row.templateCode) reject(row, 'The source course name, its code and the template code are required.');
        else if (rowsWithCode.get(row.code) > 1) reject(row, 'Duplicate Source Course code in CSV; every row with this code was excluded.');
      }
      const pending = job.rows.filter(row => row.status === 'pending');
      const courses = await courseCodes.find(job, 'step2', pending.flatMap(row => [row.templateCode, row.code]), ctx);
      for (const row of pending) {
        try {
          const task = check(row, courses);
          row.status = task ? 'eligible' : 'skipped';
          if (task) job.tasks.push(task);
        } catch (error) { reject(row, error.message); }
      }
      job.status = job.tasks.length ? 'ready' : 'completed'; job.expiresAt = now() + CONFIRM_WITHIN_MS;
      if (!job.tasks.length) job.message = 'Validation finished with no eligible rows. Download the results report for skipped and invalid rows.';
      job.step2ElapsedMs += Math.max(0, now() - startedAt); job.step2StartedAt = null; job.step2ProgressAt = now();
    },

    async execute(job, { save, renew, isCancelled }) {
      const startedAt = now();
      let stop = false;
      job.step3ElapsedMs = Number(job.step3ElapsedMs) || 0; job.step3StartedAt = job.step3ProgressAt = startedAt;
      await pool(job.tasks, WORKERS, async (task, index) => {
        if (task.result) return;
        // Nothing was sent for these, so the last save stores them.
        if (stop || await isCancelled()) { task.result = { status: 'notAttempted', message: 'Not started because processing was stopped.' }; return; }
        const record = result => { task.result = result; job.step3ProgressAt = now(); return save(job, { tasks: [index] }); };
        await renew();
        await record({ status: 'uncertain', submissionIntent: true, message: 'Creation outcome unconfirmed. Check Brightspace before retrying.' });
        const result = await client.create(task, () => renew());
        if (result.status === 'created') return record({ status: 'created', submissionAttempted: true, CreatedOrgUnitId: result.orgUnitId, message: 'Created in Brightspace.' });
        stop ||= Boolean(result.systemic) || result.status === 'uncertain';
        return record({ ...result, submissionIntent: result.status === 'uncertain', submissionAttempted: Boolean(result.submissionAttempted) });
      });
      if (await isCancelled(true)) {
        job.status = 'cancelled'; job.message = 'Cancelled. Courses already created stay in Brightspace.';
      } else job.status = job.tasks.some(task => ['failed', 'uncertain'].includes(task.result.status)) ? 'completedWithErrors' : 'completed';
      job.step3ElapsedMs += Math.max(0, now() - startedAt); job.step3StartedAt = null; job.step3ProgressAt = now();
    },
  };
}

module.exports = { HEADERS, parseCreationCsv, createCreationJobs, isSending };
