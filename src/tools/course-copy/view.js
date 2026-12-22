'use strict';

const { HEADERS } = require('./jobs');
const STATES = { PENDING: 'progress', PROCESSING: 'progress', COMPLETE: 'done' };

// One line per CSV row, for the pages. See src/jobs/results.js for the groups.
module.exports = {
  headers: HEADERS,
  view(job, { finished }) {
    const results = new Map(job.tasks.map(task => [task.row, task.result]));
    return job.rows.map(row => {
      const result = results.get(row.row);
      const line = {
        row: row.row, origin: { id: row.originId, code: row.originCode, name: row.originName }, destination: { id: row.destinationId, code: row.destinationCode, name: row.destinationName },
        status: row.status, detail: row.message ?? '', group: row.status === 'valid' ? 'ready' : 'out', retry: row.status === 'invalid',
        input: [row.originId, row.originCode, row.destinationId, row.destinationCode],
      };
      if (!job.confirmedAt || row.status !== 'valid') return line;
      if (!result || (result.submissionIntent && !finished)) return finished ? { ...line, group: 'attention', status: 'notAttempted', retry: true } : { ...line, group: 'waiting', status: 'waiting' };
      return { ...line, status: result.status, detail: result.message ?? '', group: STATES[result.status] ?? 'attention', retry: ['failed', 'notAttempted'].includes(result.status) };
    });
  },
};
