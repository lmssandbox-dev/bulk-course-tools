'use strict';

// Tool 6, Offering Updater: changes the state, name, dates, semester, homepage and navigation bar of
// the course offerings of a CSV.

const { atLeast } = require('../../api/client');
const { isChecking, checkCounts, checkAction, autoCheck } = require('../copy-check');
const { DEFAULT_ZONE } = require('../../shared/time-zone');
const { createCopyClient } = require('../course-copy/client');
const { createUpdateClient } = require('./client');
const { createUpdateJobs, HEADERS, isCopying } = require('./jobs');

module.exports = function createOfferingUpdater({ api, courseCodes }) {
  const { client, http, oauth, lpRoot, leRoot, lpVersion } = api;
  const enabled = () => atLeast(lpVersion, '1.53') && ['organizations:organization:read', 'orgunits:course:read', 'orgunits:course:update'].every(api.can);
  const can = {
    // A semester is a parent of the course in the org structure, which has permissions of its own.
    semesters: () => ['organizations:organization:create', 'organizations:organization:delete'].every(api.can),
    copies: () => api.configured && atLeast(new URL(leRoot).pathname.split('/').at(-1), '1.97'),
  };
  const checkCopies = checkAction({ enabled: can.copies, open: job => job.tasks.flatMap(task => task.parts).filter(isCopying).length });
  return {
    id: 'offering-updater', view: require('./view'), csvHeaders: HEADERS, confirmation: 'confirmUpdate', enabled,
    get options() { return { defaultTimeZone: DEFAULT_ZONE, semesters: can.semesters(), copies: can.copies() }; },
    jobs: createUpdateJobs({ client: createUpdateClient({ api: client, http, oauth, lpRoot, lpVersion }), copyClient: createCopyClient({ api: client, http, oauth, leRoot }), courseCodes, can }),
    canConfirm: job => enabled() && (!job.updateSummary?.semester || can.semesters()) && (!job.updateSummary?.look || can.copies()),
    counts(job) {
      if (isChecking(job)) return checkCounts(job);
      const { total = 0, updated = 0, partly = 0, failed = 0, uncertain = 0, notAttempted = 0 } = job.updateSummary ?? {};
      return { total, processed: updated + partly + failed + uncertain + notAttempted, byStatus: { updated, failed: failed + partly, uncertain, notAttempted } };
    },
    actions: { 'check-copies': checkCopies }, autoCheck: autoCheck(checkCopies),
  };
};
