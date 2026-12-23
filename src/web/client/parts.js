// Pieces that several pages share.
import { html, LitElement, nothing } from 'lit';
import { number, t } from './i18n.js';

// Pages are ordinary documents: no shadow root, so app.css and the table styles reach them.
export class Page extends LitElement {
  createRenderRoot() { return this; }
  confirm(id) { this.querySelector(`#${id}`).opened = true; }
}

export const go = hash => { location.hash = hash; };

export const header = ({ crumbs = [], title, text, actions }) => html`
  <header class="page-header">
    ${crumbs.length ? html`<d2l-breadcrumbs>
      <d2l-breadcrumb text=${t('Bulk Course Tools')} href="#/"></d2l-breadcrumb>
      ${crumbs.slice(0, -1).map(([label, href]) => html`<d2l-breadcrumb text=${label} href=${href}></d2l-breadcrumb>`)}
      <d2l-breadcrumb-current-page text=${crumbs.at(-1)[0]}></d2l-breadcrumb-current-page>
    </d2l-breadcrumbs>` : nothing}
    <div class="page-title">
      <div><h1 class="d2l-heading-1" tabindex="-1">${title}</h1>${text ? html`<p class="d2l-body-compact quiet">${text}</p>` : nothing}</div>
      ${actions ? html`<div class="row">${actions}</div>` : nothing}
    </div>
  </header>`;

export const steps = (titles, selected) => html`
  <d2l-labs-wizard class="steps" .stepTitles=${titles.map(title => t(title))} step-count=${titles.length} .selectedStep=${selected}></d2l-labs-wizard>`;

// Brightspace's own list of copies, for the tools that copy.
export const copyHistoryLink = (tool, url) => (tool.copies && url ? html`<a class="native" href=${url} target="_blank" rel="noopener">${t('View Copy Course History in Brightspace')}<d2l-icon icon="tier1:new-window"></d2l-icon></a>` : nothing);

export const status = (state, text) => html`<d2l-status-indicator state=${state} text=${text}></d2l-status-indicator>`;
export const alert = (type, text) => html`<d2l-alert type=${type}>${text}</d2l-alert>`;
export const loading = () => html`<div class="center"><d2l-loading-spinner size="80"></d2l-loading-spinner></div>`;

// columns: [{ title, width, cell(item) }]. The first column names the line, unless it is a number.
export const table = (columns, items) => html`
  <d2l-table-wrapper type="light"><table class="d2l-table">
    <thead><tr>${columns.map(column => html`<th scope="col" style="width: ${column.width}%">${column.title}</th>`)}</tr></thead>
    <tbody>${items.map(item => html`<tr>${columns.map((column, i) => (i === 0 && !column.plain ? html`<th scope="row">${column.cell(item)}</th>` : html`<td>${column.cell(item)}</td>`))}</tr>`)}</tbody>
  </table></d2l-table-wrapper>`;

export const pager = ({ page, size, total, change }) => (total > size ? html`
  <d2l-labs-pager-numeric page-number=${page} max-page-number=${Math.ceil(total / size)} @d2l-labs-pager-numeric-page-change=${event => change(event.detail.page)}></d2l-labs-pager-numeric>` : nothing);

const ZONES = ['America/Sao_Paulo', 'UTC', ...Intl.supportedValuesOf('timeZone').filter(zone => !['America/Sao_Paulo', 'UTC'].includes(zone))];
export const timeZoneSelect = (selected, change) => html`<label class="field"><span class="d2l-input-label">${t('Time zone')}</span><select class="d2l-input-select" @change=${event => change(event.target.value)}>${ZONES.map(zone => html`<option value=${zone} ?selected=${zone === selected}>${zone.replaceAll('_', ' ')}</option>`)}</select></label>`;

// tabs: [{ id, text, content }]
export const tabs = (label, list, selected, change) => html`
  <d2l-tabs text=${label}>
    ${list.map(tab => html`<d2l-tab id="tab-${tab.id}" text=${tab.text} slot="tabs" ?selected=${tab.id === selected} @d2l-tab-selected=${() => change(tab.id)}></d2l-tab>
      <d2l-tab-panel labelled-by="tab-${tab.id}" slot="panels"><div class="stack">${tab.id === selected ? tab.content() : nothing}</div></d2l-tab-panel>`)}
  </d2l-tabs>`;

export const confirmDialog = ({ id, title, text, button, critical, back = t('Go back'), yes }) => html`
  <d2l-dialog-confirm id=${id} title-text=${title} text=${text} ?critical=${critical} @d2l-dialog-close=${event => { if (event.detail.action === 'yes') yes(); }}>
    <d2l-button slot="footer" primary data-dialog-action="yes">${button}</d2l-button>
    <d2l-button slot="footer" data-dialog-action>${back}</d2l-button>
  </d2l-dialog-confirm>`;

// A course as two lines: its name, then its code and id.
export function course(value) {
  const { name, code, id } = value ?? {}, title = name || code || id || '';
  return html`${title}<small>${[code, id && t('ID {0}', id)].filter(part => part && part !== title).join(' · ')}</small>`;
}
export const stat = (value, label) => html`<div class="stat"><div>${typeof value === 'number' ? number(value) : value}</div><span class="d2l-body-small">${label}</span></div>`;
