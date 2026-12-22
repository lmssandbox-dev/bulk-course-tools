'use strict';

const HEADINGS = ['Record', 'CSV row', 'Source Course ID', 'Source Course Code', 'Source Course Name', 'Activity type', 'Activity ID', 'Activity Name', 'Status', 'Rule ID', 'Rule label', 'Requested Start UTC', 'Requested Due UTC', 'Requested End UTC', 'Current Start UTC', 'Current Due UTC', 'Current End UTC', 'Message', 'Selected time zone'];
const NONE = ['', '', '', '', '', ''];

function rows(job) {
  const courses = new Map(job.courses.map(course => [course.orgUnitId, course])), rules = new Map((job.rules ?? []).map(rule => [rule.id, rule.label]));
  const cancelled = Boolean(job.cancelledDuringStep3 || job.cancelRequestedAt), zone = job.timeZone;
  const output = job.rows.map(row => {
    const id = row.resolvedId || row.orgUnitId, course = courses.get(id);
    return {
      failed: row.status === 'invalid' || course?.status === 'invalid',
      cells: ['CSV', row.row, id, course?.code || row.orgUnitCode, course?.name, '', '', '', row.status, '', '', ...NONE, row.resolutionMessage || row.message || course?.message, zone],
    };
  });
  for (const task of job.tasks) {
    const result = task.result || (cancelled ? { ...task.preview, status: 'pending' } : task.preview), course = courses.get(task.orgUnitId), dates = task.dates || job.dates || {};
    output.push({
      failed: ['failed', 'skipped', 'uncertain'].includes(result.status) || (cancelled && result.status === 'pending'),
      cells: [
        'Activity', course?.row, task.orgUnitId, course?.code, course?.name, task.activity.type, task.activity.id, task.name, result.status, task.ruleId, rules.get(task.ruleId),
        dates.start, dates.due, dates.end, result.verifiedDates?.start, result.verifiedDates?.due, result.verifiedDates?.end,
        result.error?.message || (cancelled && result.status === 'pending' ? 'Not attempted because the job was cancelled.' : ''), zone,
      ],
    });
  }
  for (const course of job.courses) if (course.coverage?.unmatched) output.push({
    failed: false,
    cells: ['Course summary', course.row, course.orgUnitId, course.code, course.name, '', '', '', 'unmatched excluded', '', '', ...NONE, `${course.coverage.unmatched} unmatched activities excluded from updates`, zone],
  });
  return output;
}

module.exports = { fileName: 'activity-dates-results.csv', HEADINGS, rows };
