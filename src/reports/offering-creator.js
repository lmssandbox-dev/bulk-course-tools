'use strict';

const HEADINGS = ['CSV row', 'Created', 'Created ID', 'Code', 'Name', 'Course Template ID', 'Course Template Code', 'Course Template Name', 'Department Code', 'Semester Code', 'Start UTC', 'End UTC', 'Active', 'Status', 'Message', 'Warnings'];
const FAILED = ['invalid', 'failed', 'uncertain', 'notAttempted'];

const stateOf = (job, result, before) => (result?.status === 'blocked' ? 'notAttempted' : result?.status || (job.confirmedAt ? 'notAttempted' : before));
const messageOf = (status, result) => result?.message || (status === 'notAttempted' ? 'Not started because the job was cancelled.' : '');

// The new templates first, then every row of the file.
function rows(job) {
  const templates = job.tasks.filter(task => task.kind === 'template'), offerings = new Map(job.tasks.filter(task => task.kind === 'offering').map(task => [task.row, task]));
  const createdId = new Map(templates.map(task => [task.Code, task.result?.CreatedOrgUnitId])), departments = new Map(job.rows.filter(row => row.department).map(row => [row.department.id, row.department.code]));
  return [
    ...templates.map(({ Name, Code, DepartmentId, result }) => {
      const status = stateOf(job, result, 'eligible');
      return { failed: FAILED.includes(status), cells: ['', 'Course template', result?.CreatedOrgUnitId, Code, Name, '', '', '', departments.get(DepartmentId), '', '', '', '', status, messageOf(status, result), ''] };
    }),
    ...job.rows.map(row => {
      const result = offerings.get(row.row)?.result, status = row.status === 'eligible' ? stateOf(job, result, row.status) : row.status;
      return {
        failed: FAILED.includes(status),
        cells: [row.row, 'Course offering', result?.CreatedOrgUnitId, row.code, row.name, row.template?.id ?? createdId.get(row.templateCode), row.templateCode, row.template?.name || row.templateName, row.departmentCode, row.semesterCode, row.startsAt, row.endsAt, row.isActive == null ? row.active : row.isActive ? 'Yes' : 'No', status, row.message || messageOf(status, result), (row.warnings ?? []).join(' ')],
      };
    }),
  ];
}

module.exports = { fileName: 'offering-creator-results.csv', HEADINGS, rows };
