'use strict';

// The seven tools. Adding one means a folder here and a line below (plus its id in src/jobs/schema.sql and a report in src/reports).
//
// A tool is { id, csvHeaders, confirmation, enabled(), canConfirm(job), counts(job), actions, jobs },
// where `jobs` is what the job engine runs (see src/jobs/engine.js).

const FACTORIES = [
  require('./course-creator'),
  require('./offering-creator'),
  require('./offering-updater'),
  require('./course-copy'),
  require('./course-deployer'),
  require('./activity-dates'),
  require('./course-reoffer'),
];

function createTools(context) {
  return Object.fromEntries(FACTORIES.map(create => create(context)).map(tool => [tool.id, tool]));
}

module.exports = { createTools };
