'use strict';

const HEADINGS = ['CSV row', 'Origin ID', 'Origin Code', 'Origin Name', 'Destination ID', 'Destination Code', 'Destination Name', 'Validation', 'Copy status', 'Job token', 'Components', 'Copy last checked UTC', 'Details'];

function rows(job) {
  const results = new Map(job.tasks.map(task => [task.row, task.result]));
  return job.rows.map(row => {
    const result = results.get(row.row);
    return {
      failed: row.status === 'invalid' || Boolean(job.confirmedAt && row.status === 'valid' && !['PENDING', 'PROCESSING', 'COMPLETE'].includes(result?.status)),
      cells: [
        row.row, row.originId, row.originCode, row.originName, row.destinationId, row.destinationCode, row.destinationName, row.status,
        result?.status || 'notAttempted', result?.jobToken, job.components?.join(';') || 'ALL',
        result?.checkedAt ? new Date(result.checkedAt).toISOString() : '', [row.message, result?.message].filter(Boolean).join(' '),
      ],
    };
  });
}

module.exports = { fileName: 'course-copy-results.csv', HEADINGS, rows };
