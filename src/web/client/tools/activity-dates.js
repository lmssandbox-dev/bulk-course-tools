import { html, nothing } from 'lit';
import { count, dateTime, number, serverText, t } from '../i18n.js';
import { Page } from '../parts.js';
import { lineStatus } from '../states.js';

const TYPES = { assignment: 'Assignments', quiz: 'Quizzes', discussionTopic: 'Discussion topics' }, ONE = { assignment: 'Assignment', quiz: 'Quiz', discussionTopic: 'Discussion topic' };
const DATES = [['start', 'Start'], ['due', 'Due'], ['end', 'End']], ZONES = ['America/Sao_Paulo', 'UTC', ...Intl.supportedValuesOf('timeZone').filter(zone => !['America/Sao_Paulo', 'UTC'].includes(zone))];
let nextRule = 1;
const newRule = () => ({ id: `rule-${nextRule++}`, method: 'startsWith', pattern: '', start: '', due: '', end: '' });

class DatesSettings extends Page {
  static properties = { mode: { state: true }, rules: { state: true }, zone: { state: true } };
  constructor() { super(); this.mode = 'uniform'; this.zone = 'America/Sao_Paulo'; this.dates = {}; this.rules = [newRule()]; }
  values() {
    const activityTypes = [...this.querySelectorAll('[data-type]')].filter(box => box.checked).map(box => box.dataset.type);
    if (!activityTypes.length) throw new Error(t('Choose at least one type of activity.'));
    const missing = item => DATES.some(([key]) => !item[key]);
    if (this.mode === 'uniform') {
      if (missing(this.dates)) throw new Error(t('Enter the start, due and end dates.'));
      return { scheduleMode: 'uniform', activityTypes, timeZone: this.zone, ...this.dates };
    }
    for (const [i, rule] of this.rules.entries()) if (!rule.pattern.trim() || missing(rule)) throw new Error(t('Complete the text and the three dates of rule {0}.', i + 1));
    return { scheduleMode: 'rules', activityTypes, timeZone: this.zone, rules: JSON.stringify(this.rules.map(rule => ({ ...rule, label: rule.pattern.trim().slice(0, 120) }))) };
  }
  // Date and time as typed, without a zone: the server reads it in the chosen one.
  #dates(target) {
    return html`<div class="columns">${DATES.map(([key, label]) => html`<d2l-input-date-time label=${t(label)} localized .value=${target[key] ? `${target[key]}:00.000` : ''} @change=${event => { target[key] = event.target.value.slice(0, 16); }}></d2l-input-date-time>`)}</div>`;
  }
  #rule(rule, index) {
    const title = rule.pattern ? t('Rule {0}: {1}', index + 1, rule.pattern) : t('Rule {0}', index + 1);
    return html`<section class="box stack">
      <div class="between"><h3 class="d2l-heading-3">${title}</h3>${this.rules.length > 1 ? html`<d2l-button-icon icon="tier1:delete" text=${t('Remove rule {0}', index + 1)} @click=${() => { this.rules = this.rules.filter(item => item !== rule); }}></d2l-button-icon>` : nothing}</div>
      <div class="columns">
        <label class="field"><span>${t('Activity title')}</span><select class="d2l-input-select" @change=${event => { rule.method = event.target.value; }}>
          <option value="startsWith" ?selected=${rule.method === 'startsWith'}>${t('Starts with')}</option><option value="contains" ?selected=${rule.method === 'contains'}>${t('Contains')}</option></select></label>
        <d2l-input-text label=${t('Text to match')} maxlength="200" .value=${rule.pattern} @change=${event => { rule.pattern = event.target.value; this.requestUpdate(); }}></d2l-input-text>
      </div>
      ${this.#dates(rule)}</section>`;
  }
  render() {
    return html`<section class="stack"><h2 class="d2l-heading-2">${t('New dates')}</h2>
      <div class="columns">
        <d2l-input-radio-group label=${t('How to set dates')} name="mode" @change=${event => { this.mode = event.detail.value; }}>
          <d2l-input-radio label=${t('Same dates for every activity')} value="uniform" checked></d2l-input-radio>
          <d2l-input-radio label=${t('Different dates by activity title')} value="rules"></d2l-input-radio>
        </d2l-input-radio-group>
        <d2l-input-checkbox-group label=${t('Activities to change')}>${Object.entries(TYPES).map(([id, name]) => html`<d2l-input-checkbox label=${t(name)} data-type=${id} checked></d2l-input-checkbox>`)}</d2l-input-checkbox-group>
        <label class="field"><span>${t('Time zone')}</span><select class="d2l-input-select" @change=${event => { this.zone = event.target.value; }}>${ZONES.map(zone => html`<option value=${zone} ?selected=${zone === this.zone}>${zone.replaceAll('_', ' ')}</option>`)}</select></label>
      </div>
      ${this.mode === 'uniform' ? html`<div class="box">${this.#dates(this.dates)}</div>` : html`
        ${this.rules.map((rule, index) => this.#rule(rule, index))}
        ${this.rules.length < 20 ? html`<div><d2l-button-subtle text=${t('Add rule')} icon="tier1:add" @click=${() => { this.rules = [...this.rules, newRule()]; }}></d2l-button-subtle></div>` : nothing}`}
    </section>`;
  }
}
customElements.define('bct-dates-settings', DatesSettings);

const change = (key, zone) => line => {
  if (!line.type) return '';
  const before = line.before[key] ? dateTime(line.before[key], zone) : t('No date'), after = line.after[key] ? dateTime(line.after[key], zone) : t('No date');
  // A discussion topic has no due date of its own.
  if (key === 'due' && line.type === 'discussionTopic') return '';
  return before === after ? after : html`<small><s>${before}</s></small>${after}`;
};

export default {
  id: 'activity-dates', icon: 'tier3:calendar', name: 'Set activity dates', description: 'Change start, due and end dates across many courses.',
  intro: 'Change start, due and end dates for activities across many courses. You see every change before it is applied.',
  steps: ['Courses and dates', 'Check changes', 'Apply dates'], fileLabel: 'Course list, CSV file', checkButton: 'Check changes',
  columns: [['OrgUnitId', 'The course ID, if you use IDs'], ['OrgUnitCode', 'The course code, if you use codes']],
  help: ['Every activity is read first. You see its current and new dates before anything changes.', 'With dates by title, activities that match no rule stay as they are. An activity that matches two rules stops the check.', 'Every course in the file must be found, so correct the rows with a problem and upload the file again.'],
  settings: () => html`<bct-dates-settings></bct-dates-settings>`,
  confirmation: 'confirmDates', allOrNothing: true,
  about: (job, c) => [t('Times are in {0}.', job.timeZone.replaceAll('_', ' ')), job.scheduleCoverage?.unmatched ? count(job.scheduleCoverage.unmatched, '{0} activity matches no rule and stays as it is.', '{0} activities match no rule and stay as they are.') : '', c.same ? count(c.same, '{0} activity already has these dates.', '{0} activities already have these dates.') : ''].filter(Boolean).join(' '),
  review: {
    title: (c, job) => t('{0} activities in {1} courses will change', number(c.ready - c.same), number(job.courseTotal)),
    button: c => count(c.ready - c.same, 'Apply to {0} activity', 'Apply to {0} activities'),
    dialog: c => ({ title: count(c.ready - c.same, 'Change dates for {0} activity?', 'Change dates for {0} activities?'), text: t('The new dates apply in Brightspace right away.'), button: t('Apply dates') }),
  },
  running: total => count(total, 'Changing the dates of {0} activity', 'Changing the dates of {0} activities'),
  finished: (c, total) => t('{0} of {1} activities have the new dates', number(c.done), number(total)),
  progress: (done, total) => t('{0} of {1} activities', number(done), number(total)),
  labels: { done: 'Updated', waiting: 'Waiting' },
  group: { of: line => line.course, summary: ([line]) => (line.courseTotal ? t('{0} to change, {1} unchanged', number(line.courseTotal.changes), number(line.courseTotal.unchanged)) : '') },
  lines: (phase, job) => (phase === 'out' ? [
    { title: t('Row'), width: 10, plain: true, cell: line => line.row },
    { title: t('Result'), width: 20, cell: lineStatus },
    { title: t('Details'), width: 70, cell: line => serverText(line.detail) },
  ] : [
    { title: t('Activity'), width: 22, cell: line => html`${line.name}<small>${t(ONE[line.type])}</small>` },
    ...DATES.map(([key, label]) => ({ title: t(label), width: 19, cell: change(key, job.timeZone) })),
    { title: job.scheduleMode === 'rules' && phase === 'ready' ? t('Rule') : t('Result'), width: 21, cell: line => (phase === 'ready' && line.rule ? line.rule : html`${lineStatus(line)}<small>${serverText(line.detail)}</small>`) },
  ]),
};
