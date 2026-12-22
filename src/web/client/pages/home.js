import { html, nothing } from 'lit';
import { get, post } from '../api.js';
import { count, dateTime, duration, LANGUAGES, language, setLanguage, t } from '../i18n.js';
import { alert, header, Page, table } from '../parts.js';
import { ACTIVE, jobStatus } from '../states.js';
import { TOOLS } from '../tools/index.js';

// "468 of 471 courses", or what the preview is doing.
export function summary(job) {
  const tool = TOOLS[job.tool], { counts, processed, total } = job.progress;
  if (!counts) return ACTIVE.includes(job.status) ? count(job.progress.total, 'Checking {0} row', 'Checking {0} rows') : '';
  const done = counts.created ?? counts.updated ?? (job.tool === 'course-copy' ? counts.submitted ?? 0 : counts.submitted ?? 0);
  return tool.progress(ACTIVE.includes(job.status) ? processed : done + (counts.unchanged ?? 0), total);
}
export const jobColumns = () => [
  { title: t('File'), width: 24, cell: job => html`<a href="#/${job.tool}/${job.id}">${job.fileName || t('Unnamed file')}</a>` },
  { title: t('Tool'), width: 19, cell: job => t(TOOLS[job.tool].name) },
  { title: t('Started'), width: 19, cell: job => dateTime(job.createdAt) },
  { title: t('Result'), width: 22, cell: summary },
  { title: t('Status'), width: 16, cell: jobStatus },
];

class Home extends Page {
  static properties = { server: { attribute: false }, jobs: { state: true }, library: { state: true }, message: { state: true }, error: { state: true } };

  connectedCallback() { super.connectedCallback(); this.#load(); get('/org-library').then(value => { this.library = value; }, () => {}); }
  disconnectedCallback() { super.disconnectedCallback(); clearTimeout(this.timer); }
  async #load() {
    try {
      this.jobs = (await get('/jobs', { limit: 6 })).jobs;
      this.error = null;
    } catch (error) { this.error = error; }
    if (this.isConnected) this.timer = setTimeout(() => this.#load(), this.jobs?.some(job => ACTIVE.includes(job.status)) ? 3000 : 30000);
  }
  async #refresh() {
    try { await post('/org-library/sync'); this.message = t('The course list is being refreshed. This can take a few minutes.'); }
    catch (error) { this.message = error.status === 429 ? t('The course list was refreshed a short time ago. Try again later.') : t(error.message); }
  }
  #running(job) {
    const { processed, total, remainingMs } = job.progress, checking = !job.confirmedAt;
    return html`<section class="box running" aria-label=${t('Running now')}>
      <div><strong>${t(checking ? '{0}: checking the file' : '{0} is running', t(TOOLS[job.tool].name))}</strong><div class="d2l-body-small">${job.fileName}${remainingMs ? `, ${t('about {0} left', duration(remainingMs))}` : ''}</div></div>
      <d2l-progress label=${summary(job)} value=${processed} max=${Math.max(1, total)} size="small"></d2l-progress>
      <a class="button" href="#/${job.tool}/${job.id}">${t('View progress')}</a></section>`;
  }
  #tool(tool) {
    const enabled = this.server[tool.id].enabled;
    const card = html`<d2l-card><div slot="content" class="stack"><d2l-icon icon=${tool.icon}></d2l-icon><h3 class="d2l-heading-3">${t(tool.name)}</h3><p class="d2l-body-compact">${enabled ? t(tool.description) : t('Not available with the current Brightspace permissions.')}</p></div></d2l-card>`;
    return enabled ? html`<a href="#/${tool.id}">${card}</a>` : html`<div class="off">${card}</div>`;
  }
  render() {
    const running = (this.jobs ?? []).filter(job => ACTIVE.includes(job.status)), recent = (this.jobs ?? []).filter(job => !ACTIVE.includes(job.status)).slice(0, 5);
    return html`
      ${header({ title: t('Bulk Course Tools'), text: t('Work on many Brightspace courses at once from a CSV file.'), actions: html`
        <d2l-dropdown-button-subtle text=${LANGUAGES.find(([id]) => id === language)[1]}><d2l-dropdown-menu><d2l-menu label=${t('Language')} @d2l-menu-item-change=${event => { setLanguage(event.target.value); dispatchEvent(new Event('language-changed')); }}>
          ${LANGUAGES.map(([id, name]) => html`<d2l-menu-item-radio text=${name} value=${id} ?selected=${id === language}></d2l-menu-item-radio>`)}</d2l-menu></d2l-dropdown-menu></d2l-dropdown-button-subtle>
        <d2l-button-subtle text=${t('Reports')} icon="tier1:reports" @click=${() => { location.hash = '#/reports'; }}></d2l-button-subtle>` })}
      ${this.error ? alert('critical', t(this.error.message)) : nothing}
      ${running.map(job => this.#running(job))}
      <section class="stack"><h2 class="d2l-heading-2">${t('Start a new job')}</h2><div class="cards">${Object.values(TOOLS).map(tool => this.#tool(tool))}</div></section>
      <section class="stack"><div class="between"><h2 class="d2l-heading-2">${t('Recent jobs')}</h2><a href="#/reports">${t('See all jobs')}</a></div>
        ${!this.jobs ? nothing : recent.length ? table(jobColumns(), recent) : html`<p class="d2l-body-compact quiet">${t('No finished jobs yet. Your jobs appear here.')}</p>`}</section>
      ${this.library ? html`<div class="row"><span class="d2l-body-small">${this.message ?? (this.library.asOf ? t('The course list from Brightspace is from {0}.', dateTime(this.library.asOf)) : t('The course list from Brightspace has not been loaded yet.'))}</span>
        ${this.message ? nothing : html`<d2l-button-subtle slim text=${t('Refresh course list')} icon="tier1:refresh" @click=${this.#refresh}></d2l-button-subtle>`}</div>` : nothing}`;
  }
}
customElements.define('bct-home', Home);
