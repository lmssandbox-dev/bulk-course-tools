'use strict';

// Tool 5, Offering Creator: makes the empty course offerings of a CSV, and the course templates they
// need when those do not exist yet.

const { atLeast } = require('../../api/client');
const { DEFAULT_ZONE } = require('../../shared/time-zone');
const { createOfferingClient } = require('./client');
const { createOfferingJobs, HEADERS } = require('./jobs');

module.exports = function createOfferingCreator({ api, courseCodes }) {
  const enabled = () => atLeast(api.lpVersion, '1.59') && ['organizations:organization:read', 'orgunits:course:create', 'orgunits:coursetemplate:create'].every(api.can);
  return {
    id: 'offering-creator', view: require('./view'), csvHeaders: HEADERS, options: { defaultTimeZone: DEFAULT_ZONE }, confirmation: 'confirmCreation', enabled,
    jobs: createOfferingJobs({ client: createOfferingClient({ api: api.client, http: api.http, oauth: api.oauth, lpRoot: api.lpRoot, lpVersion: api.lpVersion }), courseCodes }),
    canConfirm: enabled,
    // Offerings only. The page shows the new templates in a bar of their own, from templateSummary.
    counts(job) {
      const { created = 0, failed = 0, uncertain = 0, notAttempted = 0, inProgress = 0, total = 0 } = job.offeringSummary ?? {};
      return { total, processed: created + failed + uncertain + notAttempted, byStatus: { created, failed, uncertain, notAttempted, inProgress } };
    },
    actions: {},
  };
};
