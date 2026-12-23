'use strict';

// Offering Creator: one empty course offering per row, in the template of that row. A template that
// does not exist is created first, in the department of the row.
//
// job.tasks holds the new templates (kind 'template') and then the offerings (kind 'offering').

const { pool } = require('../../shared/pool');
const { DEFAULT_ZONE, validateZone } = require('../../shared/time-zone');
const { HEADERS, parseOfferingCsv, readRow, checkNewCode } = require('./csv');

const WORKERS = 8, CONFIRM_WITHIN_MS = 30 * 60 * 1000, PROGRESS_MS = 1000;
const MAX_PROBLEMS = 5; // refusals for lack of permission and unclear answers, before a step stops

const typeOf = unit => String(unit.Type.Code ?? '').replace(/[^a-z]/gi, '').toLowerCase();
// Sites give the units above a template other names (faculty, school), so any other type is accepted.
const NOT_A_DEPARTMENT = ['organization', 'coursetemplate', 'courseoffering', 'sourcecourse', 'semester', 'section', 'group'];
const plain = name => name.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

// Sent, and without an answer so far.
const isSending = result => result?.status === 'uncertain' && result.submissionIntent && result.submissionAttempted === undefined;
const templatesOf = job => job.tasks.filter(task => task.kind === 'template');
const offeringsOf = job => job.tasks.filter(task => task.kind === 'offering');

// Counts shown while a job runs, so a page never has to load every row.
function summarize(job) {
  const count = tasks => {
    const counts = { created: 0, failed: 0, uncertain: 0, notAttempted: 0, inProgress: 0, total: tasks.length };
    // An offering whose template was not created needs attention, like one that failed.
    for (const { result } of tasks) if (result) counts[isSending(result) ? 'inProgress' : result.status === 'blocked' ? 'failed' : result.status]++;
    return counts;
  };
  const offerings = offeringsOf(job), active = offerings.filter(task => task.IsActive).length;
  job.offeringSummary = { ...count(offerings), invalid: job.rows.filter(row => row.status === 'invalid').length, active, inactive: offerings.length - active, noSemester: offerings.filter(task => !task.SemesterId).length };
  job.templateSummary = count(templatesOf(job));
}

function createOfferingJobs({ client, courseCodes, now = Date.now }) {
  // The one org unit with this code, or null. A problem in the lookup is thrown.
  function only(units, code, what) {
    if (units.length > 1) throw new Error(`Code ${code} belongs to ${units.length} courses in Brightspace. Give each one its own code and upload the file again.`);
    if (!units.length && what) throw new Error(`${what} ${code} was not found in Brightspace.`);
    return units[0] ?? null;
  }
  const brief = unit => ({ id: unit.Identifier, code: unit.Code, name: unit.Name });

  function check(row, units, newCodes) {
    checkNewCode('OfferingCode', row.code);
    row.department = row.semester = null;
    if (row.departmentCode) {
      const department = only(units.all(row.departmentCode), row.departmentCode, 'Department');
      if (NOT_A_DEPARTMENT.includes(typeOf(department))) throw new Error(`Code ${row.departmentCode} is not a department.`);
      row.department = brief(department);
    }
    if (row.semesterCode) {
      const semester = only(units.all(row.semesterCode), row.semesterCode, 'Semester');
      if (typeOf(semester) !== 'semester') throw new Error(`Code ${row.semesterCode} is not a semester.`);
      row.semester = brief(semester);
    }
    if (units.all(row.code).length) throw new Error('This offering code already exists in Brightspace. The existing course is not changed.');
    const template = only(units.all(row.templateCode), row.templateCode);
    if (template) {
      if (typeOf(template) !== 'coursetemplate') throw new Error(`Code ${row.templateCode} is not a course template.`);
      row.template = brief(template);
      if (row.templateName && plain(row.templateName) !== plain(template.Name)) row.warnings.push(`The file says "${row.templateName}". The template keeps its name.`);
      return;
    }
    if (!row.templateName) throw new Error(`Template ${row.templateCode} does not exist, and the row has no template name. Correct the code, or add a name to create the template.`);
    if (!row.department) throw new Error(`Template ${row.templateCode} does not exist, and the row has no department code. Correct the code, or add a department to create the template in.`);
    checkNewCode('TemplateCode', row.templateCode);
    row.template = { id: null, code: row.templateCode, name: row.templateName };
    newCodes.set(row.templateCode, [...(newCodes.get(row.templateCode) ?? []), row]);
  }

  // The rows of one new template must agree on it: otherwise nobody knows what to create.
  function agree(rows, code, offeringCodes, reject) {
    const problem = offeringCodes.has(code) ? `Code ${code} is given to a new template and to a new offering. Use two different codes.`
      : new Set(rows.map(row => row.templateName)).size > 1 ? `The file gives new template ${code} more than one name. Use the same name in every row.`
        : new Set(rows.map(row => row.department.id)).size > 1 ? `The file puts new template ${code} in more than one department. Use the same department in every row.` : null;
    if (problem) for (const row of rows) reject(row, problem);
  }

  // Warns when an existing template is in another department than the row says.
  async function checkDepartments(job, rows, { check: stillWanted, saveProgress }) {
    const byTemplate = Map.groupBy(rows.filter(row => row.template.id && row.department), row => row.template.id);
    let processed = 0, savedAt = now();
    const progress = () => { job.progress = { phase: 'templates', processed, total: byTemplate.size }; job.step2ProgressAt = now(); return saveProgress({ progress: job.progress, step2StartedAt: job.step2StartedAt, step2ProgressAt: job.step2ProgressAt }); };
    if (byTemplate.size) await progress();
    await pool([...byTemplate], WORKERS, async ([templateId, members]) => {
      let parents = null;
      try { parents = await client.parents(templateId); } catch (error) { if (error.persistenceFailure) throw error; }
      for (const row of members) {
        if (!parents) row.warnings.push('Brightspace did not say in which department this template is.');
        else if (!parents.some(unit => unit.id === row.department.id)) row.warnings.push(parents.length ? `The file says department ${row.departmentCode}, but the template is in ${parents.map(unit => unit.code || unit.name).join(', ')}. It stays there.` : `The file says department ${row.departmentCode}, but the template is in no department. It stays there.`);
      }
      processed++;
      if (now() - savedAt >= PROGRESS_MS) { savedAt = now(); await progress(); }
    }, async () => { await stillWanted(); return true; });
  }

  return {
    timers: ['step2', 'step3'], summarize,
    create: ({ csv, timeZone = DEFAULT_ZONE }) => ({ timeZone: validateZone(timeZone), rows: parseOfferingCsv(csv) }),

    // A preview starts over from the saved rows. A confirmed job continues, and a creation with an
    // unclear outcome is never sent again.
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
        for (const key of ['message', 'department', 'semester', 'template', 'startsAt', 'endsAt', 'isActive']) delete row[key];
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
      const units = await courseCodes.find(job, 'step2', waiting().flatMap(row => [row.code, row.templateCode, row.departmentCode, row.semesterCode]), ctx);
      const newCodes = new Map();
      for (const row of waiting()) try { check(row, units, newCodes); } catch (error) { reject(row, error.message); }
      const offeringCodes = new Set(waiting().map(row => row.code));
      for (const [code, rows] of newCodes) agree(rows, code, offeringCodes, reject);
      const ready = waiting();
      await checkDepartments(job, ready, ctx);

      for (const [code, [first]] of Map.groupBy(ready.filter(row => !row.template.id), row => row.templateCode)) {
        job.tasks.push({ kind: 'template', Name: first.templateName, Code: code, DepartmentId: first.department.id, result: null });
      }
      for (const row of ready) {
        row.status = 'eligible';
        job.tasks.push({ kind: 'offering', row: row.row, Name: row.name, Code: row.code, TemplateId: row.template.id, TemplateCode: row.templateCode, SemesterId: row.semester?.id ?? null, StartDate: row.startsAt, EndDate: row.endsAt, IsActive: row.isActive, result: null });
      }
      job.status = ready.length ? 'ready' : 'completed'; job.expiresAt = now() + CONFIRM_WITHIN_MS;
      if (!ready.length) job.message = 'Validation finished with no eligible rows. Download the results report for skipped and invalid rows.';
      job.step2ElapsedMs += Math.max(0, now() - startedAt); job.step2StartedAt = null; job.step2ProgressAt = now();
    },

    async execute(job, { save, renew, isCancelled }) {
      const startedAt = now(), templates = new Map(templatesOf(job).map(task => [task.Code, task]));
      let stop = false; // for both steps
      job.step3ElapsedMs = Number(job.step3ElapsedMs) || 0; job.step3StartedAt = job.step3ProgressAt = startedAt;

      // send(task) returns the result, or { status: 'blocked' } without sending anything.
      async function step(kind, send) {
        const positions = job.tasks.flatMap((task, index) => (task.kind === kind ? [index] : []));
        let problems = 0;
        await pool(positions, WORKERS, async index => {
          const task = job.tasks[index];
          if (task.result) return;
          const record = result => { task.result = result; job.step3ProgressAt = now(); return save(job, { tasks: [index] }); };
          // Nothing was sent for these, so the last save stores them.
          if (stop || problems >= MAX_PROBLEMS || await isCancelled()) { task.result = { status: 'notAttempted', message: 'Not started because processing was stopped.' }; return; }
          const { blocked, request } = send(task);
          if (blocked) return record({ status: 'blocked', message: blocked });
          await renew();
          await record({ status: 'uncertain', submissionIntent: true, message: 'Creation outcome unconfirmed. Check Brightspace before retrying.' });
          const { orgUnitId, fatal, problem, ...result } = await request(() => renew());
          if (result.status === 'created') return record({ status: 'created', submissionAttempted: true, CreatedOrgUnitId: orgUnitId, message: 'Created in Brightspace.' });
          stop ||= Boolean(fatal);
          if (problem) problems++;
          return record({ ...result, submissionIntent: result.status === 'uncertain', submissionAttempted: Boolean(result.submissionAttempted) });
        });
      }
      await step('template', task => ({ request: before => client.createTemplate(task, before) }));
      await step('offering', task => {
        const result = task.TemplateId ? null : templates.get(task.TemplateCode).result;
        if (result?.status === 'uncertain') return { blocked: 'It is not clear whether its new template was created. Look for the template in Brightspace first.' };
        if (result && result.status !== 'created') return { blocked: 'Its new template was not created.' };
        return { request: before => client.createOffering(task, task.TemplateId ?? result.CreatedOrgUnitId, before) };
      });
      if (await isCancelled(true)) {
        job.status = 'cancelled'; job.message = 'Cancelled. Courses already created stay in Brightspace.';
      } else job.status = job.tasks.every(task => task.result.status === 'created') ? 'completed' : 'completedWithErrors';
      job.step3ElapsedMs += Math.max(0, now() - startedAt); job.step3StartedAt = null; job.step3ProgressAt = now();
    },
  };
}

module.exports = { HEADERS, createOfferingJobs, isSending };
