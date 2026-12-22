'use strict';

const { targetStatus } = require('../tools/course-deployer/outcomes');

const HEADINGS = ['CSV row', 'Source ID', 'Source Code', 'Source Name', 'Replica/Destination ID', 'Replica/Destination Code', 'Replica/Destination Name', 'Validation', 'Submission status', 'Deployment ID', 'Details', 'Deactivation', 'Activation', 'Deployment HTTP status', 'Brightspace error details', 'Request/correlation ID', 'Copy monitoring', 'Copy logs', 'Copy last checked UTC', 'Current check status'];

function rows(job) {
  const deployed = new Map(job.tasks.flatMap(task => task.targets.map(target => [`${task.sourceId}:${target.orgUnitId}`, { task, target }])));
  return job.rows.map(row => {
    const { task, target } = (row.status === 'valid' && deployed.get(`${row.sourceId}:${row.targetId}`)) || {};
    const result = task?.result, copy = row.targetId ? job.copyMonitor?.[row.targetId] : null;
    const submission = task ? targetStatus(task, target) : 'notAttempted';
    return {
      failed: row.status === 'invalid' || Boolean(job.confirmedAt && task && (submission !== 'submitted' || !['updated', 'unchanged'].includes(target.activation?.status))),
      cells: [
        row.row, row.sourceId, row.sourceCode, row.sourceName, row.targetId, row.targetCode, row.targetName, row.status, submission, result?.deploymentId,
        [row.message, result?.error?.message, target?.deactivation?.error?.message, target?.activation?.error?.message].filter(Boolean).join(' '),
        target?.deactivation?.status, target?.activation?.status, result?.error?.httpStatus, result?.error?.responseDetails, result?.error?.requestId,
        copy?.status || 'Not checked', copy?.details, copy?.checkedAt ? new Date(copy.checkedAt).toISOString() : '',
        job.copyCheck ? (copy?.runId === job.copyCheck.runId ? 'Checked' : 'Pending current check') : 'Not requested',
      ],
    };
  });
}

module.exports = { fileName: 'course-deployer-results.csv', HEADINGS, rows };
