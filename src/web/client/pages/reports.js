// Every job of the four tools, and the health of the Brightspace API.
import { html, nothing } from 'lit';
import { download, get, post } from '../api.js';
import { dateTime, language, t } from '../i18n.js';
import { alert, header, Page, pager, status, table, tabs } from '../parts.js';
import { ACTIVE, FILTERS, statusesOf } from '../states.js';
import { TOOLS } from '../tools/index.js';
import { jobColumns } from './home.js';

const SIZE = 25;
const HEALTH = { healthy: ['success', 'Healthy'], update_available: ['default', 'Update available'], at_risk: ['alert', 'At risk'], critical: ['alert', 'Critical'], unknown: ['none', 'Unknown'] };

class Reports extends Page {
  static properties = { tab: { state: true }, jobs: { state: true }, total: { state: true }, page: { state: true }, health: { state: true }, error: { state: true }, checking: { state: true } };
  constructor() { super(); this.tab = 'jobs'; this.page = 1; this.filter = {}; }
  connectedCallback() { super.connectedCallback(); this.#load(); }
  disconnectedCallback() { super.disconnectedCallback(); clearTimeout(this.timer); }
  async #load(page = this.page) {
    clearTimeout(this.timer);
    this.page = page;
    try { const { jobs, total } = await get('/jobs', { ...this.filter, offset: (page - 1) * SIZE, limit: SIZE }); this.jobs = jobs; this.total = total; this.error = null; }
    catch (error) { this.error = error; }
    if (this.isConnected && this.jobs?.some(job => ACTIVE.includes(job.status))) this.timer = setTimeout(() => this.#load(), 5000);
  }
  #set(key, value) { this.filter[key] = value; this.#load(1); }
  async #open(tab) { this.tab = tab; if (tab === 'health' && !this.health) try { this.health = await get('/api-health'); } catch (error) { this.error = error; } }
  async #check() {
    this.checking = true; this.error = null;
    try { const { state } = await post('/api-health/check'); if (state === 'failed') this.error = new Error('Brightspace did not answer the check. Try again later.'); } catch (error) { if (error.status !== 409) this.error = error; }
    this.health = await get('/api-health').catch(() => this.health); this.checking = false;
  }
  #jobs() {
    const columns = [...jobColumns().map((column, i) => ({ ...column, width: [23, 18, 17, 18, 16][i] })), { title: t('Report'), width: 8, cell: job => (ACTIVE.includes(job.status) ? '' : html`<d2l-button-icon icon="tier1:download" text=${t('Download the report of {0}', job.fileName)} @click=${() => download(`/tools/${job.tool}/jobs/${job.id}/report?language=${language}`, `${job.tool}-results.csv`).catch(error => { this.error = error; })}></d2l-button-icon>`) }];
    const choice = (label, all, key, options) => html`<label class="field"><span class="d2l-input-label">${label}</span><select class="d2l-input-select" @change=${event => this.#set(key, event.target.value)}><option value="">${all}</option>${options.map(([value, text]) => html`<option value=${value}>${text}</option>`)}</select></label>`;
    return html`<div class="row filters">
        <d2l-input-search label=${t('Search by file name')} placeholder=${t('Search by file name')} @d2l-input-search-searched=${event => this.#set('file', event.detail.value)}></d2l-input-search>
        ${choice(t('Tool'), t('All tools'), 'tool', Object.values(TOOLS).map(tool => [tool.id, t(tool.name)]))}
        ${choice(t('Status'), t('Every status'), 'status', FILTERS.map(([id, text]) => [statusesOf(id), t(text)]))}</div>
      ${!this.jobs ? nothing : this.jobs.length ? table(columns, this.jobs) : html`<p class="d2l-body-compact quiet">${t('No jobs match.')}</p>`}
      ${pager({ page: this.page, size: SIZE, total: this.total ?? 0, change: page => this.#load(page) })}`;
  }
  #health() {
    const assessment = this.health?.assessment ?? null, rows = ['lp', 'le'].filter(id => assessment?.components?.[id]).map(id => ({ id, ...assessment.components[id] }));
    return html`<p class="d2l-body-compact">${this.health?.lastSuccessfulAt ? t('Last checked {0}.', dateTime(this.health.lastSuccessfulAt)) : t('Not checked yet.')}</p>
      ${rows.length ? table([{ title: t('API'), width: 40, cell: row => t(row.id === 'lp' ? 'Learning platform (LP)' : 'Learning environment (LE)') }, { title: t('Version in use'), width: 20, cell: row => row.configuredVersion ?? '' }, { title: t('Newest version'), width: 20, cell: row => row.latestSupportedVersion ?? '' }, { title: t('Status'), width: 20, cell: row => { const [state, text] = HEALTH[row.status] ?? HEALTH.unknown; return status(state, t(text)); } }], rows) : nothing}
      <div><d2l-button ?disabled=${this.checking} @click=${this.#check}>${this.checking ? t('Checking') : t('Check now')}</d2l-button></div>`;
  }
  render() {
    return html`${header({ crumbs: [[t('Reports')]], title: t('Reports'), text: t('Every job from the four tools, newest first.') })}
      ${this.error ? alert('critical', t(this.error.message)) : nothing}
      ${tabs(t('Reports'), [{ id: 'jobs', text: t('Jobs'), content: () => this.#jobs() }, { id: 'health', text: t('Brightspace API health'), content: () => this.#health() }], this.tab, tab => this.#open(tab))}`;
  }
}
customElements.define('bct-reports', Reports);
