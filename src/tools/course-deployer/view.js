'use strict';

const { HEADERS } = require('./jobs');
const { targetStatus } = require('./outcomes');
const { COPIED, OPEN } = require('./copy-check-store');
const ACTIVE = ['updated', 'unchanged'];

// A replica that was deployed is done when its copy is confirmed, or when a person marked the job as checked.
function groupOf(copy, job) {
  if (copy === COPIED || job.status === 'reviewed') return 'done';
  return !copy || OPEN.includes(copy) ? 'progress' : 'attention';
}

// One line per CSV row, ordered by source course. See src/jobs/results.js for the groups.
module.exports = {
  headers: HEADERS,
  view(job, { finished }) {
    const deployed = new Map(job.tasks.flatMap(task => task.targets.map(target => [`${task.sourceId}:${target.orgUnitId}`, { task, target }])));
    const lines = job.rows.filter(row => row.status !== 'ignored').map(row => {
      const { task, target } = (row.status === 'valid' && deployed.get(`${row.sourceId}:${row.targetId}`)) || {}, copy = job.copyMonitor?.[row.targetId];
      const line = {
        row: row.row, source: { id: row.sourceId, code: row.sourceCode, name: row.sourceName }, replica: { id: row.targetId, code: row.targetCode, name: row.targetName },
        status: row.status, detail: row.message ?? '', group: row.status === 'valid' ? 'ready' : 'out', retry: row.status === 'invalid', copy: copy?.status ?? null, copyDetail: copy?.status === 'Monitoring unavailable' ? copy.details : '',
        input: [row.sourceCode, row.targetCode],
      };
      if (!job.confirmedAt || !task) return line;
      if (!finished && (!task.result || task.result.status === 'running' || target.activation?.status === 'running' || (targetStatus(task, target) === 'submitted' && !target.activation))) return { ...line, group: 'waiting', status: 'waiting' };
      const submission = targetStatus(task, target), activated = ACTIVE.includes(target.activation?.status);
      const detail = [task.result?.error?.message, target.deactivation?.error?.message, target.activation?.error?.message].filter(Boolean).join(' ');
      if (submission === 'submitted') return { ...line, status: activated ? 'deployed' : 'notActivated', detail, group: activated ? groupOf(copy?.status, job) : 'attention' };
      // Deactivated for a deployment that was never accepted: someone has to look at it.
      const inactive = Boolean(target.deactivation?.writeAttempted) && !activated;
      return { ...line, status: submission, inactive, detail, group: 'attention', retry: submission !== 'uncertain' };
    });
    return lines.sort((a, b) => String(a.source.id ?? '').localeCompare(String(b.source.id ?? ''), 'en', { numeric: true }) || a.row - b.row);
  },
};
