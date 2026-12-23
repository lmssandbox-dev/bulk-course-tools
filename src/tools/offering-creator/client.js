'use strict';

const { id } = require('../../shared/id');
const { atLeast } = require('../../api/client');

// The answers with which Brightspace says that it created nothing. A 404 is not one of them: for
// these two routes D2L documents it as "the new org unit could not be found", so it may exist.
const REJECTED = [400, 401, 403, 429];

function createOfferingClient({ api, http, oauth, lpRoot, lpVersion }) {
  // Sends one creation, once.
  //   fatal    the next requests would have the same problem
  //   problem  they might: the job stops after a few of these
  async function create(path, data, beforeSend) {
    if (!atLeast(lpVersion, '1.59')) throw Object.assign(new Error('Offering Creator requires LP API 1.59 or later.'), { code: 'LP_VERSION_UNSUPPORTED' });
    let token;
    try { token = await oauth.getAccessToken(); } catch { return { status: 'failed', submissionAttempted: false, fatal: true, message: 'Authentication failed; creation was not sent.' }; }
    await beforeSend();
    try {
      const response = await http({ method: 'POST', url: `${lpRoot}/${path}/`, timeout: 30000, maxRedirects: 0, headers: { Authorization: `Bearer ${token}` }, data });
      if (response.status !== 200) throw new Error('Unexpected creation response');
      const orgUnitId = id(response.data?.Identifier);
      if (!Number.isSafeInteger(Number(orgUnitId))) throw new Error('Invalid returned org unit ID');
      return { status: 'created', orgUnitId, submissionAttempted: true };
    } catch (error) {
      if (error.persistenceFailure) throw error; // the rate limit could not be saved: not an answer of Brightspace
      const status = error.response?.status ?? error.status, rejected = REJECTED.includes(status);
      return {
        status: rejected ? 'failed' : 'uncertain', submissionAttempted: true, httpStatus: Number.isInteger(status) ? status : null,
        fatal: [401, 429].includes(status), problem: status === 403 || !rejected,
        message: status === 403 ? 'The service user has no permission to create this in Brightspace.'
          : status === 400 ? 'Brightspace refused the data of this row (HTTP 400).'
            : rejected ? `Brightspace refused the request (HTTP ${status}).`
              : 'No clear answer from Brightspace. Look for this code in Brightspace first; the request is not repeated.',
      };
    }
  }
  return {
    // An empty Path lets Brightspace choose the content folder.
    createTemplate: (task, beforeSend) => create('coursetemplates', { Name: task.Name, Code: task.Code, Path: '', ParentOrgUnitIds: [Number(id(task.DepartmentId))] }, beforeSend),
    createOffering: (task, templateId, beforeSend) => create('courses', {
      Name: task.Name, Code: task.Code, Path: '', CourseTemplateId: Number(id(templateId)), SemesterId: task.SemesterId ? Number(id(task.SemesterId)) : null,
      StartDate: task.StartDate, EndDate: task.EndDate, LocaleId: null, ForceLocale: false, ShowAddressBook: true,
      Description: { Content: '', Type: 'Html' }, CanSelfRegister: false, IsActive: task.IsActive,
    }, beforeSend),
    // The org units right above a template: its departments.
    async parents(templateId) {
      const units = await api.read(`${lpRoot}/orgstructure/${id(templateId)}/parents/`);
      if (!Array.isArray(units)) throw new Error('Invalid parents response');
      return units.map(unit => ({ id: id(unit.Identifier), code: unit.Code ?? '', name: unit.Name ?? '' }));
    },
  };
}

module.exports = { createOfferingClient };
