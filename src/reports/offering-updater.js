'use strict';

const { results } = require('../tools/offering-updater/view');

const HEADINGS = ['CSV row', 'Course ID', 'Code', 'Name', 'What changes', 'Before', 'After', 'Status', 'Message', 'Warnings'];
const LABEL = { status: 'Active', name: 'Name', startDate: 'Start UTC', endDate: 'End UTC', semester: 'Semester', homepage: 'Homepage', navbar: 'Navigation bar' };
const WARNING = { endsLater: 'Becomes inactive before its end date.', ended: 'Becomes active, but its end date has passed.', newEndPassed: 'The new end date has already passed.' };

function valueOf(key, value, before) {
  if (value === null) return before && ['homepage', 'navbar'].includes(key) ? 'Not known' : '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return typeof value === 'object' ? (key === 'semester' ? value.map(semester => semester.code).join('|') : `Copied from ${value.code}`) : value;
}

// One line per change, so a file can be filtered by what changed; one line for a row without any.
function rows(job) {
  const tasks = new Map(job.tasks.map(task => [task.row, task]));
  return job.rows.flatMap(row => {
    const start = [row.row, row.course?.id, row.code, row.course?.name], warnings = (row.warnings ?? []).map(({ type }) => WARNING[type]).join(' ');
    if (row.status !== 'eligible') return [{ failed: row.status === 'invalid', cells: [...start, '', '', '', row.status, row.message, warnings] }];
    const { changed = [], problems = [], copying = [], group } = job.confirmedAt ? results(tasks.get(row.row), !['queued', 'running'].includes(job.status)) : {};
    return row.changes.map(({ key, from, to }) => {
      const problem = problems.find(state => state.keys.includes(key)), status = !job.confirmedAt ? 'eligible' : changed.includes(key) ? 'updated' : copying.includes(key) ? 'PROCESSING' : problem?.status ?? group;
      const message = problem ? [problem.detail, problem.said && `Brightspace: ${problem.said}`].filter(Boolean).join(' ') || (status === 'notAttempted' ? 'Not started because the job was cancelled.' : '') : '';
      return { failed: Boolean(problem), cells: [...start, LABEL[key], valueOf(key, from, true), valueOf(key, to), status, message, warnings] };
    });
  });
}

module.exports = { fileName: 'offering-updater-results.csv', HEADINGS, rows };
