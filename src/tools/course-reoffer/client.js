'use strict';

const { id } = require('../../shared/id');
const { atLeast } = require('../../api/client');
const { deploymentDiagnostics } = require('../course-deployer/diagnostics');
const { saidBy } = require('../offering-updater/client');

// The answers with which Brightspace says that it created nothing. A 404 is not one of them: when an
// org unit is created, D2L also uses it for "the new org unit could not be found", so it may exist.
const REJECTED = [400, 401, 403, 429];
const STATES = ['PENDING', 'PROCESSING', 'COMPLETE', 'COMPLETE_WITH_ERRORS', 'FAILED', 'CANCELLED'];

// D2L documents the answer only as "a JSON block containing the org unit ID", without its field.
// A real site answered HTTP 200 with {"orgUnitId":9802} (2026-12-23).
function newId(data) {
  if (data === null || typeof data !== 'object') return id(data);
  return id(Object.entries(data).find(([key]) => /^(orgunitid|identifier)$/i.test(key))?.[1]);
}
// What came back, for a person to read: the answer, a refusal, or why there was none.
function describe(response, error, token) {
  if (error?.response) return saidBy(error, token);
  if (!response) return `No HTTP answer${/^[A-Z_]{3,40}$/.test(error?.code ?? '') ? ` (${error.code})` : ''}`;
  const { responseDetails = '' } = deploymentDiagnostics({ data: JSON.stringify(response.data) ?? '' }, token);
  return `HTTP ${response.status}: ${responseDetails.slice(0, 500) || 'unreadable content'}`;
}

const MAX_LOG_PAGES = 5;
// Brightspace gives a copy message no level, and writes it in the language of the service user. So these
// words only choose which messages to show first. The report has all of them.
const PROBLEM = /err(?:or|o)|fail|falh|fall[aóo]|unable|could not|cannot|can't|not (?:be |been )?(?:copied|found|allowed|supported)|skipp|permi|denied|negad|denegad|\bn[ãa]o\b|\bno se\b/i;
// Not reasons: the first line also comes in copies without errors (seen on a real site on 2026-12-23),
// and the line with both course ids only says how the whole copy ended.
const NOT_A_REASON = /^One or more Group Categories were not copied because their parent Group was not copied|orgUnitId: \d+.*orgUnitId: \d+/;

function createReofferClient({ api, http, oauth, lpRoot, leRoot, lpVersion }) {
  function logsUrl(sourceId, offeringId, since) {
    const url = new URL(`${leRoot}/ccb/logs`);
    for (const [key, value] of Object.entries({ sourceOrgUnitId: id(sourceId), destinationOrgUnitId: id(offeringId), startDate: new Date(since).toISOString(), pageSize: 100 })) url.searchParams.set(key, value);
    return url;
  }
  return {
    // The course template a source course is in, or null. A new offering goes into the same one.
    async readTemplate(sourceId) {
      const parents = await api.read(`${lpRoot}/orgstructure/${id(sourceId)}/parents/`);
      if (!Array.isArray(parents)) throw new Error('Unexpected parents');
      const found = parents.find(parent => String(parent.Type?.Code ?? '').replace(/[^a-z]/gi, '').toLowerCase() === 'coursetemplate');
      return found ? { id: id(found.Identifier), code: found.Code ?? '', name: found.Name ?? '' } : null;
    },

    // Sends one re-offering, once.
    //   said     the answer in Brightspace's own words, without secrets
    //   fatal    the next requests would have the same problem
    //   problem  they might: the job stops after a few of these in a row
    // An 'uncertain' answer can still be settled by looking for the new code (see jobs.js).
    async reoffer(task, beforeSend) {
      if (!atLeast(lpVersion, '1.60')) throw Object.assign(new Error('Course Re-offer requires LP API 1.60 or later.'), { code: 'LP_VERSION_UNSUPPORTED' });
      let token;
      try { token = await oauth.getAccessToken(); } catch { return { status: 'failed', submissionAttempted: false, fatal: true, message: 'Authentication failed; creation was not sent.' }; }
      await beforeSend();
      let response;
      try {
        response = await http({
          method: 'POST', url: `${lpRoot}/sourceCourses/${id(task.SourceId)}/reofferCourse`, timeout: 30000, maxRedirects: 0, headers: { Authorization: `Bearer ${token}` },
          data: { Name: task.Name, Code: task.Code, IsActive: task.IsActive, StartDate: task.StartDate, EndDate: task.EndDate, Semesters: task.SemesterId ? [Number(id(task.SemesterId))] : null },
        });
        const orgUnitId = newId(response.data);
        if (!Number.isSafeInteger(Number(orgUnitId))) throw new Error('Invalid returned org unit ID');
        return { status: 'created', orgUnitId, submissionAttempted: true, said: describe(response, null, token) };
      } catch (error) {
        if (error.persistenceFailure) throw error; // the rate limit could not be saved: not an answer of Brightspace
        const status = error.response?.status ?? error.status, rejected = REJECTED.includes(status);
        return {
          status: rejected ? 'failed' : 'uncertain', submissionAttempted: true, httpStatus: Number.isInteger(status) ? status : null, said: describe(response, error, token),
          fatal: [401, 429].includes(status), problem: status === 403 || !rejected,
          message: status === 403 ? 'The service user has no permission to re-offer this source course.'
            : status === 400 ? 'Brightspace refused the data of this row (HTTP 400).'
              : rejected ? `Brightspace refused the request (HTTP ${status}).`
                : 'No clear answer from Brightspace, and no new offering with this code and name was found. Look for it in Brightspace first; the request is not repeated.',
        };
      }
    },

    // The number of the copy that fills a new offering, or null while Brightspace does not list it.
    // The offering is new, so its first copy from this source course is the one of the re-offering.
    async findCopy(sourceId, offeringId, since) {
      let logs;
      try { logs = (await api.read(logsUrl(sourceId, offeringId, since).href))?.Objects; } catch (error) {
        if ((error.response?.status ?? error.status) === 404) return null;
        throw error;
      }
      if (!Array.isArray(logs)) throw new Error('Unexpected copy logs');
      const copies = logs.map(log => Number(id(log?.CopyCourseJobId)));
      return copies.length ? String(Math.min(...copies)) : null;
    },
    // The number of a copy is also the token of its status (see src/tools/course-deployer/monitor.js).
    async readCopy(offeringId, copyId) {
      const state = (await api.read(`${leRoot}/import/${id(offeringId)}/copy/${id(copyId)}`))?.Status;
      if (!STATES.includes(state)) throw new Error('Unknown copy status');
      return state;
    },
    // What Brightspace wrote about a copy, in order: { problems, log }.
    async readLog(sourceId, offeringId, copyId, since) {
      const logs = [];
      let url = logsUrl(sourceId, offeringId, since);
      for (let page = 1; url && page <= MAX_LOG_PAGES; page++) {
        const { Objects, Next } = (await api.read(url.href)) ?? {};
        if (!Array.isArray(Objects)) throw new Error('Unexpected copy logs');
        logs.push(...Objects.filter(entry => String(entry?.CopyCourseJobId) === copyId && typeof entry.Message === 'string'));
        url = Next ? new URL(Next, url) : null;
      }
      logs.sort((a, b) => Number(a.LogId ?? 0) - Number(b.LogId ?? 0));
      const messages = [...new Set(logs.map(entry => deploymentDiagnostics({ data: { Message: entry.Message } }).responseDetails).filter(Boolean))];
      return { problems: messages.filter(text => PROBLEM.test(text) && !NOT_A_REASON.test(text)).slice(0, 10).map(text => text.slice(0, 300)), log: messages.join(' | ').slice(0, 8000) };
    },
  };
}

module.exports = { createReofferClient };
