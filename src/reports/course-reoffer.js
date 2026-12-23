'use strict';

const { outcome } = require('../tools/course-reoffer/view');

const HEADINGS = ['CSV row', 'Source Course ID', 'Source Course Code', 'Source Course Name', 'Created ID', 'Code', 'Name', 'Course Template ID', 'Course Template Code', 'Course Template Name', 'Semester Code', 'Start UTC', 'End UTC', 'Active', 'Status', 'Copy status', 'Message', 'Warnings'];
const COPY = { none: '', unknown: 'unknown', WAITING: 'PENDING' };

// Every row of the file.
function rows(job) {
  const tasks = new Map(job.tasks.map(task => [task.row, task])), finished = !['queued', 'running'].includes(job.status);
  return job.rows.map(row => {
    const now = row.status === 'eligible' && job.confirmedAt ? outcome(tasks.get(row.row).result, finished) : { status: row.status, content: 'none', detail: row.message };
    const message = [now.detail, now.said && `Brightspace: ${now.said}`].filter(Boolean).join(' ') || (now.status === 'notAttempted' ? 'Not started because the job was cancelled.' : '');
    return {
      failed: row.status === 'invalid' || now.group === 'attention',
      cells: [row.row, row.source?.id, row.sourceCode, row.source?.name, now.id, row.code, row.name, row.template?.id, row.template?.code, row.template?.name, row.semesterCode, row.startsAt, row.endsAt, row.isActive == null ? row.active : row.isActive ? 'Yes' : 'No',
        now.status, COPY[now.content] ?? now.content, message, (row.warnings ?? []).length ? 'The end date has already passed.' : ''],
    };
  });
}

module.exports = { fileName: 'course-reoffer-results.csv', HEADINGS, rows };
