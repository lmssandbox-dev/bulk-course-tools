'use strict';

// One line per CSV row, for the pages. See src/jobs/results.js for the groups.
module.exports = {
  headers: ['SourceCourseName', 'SourceCourseCode', 'TemplateId', 'TemplateCode', 'DepartmentIds', 'DepartmentCodes'],
  view(job, { finished }) {
    const tasks = new Map(job.tasks.map(task => [task.row, task])), templates = new Map(job.templates.map(entry => [entry.templateId, entry]));
    return job.rows.map(row => {
      const task = tasks.get(row.row), result = task?.result, template = templates.get(task?.TemplateId);
      const line = {
        row: row.row, name: row.sourceCourseNameInput, code: row.sourceCourseCodeInput, template: row.resolvedTemplateCode || row.templateCodeInput || row.templateIdInputRaw,
        status: row.status, detail: row.message ?? '', id: result?.CreatedOrgUnitId ?? null, group: row.status === 'eligible' ? 'ready' : 'out', retry: row.status === 'invalid',
        input: [row.sourceCourseNameInput, row.sourceCourseCodeInput, row.templateIdInputRaw, row.templateCodeInput, row.departmentIdsInput, row.departmentCodesInput],
      };
      if (!job.confirmedAt || row.status !== 'eligible') return line;
      const sending = result?.status === 'uncertain' && result.submissionIntent && result.submissionAttempted === undefined && !finished;
      if (!result || sending) return finished ? { ...line, group: 'attention', status: 'notAttempted', retry: true } : { ...line, group: 'waiting', status: 'waiting' };
      Object.assign(line, { status: result.status, detail: result.status === 'created' ? '' : result.message ?? '', group: result.status === 'created' ? 'done' : 'attention', retry: ['failed', 'notAttempted'].includes(result.status) });
      if (result.status === 'created' && ['Failed', 'Uncertain'].includes(template?.status)) Object.assign(line, { group: 'attention', status: 'templateProblem', detail: template.message ?? '' });
      return line;
    });
  },
};
