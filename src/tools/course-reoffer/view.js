'use strict';

const { isSending } = require('../offering-creator/jobs');
const { HEADERS, COLUMNS } = require('./csv');
const { isCopying } = require('./jobs');

// How far a re-offering is, as a group and a status of src/jobs/results.js. content: how far the copy is.
function outcome(result, finished) {
  if (!result || (isSending(result) && !finished)) return finished ? { group: 'attention', status: 'notAttempted', content: 'none', detail: '' } : { group: 'waiting', status: 'waiting', content: 'none', detail: '' };
  const { status, message = '', said = '', CreatedOrgUnitId: id = null, copy } = result;
  if (status !== 'created') return { group: 'attention', status, content: status === 'uncertain' ? 'unknown' : 'none', detail: message, said };
  const copying = isCopying(result), content = copying && finished ? 'UNCONFIRMED' : copy.status;
  return { group: content === 'COMPLETE' ? 'done' : copying && !finished ? 'progress' : 'attention', status, content, detail: copy.message ?? '', id, said, foundByCode: Boolean(result.foundByCode), problems: copy.problems ?? [], log: copy.log ?? '' };
}

module.exports = {
  headers: HEADERS, outcome,
  view(job, { finished }) {
    const tasks = new Map(job.tasks.map(task => [task.row, task]));
    return job.rows.map(row => {
      const eligible = row.status === 'eligible';
      const line = {
        row: row.row, course: { code: row.code, name: row.name }, source: { code: row.sourceCode, name: row.source?.name ?? '' }, template: row.template ? { code: row.template.code, name: row.template.name } : null,
        semester: row.semester ?? null, startsAt: row.startsAt ?? null, endsAt: row.endsAt ?? null, active: row.isActive ?? null,
        status: row.status, detail: row.message ?? '', id: null, group: eligible ? 'ready' : 'out', retry: row.status === 'invalid',
        input: HEADERS.map(name => row[COLUMNS[name]]),
      };
      if (!eligible) return line;
      if (!job.confirmedAt) return row.warnings.length ? { ...line, warnings: row.warnings, also: 'warnings' } : line;
      const { log: _log, ...now } = outcome(tasks.get(row.row).result, finished); // the log is only in the report
      // An offering that exists is not in the rows to upload again, whatever happened to its content.
      return { ...line, ...now, retry: ['failed', 'notAttempted'].includes(now.status) };
    });
  },
};
