'use strict';

// Tool 7, Course Re-offer: makes a new course offering for every row of a CSV, with the content of its
// source course, and follows the copy of that content until it ends.

const { atLeast } = require('../../api/client');
const { DEFAULT_ZONE } = require('../../shared/time-zone');
const { createReofferClient } = require('./client');
const { createReofferJobs, HEADERS } = require('./jobs');

module.exports = function createCourseReoffer({ api, courseCodes }) {
  const { client, http, oauth, lpRoot, leRoot, lpVersion } = api;
  const enabled = () => atLeast(lpVersion, '1.60') && atLeast(new URL(leRoot).pathname.split('/').at(-1), '1.97') && ['organizations:organization:read', 'orgunits:sourcecourses:write'].every(api.can);
  return {
    id: 'course-reoffer', view: require('./view'), csvHeaders: HEADERS, options: { defaultTimeZone: DEFAULT_ZONE }, confirmation: 'confirmReoffer', enabled,
    jobs: createReofferJobs({ client: createReofferClient({ api: client, http, oauth, lpRoot, leRoot, lpVersion }), courseCodes }),
    canConfirm: enabled,
    // An offering counts as created when it is ready to use, so when its content is there too. The bar
    // counts both steps: creating the offerings and copying their content.
    counts(job) {
      const { total = 0, created = 0, ready = 0, copying = 0, copyProblems = 0, failed = 0, uncertain = 0, notAttempted = 0 } = job.reofferSummary ?? {}, ended = failed + uncertain + notAttempted;
      return {
        total, processed: ready + copyProblems + ended, byStatus: { created: ready, failed: failed + copyProblems, uncertain, notAttempted, inProgress: copying },
        steps: { done: created + ready + copyProblems + 2 * ended, total: 2 * total },
      };
    },
    actions: {},
  };
};
