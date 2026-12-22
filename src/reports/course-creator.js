'use strict';

const HEADINGS = ['Created Source Course ID', 'Created Source Course Code', 'Created Source Course Name', 'Course Template ID', 'Course Template Code', 'Course Template Name', 'Status', 'Message', 'DepartmentIds', 'DepartmentCodes', 'TemplateParentingStatus', 'TemplateParentingMessage', 'LiveSourceCourseRecheck'];

function rows(job) {
  const tasks = new Map(job.tasks.map(task => [task.row, task])), templates = new Map(job.templates.map(entry => [entry.templateId, entry]));
  const recheck = job.liveSourceCourseRecheck?.enabled ? 'Enabled' : 'Disabled';
  return job.rows.map(row => {
    const task = tasks.get(row.row), result = task?.result;
    const status = result?.status || (job.confirmedAt && row.status === 'eligible' ? 'notAttempted' : row.status);
    const message = row.message || result?.message || (status === 'notAttempted' ? 'Not started because the job was cancelled.' : '');
    const template = result ? templates.get(task.TemplateId) : null;
    // A template is only touched when a course may have been created from it.
    const parenting = template?.status && template.status !== 'pending' ? template : null;
    return {
      failed: ['invalid', 'failed', 'uncertain', 'notAttempted'].includes(status) || ['Failed', 'Uncertain'].includes(parenting?.status),
      cells: [
        result?.CreatedOrgUnitId, row.sourceCourseCodeInput, row.sourceCourseNameInput,
        task?.TemplateId || row.templateIdInputRaw, row.templateCodeInput || row.resolvedTemplateCode, row.resolvedTemplateName,
        status, message, row.resolvedDepartmentIds ?? row.departmentIdsInput, row.resolvedDepartmentCodes ?? row.departmentCodesInput,
        parenting?.status || 'Not required', parenting ? parenting.message : 'No submitted creation required parenting reconciliation.', recheck,
      ],
    };
  });
}

module.exports = { fileName: 'course-creator-results.csv', HEADINGS, rows };
