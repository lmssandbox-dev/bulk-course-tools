'use strict';

const HEADINGS = ['CSV row', 'Created Source Course ID', 'Created Source Course Code', 'Created Source Course Name', 'Course Template ID', 'Course Template Code', 'Course Template Name', 'Status', 'Message'];

function rows(job) {
  const tasks = new Map(job.tasks.map(task => [task.row, task]));
  return job.rows.map(row => {
    const task = tasks.get(row.row), result = task?.result;
    const status = result?.status || (job.confirmedAt && row.status === 'eligible' ? 'notAttempted' : row.status);
    const message = row.message || result?.message || (status === 'notAttempted' ? 'Not started because the job was cancelled.' : '');
    return {
      failed: ['invalid', 'failed', 'uncertain', 'notAttempted'].includes(status),
      cells: [row.row, result?.CreatedOrgUnitId, row.code, row.name, task?.TemplateId, row.templateCode, row.templateName, status, message],
    };
  });
}

module.exports = { fileName: 'course-creator-results.csv', HEADINGS, rows };
