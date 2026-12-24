// Modular JSON Schema Validation modal (load .schema.json or paste inline schema, non-blocking sliced validation, filter violations).
import { t } from '../../shared/i18n';
import type { Job } from '../compute';
import { icon } from '../icons';
import { esc } from '../json';
import { RowJob, type Rows } from '../rows';
import { emitJsonSchema, SchemaJob } from '../schema';
import { validateSingleRecord, type SchemaValidationReport, type SchemaViolation } from '../schemaValidate';
import { trapModalTabKey } from '../stateMachines';
import { closeX, emptyState } from '../ui';

export interface SchemaValidateHost {
  /** The rows on screen. */
  rows(): Rows;
  /** Runs a job; `host` shows its progress. */
  run<J extends Job>(host: HTMLElement, make: () => J, done: (job: J) => void): void;
  pickSchemaFile(): void;
  filterLines(label: string, lines: number[]): void;
  jumpToLine(line: number): void;
  onClose(): void;
}

/** Checks every record, in slices. */
class ValidateJob extends RowJob {
  checked = 0;
  readonly invalidLines: number[] = [];
  readonly violations: SchemaViolation[] = [];
  readonly rules = new Map<string, number>();

  constructor(
    rows: Rows,
    private readonly schema: unknown,
  ) {
    super(rows);
  }

  protected add(): void {
    this.checked++;
    const { line } = this.rows;
    const found = validateSingleRecord(line, this.rows.record(), this.schema);
    if (!found.length) return;
    this.invalidLines.push(line);
    for (const v of found) {
      this.rules.set(v.rule, (this.rules.get(v.rule) ?? 0) + 1);
      if (this.violations.length < SHOWN_VIOLATIONS) this.violations.push(v);
    }
  }
}

/** Violations in the table. All of them are counted. */
const SHOWN_VIOLATIONS = 200;

export class SchemaValidateModal {
  readonly el: HTMLElement;
  private schemaText = '{\n  "type": "object",\n  "required": []\n}';
  private schemaName = '';
  private lastReport: SchemaValidationReport | null = null;

  constructor(private readonly host: SchemaValidateHost) {
    this.el = document.createElement('div');
    this.el.className = 'modal-panel validate-panel';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-modal', 'true');
    this.el.setAttribute('aria-label', t('Validate JSON Schema'));
    this.el.hidden = true;
    this.el.addEventListener('keydown', (e) => {
      trapModalTabKey(this.el, e);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.host.onClose();
      }
    });
  }

  open(): void {
    this.el.innerHTML = `
      <div class="ep-head">
        <span class="ep-title">${icon('check-doc', 14)} ${esc(t('Validate JSON Schema'))}</span>
        <span class="dim val-meta">${esc(this.schemaName)}</span>
${closeX()}      </div>
      <div class="val-split">
        <textarea class="val-input mono" spellcheck="false" aria-label="${esc(t('JSON Schema'))}">${esc(this.schemaText)}</textarea>
        <div class="val-results">${emptyState({
          icon: 'check-doc',
          title: t('Check records against a schema'),
          text: t('Paste a schema, load one from a file, or start from the schema these records have.'),
          actions: [{ label: t('Infer from data'), attr: 'data-val-infer' }],
        })}</div>
      </div>
      <div class="ep-actions">
        <button class="btn primary" data-val-run>${esc(t('Validate'))}</button>
        <button class="btn" data-val-infer>${icon('wand', 12)}${esc(t('Infer from data'))}</button>
        <button class="btn" data-val-pick>${esc(t('Load .schema.json…'))}</button>
        <span class="spring"></span>
        <button class="btn" data-val-close>${esc(t('Close'))} <kbd>Esc</kbd></button>
      </div>`;

    const ta = this.el.querySelector('.val-input') as HTMLTextAreaElement;
    this.el.querySelector('[data-val-pick]')?.addEventListener('click', () => this.host.pickSchemaFile());
    this.el.querySelectorAll('[data-val-infer]').forEach((b) =>
      b.addEventListener('click', () => {
        this.host.run(
          this.el.querySelector('.val-results') as HTMLElement,
          () => new SchemaJob(this.host.rows()),
          (job) => {
            this.setSchemaFromHost(t('Inferred from data'), emitJsonSchema(job.schema, 'Record'));
            ta.focus();
          },
        );
      }),
    );
    this.el.querySelector('[data-val-run]')?.addEventListener('click', () => {
      this.schemaText = ta.value;
      this.runValidation();
    });
    this.el.querySelector('[data-val-close]')?.addEventListener('click', () => this.host.onClose());
    ta.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        this.schemaText = ta.value;
        this.runValidation();
      }
    });

    this.el.hidden = false;
    ta.focus();
  }

  setSchemaFromHost(name: string, text: string): void {
    this.schemaName = name;
    this.schemaText = text;
    if (!this.el.hidden) {
      const ta = this.el.querySelector('.val-input') as HTMLTextAreaElement | null;
      const meta = this.el.querySelector('.val-meta') as HTMLElement | null;
      if (ta) ta.value = text;
      if (meta) meta.textContent = name;
      this.runValidation();
    }
  }

  private runValidation(): void {
    const out = this.el.querySelector('.val-results') as HTMLElement | null;
    if (!out) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.schemaText);
    } catch (e) {
      out.innerHTML = `<div class="val-err">${esc(t('Invalid JSON Schema: {0}', e instanceof Error ? e.message : String(e)))}</div>`;
      return;
    }

    this.host.run(
      out,
      () => new ValidateJob(this.host.rows(), parsed),
      (job) => this.showReport(out, job),
    );
  }

  private showReport(out: HTMLElement, job: ValidateJob): void {
    const rep: SchemaValidationReport = {
      checked: job.checked,
      validLines: job.checked - job.invalidLines.length,
      invalidLines: job.invalidLines,
      violations: job.violations,
      ruleCounts: [...job.rules.entries()].map(([rule, count]) => ({ rule, count })).sort((a, b) => b.count - a.count),
    };
    const total = rep.ruleCounts.reduce((n, r) => n + r.count, 0);
    this.lastReport = rep;
    const summary =
      rep.invalidLines.length === 0
        ? emptyState({ icon: 'circle-check', title: t('All {0} records match the schema.', rep.checked.toLocaleString()) })
        : `<div class="val-summary">
            <span class="badge bad">${esc(t('{0} invalid', rep.invalidLines.length.toLocaleString()))}</span>
            <span class="dim">${esc(t('{0} valid of {1}', rep.validLines.toLocaleString(), rep.checked.toLocaleString()))}</span>
            <button class="btn" data-val-filter>${esc(t('Filter {0} invalid lines', rep.invalidLines.length.toLocaleString()))}</button>
          </div>`;
    const rows = rep.violations
      .map(
        (v) =>
          `<tr class="val-row" data-vline="${v.line}"><td class="num mono">${v.line + 1}</td><td class="mono">${esc(v.path)}</td><td><span class="badge">${esc(v.rule)}</span></td><td>${esc(v.message)}</td></tr>`,
      )
      .join('');
    out.innerHTML =
      summary +
      (rows
        ? `<table class="cmp val-tbl"><thead><tr><th>#</th><th>${esc(t('Path'))}</th><th>${esc(t('Rule'))}</th><th>${esc(t('Detail'))}</th></tr></thead><tbody>${rows}</tbody></table>${total > rep.violations.length ? `<div class="empty-note">${esc(t('The first {0} of {1} problems are shown.', rep.violations.length.toLocaleString(), total.toLocaleString()))}</div>` : ''}`
        : '');

    out.querySelector('[data-val-filter]')?.addEventListener('click', () => {
      if (this.lastReport?.invalidLines.length) {
        this.host.filterLines(t('Schema violations'), this.lastReport.invalidLines);
        this.host.onClose();
      }
    });
    out.querySelectorAll<HTMLElement>('[data-vline]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const line = Number(tr.dataset.vline);
        this.host.onClose();
        this.host.jumpToLine(line);
      });
    });
  }

  close(): void {
    this.el.hidden = true;
    this.el.innerHTML = '';
  }
}
