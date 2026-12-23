'use strict';

// Counts per replica. A job's tasks are batches of up to 100 replicas.

const { targetStatus } = require('./outcomes');

function replicaOutcome(task, target) {
  if (['failed', 'uncertain'].includes(target.deactivation?.status)) return target.deactivation.status;
  const status = targetStatus(task, target);
  if (status === 'submitted') { // done only once the replica is active again
    if (['updated', 'unchanged'].includes(target.activation?.status)) return 'submitted';
    return ['failed', 'uncertain'].includes(target.activation?.status) ? target.activation.status : 'pending';
  }
  if (status !== 'notAttempted') return status;
  if (task.result?.status === 'skipped') return 'skipped';
  return task.result?.targets?.some(r => r.orgUnitId === target.orgUnitId && r.status === 'notAttempted') ? 'notAttempted' : 'pending';
}

function countReplicas(tasks) {
  const counts = { total: 0, pending: 0, submitted: 0, failed: 0, uncertain: 0, skipped: 0, notAttempted: 0 };
  for (const task of tasks) for (const target of task.targets) { counts.total++; counts[replicaOutcome(task, target)]++; }
  return counts;
}

// Two steps per replica: set inactive, then active again after its batch was accepted. A batch
// finishes no replica until all of them are inactive, so counting replicas alone looks stuck.
function countSteps(tasks) {
  let done = 0, total = 0;
  for (const task of tasks) for (const target of task.targets) {
    total += 2;
    if (replicaOutcome(task, target) !== 'pending') done += 2;
    else if (['updated', 'unchanged'].includes(target.deactivation?.status)) done += 1;
  }
  return { done, total };
}

module.exports = { replicaOutcome, countReplicas, countSteps };
