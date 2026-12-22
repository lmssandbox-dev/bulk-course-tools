import { html } from 'lit';
import { get } from '../api.js';
import { count, dateTime, number, serverText, t } from '../i18n.js';
import { Page } from '../parts.js';
import { lineStatus } from '../states.js';

class CreatorSettings extends Page {
  static properties = { asOf: { state: true } };
  connectedCallback() { super.connectedCallback(); get('/org-library').then(({ asOf }) => { this.asOf = asOf; }, () => {}); }
  values() { return this.querySelector('d2l-input-checkbox').checked ? { liveSourceCourseRecheck: 'yes' } : {}; }
  render() {
    return html`<d2l-input-checkbox label=${this.asOf ? t('Also check Brightspace for source courses changed since {0}', dateTime(this.asOf)) : t('Also check Brightspace for recent source courses')}>
      <div slot="supporting" class="d2l-body-small">${t('Choose this if someone deleted or restored source courses today. The check takes a little longer.')}</div>
    </d2l-input-checkbox>`;
  }
}
customElements.define('bct-creator-settings', CreatorSettings);

function advice(line) {
  if (line.status === 'skipped') return t('No action needed.');
  if (/already uses|another current/.test(line.detail)) return t('Use another course code.');
  if (/Duplicate/.test(line.detail)) return t('Keep one row for each course code.');
  if (/not found/.test(line.detail)) return t('Check the template and department codes.');
  if (/refresh the Org Library/.test(line.detail)) return t('Refresh the course list on the home page.');
  if (/conflicting/.test(line.detail)) return t('Use the same departments for every row of a template.');
  return line.status === 'invalid' ? t('Correct the row and upload the file again.') : '';
}

export default {
  id: 'course-creator', icon: 'tier3:import', name: 'Create source courses', description: 'Make new source courses from an existing course template.',
  intro: 'Make new source courses from an existing course template. Nothing is created until you confirm in step 2.',
  steps: ['Upload file', 'Check rows', 'Create courses'], fileLabel: 'Source course list, CSV file', checkButton: 'Check rows',
  columns: [['SourceCourseName', 'Name of the new course'], ['SourceCourseCode', 'A code no other course uses'], ['TemplateId or TemplateCode', 'One existing course template'], ['DepartmentIds or DepartmentCodes', 'One or more, separated by |']],
  help: ['The file is checked first. You see which rows are ready and which are left out.', 'Each course is created once. If Brightspace gives no clear answer, the row is marked and is not sent again.', 'Each template that is used is moved under the departments in its rows.'],
  settings: () => html`<bct-creator-settings></bct-creator-settings>`,
  confirmation: 'confirmCreation',
  review: {
    title: c => t('{0} of {1} courses are ready to create', number(c.ready), number(c.all)),
    button: c => count(c.ready, 'Create {0} course', 'Create {0} courses'),
    dialog: c => ({ title: count(c.ready, 'Create {0} source course?', 'Create {0} source courses?'), text: t('They are created in Brightspace right away and cannot be removed from here.'), button: t('Create courses') }),
  },
  running: total => count(total, 'Creating {0} source course', 'Creating {0} source courses'),
  finished: (c, total) => t('{0} of {1} courses were created', number(c.done + (c.templates ?? 0)), number(total)),
  progress: (done, total) => t('{0} of {1} courses', number(done), number(total)),
  labels: { done: 'Created', waiting: 'Waiting' },
  lines: phase => [
    { title: t('Row'), width: 7, plain: true, cell: line => line.row },
    { title: t('Source course'), width: 26, cell: line => line.name },
    { title: t('Code'), width: 17, cell: line => line.code },
    { title: t('Template'), width: 16, cell: line => line.template },
    { title: t('Result'), width: 14, cell: lineStatus },
    { title: phase === 'ready' ? t('What will happen') : t('Details'), width: 20, cell: line => (line.group === 'ready' ? t('Will be created.') : html`${serverText(line.detail)}${line.id ? t('Course ID {0}', line.id) : ''}<small>${advice(line)}</small>`) },
  ],
  next: { text: 'Copy content into courses', href: '#/course-copy' },
};
