import { html, nothing } from 'lit';
import { count, dateTime, number, serverText, t } from '../i18n.js';
import { alert, course, Page, stat, timeZoneSelect } from '../parts.js';
import { lineStatus } from '../states.js';

class UpdateSettings extends Page {
  static properties = { zone: { state: true } };
  constructor() { super(); this.zone = 'America/Sao_Paulo'; }
  values() { return { timeZone: this.zone }; }
  render() { return html`<div>${timeZoneSelect(this.zone, zone => { this.zone = zone; })}<p class="d2l-body-small hint">${t('For all start and end dates in the file.')}</p></div>`; }
}
customElements.define('bct-update-settings', UpdateSettings);

const zoneOf = job => (job.timeZone ?? '').replaceAll('_', ' ');
const offerings = total => count(total, '{0} offering', '{0} offerings');
const note = (title, text) => html`<div class="box note"><strong>${title}</strong> ${text}</div>`;

const LABELS = { status: 'Status', name: 'Name', startDate: 'Start date', endDate: 'End date', semester: 'Semester', homepage: 'Homepage', navbar: 'Navigation bar' };
const label = key => t(LABELS[key]);
const list = keys => keys.map((key, i) => html`${i ? html`<br>` : nothing}${label(key)}`);
function value(job, key, item, after) {
  if (['homepage', 'navbar'].includes(key)) return after ? html`${t('Copied from {0}', item.name || item.code)}<small>${item.code}</small>` : html`<em>${t('Can’t be read')}</em>`;
  if (item === null) return t('None');
  if (key === 'status') return t(item ? 'Active' : 'Inactive');
  if (key === 'semester') return item.map(({ name, code }) => html`<div>${course({ name, code })}</div>`);
  return key === 'name' ? item : dateTime(item, job.timeZone);
}
const changes = (job, line) => html`<div class="changes">${line.changes.map(({ key, from, to }) => html`<div><span>${label(key)}</span><span class="quiet">${value(job, key, from)}</span><d2l-icon icon="tier1:arrow-thin-right" aria-hidden="true"></d2l-icon><strong>${value(job, key, to, true)}</strong></div>`)}</div>`;
const changesTitle = () => html`<div class="changes"><div><span>${t('Change')}</span><span>${t('Now')}</span><span></span><span>${t('After the update')}</span></div></div>`;

const WARNINGS = {
  endsLater: ['Becomes inactive', 'This course ends on {0}. Students lose access now, before it ends.'], ended: ['Becomes active', 'Its end date, {0}, has passed. Students may still not be able to open it.'],
  newEndPassed: ['New end date', 'The new end date, {0}, has already passed.'],
};
// The first advice whose words are in the reason.
const ADVICE = [
  [/^Offering .* not found|not a course offering/, 'Check the offering code.'], [/more than one row/, 'Keep one row for each offering code.'], [/^Semester .* not found|not a semester/, 'Check the semester code, or leave it empty.'],
  [/not in the right format|date and time that exists|not a clear time|end date must/, 'Correct the dates.'],
];
function advice(line) {
  // These say what to do themselves.
  if (/look up|did not answer|incomplete answer|Upload the file again|Correct the date|Use two files|Leave SemesterCode|current settings|required|must be Yes/.test(line.detail)) return '';
  return t(ADVICE.find(([words]) => words.test(line.detail))?.[1] ?? 'Correct the row and upload the file again.');
}
const row = { title: 'Row', width: 7, plain: true, cell: line => line.row }, offering = { title: 'Offering', width: 27, cell: line => course(line.course) };
const problems = line => line.problems.map(({ keys, status, detail, said }) => html`<div>${keys.map(label).join(', ')}${status === 'uncertain' ? ` (${t('not confirmed')})` : ''}<small>${serverText(detail)}</small>${said ? html`<small>${t('Answer from Brightspace: {0}', said)}</small>` : nothing}</div>`);
const COLUMNS = {
  ready: job => [row, offering, { titled: changesTitle, width: 66, cell: line => changes(job, line) }],
  warnings: job => [row, offering, { title: 'Change', width: 22, cell: line => line.warnings.map(({ type }) => t(WARNINGS[type][0])) }, { title: 'Why to look at it', width: 44, cell: line => line.warnings.map(({ type, date }) => t(WARNINGS[type][1], dateTime(date, job.timeZone))) }],
  unchanged: () => [row, { ...offering, width: 43 }, { title: 'Values in the file that are already in Brightspace', width: 50, cell: line => (line.same.length ? line.same.map(label).join(', ') : t('The row has no values')) }],
  out: () => [row, offering, { title: 'Reason', width: 38, cell: line => serverText(line.detail) }, { title: 'What to do', width: 28, cell: advice }],
  attention: () => [row, offering, { title: 'Result', width: 17, cell: lineStatus }, { title: 'Changed', width: 17, cell: line => (line.changed.length ? list(line.changed) : t('Nothing')) }, { title: 'Not changed', width: 32, cell: problems }],
  progress: () => [row, offering, { title: 'Result', width: 14, cell: lineStatus }, { title: 'Changed', width: 16, cell: line => (line.changed.length ? list(line.changed) : t('Nothing')) }, { title: 'Being copied', width: 16, cell: line => list(line.copying) }, { title: 'Not changed', width: 20, cell: problems }],
  done: job => [row, offering, { title: 'Result', width: 16, cell: lineStatus }, { title: 'Changed', width: 50, cell: line => line.changes.map(({ key, to }) => html`<div>${label(key)}: ${['homepage', 'navbar', 'semester'].includes(key) ? (key === 'semester' ? to.map(semester => semester.name || semester.code).join(', ') : t('Copied from {0}', to.name || to.code)) : value(job, key, to, true)}</div>`) }],
  waiting: () => [row, { ...offering, width: 53 }, { title: 'Result', width: 40, cell: lineStatus }],
};

export default {
  id: 'offering-updater', copies: true, icon: 'tier3:gear', name: 'Update course offerings', description: 'Change the status, name, dates, semester, homepage or navigation bar of existing offerings.',
  intro: 'Change many existing offerings at once. Nothing is changed until you confirm in step 2.',
  steps: ['Upload file', 'Check changes', 'Update offerings'], fileLabel: 'List of offerings to update, CSV file', checkButton: 'Check changes',
  needed: ['OfferingCode'], // the other columns can be left out
  columns: [
    ['OfferingCode', 'The offering to update. The code itself stays the same.', true], ['NewName', 'The new name of the offering'], ['Active', 'Yes or No'], ['StartDate', 'Write it as yyyy-mm-dd-hh-mm, such as 2027-02-01-08-00.'], ['EndDate', 'Same format, such as 2027-06-30-23-59.'],
    ['SemesterCode', 'One or more existing semesters, separated by |, such as 2027-1|2027-2. They replace all the current ones, so to add one, list the current ones too.'], ['HomepageOriginCode', 'An offering where the homepage you want is active'], ['NavbarOriginCode', 'An offering where the navigation bar you want is active'],
  ],
  columnsBefore: server => html`${note(t('An empty cell changes nothing.'), t('Fill in only what you want to change. You can also leave out whole columns, except OfferingCode.'))}
    ${server.enabled && !server.semesters ? alert('default', t('Semesters cannot be changed yet, because the app needs two more permissions in Brightspace. Rows with a SemesterCode are left out.')) : nothing}`,
  columnsAfter: () => note(t('Use a shared homepage and navigation bar.'), t('They become active only if they are shared with the origin offering from a higher level, such as the organization. If they were created inside the origin offering, they are copied but not activated, and every new copy adds a duplicate.')),
  help: ['The file is checked first. You see the old and new values of every offering before anything changes.', 'An empty cell leaves that value as it is. An offering that already has all the values in its row is not touched.', 'This tool cannot remove a date or a semester. It can only replace them.',
    'Dates have one format, yyyy-mm-dd-hh-mm, and are read in the time zone you choose. A row with any other format is left out.', 'If a code is not found, or two courses share it, the row is left out.',
    'The homepage and the navigation bar are copied from the offering you name in the file, and become active only if they are shared from a higher level, such as the organization.', 'Before the update, you can download the current values as a CSV. It has only the values that will be replaced.'],
  settings: () => html`<bct-update-settings></bct-update-settings>`, settingsBesideColumns: true,
  confirmation: 'confirmUpdate',
  about: (job, c) => [c.unchanged ? count(c.unchanged, '{0} offering already has the values in the file.', '{0} offerings already have the values in the file.') : '', t('Times are in {0}.', zoneOf(job))].filter(Boolean).join(' '),
  overview(job) {
    const { inactive, active, name, dates, semester, look, origins, originCount } = job.updateSummary, from = origins.map(origin => `${origin.name} (${origin.code})`).join(', ');
    return html`<section class="box stats">${stat(inactive, t('Become inactive'))}${stat(active, t('Become active'))}${stat(name, t('New names'))}${stat(dates, t('New dates'))}${stat(semester, t('New semester'))}${stat(look, t('New homepage or navigation bar'))}</section>
      ${alert('warning', t('These courses already exist and may have students in them. Students cannot open a course after it becomes inactive.'))}
      ${look ? alert('warning', html`<strong>${count(look, '{0} offering gets a homepage or navigation bar from another course.', '{0} offerings get a homepage or navigation bar from another course.')}</strong> ${originCount > origins.length ? t('The origins are {0} and {1} more.', from, number(originCount - origins.length)) : t('Origin: {0}.', from)}
        ${t('Before you continue, look there and make sure the active ones are shared from a higher level, such as the organization. If they were created inside the origin, they are copied but not activated, and every new copy adds a duplicate. The app can’t check this for you.')}`) : nothing}`;
  },
  reviewGroups: ['ready', 'warnings', 'unchanged', 'out'],
  notes: { warnings: 'These rows will be updated too, unless you upload a corrected file.', unchanged: 'These offerings already have the values in the file, so they are not touched.' },
  // The changes can be shown by kind: [kind, text, how many].
  filter({ updateSummary: s }) {
    return [['', t('All changes'), s.total], ['status', t('Status'), s.status], ['name', t('Name'), s.name], ['dates', t('Dates'), s.dates], ['semester', t('Semester'), s.semester], ['look', t('Homepage or navigation bar'), s.look]].filter(([, , total]) => total);
  },
  previous: { before: 'Download current values', after: 'Download old values', title: 'Need to go back?', text: 'Download the old values and upload that file as a new job. Dates and semesters that were empty before, homepages and navigation bars can’t be put back this way.' },
  review: {
    title: c => t('{0} of {1} offerings will change', number(c.ready), number(c.all)),
    button: c => t('Update {0}', offerings(c.ready)),
    dialog: (c, job) => {
      const { inactive = 0, look = 0 } = job.updateSummary ?? {};
      return { title: t('Update {0}?', offerings(c.ready)), button: t('Update offerings'), text: [t('The changes are made in Brightspace right away.'),
        inactive ? count(inactive, '{0} offering becomes inactive, and its students cannot open it any more.', '{0} offerings become inactive, and their students cannot open them any more.') : '',
        look ? count(look, 'In {0} offering, the new homepage or navigation bar becomes active only if it is shared from a higher level.', 'In {0} offerings, the new homepage or navigation bar becomes active only if it is shared from a higher level.') : ''].filter(Boolean).join(' ') };
    },
  },
  running: total => count(total, 'Updating {0} course offering', 'Updating {0} course offerings'),
  finished: (c, total) => (c.progress ? t('Brightspace is copying into {0} of {1} courses', number(c.progress), number(total)) : t('{0} of {1} offerings were updated', number(c.done), number(total))),
  finishedText({ updateSummary: { partly = 0, failed = 0, uncertain = 0, notAttempted = 0 } = {} }) {
    const parts = [[partly, '{0} partly updated'], [failed, '{0} failed'], [uncertain, '{0} not confirmed'], [notAttempted, '{0} not started']].filter(([total]) => total).map(([total, text]) => t(text, number(total)));
    return parts.length ? `${parts.join(', ')}.` : '';
  },
  progress: (done, total) => t('{0} of {1} offerings', number(done), number(total)),
  labels: { ready: 'Changes', progress: 'Copying in Brightspace', done: 'Updated', waiting: 'Waiting', warnings: 'Warnings' },
  lines: (phase, job, group) => (COLUMNS[group] ?? COLUMNS[phase])(job).map(column => ({ ...column, title: column.titled ? column.titled() : t(column.title) })),
  next: { text: 'Update more offerings', href: '#/offering-updater' },
  actions: job => (job.updateSummary?.copying ? [{ action: 'check-copies', text: 'Check copies now', icon: 'tier1:refresh' }] : []),
  hasCopies: job => job.updateSummary?.look > 0,
};
