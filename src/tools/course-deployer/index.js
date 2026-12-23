'use strict';

// Tool 3, Course Deployer: resets replica courses with a full copy of their source course.

const { createSourceDeploymentClient } = require('./client');
const { createDeploymentJobs, HEADERS } = require('./jobs');
const { createCopyCheckStore } = require('./copy-check-store');
const { createCopyMonitor } = require('./monitor');

const FINISHED = ['submitted', 'submittedWithErrors', 'outcomeUnknown', 'interrupted', 'failed', 'activationWithErrors'];

module.exports = function createCourseDeployer({ api, courseCodes, database, jobStore, onCopyCheck = () => {} }) {
  const enabled = () => ['manageCourses:deploy:manage', 'orgunits:course:update'].every(api.can);
  const client = createSourceDeploymentClient({ api: api.client, http: api.http, oauth: api.oauth, baseUrl: api.baseUrl, lpVersion: api.lpVersion });
  const copyChecks = createCopyCheckStore({ database, namespace: jobStore.namespace });
  const checkCopies = {
    needsItems: true, enabled: () => api.configured,
    async run({ job, auto = false }) {
      const requested = await copyChecks.request(await copyChecks.attach(job), { auto });
      if (requested) onCopyCheck();
      return requested;
    },
  };
  return {
    id: 'course-deployer', view: require('./view'), csvHeaders: HEADERS, confirmation: 'confirmReset', enabled,
    jobs: createDeploymentJobs({ client, enabled, courseCodes }),
    canConfirm: enabled,
    counts(job) {
      const { total = 0, ...byStatus } = job.deploymentSummary ?? {};
      return { total, processed: total - (byStatus.pending || 0), byStatus, steps: job.deploymentSteps };
    },
    copyMonitor: createCopyMonitor({ store: copyChecks, loadJob: jobStore.get, api: api.client, leRoot: api.leRoot }),
    beforeReport: job => copyChecks.attach(job),
    extraStatus: async job => ({ copyCheck: await copyChecks.summary(job.id) }),
    autoCheck: {
      ...checkCopies, states: ['submitted', 'activated'],
      lastAt: async job => { const at = (await copyChecks.summary(job.id))?.lastCheckedAt; return at && Date.parse(at); },
    },
    actions: {
      'check-copies': checkCopies,
      // Tries again to activate replicas whose deployment Brightspace accepted. Deploys nothing.
      activate: {
        needsItems: true, enabled,
        run: async ({ job, owner, engine }) => job.tasks.some(task => task.targets.some(target => target.deactivation))
          && engine.requeue(job.id, owner, { tool: job.tool, from: FINISHED, operation: 'activate', data: { reactivationRequestedAt: Date.now() } }),
      },
      review: {
        confirmation: 'confirmReviewed', enabled: () => true,
        run: ({ job, owner }) => jobStore.setStatus(job.id, owner, {
          tool: job.tool, from: FINISHED, to: 'reviewed',
          data: { reviewedAt: Date.now(), message: 'The deployment results were checked in Brightspace by the user. Saved results are retained.' },
        }),
      },
    },
  };
};
