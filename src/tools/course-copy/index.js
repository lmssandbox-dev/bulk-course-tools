'use strict';

// Tool 2, Course Copy: copies all or selected components from one course to another.

const { atLeast } = require('../../api/client');
const { createSourceDeploymentClient } = require('../course-deployer/client');
const { createCopyClient } = require('./client');
const { createCopyJobs, HEADERS, COMPONENTS, terminalCopy } = require('./jobs');

module.exports = function createCourseCopy({ api, orgLibrary }) {
  const enabled = () => api.configured && atLeast(new URL(api.leRoot).pathname.split('/').at(-1), '1.97');
  // Validates course offerings and source courses with the same reads as the Deployer.
  const sourceClient = createSourceDeploymentClient({ api: api.client, http: api.http, oauth: api.oauth, baseUrl: api.baseUrl, lpVersion: api.lpVersion });
  return {
    id: 'course-copy', view: require('./view'), csvHeaders: HEADERS, options: { components: COMPONENTS }, confirmation: 'confirmCopy', enabled,
    jobs: createCopyJobs({
      client: createCopyClient({ api: api.client, http: api.http, oauth: api.oauth, leRoot: api.leRoot, sourceClient, lpVersion: api.lpVersion, orgResolver: orgLibrary.resolver }),
    }),
    canConfirm: enabled,
    counts(job) {
      if (job.operation === 'check') { const { processed = 0, total = 0, ...byStatus } = job.copyCheckProgress ?? {}; return { processed, total, byStatus }; }
      const { total = 0, ...byStatus } = job.copySummary ?? {};
      return { total, processed: (byStatus.submitted || 0) + (byStatus.failed || 0) + (byStatus.uncertain || 0) + (byStatus.notAttempted || 0), byStatus };
    },
    actions: {
      'check-copies': {
        needsItems: true, enabled,
        async run({ job, owner, engine }) {
          if (['queued', 'running'].includes(job.status)) return job.operation === 'check';
          const total = job.tasks.filter(task => task.result?.jobToken && !terminalCopy.has(task.result.status)).length;
          return total > 0 && engine.requeue(job.id, owner, {
            tool: job.tool, from: ['copiesInProcess', 'copyNeedsAttention', 'interrupted'], operation: 'check',
            data: { copyCheckProgress: { processed: 0, total, completed: 0, stillProcessing: 0, needsReview: 0 }, copyCheckElapsedMs: 0, copyCheckStartedAt: null },
          });
        },
      },
    },
  };
};
