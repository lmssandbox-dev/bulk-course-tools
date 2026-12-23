'use strict';

// What a page shows of a job: one line per row or activity, in one of these groups.
//
//   ready      the preview accepted it
//   out        left out by the preview, with the reason
//   waiting    confirmed, not done yet
//   progress   accepted by Brightspace, which is still working on it
//   done       finished
//   attention  failed, not attempted, or without a clear answer
//
// A line with `kinds` can be asked for by what it changes, and `previous` holds the values it replaces.
// A line can also be in a second list (`also`), and a tool can have lines that are not rows, in a
// group of its own. The page keeps both out of its totals (src/web/client/pages/job.js).
//
// Each tool writes its own lines (src/tools/<tool>/view.js).

const { settled } = require('./auto-check');
const { toCsv } = require('../reports/csv');

const ACTIVE = ['validating', 'planning', 'ready', 'queued', 'running'];
const isFinished = job => !ACTIVE.includes(job.status);

// Keeps the lines of the last job that was asked for, so paging does not read all of it again.
function createResults({ store }) {
  let last = null; // { key, lines }

  async function linesOf(job, tool) {
    const extra = await tool.extraStatus?.(job), key = JSON.stringify([job.id, job.status, job.updatedAt, extra ?? null]);
    if (last?.key !== key) {
      const full = settled(await store.get(job.id, job.owner));
      await tool.beforeReport?.(full);
      last = { key, lines: tool.view.view(full, { finished: isFinished(full) }) };
    }
    return last.lines;
  }
  return {
    async page(job, tool, { group, kind, offset, limit }) {
      const lines = await linesOf(job, tool), counts = {}, states = {};
      for (const line of lines) {
        for (const name of line.also ? [line.group, line.also] : [line.group]) counts[name] = (counts[name] ?? 0) + 1;
        (states[line.group] ??= {})[line.status] = (states[line.group][line.status] ?? 0) + 1;
      }
      const chosen = lines.filter(line => (!group || line.group === group || line.also === group) && (!kind || line.kinds?.includes(kind)));
      return { counts, states, retry: lines.filter(line => line.retry).length, total: chosen.length, items: chosen.slice(offset, offset + limit).map(({ input: _input, previous: _previous, ...line }) => line) };
    },
    // The rows to correct, in the format of the upload. Rows with an unclear answer are not in it:
    // sending them again could do the same thing twice.
    async retryCsv(job, tool) {
      const seen = new Map();
      for (const line of await linesOf(job, tool)) if (line.retry) seen.set(line.row, line.input);
      return toCsv([tool.view.headers, ...seen.values()]);
    },
    // The values a job replaces, in the format of the upload, so a new job can put them back.
    previousCsv: async (job, tool) => toCsv([tool.view.headers, ...(await linesOf(job, tool)).filter(line => line.previous).map(line => line.previous)]),
  };
}

module.exports = { createResults };
