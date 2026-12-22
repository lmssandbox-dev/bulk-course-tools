import { html, nothing } from 'lit';
import { count, number, serverText, t } from '../i18n.js';
import { course, Page } from '../parts.js';
import { lineStatus } from '../states.js';

// Brightspace's names for the components, in four groups.
const GROUPS = [
  ['Content and files', { Content: 'Content', CourseFiles: 'Course files', Links: 'Links', LtiLink: 'LTI links', LtiTP: 'LTI tool providers', Glossary: 'Glossary', Faq: 'FAQ', S3Model: 'S3 model' }],
  ['Activities', { Dropbox: 'Assignments', Quizzes: 'Quizzes', QuestionLibrary: 'Question library', Discussions: 'Discussions', Surveys: 'Surveys', SelfAssessments: 'Self assessments', Checklists: 'Checklists', Schedule: 'Schedule' }],
  ['Grading and progress', { Grades: 'Grades', GradesSettings: 'Grade settings', Rubrics: 'Rubrics', LearningOutcomes: 'Learning outcomes', Competencies: 'Competencies', ReleaseConditions: 'Release conditions', CompletionTracking: 'Completion tracking', Awards: 'Awards', AttendanceRegisters: 'Attendance registers' }],
  ['Course setup', { News: 'Announcements', Homepages: 'Homepages', Widgets: 'Widgets', Navbars: 'Navigation bars', CourseAppearance: 'Course appearance', DisplaySettings: 'Display settings', ToolNames: 'Tool names', Groups: 'Groups', Forms: 'Registration forms', IntelligentAgents: 'Intelligent agents' }],
];
const NAMES = Object.assign({}, ...GROUPS.map(([, names]) => names));

class CopySettings extends Page {
  static properties = { mode: { state: true } };
  constructor() { super(); this.mode = 'all'; }
  values() {
    if (this.mode === 'all') return { copyMode: 'all' };
    const components = [...this.querySelectorAll('[data-component]')].filter(box => box.checked).map(box => box.dataset.component);
    if (!components.length) throw new Error(t('Choose at least one component to copy.'));
    return { copyMode: 'selected', components };
  }
  render() {
    return html`<section class="stack"><h2 class="d2l-heading-2">${t('What to copy')}</h2>
      <d2l-input-radio-group label=${t('What to copy')} label-hidden name="mode" @change=${event => { this.mode = event.detail.value; }}>
        <d2l-input-radio label=${t('Everything in the course')} value="all" checked></d2l-input-radio>
        <d2l-input-radio label=${t('Only the components I choose')} value="selected"></d2l-input-radio>
      </d2l-input-radio-group>
      ${this.mode === 'all' ? nothing : html`<div class="box columns">${GROUPS.map(([title, names]) => html`<d2l-input-checkbox-group label=${t(title)}>
        ${Object.entries(names).map(([id, name]) => html`<d2l-input-checkbox label=${t(name)} data-component=${id}></d2l-input-checkbox>`)}</d2l-input-checkbox-group>`)}</div>`}
    </section>`;
  }
}
customElements.define('bct-copy-settings', CopySettings);

export default {
  id: 'course-copy', icon: 'tier3:copy', name: 'Copy course content', description: 'Copy all or selected components into existing courses.',
  intro: 'Copy components from one course into others that already exist. Existing content stays, so repeated copies can create duplicates.',
  steps: ['Upload file', 'Check rows', 'Copy content'], fileLabel: 'Course pairs, CSV file', checkButton: 'Check rows',
  columns: [['OriginOrgUnitId or OriginOrgUnitCode', 'The course to copy from'], ['DestinationOrgUnitId or DestinationOrgUnitCode', 'The course to copy into']],
  help: ['Each course can receive content from one other course in a file.', 'Brightspace copies in the background. This tool starts the copies and then asks Brightspace how they ended.', 'If Brightspace gives no clear answer, the row is marked and the copy is not sent again.'],
  settings: () => html`<bct-copy-settings></bct-copy-settings>`,
  confirmation: 'confirmCopy',
  about: job => (job.components ? t('Components: {0}.', job.components.map(id => t(NAMES[id] ?? id)).join(', ')) : t('Everything in the course is copied.')),
  review: {
    title: c => t('{0} of {1} copies are ready to start', number(c.ready), number(c.all)),
    button: c => count(c.ready, 'Copy into {0} course', 'Copy into {0} courses'),
    dialog: c => ({ title: count(c.ready, 'Copy into {0} course?', 'Copy into {0} courses?'), text: t('The content is added to what the courses already have. A copy cannot be undone from here.'), button: t('Start copying') }),
  },
  running: total => count(total, 'Copying into {0} course', 'Copying into {0} courses'),
  finished: (c, total) => (c.progress ? t('Brightspace is copying into {0} of {1} courses', number(c.progress), number(total)) : t('{0} of {1} courses were copied', number(c.done), number(total))),
  progress: (done, total) => t('{0} of {1} copies', number(done), number(total)),
  labels: { done: 'Copied', waiting: 'Waiting', progress: 'Copying in Brightspace' },
  lines: () => [
    { title: t('Row'), width: 7, plain: true, cell: line => line.row },
    { title: t('Copy from'), width: 28, cell: line => course(line.origin) },
    { title: t('Copy into'), width: 28, cell: line => course(line.destination) },
    { title: t('Result'), width: 15, cell: lineStatus },
    { title: t('Details'), width: 22, cell: line => (line.group === 'ready' ? t('Will be copied.') : serverText(line.detail)) },
  ],
  actions: job => (['copiesInProcess', 'copyNeedsAttention'].includes(job.status) ? [{ action: 'check-copies', text: 'Check copies now', icon: 'tier1:refresh' }] : []),
};
