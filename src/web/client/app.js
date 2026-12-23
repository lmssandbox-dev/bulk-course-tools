import './brightspace.js';
import { localeData } from '@brightspace-ui/intl/lib/locale-data/current.js';
import { html, nothing } from 'lit';
import { get } from './api.js';
import { startLanguage, t } from './i18n.js';
import { alert, loading, Page } from './parts.js';
import { TOOLS } from './tools/index.js';
import './pages/home.js';
import './pages/setup.js';
import './pages/job.js';
import './pages/reports.js';

// Addresses: #/  #/reports  #/<tool>  #/<tool>/<job id>
class App extends Page {
  static properties = { context: { state: true }, tools: { state: true }, error: { state: true }, route: { state: true }, copyHistory: { state: true } };

  connectedCallback() {
    super.connectedCallback();
    this.route = this.#read();
    addEventListener('hashchange', () => { this.route = this.#read(); scrollTo(0, 0); });
    // Every page is drawn again in the new language.
    addEventListener('language-changed', () => { this.requestUpdate(); for (const page of this.querySelectorAll('.page')) page.requestUpdate(); });
    this.#start();
  }
  #read() { return location.hash.replace(/^#\/?/, '').split('/').filter(Boolean); }
  async #start() {
    try {
      const context = await get('/context');
      startLanguage(context.locale);
      this.tools = Object.fromEntries((await get('/tools')).tools.map(tool => [tool.id, tool]));
      await localeData;
      this.context = context;
      get('/copy-history').then(({ url }) => { this.copyHistory = url; }, () => {}); // nothing waits for this link
    } catch (error) { startLanguage(navigator.language); this.error = error; }
  }
  updated(changed) {
    if (changed.has('route') || changed.has('context')) document.title = [TOOLS[this.route[0]] && t(TOOLS[this.route[0]].name), t('Bulk Course Tools')].filter(Boolean).join(' - ');
  }
  render() {
    if (this.error) return html`<h1 class="d2l-heading-1">${t('Bulk Course Tools')}</h1>${alert('critical', t(this.error.message))}`;
    if (!this.context) return loading();
    const [name, id] = this.route, tool = TOOLS[name];
    return html`
      ${this.context.apiConfigured ? nothing : alert('warning', t('The Brightspace API settings are missing, so the tools cannot be used yet.'))}
      ${name === 'reports' ? html`<bct-reports class="page"></bct-reports>`
        : tool && id ? html`<bct-job class="page" .tool=${tool} .jobId=${id} .server=${this.tools[name]} .copyHistory=${this.copyHistory}></bct-job>`
          : tool ? html`<bct-setup class="page" .tool=${tool} .server=${this.tools[name]} .copyHistory=${this.copyHistory}></bct-setup>`
            : html`<bct-home class="page" .server=${this.tools}></bct-home>`}`;
  }
}
customElements.define('bct-app', App);
