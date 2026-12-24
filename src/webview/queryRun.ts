// Runs jq and JSONPath programs over a document. No view state: the App shows what these return.
import { t } from '../shared/i18n';
import { errorMessage } from '../shared/jsonText';
import { childKey, getAt, isArr, type JVal } from './json';
import { matchesPathValue, type DocModel, type Query } from './model';
import { compactJson, pathOf, type Out, type Program } from './query';
import { ListRows, ModelRows, type Rows } from './rows';

/** A transform shows at most this many results. */
const MAX_PROJECTED_ROWS = 100_000;

/** The results of a transform, shown in the place of the document. */
export interface Projection {
  values: JVal[];
  notes: string[];
}

/** The places in a single document that match, as path keys. */
export interface TreeMatches {
  matches: string[];
  capped: boolean;
}

const tooMany = () => t('The query stopped: too many results');
const keyOf = (path: readonly (string | number)[]) => path.reduce<string>((k, seg) => childKey(k, seg), '');

/** Every record of the document; a single JSON document gives the items of its array, or itself. */
export function allRows(model: DocModel): Rows {
  if (model.isJsonl) return new ModelRows(model);
  const root = model.value(0);
  return new ListRows(root === undefined ? [] : isArr(root) ? root : [root]);
}

/** Runs a program that reads `inputs`: once, over all records. */
function runInputs(model: DocModel, program: Program): ReturnType<Program['run']> {
  const records = function* (): Generator<Out> {
    if (!model.isJsonl) {
      const root = model.value(0);
      if (root !== undefined) yield { v: root, p: null };
      return;
    }
    for (let i = 0; i < model.count; i++) {
      const v = model.scanValue(i);
      if (v !== undefined) yield { v, p: { up: null, k: i } };
    }
  };
  return (program.runWith as NonNullable<Program['runWith']>)(null, { [Symbol.iterator]: records });
}

/** Transform with one run of the program: over a single document, or over `inputs`. */
export function projectAtOnce(model: DocModel, program: Program): Projection {
  try {
    const root = program.usesInputs ? null : model.value(0);
    if (root === undefined) return { values: [], notes: [] };
    const run = program.usesInputs ? runInputs(model, program) : program.run(root);
    return {
      values: run.outs.slice(0, MAX_PROJECTED_ROWS).map((o) => o.v),
      notes: run.capped || run.outs.length > MAX_PROJECTED_ROWS ? [tooMany()] : [],
    };
  } catch (e) {
    return { values: [], notes: [`jq: ${errorMessage(e)}`] };
  }
}

/** Transform of each record, in steps. */
export function* projectSteps(model: DocModel, program: Program): Generator<number, Projection> {
  const values: JVal[] = [];
  for (let i = 0; i < model.count; i++) {
    if ((i & 63) === 63) yield i / model.count;
    const rec = model.scanValue(i);
    if (rec === undefined) continue;
    try {
      // An output that is false or null is a value here (in Filter mode it is "no match").
      for (const o of program.run(rec).outs) {
        if (values.length >= MAX_PROJECTED_ROWS) return { values, notes: [tooMany()] };
        values.push(o.v);
      }
    } catch {
      // Skip records where an unguarded expression throws, like jq's `?` idiom across mixed schemas.
    }
  }
  return { values, notes: [] };
}

/** Filter with a program that reads `inputs`: the records (or places) that its outputs come from. */
export function matchInputs(model: DocModel, program: Program): { records: number[]; tree?: TreeMatches; notes: string[] } {
  const notes: string[] = [];
  const records = new Set<number>();
  const places = new Set<string>();
  try {
    const run = runInputs(model, program);
    const loose: string[] = [];
    for (const o of run.outs) {
      const path = o.p === undefined ? undefined : pathOf(o.p);
      if (path === undefined || (model.isJsonl && !path.length)) {
        if (loose.length < 3) loose.push(compactJson(o.v).slice(0, 80));
      } else if (model.isJsonl) records.add(path[0] as number);
      else places.add(keyOf(path));
    }
    if (run.capped) notes.push(tooMany());
    if (loose.length) notes.push(t('Result: {0}', loose.join(', ')));
  } catch (e) {
    notes.push(`jq: ${errorMessage(e)}`);
  }
  return {
    records: [...records].sort((a, b) => a - b),
    tree: model.isJsonl ? undefined : { matches: [...places], capped: false },
    notes,
  };
}

/** A path=value or program query over a single document; undefined for a text query. */
export function matchPlaces(root: JVal, q: Query): { tree: TreeMatches; notes: string[] } | undefined {
  if (q.path) {
    const hit = matchesPathValue(getAt(root, q.path), q.op, q.value ?? '', q.caseSensitive);
    return { tree: { matches: hit ? [keyOf(q.path)] : [], capped: false }, notes: [] };
  }
  if (!q.program) return undefined;
  try {
    const run = q.program.run(root);
    const seen = new Set<string>();
    const loose: string[] = [];
    for (const o of run.outs) {
      if (o.p !== undefined) seen.add(keyOf(pathOf(o.p)));
      else if (loose.length < 3) loose.push(compactJson(o.v).slice(0, 80));
    }
    const notes = run.capped ? [tooMany()] : [];
    if (loose.length) notes.push(t('Result: {0}', loose.join(', ')));
    return { tree: { matches: [...seen], capped: run.capped }, notes };
  } catch (e) {
    return { tree: { matches: [], capped: false }, notes: [`${q.program.kind === 'jq' ? 'jq' : 'JSONPath'}: ${errorMessage(e)}`] };
  }
}
