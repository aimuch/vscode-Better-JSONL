// The analysis panels: pivot, data quality, dataset comparison and trace waterfall.
// They read the document through `PanelHost` and show their results in the panels of the shell.
import { t } from '../../shared/i18n';
import { errorMessage } from '../../shared/jsonText';
import type { DocInfo, HostMessage, ViewerConfig, WebviewMessage } from '../../shared/protocol';
import type { View } from '../app';
import { detectConversation, renderSideBySideEvalHtml } from '../chatReader';
import { T_BOOLEAN, T_NUMBER, T_STRING } from '../columns';
import { defer, runJob, StepsJob, type Job } from '../compute';
import { diffSteps, parseDatasetRecords, type DatasetDiffResult } from '../datasetDiff';
import { mdDivider, mdRow, tsvRow } from '../exporter';
import { profileFields, suggestGroup, suggestMetric } from '../fields';
import { icon } from '../icons';
import { formatDelta } from '../inspect';
import { esc, isArr, parsePath, pathToJq, pathToString, stringifyPretty, type JVal } from '../json';
import type { DocModel } from '../model';
import { CrossTabJob, discoverFieldPaths, formatPathLabel, PivotJob, renderCrossTabHtml, renderPivotTableHtml, type CrossTabResult, type DiscoveredPath, type PivotResult } from '../pivot';
import { QualityJob, type QualityReport } from '../quality';
import { compactJson } from '../query';
import type { Rows } from '../rows';
import type { ModalId } from '../stateMachines';
import { busyBar, closeX, emptyState } from '../ui';
import { renderWaterfallHtml, TraceJob, type TraceWaterfall } from '../waterfall';

/** What the panels need from the App. */
export interface PanelHost {
  readonly model: DocModel;
  readonly doc: DocInfo;
  readonly config: ViewerConfig;
  readonly version: number;
  readonly readOnly: boolean;
  readonly activeView: View;
  /** The element of the shell with this class. */
  panel(cls: string): HTMLElement;
  activateModal(id: ModalId): void;
  deactivateModal(id: ModalId, restoreFocus?: boolean): void;
  post(msg: WebviewMessage): void;
  /** The records on screen (after the search and the filters). */
  visibleRows(): Rows;
  applyQueryFromUI(q: string, filterInFormatted: boolean): void;
  selectRecord(r: number): void;
  showOnly(label: string, ids: number[]): void;
  stateChanged(): void;
}

export class AnalysisPanels {
  constructor(private readonly app: PanelHost) {}

  /** The first records on screen, to choose useful fields from. */
  sample(max = 400): JVal[] {
    const rows = this.app.visibleRows();
    const out: JVal[] = [];
    while (out.length < max && rows.next()) out.push(rows.record());
    return out;
  }

  /** The fields of the records on screen: those of the first ones, then what the scan of a large file found. */
  fieldPaths(sample: JVal[]): DiscoveredPath[] {
    const paths = discoverFieldPaths(sample);
    const known = new Set(paths.map((p) => JSON.stringify(p.path)));
    for (const c of this.app.model.columnStore?.all() ?? []) {
      const plain = c.types[T_STRING] + c.types[T_NUMBER] + c.types[T_BOOLEAN];
      if (!plain || known.has(JSON.stringify(c.path)) || paths.length >= 400) continue;
      paths.push({ path: c.path, label: formatPathLabel(c.path), isNumeric: c.types[T_NUMBER] >= c.count * 0.5, count: 0 });
    }
    return paths;
  }

  private stopJob: (() => void) | undefined;

  /** An analysis is running. */
  get busy(): boolean {
    return !!this.stopJob;
  }

  /** Ends the running analysis (its panel closes). */
  stop(): void {
    this.stopJob?.();
    this.stopJob = undefined;
  }

  /**
   * Runs an analysis for a panel. `host` shows the progress until `done` puts the result there.
   * When the records change meanwhile, it starts again.
   */
  run<J extends Job>(host: HTMLElement, make: () => J, done: (job: J) => void): void {
    this.stopJob?.();
    this.stopJob = undefined;
    const m = this.app.model;
    const rev = m.revision;
    let shown = -1;
    const stop = runJob(make(), {
      wanted: () => {
        if (this.app.model === m && m.revision === rev) return true;
        this.stopJob = defer(() => this.run(host, make, done));
        return false;
      },
      progress: (share) => {
        const pct = Math.floor(share * 100);
        if (pct !== shown) host.innerHTML = busyBar(share);
        shown = pct;
      },
      done: (job) => {
        this.stopJob = undefined;
        done(job);
        this.app.stateChanged();
      },
      failed: (e) => {
        this.stopJob = undefined;
        host.innerHTML = `<div class="val-err">${esc(errorMessage(e))}</div>`;
      },
    });
    // A result that is there at once may have started the next job already.
    if (stop) this.stopJob = stop;
  }

  openPivot(group?: string): void {
    const panel = this.app.panel('pivotpanel');
    const sample = this.sample();
    const paths = this.fieldPaths(sample);
    if (!paths.length) return;
    this.app.activateModal('pivot');
    const fields = profileFields(sample).filter((f) => paths.some((p) => p.label === f.label));
    const sampleSize = Math.max(1, ...fields.map((f) => f.count));
    if (group && !paths.some((p) => p.label === group)) paths.push({ path: parsePath(group) ?? [group], label: group, isNumeric: false, count: 0 });
    let groupStr = group ?? suggestGroup(fields, sampleSize)?.label ?? paths[0].label;
    let colStr = '';
    let metricStr =
      suggestMetric(fields.filter((f) => f.label !== groupStr), sampleSize)?.label ?? paths.find((p) => p.isNumeric && p.label !== groupStr)?.label ?? '';
    let sortBy: 'count' | 'sum' | 'avg' | 'group' = 'count';
    let pivot: PivotJob | null = null;
    let lastRes: PivotResult = { totalRecords: 0, groups: [], hasMetric: false };
    let lastXtab: CrossTabResult | null = null;

    const groupOpts = paths.map((p) => `<option value="${esc(p.label)}">${esc(p.label)}</option>`).join('');
    const colOpts = `<option value="">${esc(t('(None — 1D)'))}</option>` + groupOpts;
    const numOpts = `<option value="">${esc(t('(Count only)'))}</option>` + paths.filter((p) => p.isNumeric).map((p) => `<option value="${esc(p.label)}"${p.label === metricStr ? ' selected' : ''}>${esc(p.label)}</option>`).join('');

    panel.innerHTML = `
      <div class="ep-head">
        <span class="ep-title">${icon('pivot', 14)} ${esc(t('Pivot & Group By'))}</span>
        <span class="dim piv-meta"></span>
${closeX()}      </div>
      <div class="batch-bar piv-controls">
        <label class="piv-ctl"><span>${esc(t('Group by'))}</span><select data-piv-group>${groupOpts}</select></label>
        <label class="piv-ctl"><span>${esc(t('Columns (2D)'))}</span><select data-piv-col>${colOpts}</select></label>
        <label class="piv-ctl"><span>${esc(t('Metric field'))}</span><select data-piv-metric>${numOpts}</select></label>
        <div class="seg" role="group">
          <button class="seg-btn sub on" data-psort="count">${esc(t('Count'))} ↓</button>
          <button class="seg-btn sub" data-psort="sum">${esc(t('Sum'))} ↓</button>
          <button class="seg-btn sub" data-psort="avg">${esc(t('Avg'))} ↓</button>
          <button class="seg-btn sub" data-psort="group">${esc(t('Group'))} ↑</button>
        </div>
      </div>
      <div class="cmp-scroll piv-host"></div>
      <div class="ep-actions">
        <button class="btn primary piv-copy-md">${icon('copy', 12)}${esc(t('Copy as Markdown'))}</button>
        <button class="btn piv-copy-tsv">${esc(t('Copy as TSV'))}</button>
        <button class="btn piv-close">${esc(t('Close'))} <kbd>Esc</kbd></button>
      </div>`;
    panel.hidden = false;

    const host = panel.querySelector('.piv-host') as HTMLElement;
    const meta = panel.querySelector('.piv-meta') as HTMLElement;
    const gSel = panel.querySelector('[data-piv-group]') as HTMLSelectElement;
    const cSel = panel.querySelector('[data-piv-col]') as HTMLSelectElement;
    const mSel = panel.querySelector('[data-piv-metric]') as HTMLSelectElement;

    gSel.value = groupStr;

    const recompute = () => {
      pivot = null;
      lastXtab = null;
      meta.textContent = '';
      const gp = parsePath(groupStr) ?? [groupStr];
      const mp = metricStr ? (parsePath(metricStr) ?? [metricStr]) : null;
      if (colStr && colStr !== groupStr) {
        const cp = parsePath(colStr) ?? [colStr];
        this.run(
          host,
          () => new CrossTabJob(this.app.visibleRows(), gp, cp, mp),
          (job) => {
            const x = (lastXtab = job.result());
            const size = (shown: number, all: number) => (all > shown ? t('{0} of {1}', shown.toLocaleString(), all.toLocaleString()) : shown.toLocaleString());
            meta.textContent = `${size(x.rowLabels.length, x.rowCount)} × ${size(x.colLabels.length, x.colCount)} · ${t('{0} records', x.totalRecords.toLocaleString())}`;
            host.innerHTML = renderCrossTabHtml(x);
          },
        );
        return;
      }
      this.run(
        host,
        () => new PivotJob(this.app.visibleRows(), gp, mp),
        (job) => {
          pivot = job;
          paintPivot();
        },
      );
    };
    const paintPivot = () => {
      if (!pivot) return;
      lastRes = pivot.result(sortBy);
      meta.textContent = t('{0} groups · {1} records', lastRes.groups.length.toLocaleString(), lastRes.totalRecords.toLocaleString());
      host.innerHTML = renderPivotTableHtml(lastRes);
    };
    recompute();

    gSel.onchange = () => {
      groupStr = gSel.value;
      recompute();
    };
    cSel.onchange = () => {
      colStr = cSel.value;
      recompute();
    };
    mSel.onchange = () => {
      metricStr = mSel.value;
      recompute();
    };
    panel.onclick = (e) => {
      const target = e.target as HTMLElement;
      const xcell = target.closest('.piv-cell') as HTMLElement | null;
      if (xcell && lastXtab) {
        const ri = Number(xcell.dataset.xrow);
        const ci = Number(xcell.dataset.xcol);
        const rf = lastXtab.rowFilters[ri];
        const cf = lastXtab.colFilters[ci];
        if (rf && cf) {
          this.closePivot(false);
          this.app.applyQueryFromUI(`(${rf}) and (${cf})`, true);
        }
        return;
      }
      const row = target.closest('.piv-row') as HTMLElement | null;
      if (row) {
        const g = lastRes.groups[Number(row.dataset.pidx)];
        if (g && g.filterQuery) {
          this.closePivot(false);
          this.app.applyQueryFromUI(g.filterQuery, true);
        }
        return;
      }
      const btn = target.closest('button') as HTMLButtonElement | null;
      if (!btn) return;
      if (btn.dataset.psort) {
        sortBy = btn.dataset.psort as typeof sortBy;
        panel.querySelectorAll<HTMLButtonElement>('[data-psort]').forEach((b) => b.classList.toggle('on', b.dataset.psort === sortBy));
        // The groups are there already: only their order changes.
        paintPivot();
      } else if (btn.classList.contains('piv-copy-md') || btn.classList.contains('piv-copy-tsv')) {
        const isMd = btn.classList.contains('piv-copy-md');
        const head = lastRes.hasMetric ? [groupStr, 'count', 'share', 'sum', 'avg', 'min', 'p50', 'p95', 'max'] : [groupStr, 'count', 'share'];
        const body = lastRes.groups.map((g) => {
          const base = [g.label, String(g.count), (g.share * 100).toFixed(1) + '%'];
          return lastRes.hasMetric
            ? [...base, String(g.sum), g.avg.toPrecision(6), String(g.min), String(g.p50), String(g.p95), String(g.max)]
            : base;
        });
        const out = isMd
          ? [mdRow(head), mdDivider(head.length), ...body.map(mdRow)].join('\n') + '\n'
          : [tsvRow(head), ...body.map(tsvRow)].join('\n') + '\n';
        this.app.post({ type: 'copy', text: out });
      } else if (btn.classList.contains('piv-close')) {
        this.closePivot();
      }
    };
    (panel.querySelector('.piv-close') as HTMLElement).focus();
    this.app.stateChanged();
  }

  closePivot(restoreFocus = true): void {
    this.app.deactivateModal('pivot', restoreFocus);
  }

  openQuality(explicitKey?: string): void {
    if (!this.app.model.isJsonl) return;
    this.app.activateModal('quality');
    const panel = this.app.panel('qualitypanel');
    const head = `<span class="ep-title">${icon('shield', 14)} ${esc(t('Data quality & duplicates'))}</span>`;
    panel.innerHTML = `<div class="ep-head">${head}${closeX()}</div><div class="val-body dec-list"></div>`;
    panel.hidden = false;
    this.run(
      panel.querySelector('.val-body') as HTMLElement,
      () => new QualityJob(this.app.model, explicitKey),
      (job) => this.showQuality(panel, head, job.result(), explicitKey),
    );
  }

  private showQuality(panel: HTMLElement, head: string, rep: QualityReport, explicitKey?: string): void {
    const keyOpts =
      `<option value="__auto__"${explicitKey === undefined ? ' selected' : ''}>${esc(t('(Auto)'))}${rep.keyField && explicitKey === undefined ? ` · ${esc(rep.keyField)}` : ''}</option>` +
      rep.keyCandidates.map((k) => `<option value="${esc(k)}"${explicitKey === k ? ' selected' : ''}>${esc(k)}</option>`).join('');

    const cards = rep.issues.length
      ? rep.issues
          .map(
            (iss, idx) => `<div class="dec-card qual-card" data-qidx="${idx}">
              <div class="dec-head"><span>${esc(iss.title)}</span><span class="dim mono">${esc(iss.detail)}</span></div>
              <div class="qual-actions">
                <button class="btn" data-qfilter="${idx}">${esc(t('Filter {0} lines', iss.recordIds.length.toLocaleString()))}</button>
                ${
                  iss.deletableIds?.length && !this.app.readOnly
                    ? `<button class="btn" data-qdel="${idx}">${icon('trash', 12)}${esc(t('Delete {0} duplicates', iss.deletableIds.length.toLocaleString()))}</button>`
                    : ''
                }
              </div>
            </div>`,
          )
          .join('')
      : emptyState({ icon: 'circle-check', title: t('All {0} records look clean.', rep.scannedRecords.toLocaleString()), text: t('No duplicates, mixed types or missing fields.') });

    panel.innerHTML = `
      <div class="ep-head">
        ${head}
        <label class="piv-ctl"><span>${esc(t('Primary key'))}</span><select data-qual-key>${keyOpts}</select></label>
${closeX()}      </div>
      <div class="val-body dec-list">${cards}</div>
      <div class="ep-actions">
        <button class="btn qual-close">${esc(t('Close'))} <kbd>Esc</kbd></button>
      </div>`;
    panel.hidden = false;

    const kSel = panel.querySelector('[data-qual-key]') as HTMLSelectElement;
    kSel.onchange = () => this.openQuality(kSel.value === '__auto__' ? undefined : kSel.value);

    panel.onclick = (e) => {
      const btn = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null;
      if (!btn) return;
      if (btn.dataset.qfilter !== undefined) {
        const iss = rep.issues[Number(btn.dataset.qfilter)];
        if (iss) {
          this.closeQuality(false);
          this.app.showOnly(iss.title, iss.recordIds);
        }
      } else if (btn.dataset.qdel !== undefined) {
        const iss = rep.issues[Number(btn.dataset.qdel)];
        if (iss?.deletableIds?.length && !this.app.readOnly) {
          this.closeQuality(false);
          this.app.post({ type: 'mutateLines', version: this.app.version, mutation: { op: 'delete', lines: iss.deletableIds } });
        }
      } else if (btn.classList.contains('qual-close')) {
        this.closeQuality();
      }
    };
    (panel.querySelector('.qual-close') as HTMLElement).focus();
    this.app.stateChanged();
  }

  closeQuality(restoreFocus = true): void {
    this.app.deactivateModal('quality', restoreFocus);
  }

  openFileDiff(otherName: string, otherText: string): void {
    this.app.activateModal('filediff');
    const panel = this.app.panel('filediffpanel');
    let leftRecords: JVal[] = [];
    if (this.app.model.isJsonl) {
      for (let i = 0; i < this.app.model.count; i++) {
        const v = this.app.model.scanValue(i);
        if (v !== undefined) leftRecords.push(v);
      }
    } else {
      const root = this.app.model.value(0);
      if (root !== undefined) {
        leftRecords = isArr(root) ? root : [root];
      }
    }
    const rightRecords = parseDatasetRecords(otherText);
    let keyMode: string | null | undefined = undefined;
    let tabFilter: 'all' | 'modified' | 'added' | 'removed' = 'all';

    let res: DatasetDiffResult;
    const compare = () => {
      const host = panel.querySelector<HTMLElement>('.cmp-scroll') ?? panel;
      this.run(
        host,
        () => new StepsJob(diffSteps(leftRecords, rightRecords, keyMode)),
        (job) => {
          res = job.value as DatasetDiffResult;
          paintDiff();
        },
      );
    };
    const paintDiff = () => {
      const shown = tabFilter === 'all' ? res.entries : res.entries.filter((e) => e.kind === tabFilter);
      const all = tabFilter === 'all' ? res.added + res.removed + res.modified : res[tabFilter];
      const more = all - Math.min(500, shown.length);
      const alignOpts =
        `<option value="__auto__"${keyMode === undefined ? ' selected' : ''}>${esc(t('(Auto)'))}${res.keyField && keyMode === undefined ? ` · ${esc(res.keyField)}` : ''}</option>` +
        `<option value="__line__"${keyMode === null ? ' selected' : ''}>${esc(t('Line number (#)'))}</option>` +
        res.keyCandidates.map((k) => `<option value="k:${esc(k)}"${keyMode === k ? ' selected' : ''}>${esc(t('Key: {0}', k))}</option>`).join('');

      const metricsHtml = res.metrics.length
        ? `<div class="fd-metrics dim">${res.metrics
            .map((m) => `<span class="badge">${esc(m.field)}: ${m.leftAvg.toPrecision(4)} → ${m.rightAvg.toPrecision(4)} (${m.delta >= 0 ? '+' : ''}${m.delta.toPrecision(3)})</span>`)
            .join(' ')}</div>`
        : '';

      const rowsHtml = shown.length
        ? `<table class="cmp fd-tbl"><thead><tr><th>${esc(t('Status'))}</th><th>${esc(t('Key / #'))}</th><th>${esc(this.app.doc.fileName)}</th><th>${esc(otherName)}</th></tr></thead><tbody>${shown
            .slice(0, 500)
            .map((en) => {
              const cls = en.kind === 'added' ? 'cmp-added' : en.kind === 'removed' ? 'cmp-removed' : 'cmp-changed';
              const badgeLbl = en.kind === 'added' ? t('Added') : en.kind === 'removed' ? t('Removed') : t('Modified');
              const leftCell =
                en.kind === 'modified' && en.changes?.length
                  ? en.changes.slice(0, 4).map((c) => `${pathToString(c.path)}: ${c.a === undefined ? '–' : compactJson(c.a).slice(0, 80)}`).join('\n')
                  : en.left !== undefined
                    ? compactJson(en.left).slice(0, 200)
                    : '–';
              const rightCell =
                en.kind === 'modified' && en.changes?.length
                  ? en.changes.slice(0, 4).map((c) => `${pathToString(c.path)}: ${c.b === undefined ? '–' : compactJson(c.b).slice(0, 80)}`).join('\n')
                  : en.right !== undefined
                    ? compactJson(en.right).slice(0, 200)
                    : '–';
              const evalBtn =
                en.left !== undefined && en.right !== undefined && detectConversation(en.left) && detectConversation(en.right)
                  ? ` <button class="btn fd-eval-btn" data-fd-eval="${esc(en.keyLabel)}">${esc(t('Chat Eval'))}</button>`
                  : '';
              return `<tr class="${cls}"><td><span class="badge">${esc(badgeLbl)}</span>${evalBtn}</td><td class="mono">${esc(en.keyLabel)}</td><td class="mono">${esc(leftCell)}</td><td class="mono">${esc(rightCell)}</td></tr>`;
            })
            .join('')}</tbody></table>${more > 0 ? `<div class="empty-note">${esc(t('The first {0} of {1} differences are shown.', Math.min(500, shown.length).toLocaleString(), all.toLocaleString()))}</div>` : ''}`
        : emptyState({ icon: 'circle-check', title: t('No differences between the two files.') });

      panel.innerHTML = `
        <div class="ep-head">
          <span class="ep-title">${icon('diff-files', 14)} ${esc(t('Dataset comparison'))}</span>
          <span class="dim mono">${esc(this.app.doc.fileName)} ↔ ${esc(otherName)}</span>
          <div class="spring"></div>
          <label class="piv-ctl"><span>${esc(t('Align by'))}</span><select data-fd-align>${alignOpts}</select></label>
${closeX()}        </div>
        <div class="batch-bar fd-bar">
          <div class="seg" role="tablist">
            <button role="tab" class="seg-btn sub${tabFilter === 'all' ? ' on' : ''}" data-fdtab="all">${esc(t('All'))} (${res.added + res.removed + res.modified})</button>
            <button role="tab" class="seg-btn sub${tabFilter === 'modified' ? ' on' : ''}" data-fdtab="modified">${esc(t('Modified'))} (${res.modified})</button>
            <button role="tab" class="seg-btn sub${tabFilter === 'added' ? ' on' : ''}" data-fdtab="added">+${esc(t('Added'))} (${res.added})</button>
            <button role="tab" class="seg-btn sub${tabFilter === 'removed' ? ' on' : ''}" data-fdtab="removed">-${esc(t('Removed'))} (${res.removed})</button>
          </div>
          <span class="dim">${esc(t('Unchanged'))}: ${res.unchanged.toLocaleString()}</span>
          ${metricsHtml}
        </div>
        <div class="cmp-scroll">${rowsHtml}</div>
        <div class="ep-actions">
          <button class="btn primary fd-open-diff">${esc(t('Open in the diff editor'))}</button>
          <button class="btn fd-pick-other">${esc(t('Compare with file…'))}</button>
          <button class="btn fd-close">${esc(t('Close'))} <kbd>Esc</kbd></button>
        </div>`;

      const selEl = panel.querySelector('[data-fd-align]') as HTMLSelectElement;
      selEl.onchange = () => {
        const v = selEl.value;
        keyMode = v === '__auto__' ? undefined : v === '__line__' ? null : v.slice(2);
        compare();
      };
    };

    panel.hidden = false;
    compare();

    const evalVerdicts = new Map<string, 'A' | 'tie' | 'B'>();
    let activeEvalKey: string | null = null;
    panel.onclick = (e) => {
      const btn = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null;
      if (!btn) return;
      if (btn.dataset.fdEval) {
        const key = btn.dataset.fdEval;
        const en = res.entries.find((x) => x.keyLabel === key);
        const lc = en?.left !== undefined ? detectConversation(en.left) : undefined;
        const rc = en?.right !== undefined ? detectConversation(en.right) : undefined;
        if (lc && rc) {
          activeEvalKey = key;
          const host = panel.querySelector('.cmp-scroll') as HTMLElement;
          host.innerHTML =
            `<div class="eval-back-bar"><button class="btn" data-fd-back>← ${esc(t('Back to table'))}</button><span class="mono">${esc(key)}</span><span class="spring"></span><button class="btn" data-eval-export>${icon('copy', 12)}${esc(t('Copy Eval JSONL'))}</button></div>` +
            renderSideBySideEvalHtml(this.app.doc.fileName, lc, otherName, rc, evalVerdicts.get(key));
        }
      } else if (btn.hasAttribute('data-eval-export')) {
        const lines = [...evalVerdicts.entries()].map(([k, v]) => JSON.stringify({ key: k, modelA: this.app.doc.fileName, modelB: otherName, verdict: v }));
        if (lines.length) this.app.post({ type: 'copy', text: lines.join('\n') + '\n' });
      } else if (btn.hasAttribute('data-fd-back')) {
        activeEvalKey = null;
        paintDiff();
      } else if (btn.dataset.evalVerdict && activeEvalKey) {
        evalVerdicts.set(activeEvalKey, btn.dataset.evalVerdict as 'A' | 'tie' | 'B');
        panel.querySelectorAll<HTMLButtonElement>('[data-eval-verdict]').forEach((b) => b.classList.toggle('active', b === btn));
      } else if (btn.dataset.fdtab) {
        activeEvalKey = null;
        tabFilter = btn.dataset.fdtab as typeof tabFilter;
        paintDiff();
      } else if (btn.classList.contains('fd-open-diff')) {
        const leftPretty = leftRecords.slice(0, 2000).map((r) => stringifyPretty(r, this.app.config.indent, 50_000)).join('\n');
        const rightPretty = rightRecords.slice(0, 2000).map((r) => stringifyPretty(r, this.app.config.indent, 50_000)).join('\n');
        this.app.post({ type: 'diff', left: { title: this.app.doc.fileName, text: leftPretty + '\n' }, right: { title: otherName, text: rightPretty + '\n' } });
      } else if (btn.classList.contains('fd-pick-other')) {
        this.app.post({ type: 'compareWithFile' });
      } else if (btn.classList.contains('fd-close')) {
        this.closeFileDiff();
      }
    };
    (panel.querySelector('.fd-close') as HTMLElement | null)?.focus();
    this.app.stateChanged();
  }

  openStreamFileDiff(msg: Extract<HostMessage, { type: 'streamFileDiff' }>): void {
    this.app.activateModal('filediff');
    const panel = this.app.panel('filediffpanel');
    const rowsHtml = msg.entries.length
      ? `<table class="cmp fd-tbl"><thead><tr><th>${esc(t('Status'))}</th><th>${esc(msg.keyField ?? '#')}</th><th>${esc(this.app.doc.fileName)}</th><th>${esc(msg.otherName)}</th></tr></thead><tbody>${msg.entries
          .map(
            (en) =>
              `<tr class="cmp-${en.kind === 'added' ? 'add' : en.kind === 'removed' ? 'del' : 'chg'}"><td><span class="badge">${esc(en.kind)}</span></td><td class="mono">${esc(en.keyLabel)}</td><td class="mono">${esc((en.leftText ?? '–').slice(0, 200))}</td><td class="mono">${esc((en.rightText ?? '–').slice(0, 200))}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : emptyState({ icon: 'circle-check', title: t('No differences between the two files.') });
    panel.innerHTML = `
      <div class="ep-head">
        <span class="ep-title">${icon('diff-files', 14)} ${esc(t('Dataset comparison'))} <span class="badge">${esc(t('Streaming'))}</span></span>
        <span class="dim mono">${esc(this.app.doc.fileName)} ↔ ${esc(msg.otherName)}</span>
${closeX()}      </div>
      <div class="batch-bar fd-bar">
        <span>+${esc(t('Added'))}: <strong>${msg.added.toLocaleString()}</strong></span>
        <span>-${esc(t('Removed'))}: <strong>${msg.removed.toLocaleString()}</strong></span>
        <span>~${esc(t('Modified'))}: <strong>${msg.modified.toLocaleString()}</strong></span>
        <span class="dim">${esc(t('Unchanged'))}: ${msg.unchanged.toLocaleString()}</span>
      </div>
      <div class="cmp-scroll">${rowsHtml}</div>
      <div class="ep-actions">
        <button class="btn fd-pick-other">${esc(t('Compare with file…'))}</button>
        <button class="btn fd-close">${esc(t('Close'))} <kbd>Esc</kbd></button>
      </div>`;
    panel.hidden = false;
    panel.onclick = (e) => {
      const btn = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null;
      if (!btn) return;
      if (btn.classList.contains('fd-pick-other')) this.app.post({ type: 'compareWithFile' });
      else if (btn.classList.contains('fd-close')) this.closeFileDiff();
    };
    (panel.querySelector('.fd-close') as HTMLElement | null)?.focus();
    this.app.stateChanged();
  }

  closeFileDiff(restoreFocus = true): void {
    this.app.deactivateModal('filediff', restoreFocus);
  }

  openTrace(path: (string | number)[], val: JVal): void {
    if (!this.app.model.isJsonl) return;
    this.app.activateModal('trace');
    const panel = this.app.panel('tracepanel');
    panel.innerHTML = `<div class="ep-head"><span class="ep-title">${icon('waterfall', 14)} ${esc(t('Trace waterfall'))}</span>${closeX()}</div><div class="cmp-scroll"></div>`;
    panel.hidden = false;
    this.run(
      panel.querySelector('.cmp-scroll') as HTMLElement,
      () => new TraceJob(this.app.model, path, val),
      (job) => this.showTrace(panel, path, job.result()),
    );
  }

  private showTrace(panel: HTMLElement, path: (string | number)[], wf: TraceWaterfall): void {
    const spanInfo = [
      t('{0} spans · {1}', wf.total.toLocaleString(), formatDelta(wf.totalDurationMs).replace(/^\+/, '')),
      ...(wf.total > wf.spans.length ? [t('first {0} shown', wf.spans.length.toLocaleString())] : []),
    ].join(' · ');
    panel.innerHTML = `
      <div class="ep-head">
        <span class="ep-title">${icon('waterfall', 14)} ${esc(t('Trace waterfall'))}</span>
        <span class="mono">${esc(pathToJq(path))} = ${esc(wf.traceValue)}</span>
        <span class="dim">${esc(spanInfo)}</span>
${closeX()}      </div>
      <div class="cmp-scroll">${renderWaterfallHtml(wf)}</div>
      <div class="ep-actions">
        <button class="btn primary wf-filter">${icon('filter', 12)}${esc(t('Filter to trace'))}</button>
        <button class="btn wf-close">${esc(t('Close'))} <kbd>Esc</kbd></button>
      </div>`;
    panel.hidden = false;

    panel.onclick = (e) => {
      const target = e.target as HTMLElement;
      const row = target.closest('[data-wf-rec]') as HTMLElement | null;
      if (row) {
        const recId = Number(row.dataset.wfRec);
        this.closeTrace(false);
        this.app.selectRecord(recId);
        this.app.activeView.onActiveChanged(true);
        return;
      }
      const btn = target.closest('button') as HTMLButtonElement | null;
      if (!btn) return;
      if (btn.classList.contains('wf-filter')) {
        this.closeTrace(false);
        this.app.applyQueryFromUI(wf.jqFilter, true);
      } else if (btn.classList.contains('wf-close')) {
        this.closeTrace();
      }
    };
    (panel.querySelector('.wf-close') as HTMLElement).focus();
    this.app.stateChanged();
  }

  closeTrace(restoreFocus = true): void {
    this.app.deactivateModal('trace', restoreFocus);
  }
}
