'use strict';

const { HEADERS, COLUMNS } = require('./csv');
const { isSending } = require('./jobs');

// 5, 60, 61, 62 -> "5, 60-62"
function ranges(numbers) {
  const parts = [];
  for (const n of numbers) {
    const last = parts.at(-1);
    if (last && n === last[1] + 1) last[1] = n; else parts.push([n, n]);
  }
  const text = parts.slice(0, 8).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
  return parts.length > 8 ? `${text}…` : text;
}

// How far a creation is, as a group and a status of src/jobs/results.js.
function outcome(result, finished) {
  if (!result || (isSending(result) && !finished)) return finished ? { group: 'attention', status: 'notAttempted', detail: '' } : { group: 'waiting', status: 'waiting', detail: '' };
  if (result.status === 'created') return { group: 'done', status: 'created', detail: '', id: result.CreatedOrgUnitId };
  return { group: 'attention', status: result.status === 'blocked' ? 'notAttempted' : result.status, detail: result.message ?? '' };
}

// One line per CSV row, and one per new template. The templates, and the warnings of a preview, are
// lists beside the rows: a page must not count them as rows.
module.exports = {
  headers: HEADERS,
  view(job, { finished }) {
    const tasks = new Map(job.tasks.filter(task => task.kind === 'offering').map(task => [task.row, task]));
    const rowsOf = Map.groupBy(job.rows.filter(row => row.status === 'eligible' && !row.template.id), row => row.templateCode);
    const templates = job.tasks.filter(task => task.kind === 'template').map(task => {
      const rows = rowsOf.get(task.Code);
      const { status, detail, id = null } = job.confirmedAt ? outcome(task.result, finished) : { status: 'ready', detail: '' };
      return { group: 'templates', template: { code: task.Code, name: task.Name }, department: rows[0].department, offerings: rows.length, rows: ranges(rows.map(row => row.row)), status, detail, id, retry: false };
    });
    const rows = job.rows.map(row => {
      const eligible = row.status === 'eligible';
      const line = {
        row: row.row, course: { code: row.code, name: row.name }, template: { code: row.templateCode, name: row.template?.name || row.templateName }, newTemplate: Boolean(row.template && !row.template.id),
        semester: row.semester ?? null, startsAt: row.startsAt ?? null, endsAt: row.endsAt ?? null, active: row.isActive ?? null,
        status: row.status, detail: row.message ?? '', id: null, group: eligible ? 'ready' : 'out', retry: row.status === 'invalid',
        input: HEADERS.map(name => row[COLUMNS[name]]),
      };
      if (!eligible) return line;
      if (!job.confirmedAt) return row.warnings.length ? { ...line, warnings: row.warnings, also: 'warnings' } : line;
      const now = outcome(tasks.get(row.row).result, finished);
      return { ...line, ...now, retry: now.group === 'attention' && now.status !== 'uncertain' };
    });
    return [...templates, ...rows];
  },
};
