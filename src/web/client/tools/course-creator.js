import { html } from 'lit';
import { count, number, serverText, t } from '../i18n.js';
import { course } from '../parts.js';
import { lineStatus } from '../states.js';

function advice(line) {
  if (line.status === 'skipped') return t('No action needed.');
  if (/already uses|another current/.test(line.detail)) return t('Use another course code.');
  if (/Duplicate/.test(line.detail)) return t('Keep one row for each course code.');
  if (/not found|not a course template/.test(line.detail)) return t('Check the template code.');
  return line.status === 'invalid' ? t('Correct the row and upload the file again.') : '';
}

export default {
  id: 'course-creator', icon: 'tier3:import', name: 'Create source courses', description: 'Make new source courses from an existing course template.',
  intro: 'Make new source courses from an existing course template. Nothing is created until you confirm in step 2.',
  steps: ['Upload file', 'Check rows', 'Create courses'], fileLabel: 'Source course list, CSV file', checkButton: 'Check rows',
  columns: [['SourceCourseName', 'Name of the new course'], ['SourceCourseCode', 'The code of the new course. No other course uses it.'], ['TemplateCode', 'The code of the course template to create it in']],
  help: ['The file is checked first. You see which rows are ready and which are left out.', 'Each course is created once. If Brightspace gives no clear answer, the row is marked and is not sent again.'],
  confirmation: 'confirmCreation',
  review: {
    title: c => t('{0} of {1} courses are ready to create', number(c.ready), number(c.all)),
    button: c => count(c.ready, 'Create {0} course', 'Create {0} courses'),
    dialog: c => ({ title: count(c.ready, 'Create {0} source course?', 'Create {0} source courses?'), text: t('They are created in Brightspace right away and cannot be removed from here.'), button: t('Create courses') }),
  },
  running: total => count(total, 'Creating {0} source course', 'Creating {0} source courses'),
  finished: (c, total) => t('{0} of {1} courses were created', number(c.done), number(total)),
  progress: (done, total) => t('{0} of {1} courses', number(done), number(total)),
  labels: { done: 'Created', waiting: 'Waiting' },
  lines: phase => [
    { title: t('Row'), width: 7, plain: true, cell: line => line.row },
    { title: t('Source course'), width: 24, cell: line => course(line.course) },
    { title: t('Template'), width: 26, cell: line => course(line.template) },
    { title: t('Result'), width: 15, cell: lineStatus },
    { title: phase === 'ready' ? t('What will happen') : t('Details'), width: 28, cell: line => (line.group === 'ready' ? t('Will be created.') : html`${serverText(line.detail)}${line.id ? t('Course ID {0}', line.id) : ''}<small>${advice(line)}</small>`) },
  ],
  next: { text: 'Copy content into courses', href: '#/course-copy' },
};
