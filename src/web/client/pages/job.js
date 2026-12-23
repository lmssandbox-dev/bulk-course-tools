// Steps 2 and 3 of every tool: check, confirm, follow the work, read the results.
import { html, nothing } from 'lit';
import { download, get, post } from '../api.js';
import { count, dateTime, duration, language, number, serverText, t } from '../i18n.js';
import { alert, confirmDialog, copyHistoryLink, course, header, loading, Page, pager, stat, steps, table, tabs } from '../parts.js';
import { ACTIVE, checkingText, isCopying } from '../states.js';

// Lists beside the rows of the file: they are not part of its totals.
const BESIDE = ['templates', 'warnings'];
const SIZE = 50, POLL_MS = 2000;
const TABS = { attention: 'Needs attention', progress: 'In progress', done: 'Done', ready: 'Ready', waiting: 'Waiting', out: 'Left out', unchanged: 'Nothing to change' };

class Job extends Page {
  static properties = { tool: { attribute: false }, server: { attribute: false }, jobId: { attribute: false }, copyHistory: { attribute: false }, job: { state: true }, results: { state: true }, tab: { state: true }, kind: { state: true }, page: { state: true }, error: { state: true }, busy: { state: true } };

  get path() { return `/tools/${this.tool.id}/jobs/${this.jobId}`; }
  // check, review, run or done
  get phase() {
    const { status, confirmedAt } = this.job;
    return ['validating', 'planning'].includes(status) ? 'check' : status === 'ready' ? 'review' : ['queued', 'running'].includes(status) ? 'run' : confirmedAt ? 'done' : 'review';
  }
  willUpdate(changed) {
    if (!changed.has('jobId')) return;
    this.job = this.results = this.error = null; this.tab = null; this.kind = ''; this.page = 1; this.busy = false;
    this.#follow();
  }
  disconnectedCallback() { super.disconnectedCallback(); clearTimeout(this.timer); }

  // Reads the status again while something is going on, and the lines only when they changed.
  async #follow() {
    clearTimeout(this.timer);
    const id = this.jobId;
    try {
      const job = await get(this.path);
      if (id !== this.jobId) return;
      const before = this.job && this.phase, { failed = 0, uncertain = 0 } = job.progress.counts ?? {}, problems = `${job.status} ${failed + uncertain} ${job.copyCheck?.status ?? ''} ${job.copyCheck?.processed ?? ''}${isCopying(job) ? job.updatedAt : ''}`;
      this.job = job; this.error = null;
      if (this.phase !== before) { this.tab = this.results = this.shown = null; this.page = 1; }
      if (this.phase !== 'check' && (this.phase !== 'run' || failed + uncertain > 0) && problems !== this.shown) { this.shown = problems; await this.#lines(); }
      if (before && before !== this.phase) { await this.updateComplete; this.querySelector('h1')?.focus(); }
    } catch (error) { if (id !== this.jobId) return; this.error = error; if ([401, 403, 404].includes(error.status)) return; }
    const going = !this.job || ACTIVE.includes(this.job.status) || ['queued', 'running'].includes(this.job.copyCheck?.status);
    const copying = this.job && isCopying(this.job);
    if (this.isConnected && (going || copying)) this.timer = setTimeout(() => this.#follow(), this.error || !going ? POLL_MS * 5 : POLL_MS);
  }
  async #lines() {
    const load = group => get(`${this.path}/results`, { group, kind: group === 'ready' ? this.kind : '', offset: (this.page - 1) * SIZE, limit: SIZE });
    const wanted = this.phase === 'run' ? 'attention' : this.tab;
    let results = await load(wanted ?? 'attention');
    const available = this.#groups(results.counts), group = wanted && (available.includes(wanted) || this.phase === 'run') ? wanted : available[0];
    if (group && group !== (wanted ?? 'attention')) { this.page = 1; results = await load(group); }
    this.tab = group; this.results = { ...results, group };
  }
  // The part that needs a person comes first. A preview is read from its problems or from what will happen.
  #groups(counts) { return (this.phase === 'review' ? this.tool.reviewGroups ?? (this.job.status === 'ready' ? ['templates', 'warnings', 'ready', 'out'] : ['out', 'ready', 'templates', 'warnings']) : ['attention', 'progress', 'done', 'waiting', 'templates', 'unchanged', 'out']).filter(group => counts[group]); }
  #open(tab, page = 1) { if (tab === this.tab && page === this.page) return; this.tab = tab; this.page = page; this.#lines().catch(error => { this.error = error; }); }

  #filter(kind) { this.kind = kind; this.page = 1; this.#lines().catch(error => { this.error = error; }); }
  #kinds() {
    return html`<label class="show"><span class="d2l-input-label">${t('Show')}</span><select class="d2l-input-select" @change=${event => this.#filter(event.target.value)}>${this.tool.filter(this.job).map(([kind, text, total]) => html`<option value=${kind} ?selected=${kind === this.kind}>${text} (${number(total)})</option>`)}</select></label>`;
  }

  async #send(action, body) {
    this.busy = true; this.error = null;
    try { await post(`${this.path}/${action}`, body); this.shown = null; await this.#follow(); }
    catch (error) { this.error = error; }
    this.busy = false;
  }
  async #download(path, name) { try { await download(`${this.path}/${path}`, name); } catch (error) { this.error = error; } }
  #previous() { return this.#download('previous', `${this.tool.id}-old-values.csv`); }
  #report() { return this.#download(`report?language=${language}`, `${this.tool.id}-results.csv`); }

  #table(lines, group) {
    const phase = this.phase === 'review' ? (group === 'ready' ? 'ready' : 'out') : group === 'out' ? 'out' : 'done', columns = this.tool.lines(phase, this.job, group);
    if (!this.tool.group) return table(columns, lines);
    const groups = Map.groupBy(lines, line => { const { id, code } = this.tool.group.of(line); return id ?? code ?? ''; });
    return html`<d2l-collapsible-panel-group>${[...groups.values()].map((items, index) => {
      const { name, code, id } = this.tool.group.of(items[0]), title = name || code || id || t('No course'), text = this.tool.group.summary(items);
      return html`<d2l-collapsible-panel panel-title=${code && code !== title ? `${title} (${code})` : title} heading-level="3" heading-style="4" no-sticky ?expanded=${index < 3}>
        ${text ? html`<d2l-collapsible-panel-summary-item slot="summary" text=${text}></d2l-collapsible-panel-summary-item>` : nothing}${table(columns, items)}</d2l-collapsible-panel>`;
    })}</d2l-collapsible-panel-group>`;
  }
  // A list that was just chosen is empty until its lines are there: each list has its own columns.
  #tabs() {
    const { counts, items, total, group: loaded } = this.results, groups = this.#groups(counts);
    if (!groups.length) return nothing;
    const label = group => `${t(this.tool.labels[group] ?? TABS[group])} (${number(counts[group])})`;
    return tabs(t('Rows'), groups.map(group => ({ id: group, text: label(group), content: () => (group !== loaded ? nothing : html`${this.phase === 'review' && this.tool.notes?.[group] ? html`<p class="d2l-body-compact quiet">${t(this.tool.notes[group])}</p>` : nothing}${this.phase === 'review' && group === 'ready' && this.tool.filter ? this.#kinds() : nothing}${this.#table(items, group)}${pager({ page: this.page, size: SIZE, total, change: page => this.#open(group, page) })}`) })), this.tab, tab => this.#open(tab));
  }

  #checking() {
    const { phase, processed, total, remainingMs } = this.job.progress;
    return html`${this.#head(t('Checking {0}', this.job.fileName), t('Nothing changes in Brightspace during the check. You can leave this page.'), html`<d2l-button ?disabled=${this.busy} @click=${() => this.#send('cancel')}>${t('Cancel')}</d2l-button>`)}
      ${steps(this.tool.steps, 1)}
      <section class="box stack"><d2l-progress label=${[checkingText(this.job.progress), remainingMs ? t('about {0} left', duration(remainingMs)) : ''].filter(Boolean).join(', ')} value=${processed} max=${Math.max(1, total)}></d2l-progress>
        ${phase === 'activities' ? nothing : html`<p class="d2l-body-small">${t('Each course code is looked up in Brightspace, so a large file takes some minutes.')}</p>`}</section>`;
  }
  #review(c) {
    const { tool, job } = this, open = job.status === 'ready' && !job.expired, nothingToDo = open && c.ready - (tool.allOrNothing ? c.same : 0) <= 0, dialog = tool.review.dialog(c, job);
    const title = open ? tool.review.title(c, job) : job.status === 'cancelled' ? t('This job was cancelled') : job.expired ? t('This check has expired') : t('Nothing can be done with this file yet');
    return html`${this.#head(title, [t('From {0}.', job.fileName), c.out && !tool.allOrNothing && job.status !== 'cancelled' ? count(c.out, '{0} row will be left out.', '{0} rows will be left out.') : '', open ? tool.about?.(job, c) : job.status === 'cancelled' ? t('Nothing was changed in Brightspace.') : ''].filter(Boolean).join(' '), html`${open && tool.previous && c.ready ? html`<d2l-button-subtle text=${t(tool.previous.before)} icon="tier1:download" @click=${this.#previous}></d2l-button-subtle>` : nothing}<d2l-button-subtle text=${t('Download all rows')} icon="tier1:download" @click=${this.#report}></d2l-button-subtle>`)}
      ${steps(tool.steps, 1)}
      ${job.expired ? alert('warning', t('A check is valid for 30 minutes. Upload the file again to continue.')) : nothing}
      ${job.status === 'failed' || job.status === 'completed' ? alert('warning', this.#problem(c)) : nothing}
      ${open && tool.overview ? tool.overview(job, c) : nothing}
      ${open && tool.warning && c.ready ? alert('critical', tool.warning(c)) : nothing}
      ${nothingToDo ? alert('default', t('Everything already is as you want it. There is nothing to change.')) : nothing}
      ${this.#tabs()}
      <d2l-floating-buttons><div class="row">
        ${open && !nothingToDo ? html`<d2l-button primary ?disabled=${this.busy} @click=${() => this.confirm('start')}>${tool.review.button(c)}</d2l-button>` : nothing}
        <a class="button" href="#/${tool.id}">${c.out ? t('Upload a corrected file') : t('Start over')}</a><a class="button" href="#/">${t('Back to all tools')}</a>
        ${open ? html`<d2l-button ?disabled=${this.busy} @click=${() => this.confirm('cancel')}>${t('Cancel job')}</d2l-button>` : nothing}</div></d2l-floating-buttons>
      ${confirmDialog({ id: 'cancel', title: t('Cancel this job?'), text: t('Nothing was changed in Brightspace. A cancelled job cannot run any more: upload the file again if you need it.'), button: t('Cancel job'), yes: () => this.#send('cancel') })}
      ${confirmDialog({ id: 'start', ...dialog, critical: tool.critical, yes: () => this.#send('confirm', { [tool.confirmation]: true }) })}`;
  }
  #problem(c) {
    if (this.job.scheduleCoverage?.conflicts) return count(this.job.scheduleCoverage.conflicts, '{0} activity matches more than one rule. Change the rules and check again.', '{0} activities match more than one rule. Change the rules and check again.');
    if (this.tool.allOrNothing && c.out) return t('Every course must be found before dates can change. Correct the rows below and upload the file again.');
    return c.out ? t('No row is ready. The reasons are below.') : serverText(this.job.message) || t('Nothing was found to change.');
  }
  #running() {
    const { tool, job } = this, { processed, total, percent, remainingMs, elapsedMs, counts, paused } = job.progress, bad = (counts?.failed ?? 0) + (counts?.uncertain ?? 0);
    const checking = job.operation === 'check', stopping = Boolean(job.cancelRequestedAt), left = remainingMs ? t('about {0} left', duration(remainingMs)) : '';
    return html`${this.#head(checking ? t('Asking Brightspace how the copies ended') : tool.running(total), t('You can leave this page. The job keeps running and stays in Reports.'), checking || job.operation ? nothing : html`<d2l-button ?disabled=${this.busy || stopping} @click=${() => this.confirm('stop')}>${stopping ? t('Stopping…') : t('Stop job')}</d2l-button>`)}
      ${steps(tool.steps, 2)}
      ${paused ? alert('warning', t('There has been no progress for some minutes. The job continues by itself when the server or Brightspace answers again.')) : nothing}
      <section class="box stack">${tool.runningBefore?.(job) ?? nothing}<d2l-progress label=${[tool.progress(processed, total), left].filter(Boolean).join(', ')} value=${percent} max="100"></d2l-progress>${checking ? nothing : tool.runningAfter?.(job) ?? nothing}
        ${tool.runningHint && !job.operation ? html`<p class="d2l-body-small">${t(tool.runningHint)}</p>` : nothing}
        ${checking ? nothing : html`<div class="stats">${stat(Math.max(0, processed - bad), t(tool.labels.made ?? tool.labels.done))}${stat(bad, t('Needs attention'))}${stat(Math.max(0, total - processed), t('Waiting'))}${stat(duration(elapsedMs), t('Time so far'))}</div>`}</section>
      ${bad && this.results?.items.length ? html`<section class="stack"><h2 class="d2l-heading-2">${t('Problems so far')}</h2>${this.#table(this.results.items, 'attention')}</section>` : nothing}
      <d2l-floating-buttons><div class="row"><a class="button" href="#/">${t('Back to all tools')}</a></div></d2l-floating-buttons>
      ${confirmDialog({ id: 'stop', title: t('Stop this job?'), text: t(tool.stopText ?? 'What is already done stays in Brightspace. Nothing new is started.'), button: t('Stop job'), back: t('Keep running'), yes: () => this.#send('cancel') })}`;
  }
  #finished(c) {
    const { tool, job, results } = this, total = c.all - c.out - c.unchanged, actions = (tool.actions?.(job) ?? []), { copyCheck } = job, copying = ['queued', 'running'].includes(copyCheck?.status);
    const unclear = results.states.attention?.uncertain, copyLink = tool.hasCopies && !tool.hasCopies(job) ? nothing : copyHistoryLink(tool, this.copyHistory);
    return html`${this.#head(tool.finished(c, total), [job.status === 'cancelled' ? t('Stopped.') : '', tool.finishedText?.(job) ?? '', t('Started {0}, worked for {1}.', dateTime(job.confirmedAt), duration(job.progress.elapsedMs)), tool.id === 'course-copy' ? tool.about(job) : '', isCopying(job) && Date.now() - Date.parse(job.confirmedAt) < 24 * 3600000 ? t('This page updates by itself.') : ''].filter(Boolean).join(' '), html`<d2l-button-subtle text=${t('Download report')} icon="tier1:download" @click=${this.#report}></d2l-button-subtle>`)}
      ${unclear ? alert('warning', count(unclear, 'Brightspace gave no clear answer for {0} row. Check it in Brightspace before you try again, because it may be done.', 'Brightspace gave no clear answer for {0} rows. Check them in Brightspace before you try again, because they may be done.')) : nothing}
      ${copyCheck ? alert(copying || copyCheck.copied < c.all - c.out ? 'default' : 'success', copying ? t('Checking the copies: {0} of {1}.', number(copyCheck.processed), number(copyCheck.total)) : t('Copies confirmed by Brightspace: {0} of {1}.', number(copyCheck.copied), number(c.all - c.out))) : nothing}
      ${tool.previous && c.done + c.attention ? html`<section class="box between back"><div><h2 class="d2l-heading-3">${t(tool.previous.title)}</h2><p class="d2l-body-compact quiet">${t(tool.previous.text)}</p></div><d2l-button @click=${this.#previous}>${t(tool.previous.after)}</d2l-button></section>` : nothing}
      ${results.retry || actions.length || (copyLink !== nothing) ? html`<div class="row">
        ${results.retry ? html`<d2l-button-subtle text=${t('Download the rows to correct as a CSV')} icon="tier1:download" @click=${() => this.#download('retry', `${tool.id}-rows-to-fix.csv`)}></d2l-button-subtle>` : nothing}
        ${actions.map(item => html`<d2l-button-subtle text=${t(item.text)} icon=${item.icon} ?disabled=${this.busy || copying} @click=${() => this.#send(item.action, item.body)}></d2l-button-subtle>`)}
        ${copyLink}</div>` : nothing}
      ${this.#tabs()}
      <div class="row">${tool.next ? html`<a class="button primary" href=${tool.next.href}>${t(tool.next.text)}</a>` : nothing}${tool.other && !c.progress ? html`<a class="button" href=${tool.other.href}>${t(tool.other.text)}</a>` : nothing}<a class="button" href="#/">${t('Back to all tools')}</a></div>`;
  }
  #head(title, text, actions) { return header({ crumbs: [[t(this.tool.name), `#/${this.tool.id}`], [this.job.fileName || t('Unnamed file')]], title, text, actions }); }

  render() {
    const failure = this.error ? html`<div role="alert">${alert('critical', t(this.error.message))}</div>` : nothing;
    if (!this.job) return this.error ? html`${failure}<p><a class="button" href="#/">${t('Back to all tools')}</a></p>` : loading();
    const { phase } = this;
    if (phase === 'check') return html`${this.#checking()}${failure}`;
    if (phase === 'run') return html`${this.#running()}${failure}`;
    if (!this.results) return html`${failure}${loading()}`;
    const { counts, states } = this.results, c = Object.assign({ ready: 0, out: 0, done: 0, attention: 0, waiting: 0, progress: 0, templates: 0, warnings: 0, unchanged: 0 }, counts);
    c.all = Object.entries(counts).reduce((sum, [group, n]) => sum + (BESIDE.includes(group) ? 0 : n), 0); c.same = states.ready?.unchanged ?? 0;
    return html`${failure}${phase === 'review' ? this.#review(c) : this.#finished(c)}`;
  }
}
customElements.define('bct-job', Job);
