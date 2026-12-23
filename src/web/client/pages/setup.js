// Step 1 of every tool: the file and the settings.
import { html, nothing } from 'lit';
import { save, upload } from '../api.js';
import { count, number, serverText, t } from '../i18n.js';
import { alert, go, header, Page, steps, table } from '../parts.js';

const MAX_BYTES = 5 * 1024 * 1024, MAX_ROWS = 10000;

// A quick look at the file, so a wrong one is noticed before it is sent. The server checks it again.
// headers: every column the tool knows. needed: the ones that must be there.
async function inspect(file, headers, needed = headers) {
  if (file.size > MAX_BYTES) throw new Error(t('The file is larger than 5 MB. Split it into smaller files.'));
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw new Error(t('The file is not UTF-8. In Excel, save it as "CSV UTF-8 (Comma delimited)".')); }
  const [first, ...lines] = text.split(/\r?\n/), names = separator => first.split(separator).map(name => name.trim().replace(/^"|"$/g, ''));
  if (first.includes(';') && names(';').includes(headers[0])) throw new Error(t('The columns are separated by semicolons. Save the file with commas.'));
  const found = names(','), missing = needed.filter(name => !found.includes(name));
  if (missing.length) throw new Error(t('These columns are missing: {0}.', missing.join(', ')));
  const rows = lines.filter(line => line.trim()).length;
  if (!rows) throw new Error(t('The file has no rows.'));
  return { rows, columns: found.length };
}

class Setup extends Page {
  static properties = { tool: { attribute: false }, server: { attribute: false }, file: { state: true }, rows: { state: true }, found: { state: true }, error: { state: true }, sending: { state: true } };

  willUpdate(changed) { if (changed.has('tool')) { this.file = this.error = null; this.sending = false; } }
  async #choose(file) {
    if (!file) return;
    this.error = null; this.file = null;
    try { const { rows, columns } = await inspect(file, this.server.csvHeaders, this.tool.needed); this.rows = rows; this.found = columns; this.file = file; }
    catch (error) { this.error = error.message; }
  }
  async #send() {
    this.error = null;
    try {
      if (!this.file) throw new Error(t('Choose a CSV file first.'));
      const fields = this.querySelector('[data-settings]')?.firstElementChild?.values() ?? {};
      this.sending = true;
      const job = await upload(this.tool.id, this.file, fields);
      go(`#/${this.tool.id}/${job.id}`);
    } catch (error) { this.error = serverText(error.message); this.sending = false; await this.updateComplete; this.querySelector('.problem')?.scrollIntoView({ block: 'center' }); }
  }
  render() {
    const { tool } = this, settings = html`<div data-settings>${tool.settings?.() ?? nothing}</div>`;
    return html`
      ${header({ crumbs: [[t(tool.name)]], title: t(tool.name), text: t(tool.intro), actions: html`<d2l-button-subtle text=${t('How this works')} icon="tier1:help" @click=${() => this.confirm('help')}></d2l-button-subtle>` })}
      ${steps(tool.steps, 0)}
      ${this.server.enabled ? nothing : alert('warning', t('Not available with the current Brightspace permissions.'))}
      <div class="split">
        <div class="stack">
          <d2l-labs-file-uploader label=${t(tool.fileLabel)} @d2l-file-uploader-files-added=${event => this.#choose(event.detail.files?.[0])}></d2l-labs-file-uploader>
          ${this.file ? html`<div class="box file" role="status"><d2l-icon icon="tier1:file-document"></d2l-icon><div><strong>${this.file.name}</strong><div class="d2l-body-small">${tool.needed ? t('Rows: {0}. Columns found: {1}.', number(this.rows), number(this.found)) : count(this.rows, '{0} row, all required columns found', '{0} rows, all required columns found')}</div></div>
            <d2l-button-icon icon="tier1:delete" text=${t('Remove {0}', this.file.name)} @click=${() => { this.file = null; }}></d2l-button-icon></div>` : nothing}
          ${this.rows > MAX_ROWS && this.file ? alert('warning', t('A file can have at most 10,000 rows.')) : nothing}
          <p class="d2l-body-small">${t('UTF-8 CSV, up to 10,000 rows and 5 MB.')}</p>
          ${tool.settingsBesideColumns ? settings : nothing}
        </div>
        <div class="stack"><div class="between"><h2 class="d2l-heading-3">${t('Columns in the file')}</h2><d2l-button-subtle text=${t('Download template')} icon="tier1:download" @click=${() => save(new Blob([`\uFEFF${this.server.csvHeaders.join(',')}\r\n`], { type: 'text/csv' }), `${tool.id}-template.csv`)}></d2l-button-subtle></div>
          ${tool.columnsBefore?.(this.server) ?? nothing}
          ${table([{ title: t('Column'), width: 46, cell: ([name]) => name }, { title: t('What to enter'), width: 54, cell: ([, text, required]) => html`${required ? html`<strong>${t('Required.')}</strong> ` : nothing}${t(text)}` }], tool.columns)}
          ${tool.columnsAfter?.() ?? nothing}</div>
      </div>
      ${tool.settingsBesideColumns ? nothing : settings}
      ${this.error ? html`<div class="problem" role="alert">${alert('critical', this.error)}</div>` : nothing}
      <d2l-floating-buttons><div class="row"><d2l-button primary ?disabled=${this.sending || !this.server.enabled} @click=${this.#send}>${this.sending ? t('Uploading…') : t(tool.checkButton)}</d2l-button><a class="button" href="#/">${t('Cancel')}</a></div></d2l-floating-buttons>
      <d2l-dialog id="help" title-text=${t('How this works')}><ul>${tool.help.map(text => html`<li>${t(text)}</li>`)}</ul><d2l-button slot="footer" primary data-dialog-action>${t('Close')}</d2l-button></d2l-dialog>`;
  }
}
customElements.define('bct-setup', Setup);
