// The words and colors for the states of a job and of a line.
import { number, t } from './i18n.js';
import { status } from './parts.js';

// Job status from the server -> what people see. `filter` groups them in Reports.
const JOB = {
  validating: ['default', 'Checking', 'running'], planning: ['default', 'Checking', 'running'], ready: ['default', 'Waiting for you', 'waiting'],
  queued: ['default', 'Running', 'running'], running: ['default', 'Running', 'running'], copiesInProcess: ['default', 'Copying', 'running'],
  completed: ['success', 'Complete', 'complete'], activated: ['success', 'Complete', 'complete'], copiesConcluded: ['success', 'Complete', 'complete'], submitted: ['success', 'Complete', 'complete'], reviewed: ['success', 'Checked by you', 'complete'],
  completedWithErrors: ['alert', 'Needs attention', 'attention'], copyNeedsAttention: ['alert', 'Needs attention', 'attention'], activationWithErrors: ['alert', 'Needs attention', 'attention'],
  submittedWithErrors: ['alert', 'Needs attention', 'attention'], outcomeUnknown: ['alert', 'Needs attention', 'attention'], interrupted: ['alert', 'Interrupted', 'attention'], failed: ['alert', 'Failed', 'attention'],
  cancelled: ['none', 'Cancelled', 'cancelled'],
};
export const FILTERS = [['attention', 'Needs attention'], ['running', 'Running'], ['waiting', 'Waiting for you'], ['complete', 'Complete'], ['cancelled', 'Cancelled']];
export const statusesOf = filter => Object.entries(JOB).filter(([, [, , group]]) => group === filter).map(([name]) => name).join(',');
export const ACTIVE = ['validating', 'planning', 'queued', 'running'];
export function jobStatus(job) {
  const [state, text] = job.expired ? ['none', 'Expired'] : JOB[job.status] ?? ['none', job.status];
  return status(state, t(text));
}

// What a check is doing: first the codes, then the activities of each course (Activity Dates) or the
// departments of the templates (Offering Creator).
export function checkingText({ phase, processed, total }) {
  if (!total) return t('Reading the file');
  if (phase === 'templates') return t('{0} of {1} course templates checked', number(processed), number(total));
  return t(phase === 'codes' ? '{0} of {1} course codes looked up' : '{0} of {1} courses read', number(processed), number(total));
}

const LINE = {
  eligible: ['success', 'Ready'], valid: ['success', 'Ready'], ready: ['success', 'Ready'], unchanged: ['none', 'No change'],
  skipped: ['none', 'Already exists'], duplicate: ['none', 'Repeated'], invalid: ['alert', 'Problem'],
  waiting: ['default', 'Waiting'], PENDING: ['default', 'Copying'], PROCESSING: ['default', 'Copying'],
  created: ['success', 'Created'], updated: ['success', 'Updated'], COMPLETE: ['success', 'Copied'], deployed: ['success', 'Deployed'],
  failed: ['alert', 'Failed'], FAILED: ['alert', 'Failed'], CANCELLED: ['alert', 'Cancelled'], COMPLETE_WITH_ERRORS: ['alert', 'Copied with errors'],
  uncertain: ['alert', 'Not confirmed'], notAttempted: ['none', 'Not started'], notActivated: ['alert', 'Inactive'],
};
export function lineStatus(line) {
  // An activity that is skipped after the confirmation was stopped, not found to exist.
  const [state, text] = line.status === 'skipped' && line.type ? LINE.notAttempted : LINE[line.status] ?? ['none', line.status];
  return status(state, t(text));
}
