'use strict';

// One JSON line per failure. Never request bodies, URLs, headers, credentials or upstream messages.
function logFailure(event, error, context = {}) {
  const safe = value => (typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(value) ? value : undefined);
  const status = error?.status ?? error?.response?.status;
  console.error(JSON.stringify({
    event, time: new Date().toISOString(), tool: safe(context.tool), action: safe(context.action), jobId: safe(context.jobId),
    error: safe(error?.name) || 'Error', code: safe(String(error?.code || '')), httpStatus: Number.isInteger(status) ? status : undefined,
    persistence: error?.persistenceFailure || undefined,
    datasetField: safe(error?.datasetField), datasetReason: safe(error?.datasetReason), datasetExtract: safe(error?.datasetExtract),
    datasetRecord: Number.isSafeInteger(error?.datasetRecord) ? error.datasetRecord : undefined,
  }));
}

module.exports = { logFailure };
