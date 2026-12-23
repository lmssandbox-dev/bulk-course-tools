'use strict';

// Tool 4, Activity Dates: sets start, due and end dates of assignments, quizzes and discussion topics.

const { createActivityPut } = require('../../api/client');
const { createAssignmentsClient } = require('./activities/assignments');
const { createQuizzesClient } = require('./activities/quizzes');
const { createDiscussionsClient } = require('./activities/discussions');
const { createActivityDiscovery } = require('./discovery');
const { createActivityWriter } = require('./writers');
const { HEADERS } = require('./csv');
const { createDatesJobs } = require('./jobs');
const { ACTIVITY_TYPES, MATCH_METHODS } = require('./scheduling-rules');
const { DEFAULT_ZONE } = require('../../shared/time-zone');

const SCOPES = { assignment: 'dropbox:folders:write', quiz: 'quizzing:quizzes:write', discussionTopic: 'discussions:topics:manage' };

module.exports = function createActivityDates({ api, courseCodes }) {
  const writeEnabled = type => api.can(SCOPES[type]);
  return {
    id: 'activity-dates', view: require('./view'), csvHeaders: HEADERS,
    options: { activityTypes: ACTIVITY_TYPES, matchMethods: MATCH_METHODS, defaultTimeZone: DEFAULT_ZONE },
    confirmation: 'confirmDates', enabled: () => ACTIVITY_TYPES.some(writeEnabled),
    jobs: createDatesJobs({
      courseCodes,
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
