import { html } from 'lit';
import { count, number, serverText, t } from '../i18n.js';
import { course, status } from '../parts.js';
import { lineStatus } from '../states.js';

// What the copy check found: the state, and what it means when the copy is not confirmed.
const COPY = {
  'Copied successfully': ['success', 'Copied'],
  'Awaiting copy logs': ['default', 'Copying', 'Brightspace has no record of this copy yet. Check again in a few minutes.'],
  'Copy logs available — completion unconfirmed': ['none', 'Not confirmed yet', 'Check the copies again to get the result.'], // saved by an earlier version
  'Monitoring unavailable': ['alert', 'Could not check'],
};
const ENDED_BADLY = ['COMPLETE_WITH_ERRORS', 'FAILED', 'CANCELLED'];
function copyStatus(line) {
  if (!line.copy) return ['deployed', 'notActivated'].includes(line.status) ? lineStatus({ status: 'PENDING' }) : status('none', t('Not checked'));
  if (['PENDING', 'PROCESSING'].includes(line.copy)) return lineStatus({ status: line.copy });
  if (ENDED_BADLY.includes(line.copy)) return html`${lineStatus({ status: line.copy })}<small>${t('The copy history in Brightspace shows what happened.')}</small>`;
  const [state, text, meaning] = COPY[line.copy] ?? ['none', 'Not confirmed yet', 'The copy records do not match this deployment clearly. Look at it in Brightspace.'];
  return html`${status(state, t(text))}${meaning || line.copyDetail ? html`<small>${meaning ? t(meaning) : serverText(line.copyDetail)}</small>` : ''}`;
}

export default {
  id: 'course-deployer', copies: true, icon: 'tier3:classes', name: 'Deploy source to replicas', description: 'Replace the content of replica courses with a source course.',
  intro: 'Replace everything inside replica courses with the content of their source course. Nothing changes until you confirm in step 2.',
  steps: ['Upload file', 'Check courses', 'Deploy'], fileLabel: 'Source courses and replicas, CSV file', checkButton: 'Check courses',
  columns: [['SourceOrgUnitCode', 'The code of the source course'], ['ReplicaOrgUnitCode', 'The code of the course to replace, one per row']],
  help: ['Each replica is made inactive, receives the source course, and is made active again.', 'Brightspace copies in the background, so a replica can be active before its content is complete. Use Check copies now to follow it.', 'If Brightspace gives no clear answer, the replica is marked and is not deployed again.'],
  confirmation: 'confirmReset', critical: true,
  warning: c => count(c.ready, 'Everything inside {0} replica course is replaced with the source course. The replica is inactive for a short time while it is prepared.', 'Everything inside the {0} replica courses is replaced with the source course. Each replica is inactive for a short time while it is prepared.'),
  review: {
    title: c => count(c.ready, '{0} replica course will be replaced', '{0} replica courses will be replaced'),
    button: c => count(c.ready, 'Deploy to {0} course', 'Deploy to {0} courses'),
    dialog: c => ({ title: count(c.ready, 'Replace {0} course?', 'Replace {0} courses?'), text: t('Their current content is removed and cannot be brought back from here.'), button: t('Replace courses') }),
  },
  running: total => count(total, 'Deploying to {0} replica course', 'Deploying to {0} replica courses'),
  finished: (c, total) => (c.progress ? t('Brightspace is copying into {0} of {1} replicas', number(c.progress), number(total)) : t('{0} of {1} replicas were deployed and are active', number(c.done), number(total))),
  runningHint: 'Each replica is made inactive, receives the source course, and is made active again.',
  progress: (done, total) => t('{0} of {1} replicas', number(done), number(total)),
  labels: { done: 'Deployed', progress: 'Copying in Brightspace', waiting: 'Waiting' },
  group: { of: line => line.source, summary: lines => count(lines.length, '{0} replica on this page', '{0} replicas on this page') },
  lines: phase => [
    { title: t('Row'), width: 8, plain: true, cell: line => line.row },
    { title: t('Replica course'), width: 34, cell: line => course(line.replica) },
    { title: t('Result'), width: 16, cell: lineStatus },
    ...(phase === 'done' ? [{ title: t('Copy'), width: 24, cell: copyStatus }] : []),
    { title: t('Details'), width: phase === 'done' ? 18 : 42, cell: line => (line.group === 'ready' ? t('Will be replaced.') : html`${serverText(line.detail)}${line.inactive ? html`<small>${t('This replica may still be inactive.')}</small>` : ''}`) },
  ],
  actions: job => {
    const finished = ['submitted', 'submittedWithErrors', 'outcomeUnknown', 'interrupted', 'failed', 'activationWithErrors', 'activated', 'reviewed', 'cancelled'].includes(job.status) && job.confirmedAt, copied = job.copyCheck?.copied >= job.progress.total;
    return [
      ...(finished && !copied ? [{ action: 'check-copies', text: 'Check copies now', icon: 'tier1:refresh' }] : []),
      ...(job.status === 'activationWithErrors' ? [{ action: 'activate', text: 'Try to activate again', icon: 'tier1:visibility-show' }] : []),
      ...(['submittedWithErrors', 'outcomeUnknown', 'interrupted', 'activationWithErrors'].includes(job.status) ? [{ action: 'review', text: 'Mark as checked', icon: 'tier1:check', body: { confirmReviewed: true } }] : []),
    ];
  },
};
