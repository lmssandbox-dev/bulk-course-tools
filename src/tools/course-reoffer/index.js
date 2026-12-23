'use strict';

// Tool 7, Course Re-offer: makes a new course offering for every row of a CSV, with the content of its
// source course, and asks how the copy of that content ended.

const { atLeast } = require('../../api/client');
const { isChecking, checkCounts, checkAction, autoCheck } = require('../copy-check');
const { DEFAULT_ZONE } = require('../../shared/time-zone');
const { createReofferClient } = require('./client');
const { createReofferJobs, HEADERS, isCopying } = require('./jobs');

module.exports = function createCourseReoffer({ api, courseCodes }) {
  const { client, http, oauth, lpRoot, leRoot, lpVersion } = api;
  const enabled = () => atLeast(lpVersion, '1.60') && atLeast(new URL(leRoot).pathname.split('/').at(-1), '1.97') && ['organizations:organization:read', 'orgunits:sourcecourses:write'].every(api.can);
  const checkCopies = checkAction({ enabled, open: job => job.tasks.filter(task => isCopying(task.result)).length });
  return {
    id: 'course-reoffer', view: require('./view'), csvHeaders: HEADERS, options: { defaultTimeZone: DEFAULT_ZONE }, confirmation: 'confirmReoffer', enabled,
    jobs: createReofferJobs({ client: createReofferClient({ api: client, http, oauth, lpRoot, leRoot, lpVersion }), courseCodes }),
    canConfirm: enabled,
    // The bar counts the offerings that exist. For the result, one counts as created when its content is there too.
    counts(job) {
      if (isChecking(job)) return checkCounts(job);
      const { total = 0, created = 0, ready = 0, copying = 0, copyProblems = 0, failed = 0, uncertain = 0, notAttempted = 0 } = job.reofferSummary ?? {};
      return {
        total, processed: created + failed + uncertain + notAttempted, byStatus: { created: ready, failed: failed + copyProblems, uncertain, notAttempted, inProgress: copying },
      };
    },
    actions: { 'check-copies': checkCopies }, autoCheck: autoCheck(checkCopies),
  };
};
