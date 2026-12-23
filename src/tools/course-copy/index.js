'use strict';

// Tool 2, Course Copy: copies all or selected components from one course to another.

const { atLeast } = require('../../api/client');
const { autoCheck } = require('../copy-check');
const { createCopyClient } = require('./client');
const { createCopyJobs, HEADERS, COMPONENTS, terminalCopy } = require('./jobs');

module.exports = function createCourseCopy({ api, courseCodes }) {
  const enabled = () => api.configured && atLeast(new URL(api.leRoot).pathname.split('/').at(-1), '1.97');
  const checkCopies = {
    needsItems: true, enabled,
    async run({ job, owner, engine, auto = false }) {
      if (['queued', 'running'].includes(job.status)) return job.operation === 'check';
      const total = job.tasks.filter(task => task.result?.jobToken && !terminalCopy.has(task.result.status)).length;
      return total > 0 && engine.requeue(job.id, owner, {
        tool: job.tool, from: auto ? ['copiesInProcess'] : ['copiesInProcess', 'copyNeedsAttention', 'interrupted'], operation: 'check',
        data: { copyCheckProgress: { processed: 0, total, completed: 0, stillProcessing: 0, needsReview: 0 }, copyCheckElapsedMs: 0, copyCheckStartedAt: null, copyCheckAuto: auto },
      });
    },
  };
  return {
    id: 'course-copy', view: require('./view'), csvHeaders: HEADERS, options: { components: COMPONENTS }, confirmation: 'confirmCopy', enabled,
    jobs: createCopyJobs({ client: createCopyClient({ api: api.client, http: api.http, oauth: api.oauth, leRoot: api.leRoot }), courseCodes }),
    canConfirm: enabled,
    counts(job) {
      // A check counts its own rows only while it works. Afterwards the job counts all its copies again.
      if (job.operation === 'check' && ['queued', 'running'].includes(job.status)) { const { processed = 0, total = 0, ...byStatus } = job.copyCheckProgress ?? {}; return { processed, total, byStatus }; }
      const { total = 0, ...byStatus } = job.copySummary ?? {};
      return { total, processed: (byStatus.submitted || 0) + (byStatus.failed || 0) + (byStatus.uncertain || 0) + (byStatus.notAttempted || 0), byStatus };
    },
    actions: { 'check-copies': checkCopies }, autoCheck: autoCheck(checkCopies),
  };
};
