'use strict';

// Tool 4, Activity Dates: sets start, due and end dates of assignments, quizzes and discussion topics.

const { createActivityPut } = require('../../api/client');
const { createSourceDeploymentClient } = require('../course-deployer/client');
const { createAssignmentsClient } = require('./activities/assignments');
const { createQuizzesClient } = require('./activities/quizzes');
const { createDiscussionsClient } = require('./activities/discussions');
const { createActivityDiscovery } = require('./discovery');
const { createActivityWriter } = require('./writers');
const { createCoursesClient } = require('./courses');
const { createDatesJobs } = require('./jobs');
const { ACTIVITY_TYPES, MATCH_METHODS } = require('./scheduling-rules');
const { DEFAULT_ZONE } = require('./time-zone');

const SCOPES = { assignment: 'dropbox:folders:write', quiz: 'quizzing:quizzes:write', discussionTopic: 'discussions:topics:manage' };

module.exports = function createActivityDates({ api, orgLibrary }) {
  const writeEnabled = type => api.can(SCOPES[type]);
  const sourceClient = createSourceDeploymentClient({ api: api.client, http: api.http, oauth: api.oauth, baseUrl: api.baseUrl, lpVersion: api.lpVersion });
  return {
    id: 'activity-dates', view: require('./view'), csvHeaders: ['OrgUnitId', 'OrgUnitCode'],
    options: { activityTypes: ACTIVITY_TYPES, matchMethods: MATCH_METHODS, defaultTimeZone: DEFAULT_ZONE },
    confirmation: 'confirmDates', enabled: () => ACTIVITY_TYPES.some(writeEnabled),
    jobs: createDatesJobs({
      courses: createCoursesClient({ api: api.client, baseUrl: api.baseUrl, lpVersion: api.lpVersion, sourceClient, orgResolver: orgLibrary.resolver }),
      discovery: createActivityDiscovery({ assignments: createAssignmentsClient(api.client), quizzes: createQuizzesClient(api.client), discussions: createDiscussionsClient(api.client) }),
      writers: Object.fromEntries(ACTIVITY_TYPES.map(type => [type, createActivityWriter({
        api: api.client, type, put: createActivityPut({ http: api.http, oauth: api.oauth, leRoot: api.leRoot, type }),
      })])),
      writeEnabled,
    }),
    canConfirm: job => (job.plannedTypes ?? ACTIVITY_TYPES).every(writeEnabled),
    counts(job) {
      const { total = 0, ...byStatus } = job.totals ?? {};
      return { total, processed: total - (byStatus.pending || 0) - (byStatus.running || 0), byStatus };
    },
    actions: {},
  };
};
