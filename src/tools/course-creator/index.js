'use strict';

// Tool 1, Course Creator: makes the Source Courses of a CSV, each in an existing course template.

const { atLeast } = require('../../api/client');
const { createCreationClient } = require('./client');
const { createCreationJobs, HEADERS } = require('./jobs');

module.exports = function createCourseCreator({ api, courseCodes }) {
  const enabled = () => atLeast(api.lpVersion, '1.60') && ['orgunits:sourcecourses:write', 'organizations:organization:read'].every(api.can);
  return {
    id: 'course-creator', view: require('./view'), csvHeaders: HEADERS, confirmation: 'confirmCreation', enabled,
    jobs: createCreationJobs({ client: createCreationClient({ http: api.http, oauth: api.oauth, baseUrl: api.baseUrl, lpVersion: api.lpVersion }), courseCodes }),
    canConfirm: enabled,
    counts(job) {
      const { eligible: _e, invalid: _i, total = 0, ...byStatus } = job.creationSummary ?? {};
      return { total, processed: (byStatus.created || 0) + (byStatus.failed || 0) + (byStatus.uncertain || 0) + (byStatus.notAttempted || 0), byStatus };
    },
    actions: {},
  };
};
