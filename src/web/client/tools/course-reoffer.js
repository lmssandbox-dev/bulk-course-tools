import { html, nothing } from 'lit';
import { count, dateTime, number, serverText, t } from '../i18n.js';
import { alert, course, Page, stat, status, timeZoneSelect } from '../parts.js';
import { lineStatus } from '../states.js';

class ReofferSettings extends Page {
  static properties = { zone: { state: true } };
  constructor() { super(); this.zone = 'America/Sao_Paulo'; }
  values() { return { timeZone: this.zone }; }
  render() { return html`<div>${timeZoneSelect(this.zone, zone => { this.zone = zone; })}<p class="d2l-body-small hint">${t('For all start and end dates in the file.')}</p></div>`; }
}
customElements.define('bct-reoffer-settings', ReofferSettings);

const zoneOf = job => (job.timeZone ?? '').replaceAll('_', ' ');
const reofferings = total => count(total, '{0} re-offering', '{0} re-offerings');
const note = (title, text) => html`<div class="box note"><strong>${title}</strong> ${text}</div>`;

// The first advice whose words are in the reason.
const ADVICE = [
  [/offering code already exists/, 'Use another code, or remove the row.'], [/more than one row/, 'Keep one row for each offering code.'], [/not in a course template/, 'Put the source course in a course template in Brightspace first.'],
  [/^Source course .* not found/, 'Check the source course code.'], [/not a source course/, 'Use the code of the source course.'], [/^Semester .* not found|not a semester/, 'Check the semester code, or leave it empty.'],
  [/not in the right format|date and time that exists|not a clear time|end date must/, 'Correct the dates.'],
];
function advice(line) {
  // These say what to do themselves.
  if (/Upload the file again|upload the file again|required|can have at most|must be Yes/.test(line.detail)) return '';
  return t(ADVICE.find(([words]) => words.test(line.detail))?.[1] ?? 'Correct the row and upload the file again.');
}
function dates(job, { startsAt, endsAt }) {
  const show = value => dateTime(value, job.timeZone);
  if (startsAt && endsAt) return html`${show(startsAt)}<br>${t('to {0}', show(endsAt))}`;
  return startsAt ? t('From {0}', show(startsAt)) : endsAt ? t('Until {0}', show(endsAt)) : t('No dates');
}
const CONTENT = {
  WAITING: ['default', 'Copying'], PENDING: ['default', 'Copying'], PROCESSING: ['default', 'Copying'], COMPLETE: ['success', 'Copied'], COMPLETE_WITH_ERRORS: ['alert', 'Copied with errors'],
  FAILED: ['alert', 'Not copied'], CANCELLED: ['alert', 'Not copied'], UNCONFIRMED: ['alert', 'Not confirmed'],
};
const content = line => (CONTENT[line.content] ? status(CONTENT[line.content][0], t(CONTENT[line.content][1])) : line.status === 'waiting' ? '' : t(line.content === 'unknown' ? 'Not known' : 'Not copied'));
// The answer is shown when the app could not read it. The report has it for every row.
const details = line => html`${line.id ? t('Course ID {0}', line.id) : serverText(line.detail)}${line.id && line.detail ? html`<small>${serverText(line.detail)}</small>` : nothing}${line.said && (!line.id || line.foundByCode) ? html`<small>${t('Answer from Brightspace: {0}', line.said)}</small>` : nothing}${line.problems?.length ? html`<small><strong>${t('In the copy log:')}</strong></small>${line.problems.map(text => html`<small>${text}</small>`)}<small>${t('The report has the whole log.')}</small>` : nothing}`;

const row = { title: 'Row', width: 6, plain: true, cell: line => line.row }, offering = { title: 'New offering', width: 22, cell: line => course(line.course) }, source = { title: 'Source course', width: 17, cell: line => course(line.source) };
const COLUMNS = {
  ready: job => [row, offering, source, { title: 'Goes into template', width: 16, cell: line => course(line.template) }, { title: 'Semester', width: 10, cell: line => (line.semester ? course(line.semester) : t('None')) },
    { title: 'Start and end', width: 18, cell: line => dates(job, line) }, { title: 'Starts as', width: 11, cell: line => (line.active ? status('success', t('Active')) : status('none', t('Inactive'))) }],
  warnings: job => [row, { ...offering, width: 34 }, { title: 'Why to look at it', width: 60, cell: line => line.warnings.map(({ date }) => t('Its end date, {0}, has already passed. Students may not be able to open it.', dateTime(date, job.timeZone))) }],
  out: () => [row, { ...offering, title: 'New offering in the file', width: 28 }, { title: 'Reason', width: 36, cell: line => serverText(line.detail) }, { title: 'What to do', width: 30, cell: advice }],
  done: () => [row, { ...offering, width: 23 }, { ...source, width: 19 }, { title: 'Offering', width: 14, cell: lineStatus }, { title: 'Content', width: 15, cell: content }, { title: 'Details', width: 23, cell: details }],
};

export default {
  id: 'course-reoffer', copies: true, icon: 'tier3:export', name: 'Re-offer source courses', description: 'Make new course offerings with the content of a source course.',
  intro: 'Make new course offerings with the content of a source course. Nothing is created until you confirm in step 2.',
  steps: ['Upload file', 'Check rows', 'Re-offer'], fileLabel: 'List of re-offerings, CSV file', checkButton: 'Check rows',
  columns: [
    ['SourceCourseCode', 'The source course to re-offer', true], ['OfferingName', 'Name of the new offering', true], ['OfferingCode', 'A code no other course uses', true], ['SemesterCode', 'Optional. An existing semester.'],
    ['StartDate', 'Optional. Write it as yyyy-mm-dd-hh-mm, such as 2027-02-01-08-00.'], ['EndDate', 'Optional. Same format, such as 2027-06-30-23-59. It must be after the start date.'], ['Active', 'Optional. Yes or No. Empty means Yes.'],
  ],
  columnsBefore: () => note(t('One row makes one new offering.'), t('To re-offer a source course several times, repeat its code in several rows.')),
  columnsAfter: () => note(t('There is no template or department column.'), t('Each new offering goes into the course template of its source course.')),
  help: ['The file is checked first. You see which rows are ready, and which are left out and why.', 'Every re-offering is a new course. Existing offerings and the source course are not changed.', 'An offering code that already exists is left out.',
    'Dates have one format, yyyy-mm-dd-hh-mm, and are read in the time zone you choose. A row with any other format is left out.', 'Brightspace makes the offering first and copies the content after that. The app follows both.',
    'Due dates and other activity dates arrive as they are in the source course. Use Set activity dates to change them.', 'To replace the content of offerings that already exist, use Deploy source to replicas.'],
  settings: () => html`<bct-reoffer-settings></bct-reoffer-settings>`, settingsBesideColumns: true,
  confirmation: 'confirmReoffer',
  about: job => t('Times are in {0}.', zoneOf(job)),
  overview(job) {
    const { sources, active, inactive, noSemester } = job.reofferSummary;
    return html`<section class="box stats">${stat(sources, t('Source courses to re-offer'))}${stat(active, t('Offerings start active'))}${stat(inactive, t('Offerings start inactive'))}${stat(noSemester, t('Offerings without a semester'))}</section>
      ${alert('default', t('Due dates and other activity dates arrive as they are in the source course. After this job, use Set activity dates to change them.'))}`;
  },
  reviewGroups: ['ready', 'warnings', 'out'],
  notes: { warnings: 'These rows will be created too, unless you upload a corrected file.' },
  review: {
    title: c => t('{0} of {1} re-offerings are ready to create', number(c.ready), number(c.all)),
    button: c => t('Create {0}', reofferings(c.ready)),
    dialog: (c, job) => ({
      title: t('Create {0}?', reofferings(c.ready)), button: t('Create re-offerings'),
      text: `${t('They are created in Brightspace right away and cannot be removed from here.')} ${count(job.reofferSummary?.active ?? 0, '{0} offering starts active.', '{0} offerings start active.')}`,
    }),
  },
  running: total => count(total, 'Creating {0} re-offering', 'Creating {0} re-offerings'),
  // Two bars, because Brightspace copies the content after it made the offering.
  work({ reofferSummary: s }, left) {
    const bar = (label, value) => html`<d2l-progress label=${label} value=${value} max=${s.total}></d2l-progress>`, copied = s.ready + s.copyProblems;
    return html`${bar(t('Offerings created: {0} of {1}', number(s.created), number(s.total)), s.created)}${bar([t('Content copied by Brightspace: {0} of {1}', number(copied), number(s.total)), left].filter(Boolean).join(', '), copied)}
      <div class="stats">${stat(s.ready, t('Ready to use'))}${stat(s.copying, t('Content being copied'))}${stat(s.failed + s.uncertain + s.notAttempted + s.copyProblems, t('Needs attention'))}${stat(s.waiting, t('Waiting'))}</div>`;
  },
  stopText: 'Offerings that were already created stay in Brightspace, and their content is still copied. Nothing new is started.',
  finished: (c, total) => t('{0} of {1} re-offerings are ready to use', number(c.done), number(total)),
  finishedText({ reofferSummary: { failed = 0, uncertain = 0, notAttempted = 0, copyProblems = 0 } = {} }) {
    const bad = failed + uncertain + notAttempted + copyProblems;
    return bad ? count(bad, '{0} needs attention.', '{0} need attention.') : '';
  },
  progress: (done, total) => t('{0} of {1} offerings', number(done), number(total)),
  labels: { done: 'Ready to use', waiting: 'Waiting', warnings: 'Warnings' },
  lines: (phase, job, group) => (COLUMNS[group] ?? COLUMNS[phase])(job).map(column => ({ ...column, title: t(column.title) })),
  next: { text: 'Re-offer more source courses', href: '#/course-reoffer' },
  other: { text: 'Set activity dates', href: '#/activity-dates' },
  hasCopies: job => job.reofferSummary?.created > 0,
};
