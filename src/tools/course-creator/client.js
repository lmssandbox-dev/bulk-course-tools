'use strict';

const { id } = require('../../shared/id');
const { atLeast } = require('../../api/client');

// The answers with which Brightspace says that it did not create the course.
const REJECTED = [400, 401, 403, 404, 429];

function createCreationClient({ http, oauth, baseUrl, lpVersion }) {
  const url = `${new URL(baseUrl).origin}/d2l/api/lp/${lpVersion}/sourceCourses/`;
  return {
    // Sends one creation, once. `systemic` means that the next courses would have the same problem.
    async create(task, beforeSend) {
      if (!/^\d+\.\d+$/.test(lpVersion || '') || !atLeast(lpVersion, '1.60')) throw Object.assign(new Error('Course Creator requires LP API 1.60 or later.'), { code: 'LP_VERSION_UNSUPPORTED' });
      let token;
      try { token = await oauth.getAccessToken(); } catch { return { status: 'failed', submissionAttempted: false, systemic: true, message: 'Authentication failed; creation was not sent.' }; }
      await beforeSend();
      try {
        const response = await http({ method: 'POST', url, timeout: 30000, maxRedirects: 0, headers: { Authorization: `Bearer ${token}` }, data: { Name: task.Name, Code: task.Code, TemplateId: Number(id(task.TemplateId)) } });
        if (response.status !== 200) throw new Error('Unexpected Source Course creation response');
        const orgUnitId = id(response.data?.OrgUnitId ?? response.data?.orgUnitId ?? response.data?.Identifier);
        if (!Number.isSafeInteger(Number(orgUnitId))) throw new Error('Invalid returned Source Course ID');
        return { status: 'created', orgUnitId, submissionAttempted: true };
      } catch (error) {
        const status = error.response?.status ?? error.status, rejected = REJECTED.includes(status);
        return {
          status: rejected ? 'failed' : 'uncertain', submissionAttempted: true, systemic: [401, 403, 429].includes(status) || !rejected, httpStatus: Number.isInteger(status) ? status : null,
          message: rejected ? 'Brightspace rejected Source Course creation. Review the Service User permissions and saved result.' : 'Creation outcome is unconfirmed. Inspect Brightspace; the request will not be repeated.',
        };
      }
    },
  };
}

module.exports = { createCreationClient };
