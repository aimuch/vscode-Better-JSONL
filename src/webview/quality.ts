// Data quality & schema anomaly / duplicate detector for JSON Lines datasets.
import { t } from '../shared/i18n';
import { isContainer, isObj, plainText, RawNum, type JObj, type JVal } from './json';
import type { DocModel } from './model';
import { compactJson } from './query';
import { finish, ModelRows, RowJob } from './rows';

export interface QualityIssue {
  id: string;
  kind: 'syntax' | 'dup-line' | 'dup-key' | 'type-drift' | 'missing-field';
  title: string;
  detail: string;
  recordIds: number[];
  /** Extra duplicate record IDs (excluding the first occurrence of each group) that can be safely deleted. */
  deletableIds?: number[];
}

export interface QualityReport {
  scannedRecords: number;
  keyField: string | null;
  keyCandidates: string[];
  issues: QualityIssue[];
}

const KEY_CANDIDATES = ['id', '_id', 'uuid', 'event_id', 'eventId', 'trace_id', 'traceId', 'record_id', 'sample_id', 'key'];

function valKind(v: JVal): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number' || v instanceof RawNum) return 'number';
  if (typeof v === 'string') return 'string';
  return Array.isArray(v) ? 'array' : 'object';
}

/** Text of first occurrences that is kept while duplicates are compared (characters). */
const KEEP_CHARS = 8 * 1024 * 1024;

/**
 * Finds records with the same text. It keeps 8 to 16 bytes of hash table per record, not the texts:
 * a hash that was seen before is checked by reading the first record with it again.
 */
class Duplicates {
  private readonly slots: Int32Array;
  private readonly hashes: Uint32Array;
  /** First record → every record with the same text, for texts that occur more than once. */
  readonly groups = new Map<number, number[]>();
  private readonly texts = new Map<number, string>();
  private room = KEEP_CHARS;

  constructor(
    records: number,
    private readonly read: (r: number) => string,
  ) {
    let size = 1024;
    while (size < records * 1.5) size *= 2;
    this.slots = new Int32Array(size);
    this.hashes = new Uint32Array(records);
  }

  add(r: number, text: string): void {
    let h1 = 0x811c9dc5;
    let h2 = 0x050c5d1f ^ text.length;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x01000193);
    }
    h2 >>>= 0;
    h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b);
    const mask = this.slots.length - 1;
    for (let at = (h1 ^ (h1 >>> 13)) & mask; ; at = (at + 1) & mask) {
      const first = this.slots[at] - 1;
      if (first < 0) {
        this.slots[at] = r + 1;
        this.hashes[r] = h2;
        return;
      }
      if (this.hashes[first] !== h2 || this.textOf(first) !== text) continue;
      const group = this.groups.get(first);
      if (group) group.push(r);
      else this.groups.set(first, [first, r]);
      return;
    }
  }

  private textOf(r: number): string {
    let s = this.texts.get(r);
    if (s === undefined) {
      s = this.read(r);
      if (s.length <= this.room) {
        this.room -= s.length;
        this.texts.set(r, s);
      }
    }
    return s;
  }

  /** All records with a text that occurs more than once, and those after the first of each text. */
  ids(): { all: number[]; extra: number[] } {
    const all: number[] = [];
    const extra: number[] = [];
    for (const group of this.groups.values()) {
      group.forEach((r, k) => {
        all.push(r);
        if (k) extra.push(r);
      });
    }
    return { all: all.sort((a, b) => a - b), extra: extra.sort((a, b) => a - b) };
  }
}

/** Records a problem keeps for its filter, per field. */
const MAX_FIELD_IDS = 5000;

interface FieldCheck {
  nonNull: number;
  lastNonNullSeq: number;
  missingIds: number[];
  missingDropped: boolean;
  types: Map<string, { count: number; ids: number[] }>;
}

/** Looks for bad lines, duplicates, mixed types and missing fields in every record. */
export class QualityJob extends RowJob {
  readonly keyField: string | null;
  readonly keyCandidates: string[];
  private readonly lines: Duplicates;
  private readonly keys: Duplicates | undefined;
  private readonly objIds: Int32Array;
  private readonly maxMissing: number;
  private readonly fields = new Map<string, FieldCheck>();
  private objects = 0;
  private scanned = 0;

  constructor(
    private readonly model: DocModel,
    explicitKey?: string,
  ) {
    super(new ModelRows(model));
    const n = model.count;
    const cols = model.columns;
    this.keyCandidates = [...KEY_CANDIDATES.filter((k) => cols.includes(k)), ...cols.filter((k) => !KEY_CANDIDATES.includes(k)).slice(0, 20)];
    this.keyField = explicitKey !== undefined ? explicitKey || null : (KEY_CANDIDATES.find((k) => cols.includes(k)) ?? null);
    this.lines = new Duplicates(n, (r) => compactJson(model.scanValue(r) as JVal));
    if (this.keyField !== null) this.keys = new Duplicates(n, (r) => this.keyText(model.scanValue(r) as JObj) ?? '');
    this.objIds = new Int32Array(n);
    this.maxMissing = Math.ceil(n * 0.25) + 4;
  }

  private keyText(obj: JObj): string | undefined {
    const k = this.keyField as string;
    const v = Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined;
    return v === undefined || v === null || isContainer(v) ? undefined : `${valKind(v)}:${plainText(v)}`;
  }

  protected add(): void {
    const v = this.rows.record();
    const i = this.rows.line;
    this.scanned++;
    this.lines.add(i, compactJson(v));
    if (!isObj(v)) return;
    const seq = this.objects++;
    this.objIds[seq] = i;
    if (this.keys) {
      const key = this.keyText(v);
      if (key !== undefined) this.keys.add(i, key);
    }
    for (const k in v) {
      let st = this.fields.get(k);
      if (!st) {
        if (this.fields.size >= 250) continue;
        st = { nonNull: 0, lastNonNullSeq: -1, missingIds: [], missingDropped: seq > this.maxMissing, types: new Map() };
        this.fields.set(k, st);
      }
      const type = valKind(v[k]);
      if (type === 'null') continue;
      if (!st.missingDropped) {
        if (seq - st.nonNull > this.maxMissing) {
          st.missingDropped = true;
          st.missingIds.length = 0;
        } else {
          this.addMissing(st, seq);
          st.lastNonNullSeq = seq;
        }
      }
      st.nonNull++;
      let tb = st.types.get(type);
      if (!tb) st.types.set(type, (tb = { count: 0, ids: [] }));
      tb.count++;
      if (tb.ids.length < MAX_FIELD_IDS) tb.ids.push(i);
    }
  }

  /** The records without this field since the last one that had it. */
  private addMissing(st: FieldCheck, to: number): void {
    for (let s = st.lastNonNullSeq + 1; s < to && st.missingIds.length < MAX_FIELD_IDS; s++) st.missingIds.push(this.objIds[s]);
  }

  result(): QualityReport {
    const issues: QualityIssue[] = [];
    const errIds = this.model.errorRecords();
    if (errIds.length) {
      const sampleRefs = errIds.slice(0, 5).map((i) => `#${i + 1}`).join(', ') + (errIds.length > 5 ? '…' : '');
      issues.push({
        id: 'syntax',
        kind: 'syntax',
        title: t('Syntax errors'),
        detail: t('{0} lines ({1})', errIds.length.toLocaleString(), sampleRefs),
        recordIds: errIds,
      });
    }

    const dup = this.lines.ids();
    if (dup.all.length) {
      issues.push({
        id: 'dup-line',
        kind: 'dup-line',
        title: t('Exact duplicate lines'),
        detail: t('{0} groups · {1} extra copies', this.lines.groups.size.toLocaleString(), dup.extra.length.toLocaleString()),
        recordIds: dup.all,
        deletableIds: dup.extra,
      });
    }

    const key = this.keyField;
    const same = this.keys?.ids();
    if (key !== null && same?.all.length) {
      const samples = [...(this.keys as Duplicates).groups.keys()].slice(0, 4).map((r) => plainText((this.model.scanValue(r) as JObj)[key]));
      issues.push({
        id: `dup-key:${key}`,
        kind: 'dup-key',
        title: t('Duplicate key "{0}"', key),
        detail: t('{0} lines ({1})', same.all.length.toLocaleString(), samples.join(', ') + (same.extra.length > samples.length ? '…' : '')),
        recordIds: same.all,
        deletableIds: same.extra,
      });
    }

    // Mixed types and missing core fields.
    if (this.objects >= 3) {
      for (const [k, st] of this.fields) {
        if (st.types.size >= 2 && st.nonNull >= 3) {
          const sortedTypes = [...st.types.entries()].sort((a, b) => b[1].count - a[1].count);
          const [domType, domInfo] = sortedTypes[0];
          if (domInfo.count / st.nonNull >= 0.65) {
            const outlierIds: number[] = [];
            const otherSummary: string[] = [];
            for (let ti = 1; ti < sortedTypes.length; ti++) {
              const [tName, tInfo] = sortedTypes[ti];
              otherSummary.push(`${t(tName)} (${tInfo.count})`);
              for (const id of tInfo.ids) outlierIds.push(id);
            }
            outlierIds.sort((a, b) => a - b);
            issues.push({
              id: `drift:${k}`,
              kind: 'type-drift',
              title: t('Type drift in "{0}"', k),
              detail: `${t(domType)} (${domInfo.count}) / ${otherSummary.join(', ')}`,
              recordIds: outlierIds,
            });
          }
        }

        if (this.objects >= 4 && !st.missingDropped && st.nonNull < this.objects && st.nonNull / this.objects >= 0.75) {
          this.addMissing(st, this.objects);
          const totalMissing = this.objects - st.nonNull;
          if (st.missingIds.length > 0) {
            const refs = st.missingIds.slice(0, 4).map((x) => `#${x + 1}`).join(', ') + (totalMissing > 4 ? '…' : '');
            issues.push({
              id: `missing:${k}`,
              kind: 'missing-field',
              title: t('Missing core field "{0}"', k),
              detail: t('{0} of {1} records ({2})', totalMissing.toLocaleString(), this.objects.toLocaleString(), refs),
              recordIds: st.missingIds,
            });
          }
        }
      }
    }

    return { scannedRecords: this.scanned, keyField: key, keyCandidates: this.keyCandidates, issues };
  }
}

export function analyzeDataQuality(model: DocModel, explicitKey?: string): QualityReport {
  return finish(new QualityJob(model, explicitKey)).result();
}
