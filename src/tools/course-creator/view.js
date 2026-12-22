'use strict';

const { HEADERS, isSending } = require('./jobs');

// One line per CSV row, for the pages. See src/jobs/results.js for the groups.
module.exports = {
  headers: HEADERS,
  view(job, { finished }) {
    const tasks = new Map(job.tasks.map(task => [task.row, task]));
    return job.rows.map(row => {
      const result = tasks.get(row.row)?.result;
      const line = {
        row: row.row, course: { code: row.code, name: row.name }, template: { code: row.templateCode, name: row.templateName },
        status: row.status, detail: row.message ?? '', id: result?.CreatedOrgUnitId ?? null, group: row.status === 'eligible' ? 'ready' : 'out', retry: row.status === 'invalid',
        input: [row.name, row.code, row.templateCode],
      };
      if (!job.confirmedAt || row.status !== 'eligible') return line;
      if (!result || (isSending(result) && !finished)) return finished ? { ...line, group: 'attention', status: 'notAttempted', retry: true } : { ...line, group: 'waiting', status: 'waiting' };
      const created = result.status === 'created';
      return { ...line, status: result.status, detail: created ? '' : result.message ?? '', group: created ? 'done' : 'attention', retry: ['failed', 'notAttempted'].includes(result.status) };
    });
  },
};
