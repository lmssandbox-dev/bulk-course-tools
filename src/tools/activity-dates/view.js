'use strict';

const DONE = ['updated', 'unchanged'];

// One line per activity, plus the CSV rows and courses that were left out, ordered by course.
// See src/jobs/results.js for the groups.
module.exports = {
  headers: ['OrgUnitId', 'OrgUnitCode'],
  view(job, { finished }) {
    const courses = new Map(job.courses.map(course => [course.orgUnitId, course])), rules = new Map((job.rules ?? []).map(rule => [rule.id, rule.label])), rows = new Map(job.rows.map(row => [row.row, row]));
    const inputOf = row => [row?.orgUnitId, row?.orgUnitCode];
    const lines = [];
    for (const row of job.rows) {
      const course = courses.get(row.resolvedId), broken = row.status === 'valid' && course?.status === 'invalid';
      if (row.status !== 'invalid' && row.status !== 'duplicate' && !broken) continue;
      lines.push({ row: row.row, course: { id: row.resolvedId ?? row.orgUnitId, code: course?.code ?? row.orgUnitCode, name: course?.name }, status: broken ? 'invalid' : row.status, detail: row.resolutionMessage || row.message || course?.message || '', group: 'out', retry: row.status !== 'duplicate', input: inputOf(row) });
    }
    const totals = new Map();
    for (const task of job.tasks) {
      const total = totals.get(task.orgUnitId) ?? totals.set(task.orgUnitId, { changes: 0, unchanged: 0 }).get(task.orgUnitId);
      total[task.preview?.status === 'unchanged' ? 'unchanged' : 'changes']++;
    }
    for (const task of job.tasks) {
      const course = courses.get(task.orgUnitId), { result } = task;
      const line = {
        row: course?.row, course: { id: task.orgUnitId, code: course?.code, name: course?.name }, courseTotal: totals.get(task.orgUnitId),
        name: task.name, type: task.activity.type, rule: rules.get(task.ruleId) ?? null, before: task.preview?.verifiedDates ?? {}, after: task.dates ?? job.dates ?? {},
        status: task.preview?.status, detail: task.preview?.error?.message ?? '', group: DONE.concat('ready').includes(task.preview?.status) ? 'ready' : 'out', retry: false, input: inputOf(rows.get(course?.row)),
      };
      if (job.confirmedAt) {
        const status = result?.status ?? 'pending', waiting = ['pending', 'running'].includes(status);
        if (waiting && !finished) Object.assign(line, { status: 'waiting', group: 'waiting' });
        else Object.assign(line, { status: waiting ? 'notAttempted' : status, detail: result?.error?.message ?? '', group: DONE.includes(status) ? 'done' : 'attention', retry: status !== 'uncertain' && !DONE.includes(status) });
      }
      lines.push(line);
    }
    // Activities are found in the order the courses answer; show them in the order of the file.
    return lines.sort((a, b) => a.row - b.row);
  },
};
