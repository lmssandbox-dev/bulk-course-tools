'use strict';

const { HEADERS, COLUMNS } = require('./csv');
const { KIND } = require('./jobs');

const COLUMN = { status: 'Active', name: 'NewName', startDate: 'StartDate', endDate: 'EndDate', semester: 'SemesterCode', homepage: 'HomepageOriginCode', navbar: 'NavbarOriginCode' };

// A time as the upload has it: 2027-02-01-08-00 in the zone of the job.
function fileDate(value, zone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}-${parts.hour}-${parts.minute}`;
}
// The value before the update, for a file that puts it back. Empty where there was none, and for a
// homepage or navigation bar, because Brightspace does not tell which one is active.
function before({ key, from }, zone) {
  if (from === null || KIND[key] === 'look') return '';
  if (key === 'status') return from ? 'Yes' : 'No';
  if (key === 'semester') return from.map(semester => semester.code).join('|');
  return key === 'name' ? from : fileDate(from, zone);
}

// What a part of an offering came to. In a finished job nothing is still running.
function partState({ result }, finished) {
  if (!result) return finished ? { status: 'notAttempted', detail: '' } : null;
  if (['PENDING', 'PROCESSING'].includes(result.status)) return finished ? { copying: true } : null;
  if (result.status === 'running') return finished ? { status: 'uncertain', detail: 'No clear answer from Brightspace. Look at the course there first.' } : null;
  return { status: result.status, detail: result.message ?? '', said: result.said ?? '' };
}
function results(task, finished) {
  const states = task.parts.map(part => ({ keys: part.keys, ...partState(part, finished) }));
  if (states.some(state => !state.status && !state.copying)) return { group: 'waiting', status: 'waiting' };
  const changed = states.filter(state => state.status === 'updated').flatMap(state => state.keys), problems = states.filter(state => !state.copying && state.status !== 'updated'), copying = states.filter(state => state.copying).flatMap(state => state.keys);
  if (copying.length) return { group: 'progress', status: 'PROCESSING', changed, problems, copying };
  if (!problems.length) return { group: 'done', status: 'updated', changed, problems };
  const is = name => problems.some(state => state.status === name);
  return { group: 'attention', status: changed.length ? 'partly' : is('uncertain') ? 'uncertain' : is('failed') ? 'failed' : 'notAttempted', changed, problems };
}

module.exports = {
  headers: HEADERS, results,
  view(job, { finished }) {
    const tasks = new Map(job.tasks.map(task => [task.row, task]));
    return job.rows.map(row => {
      const input = HEADERS.map(name => row[COLUMNS[name]]);
      const line = { row: row.row, course: { code: row.code, name: row.course?.name ?? '' }, status: row.status, detail: row.message ?? '', group: row.status === 'unchanged' ? 'unchanged' : 'out', retry: row.status === 'invalid', input };
      if (row.status === 'unchanged') return { ...line, same: Object.keys(COLUMN).filter(key => row[COLUMNS[COLUMN[key]]]) };
      if (row.status !== 'eligible') return line;
      const { changes } = row, old = new Map(changes.map(change => [COLUMN[change.key], before(change, job.timeZone)]));
      Object.assign(line, { group: 'ready', changes, kinds: [...new Set(changes.map(change => KIND[change.key]))], previous: HEADERS.map(name => (name === 'OfferingCode' ? row.code : old.get(name) ?? '')) });
      if (!job.confirmedAt) return row.warnings.length ? { ...line, warnings: row.warnings, also: 'warnings' } : line;
      const now = results(tasks.get(row.row), finished);
      // To correct and send again: only what was certainly not done. A copy sent twice leaves duplicates.
      const again = new Set((now.problems ?? []).filter(state => state.status !== 'uncertain').flatMap(state => state.keys).map(key => COLUMN[key]));
      return { ...line, ...now, retry: again.size > 0, input: HEADERS.map((name, i) => (name === 'OfferingCode' || again.has(name) ? input[i] : '')) };
    });
  },
};
