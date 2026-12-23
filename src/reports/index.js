'use strict';

// Reports: the results of a job as a CSV file. One file per tool; none has a table of its own,
// because a report is always built from the saved job.

const { toCsv } = require('./csv');
const translations = require('./headings.json');

const REPORTS = {
  'course-creator': require('./course-creator'),
  'offering-creator': require('./offering-creator'),
  'offering-updater': require('./offering-updater'),
  'course-copy': require('./course-copy'),
  'course-deployer': require('./course-deployer'),
  'activity-dates': require('./activity-dates'),
  'course-reoffer': require('./course-reoffer'),
};
const IDENTITY = ['User Full Name', 'User Org Defined ID', 'User Email'];
const LANGUAGES = ['en', ...Object.keys(translations)];

// Only the headings are translated: names, codes, logs and statuses stay as they are saved.
// only: 'failed' keeps the rows that need attention.
function buildReport(job, { language = 'en', only } = {}) {
  const report = REPORTS[job.tool], who = job.createdBy ?? {};
  const identity = [who.fullName, who.orgDefinedId, who.email];
  const rows = report.rows(job).filter(row => only !== 'failed' || row.failed);
  const headings = [...report.HEADINGS, ...IDENTITY].map(text => translations[language]?.[text] ?? text);
  return {
    fileName: only === 'failed' ? report.fileName.replace('results', 'failed') : report.fileName,
    csv: toCsv([headings, ...rows.map(row => [...row.cells, ...identity])]),
  };
}

module.exports = { buildReport, LANGUAGES, REPORTS, IDENTITY };
