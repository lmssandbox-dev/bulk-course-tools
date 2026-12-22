'use strict';

// Tool 1, Course Creator: makes Source Courses from course templates, listed in a CSV.

const { atLeast } = require('../../api/client');
const { createCreationClient } = require('./client');
const { createCreationJobs, HEADERS } = require('./jobs');

const unresolvedTemplates = job => job.templates
  .filter(entry => entry.status === 'Uncertain' && Object.values(entry.operations ?? {}).some(op => ['intent', 'uncertain'].includes(op.status)))
  .map(entry => entry.templateId);

module.exports = function createCourseCreator({ api, orgLibrary }) {
  const enabled = () => atLeast(api.lpVersion, '1.60') && [
    'orgunits:sourcecourses:write', 'organizations:organization:read', 'organizations:organization:create', 'organizations:organization:delete',
  ].every(api.can);
  return {
    id: 'course-creator', view: require('./view'), csvHeaders: HEADERS, confirmation: 'confirmCreation', enabled,
    jobs: createCreationJobs({
      client: createCreationClient({ api: api.client, http: api.http, oauth: api.oauth, baseUrl: api.baseUrl, lpVersion: api.lpVersion }),
      orgResolver: orgLibrary.resolver, store: orgLibrary.store,
    }),
    canConfirm: enabled,
    counts(job) {
      const { eligible: _e, invalid: _i, total = 0, ...byStatus } = job.creationSummary ?? {};
      return { total, processed: (byStatus.created || 0) + (byStatus.failed || 0) + (byStatus.uncertain || 0) + (byStatus.notAttempted || 0), byStatus };
    },
    actions: {
      // Reads the current parents of templates with an unclear update, then finishes them. Creates nothing.
      reconcile: {
        needsItems: true, enabled,
        async run({ job, owner, engine }) {
          const templates = unresolvedTemplates(job);
          return templates.length > 0 && engine.requeue(job.id, owner, {
            tool: job.tool, from: ['completedWithErrors'], operation: 'templateReconciliation', data: { templateReconciliationTemplateIds: templates },
          });
        },
      },
    },
  };
};
