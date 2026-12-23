import { html, nothing } from 'lit';
import { count, dateTime, number, serverText, t } from '../i18n.js';
import { alert, course, Page, stat, status, timeZoneSelect } from '../parts.js';
import { lineStatus } from '../states.js';

class OfferingSettings extends Page {
  static properties = { zone: { state: true } };
  constructor() { super(); this.zone = 'America/Sao_Paulo'; }
  values() { return { timeZone: this.zone }; }
  render() {
    return html`<div class="stack">
      <div>${timeZoneSelect(this.zone, zone => { this.zone = zone; })}<p class="d2l-body-small hint">${t('For all start and end dates in the file.')}</p></div>
      <div class="box note"><strong>${t('Dates in Excel')}</strong><p class="d2l-body-compact">${t('Excel can rewrite dates when it opens or saves a CSV. Before you save, give both date columns the custom format yyyy-mm-dd hh:mm.')}</p></div></div>`;
  }
}
customElements.define('bct-offering-settings', OfferingSettings);

const zoneOf = job => (job.timeZone ?? '').replaceAll('_', ' ');
const offerings = total => count(total, '{0} offering', '{0} offerings'), templates = total => count(total, '{0} template', '{0} templates');

// The first advice whose words are in the reason.
const ADVICE = [
  [/offering code already exists/, 'Use another code, or remove the row.'], [/more than one row/, 'Keep one row for each offering code.'],
  [/^Department .* not found|not a department/, 'Check the department code.'], [/^Semester .* not found|not a semester/, 'Check the semester code, or leave it empty.'],
  [/not a course template/, 'Check the template code.'], [/not in the right format|date and time that exists|not a clear time|end date must/, 'Correct the dates.'],
];
function advice(line) {
  // These say what to do themselves.
  if (/no template name|no department code|Use the same|Use two different|look up|did not answer|incomplete answer|required|can have at most|must be Yes/.test(line.detail)) return '';
  const found = ADVICE.find(([words]) => words.test(line.detail));
  return found ? t(found[1]) : line.status === 'invalid' ? t('Correct the row and upload the file again.') : '';
}
const templateOf = line => html`${course(line.template)}${line.newTemplate ? html`<small>${t('New template')}</small>` : nothing}`;
function dates(job, { startsAt, endsAt }) {
  const show = value => dateTime(value, job.timeZone);
  if (startsAt && endsAt) return html`${show(startsAt)}<br>${t('to {0}', show(endsAt))}`;
  return startsAt ? t('From {0}', show(startsAt)) : endsAt ? t('Until {0}', show(endsAt)) : t('No dates');
}
const row = { title: 'Row', width: 7, plain: true, cell: line => line.row }, offering = { title: 'Offering', width: 25, cell: line => course(line.course) };
const COLUMNS = {
  ready: job => [row, offering, { title: 'Template', width: 23, cell: templateOf }, { title: 'Semester', width: 12, cell: line => (line.semester ? course(line.semester) : t('None')) },
    { title: 'Start and end', width: 21, cell: line => dates(job, line) }, { title: 'Starts as', width: 12, cell: line => (line.active ? status('success', t('Active')) : status('none', t('Inactive'))) }],
  warnings: () => [row, offering, { title: 'Template in Brightspace', width: 26, cell: line => course(line.template) }, { title: 'What is different', width: 42, cell: line => line.warnings.map((text, i) => html`${i ? html`<br>` : nothing}${serverText(text)}`) }],
  out: () => [row, offering, { title: 'Reason', width: 38, cell: line => serverText(line.detail) }, { title: 'What to do', width: 30, cell: advice }],
  done: () => [row, offering, { title: 'Template', width: 24, cell: templateOf }, { title: 'Result', width: 15, cell: lineStatus }, { title: 'Details', width: 29, cell: line => (line.id ? t('Course ID {0}', line.id) : serverText(line.detail)) }],
  templates: job => [{ title: 'New template', width: 32, cell: line => course(line.template) }, { title: 'Department', width: 24, cell: line => course(line.department) }, ...(job.confirmedAt
    ? [{ title: 'Result', width: 16, cell: lineStatus }, { title: 'Details', width: 28, cell: line => (line.id ? t('Template ID {0}', line.id) : serverText(line.detail)) }]
    : [{ title: 'Offerings in it', width: 18, cell: line => number(line.offerings) }, { title: 'Rows', width: 26, cell: line => line.rows }])],
};

export default {
  id: 'offering-creator', icon: 'tier3:syllabus', name: 'Create course offerings', description: 'Make new, empty course offerings. A missing course template is created too.',
  intro: 'Make new, empty course offerings. Nothing is created until you confirm in step 2.',
  steps: ['Upload file', 'Check rows', 'Create offerings'], fileLabel: 'Course offering list, CSV file', checkButton: 'Check rows',
  columns: [
    ['OfferingName', 'Name of the new offering', true], ['OfferingCode', 'A code no other course uses', true], ['TemplateCode', 'The template to create the offering in. If the code does not exist, the template is created.', true],
    ['TemplateName', 'Needed only when the template does not exist yet'], ['DepartmentCode', 'Used only when the template does not exist yet. One existing department to create it in.'], ['SemesterCode', 'Optional. An existing semester.'],
    ['StartDate', 'Optional. Write it as yyyy-mm-dd hh:mm, such as 2027-02-01 08:00.'], ['EndDate', 'Optional. Same format, such as 2027-06-30 23:59. It must be after the start date.'], ['Active', 'Optional. Yes or No. Empty means Yes.'],
  ],
  help: ['The file is checked first. You see which rows are ready, which templates are new and which rows are left out.', 'The template code alone decides where an offering goes. If the name in the file is different, you get a warning and the template keeps its name. The department is used only for a new template.',
    'Dates have one format, yyyy-mm-dd hh:mm, and are read in the time zone you choose. A row with any other format is left out.', 'New templates are created first, then the offerings in them.',
    'An offering code that already exists is left out. The existing course is not changed.', 'Offerings are created empty. Use Copy course content to fill them.'],
  settings: () => html`<bct-offering-settings></bct-offering-settings>`, settingsBesideColumns: true,
  confirmation: 'confirmCreation',
  about: job => t('Times are in {0}.', zoneOf(job)),
  overview(job, c) {
    const { active, inactive, noSemester } = job.offeringSummary, created = c.templates;
    return html`<section class="box stats">${stat(created, t('New templates'))}${stat(active, t('Offerings start active'))}${stat(inactive, t('Offerings start inactive'))}${stat(noSemester, t('Offerings without a semester'))}</section>
      ${created ? alert('warning', count(created, '{0} course template does not exist yet and will be created. Read its code below, because a mistyped code also creates a template.', '{0} course templates do not exist yet and will be created. Read their codes below, because a mistyped code also creates a template.')) : nothing}`;
  },
  notes: { templates: 'One offering alone in a new template can mean a mistyped code.', warnings: 'These rows are ready. The offerings go into the template with this code, even though the name in the file is different.' },
  review: {
    title: c => t('{0} of {1} offerings are ready to create', number(c.ready), number(c.all)),
    button: c => (c.templates ? t('Create {0} and {1}', offerings(c.ready), templates(c.templates)) : t('Create {0}', offerings(c.ready))),
    dialog: (c, job) => ({
      title: c.templates ? t('Create {0} and {1}?', offerings(c.ready), templates(c.templates)) : t('Create {0}?', offerings(c.ready)),
      text: `${t('They are created in Brightspace right away and cannot be removed from here.')} ${count(job.offeringSummary?.active ?? 0, '{0} offering starts active.', '{0} offerings start active.')}`, button: t('Create offerings'),
    }),
  },
  running: total => count(total, 'Creating {0} course offering', 'Creating {0} course offerings'),
  // The new templates come first, so they have a bar of their own.
  runningBefore({ templateSummary: { created = 0, failed = 0, uncertain = 0, notAttempted = 0, total = 0 } = {} }) {
    const bad = failed + uncertain + notAttempted;
    return total ? html`<d2l-progress size="small" label=${[t('New templates: {0} of {1}', number(created + bad), number(total)), bad ? t('{0} not created', number(bad)) : ''].filter(Boolean).join(', ')} value=${created + bad} max=${total}></d2l-progress>` : nothing;
  },
  finished: (c, total) => t('{0} of {1} offerings were created', number(c.done), number(total)),
  finishedText: ({ templateSummary: { created = 0, total = 0 } = {} }) => (total ? t('{0} of {1} new templates were created.', number(created), number(total)) : ''),
  progress: (done, total) => t('{0} of {1} offerings', number(done), number(total)),
  labels: { done: 'Created', waiting: 'Waiting', templates: 'New templates', warnings: 'Warnings' },
  lines: (phase, job, group) => (COLUMNS[group] ?? COLUMNS[phase])(job).map(column => ({ ...column, title: t(column.title) })),
  next: { text: 'Copy content into courses', href: '#/course-copy' },
};
