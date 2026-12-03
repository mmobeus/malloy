/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * Records what the expression walk *emits*, so a second implementation can be
 * checked against it.
 *
 * NOT PART OF MALLOY. Fork-only, like `answer-recorder.ts` and `rust-core.ts`
 * — see RUST-PORT-NOTICE.md. With `MALLOY_EXPR_CORPUS` unset, which is the only
 * state upstream is ever in, `record()` returns on its first line.
 *
 * # Why this is harder than the answer corpus, and what makes it possible
 *
 * `exprToSQL(resultSet, context, expr, state)` takes **two live objects**. The
 * answer corpus could key on the `TurtleDef` alone because it described a whole
 * graph; a single expression is compiled *at a position inside* one, and the
 * same expression emits different SQL at different positions.
 *
 * Both objects are addressable:
 *
 * | live object | address |
 * |---|---|
 * | `resultSet: FieldInstanceResult` | its path in the result tree — `""`, `"0"`, `"0.1"` |
 * | `context: QueryStruct` | `getFullOutputName()`, the dotted namespace path |
 *
 * Those are the same coordinates the Rust graph can rebuild from
 * `(source, turtle)`, which is the whole reason the graph had to land first.
 *
 * `GenerateState` needs no addressing: it is three plain values.
 *
 * # What is recorded, and what it is worth
 *
 * The SQL string. SQL text is the *assertion* and executed results are the
 * *authority* — so this corpus is the brittle half on purpose, and the existing conformance loop across three
 * databases stays the authority. A text corpus catches a change; only running
 * it says whether the change was wrong.
 */

import {createHash} from 'crypto';
import {provenanceFor} from './provenance';

import {canonVolatile} from './answer-recorder';

const CORPUS_VAR = 'MALLOY_EXPR_CORPUS';

/**
 * One recorded call, as WRITTEN — carrying the whole source namespace.
 *
 * The committed corpus replaces `source` with a digest and stores each source
 * once, because the graphs share far fewer sources. That substitution belongs
 * in the generator: a recorder that deduped would have to hold every source it
 * had seen, across jest workers that do not share memory.
 */
export interface RawExprRecord {
  key: string;
  source: unknown;
  turtle: unknown;
  /** Path of the `FieldInstanceResult` the expression was compiled against. */
  resultPath: string;
  /** Namespace path of the `QueryStruct` used as context. */
  contextPath: string[];
  expr: unknown;
  state: {whereSQL?: string; applyValue?: string; totalGroupSet: number};
  queryInfo: unknown;
  dialect: string;
  /**
   * `dialect.sqlNowExpr()` AT RECORD TIME.
   *
   * **Upstream's own suite pins "now" by mocking this method**, so some recorded
   * filter answers contain a frozen `TIMESTAMP '...'` where an unmocked dialect
   * emits `LOCALTIMESTAMP`. The answer therefore depends on a dialect value
   * that varies per test, and a replay cannot reproduce it unless it is
   * captured — the same shape as `givens`.
   *
   * It is part of the KEY for that reason: two calls agreeing on everything
   * else but not on "now" do not agree about their answer.
   */
  nowExpr?: string;
  /**
   * The parameter bindings a `given` resolves against. **Present only when the
   * expression references one**, so the other keys do not move — see
   * `givensFor`.
   */
  givens?: unknown;
  /**
   * `QueryStruct.arguments()` at the moment of the call, attached **only when
   * the expression references a `parameter`** -- so the other keys do not move.
   * A re-key blinds the drift guard, and there is no reason to pay it for
   * records this does not affect.
   */
  arguments?: unknown;
  /** The answer. */
  sql: string;
}

/** The result-tree surface this needs. Structural, so no import cycle. */
interface ResultNode {
  parent?: ResultNode;
  structs(): ResultNode[];
}

/** The namespace surface this needs. */
interface StructNode {
  getFullOutputName(): string;
  /**
   * The parent namespace, and this node's own definition — **the two fields
   * that let a path be built rather than parsed.**
   *
   * Splitting `getFullOutputName()` on `.` would record a field whose *name
   * contains a dot* as two segments: `_._` would become `["_", "_"]`, a nesting
   * that does not exist.
   *
   * Both are optional so a caller that has neither degrades to that split
   * rather than throwing — this file must never fail a compile.
   */
  parent?: StructNode;
  structDef?: {as?: string; name?: string};
  // Structural, to avoid an import cycle. `sqlNowExpr` is here because
  // upstream's suite MOCKS it and the recorded answer depends on the result.
  dialect: {name: string; sqlNowExpr?: () => string};
  // Where a `given`'s value comes from. `generateGivenFragment` resolves
  // `ref.id` against these two, in this order, and neither is reachable from
  // the source or the turtle — see `givensFor` below.
  // `resolvedGivens` is a **Map**, and `{...aMap}` is `{}` — a Map has no own
  // enumerable properties. Spreading it would capture only the model-level
  // defaults, and two calls differing in a binding would still hash alike.
  prepareResultOptions?: {resolvedGivens?: Map<string, unknown>};
  getModel?: () => {givens?: Record<string, unknown>};
  // `QueryStruct.arguments()` -- declared `parameters` (defaults) overridden by
  // `arguments` and then by `sourceArguments`. The first two are in the
  // recorded source def; **`sourceArguments` is not**, so without this a
  // `parameter` call is unreplayable.
  arguments?: () => Record<string, unknown>;
}

/**
 * Does this expression resolve against a **binding** — something supplied to
 * the compile rather than present in the source or the turtle?
 *
 * Three node kinds do: `given` and `inGiven` read the model's givens and the
 * per-run resolved map; `parameter` reads the source's arguments, which the
 * recorded source carries as empty.
 */
/**
 * `runner:spec#test:<entity text id>` for the expression seam.
 *
 * Spelled by `provenance.ts`, the same function every recorder uses: the
 * strings are only useful while they agree, because a resync sweep compares
 * provenance across corpora.
 */
function exprProvenance(sourceDef: unknown): string | undefined {
  return provenanceFor(sourceDef);
}

function usesNode(e: unknown, kinds: readonly string[]): boolean {
  if (Array.isArray(e)) return e.some(x => usesNode(x, kinds));
  if (e && typeof e === 'object') {
    const node = (e as {node?: string}).node;
    if (node !== undefined && kinds.includes(node)) return true;
    return Object.values(e as Record<string, unknown>).some(x =>
      usesNode(x, kinds)
    );
  }
  return false;
}

/** `given` and `inGiven` -- **recorded, not skipped**. */
const usesGiven = (e: unknown) => usesNode(e, ['given', 'inGiven']);

/**
 * `parameter` -- **not skipped**.
 *
 * Like the givens it resolves against something outside the source, but a
 * parameter's binding is reachable: `QueryStruct.arguments()` returns exactly
 * the map `generateParameterFragment` looks the name up in, so recording that
 * map makes the call replayable.
 *
 * The *source def alone* is not enough: a caller can bind an argument that
 * lives only in `sourceArguments`, so upstream answers `('some_value')` where
 * the recorded `parameters` say `('default_value')`.
 */
const usesParameter = (e: unknown) => usesNode(e, ['parameter']);

/**
 * The parameter bindings an expression's `given` nodes resolve against.
 *
 * **This is part of the input.** `generateGivenFragment` looks `ref.id` up in
 * `prepareResultOptions.resolvedGivens` and then in `model.givens`; neither is
 * in the source def or the turtle, so without this two calls that differ only
 * in a bound value hash to ONE key and answer two ways —
 * `airport_count>=1000` and `airport_count>=100000` — and a second
 * implementation cannot compute the answer from what was recorded.
 *
 * **Attached only when the expression actually references a given**, so the
 * other keys do not move — a re-key blinds the drift guard, and there is
 * no reason to pay that for records this does not affect.
 */
function givensFor(ctx: StructNode, expr: unknown): unknown {
  if (!usesGiven(expr)) return undefined;
  try {
    const rg = ctx.prepareResultOptions?.resolvedGivens;
    // `Object.fromEntries`, NOT a spread. See the interface above.
    const resolved: Record<string, unknown> = rg ? Object.fromEntries(rg) : {};
    const model = ctx.getModel?.()?.givens ?? {};
    // **`lookupGivenValue`, applied per id rather than approximated by a
    // merge.** `bound?.get(id) ?? givens?.[id]?.default` — the two sides hold
    // DIFFERENT SHAPES: `resolvedGivens` maps an id straight to an `Expr`,
    // while `model.givens[id]` is a `Given` whose `.default` is the Expr. A
    // plain `{...model, ...resolved}` would record both shapes into one map
    // and leave the replay to tell them apart. Normalised here instead, so the corpus records the resolved
    // value and nothing downstream has to know where it came from.
    //
    // A given with neither a binding nor a default is simply absent, which is
    // upstream's `compiler-given-no-value` throw seen from the other side.
    const merged: Record<string, unknown> = {};
    for (const [id, g] of Object.entries(model)) {
      const dflt = (g as {default?: unknown} | undefined)?.default;
      if (dflt !== undefined) merged[id] = dflt;
    }
    for (const [id, e] of Object.entries(resolved)) merged[id] = e;
    return Object.keys(merged).length ? merged : undefined;
  } catch {
    // A context that cannot answer is not a reason to fail a compile. The
    // record is still written, and the generator's collision guard is what
    // notices that it is under-specified.
    return undefined;
  }
}

/**
 * Key → the answer recorded for it, **not** a `Set`.
 *
 * The dedupe here is a bandwidth optimisation, not a check: a repeat of an
 * identical call has nothing to add. But a repeat that answers *differently* is
 * a finding, and dropping it means the generator's collision guard — which is
 * the authoritative one, because it sees every worker — never gets to see it.
 * So the value is kept, and a disagreement is written out on purpose.
 */
const seen = new Map<string, string>();

function enabled(): boolean {
  const v = process.env[CORPUS_VAR];
  return v !== undefined && v !== '';
}

function report(e: unknown): void {
  if (!process.env['MALLOY_EXPR_CORPUS_DEBUG']) return;
  const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
  // eslint-disable-next-line no-console
  console.error(`[expr-recorder] ${msg}`);
}

/**
 * Where a result node sits in its tree: `""` at the root, then `"0"`, `"0.1"`.
 *
 * Computed by walking **up** and finding this node's index among its parent's
 * children, which is the inverse of the answer recorder's top-down walk and
 * must agree with it exactly — the Rust replays a path produced there.
 */
function pathOf(node: ResultNode): string | undefined {
  // **The forced control for `unaddressable`.** `MALLOY_EXPR_CORPUS_CONTROL=
  // unaddressable` makes every node unaddressable, so the skip census must go
  // from 0 to the whole call count and the corpus must come out empty.
  //
  // A zero is only evidence if a non-zero was representable, so
  // `unaddressable: 0` must not be read as "that counter measures nothing";
  // this control shows it can move.
  if (process.env['MALLOY_EXPR_CORPUS_CONTROL'] === 'unaddressable') {
    return undefined;
  }
  const segments: number[] = [];
  let cursor = node;
  while (cursor.parent) {
    const siblings = cursor.parent.structs();
    const i = siblings.indexOf(cursor);
    if (i < 0) return undefined; // not reachable from its own parent
    segments.unshift(i);
    cursor = cursor.parent;
  }
  return segments.join('.');
}

/**
 * The namespace path, as **segments walked from the parent chain**.
 *
 * `QueryStruct.getFullOutputName()` is
 * `parent.getFullOutputName() + activeName(structDef) + '.'`, so the joined name
 * is built by the same walk this undoes — **and the join is not injective.** A
 * field named `_._` joins to `_._.` and splits back to `["_", "_"]`, which names
 * a nesting that does not exist.
 *
 * `activeName` is inlined (`as ?? name`) rather than imported: this interface is
 * structural on purpose, to avoid an import cycle, and one `??` is a smaller
 * price than a dependency.
 *
 * **Falls back to the old split** when the chain is not reachable. A recorder
 * that threw here would change the behaviour it exists to observe.
 */
function namespacePath(context: StructNode): string[] {
  if (!context.structDef && !context.parent) {
    return context.getFullOutputName().split('.').filter(Boolean);
  }
  const out: string[] = [];
  for (let s: StructNode | undefined = context; s && s.parent; s = s.parent) {
    const d = s.structDef;
    if (!d) return context.getFullOutputName().split('.').filter(Boolean);
    out.unshift(d.as ?? d.name ?? '');
  }
  return out;
}

/**
 * Record one `exprToSQL` call.
 *
 * **Never throws into the compiler.** A recorder that can fail a compile would
 * change the behaviour it exists to observe.
 */
export function record(
  resultSet: unknown,
  context: unknown,
  expr: unknown,
  state: unknown,
  queryInfo: unknown,
  sourceDef: unknown,
  turtleDef: unknown,
  sql: string
): void {
  if (!enabled()) return;
  try {
    const resultPath = pathOf(resultSet as ResultNode);
    if (resultPath === undefined) {
      // A node not reachable from its own parent cannot be addressed, so it
      // cannot be replayed. Dropping it silently would make the corpus quietly
      // smaller than it claims; this is counted instead.
      //
      // **This counts an upstream tree-invariant violation, not a coverage
      // gap.** `0` means "every recorded node was reachable from its own
      // parent", which is a useful thing to know and is NOT "this measured
      // nothing". Watch it move with `MALLOY_EXPR_CORPUS_CONTROL=unaddressable`.
      unaddressable++;
      appendSkip('unaddressable');
      return;
    }
    const ctx = context as StructNode;
    // One map per record, so a generated name appearing in the source, the
    // turtle and the expression gets the same ordinal in all three.
    const ids = new Map<string, number>();
    const source = canonVolatile(sourceDef, ids);
    const turtle = canonVolatile(turtleDef, ids);
    const st = state as {
      whereSQL?: string;
      applyValue?: string;
      totalGroupSet: number;
    };

    const rec: Omit<RawExprRecord, 'key'> = {
      source,
      turtle,
      resultPath,
      contextPath: namespacePath(ctx),
      expr: canonVolatile(expr, ids),
      state: {
        whereSQL: st?.whereSQL,
        applyValue: st?.applyValue,
        totalGroupSet: st?.totalGroupSet ?? -1,
      },
      queryInfo: canonVolatile(queryInfo, ids),
      dialect: ctx.dialect?.name ?? 'unknown',
      nowExpr: ctx.dialect?.sqlNowExpr?.(),
      sql,
    };
    // A `given`'s value is not determined by anything recorded here, so these
    // calls are SKIPPED rather than recorded wrong. See `givensFor`: attaching
    // the bindings fixes some of them and not all, and a corpus record whose
    // answer its input does not determine is worse than an absent one — it is
    // an oracle that will disagree with any correct implementation.
    //
    // Counted, not dropped silently, exactly as `unaddressable` is.
    // **A `parameter` is recorded now, with the map it resolves against.**
    // `arguments()` is `parameters` (defaults) overridden by `arguments` and
    // then `sourceArguments`; only the last is outside the recorded source, and
    // capturing the merged result is what makes the call determinable.
    // **Attached whenever the source declares any**, not only when the
    // expression tree mentions a `parameter` node — because it usually does
    // not. `coalesce(field(['param_field']), ...)` reaches the parameter
    // through `param_field`'s *definition*, which lives in the source, so
    // `usesParameter(expr)` is false and the call still depends on the binding.
    //
    // Sources with no parameters attach nothing, so their keys do not move.
    //
    // **The forced control for `binding`.** `MALLOY_EXPR_CORPUS_CONTROL=binding`
    // makes every call look binding-determined, so the census must go from 0 to
    // the whole call count and the corpus must come out empty.
    //
    // It exists because an empty skip census and a recorder that never loaded
    // can look the same; a control that must move the census tells them apart.
    //
    // Run it with `--emit-only`, which writes nothing.
    if (process.env['MALLOY_EXPR_CORPUS_CONTROL'] === 'binding') {
      givenBound++;
      appendSkip('binding');
      return;
    }
    if (!usesGiven(expr)) {
      const args = ctx.arguments?.();
      if (args !== undefined && Object.keys(args).length > 0) {
        rec.arguments = canonVolatile(args, ids);
      } else if (usesParameter(expr)) {
        // References a parameter and the context cannot say what it is bound
        // to: skipped rather than answered from a partial input.
        parameterBound++;
        appendSkip('binding');
        return;
      }
    }
    // **Givens are recorded**, with their bindings. A collision between two
    // calls with a given comes from the `parameter` binding kind, which
    // resolves against the source's arguments and is recorded above; the
    // collision guard in `gen_expr_corpus.js` is what says whether that holds.
    if (usesGiven(expr)) {
      const givens = givensFor(ctx, expr);
      if (givens === undefined) {
        givenBound++;
        appendSkip('binding');
        return;
      }
      // **The ids are KEYS here, and `canonVolatile` rewrites values.**
      // A given id embeds the model URL — `given/17:FLOOR_VAL_POPULAR,57:
      // internal://loadModel/<uuid>` — and the same id sitting inside the
      // *expression* is canonicalised to `internal://<run>` because it is a
      // string value there. Without this, the walk would look up a canonical
      // id in a map keyed by a per-run one and miss. Canonicalise the keys
      // through the same function.
      rec.givens = Object.fromEntries(
        Object.entries(givens as Record<string, unknown>).map(([id, v]) => [
          canonVolatile(id, ids) as string,
          canonVolatile(v, ids),
        ])
      );
    }

    // Keyed by the whole INPUT, not including the answer: two calls that agree
    // about everything going in must agree about what comes out, and if they do
    // not, the corpus should collide loudly rather than store both.
    const {sql: _answer, ...input} = rec;
    const key = createHash('sha256')
      .update(JSON.stringify(input))
      .digest('hex')
      .slice(0, 16);
    // **Provenance, computed AFTER the key and never part of it.** Same rule
    // and same shape as `answer-recorder.ts`: the key stays a hash of the input
    // so the corpus is checkable by anything that can read the IR, and this says
    // where the record came from so a resync sweep can tell a re-key from a
    // coverage change. A GROUPING, not an identity.
    const provenance = exprProvenance(rec.source);
    const prior = seen.get(key);
    // An identical repeat has nothing to add. A repeat with a DIFFERENT answer
    // is the thing `gen_expr_corpus.js` throws on, and it can only throw on
    // what reaches the file — so this one is written rather than dropped.
    if (prior !== undefined && prior === sql) return;
    seen.set(key, sql);
    append({key, ...rec, ...(provenance ? {provenance} : {})});
  } catch (e) {
    report(e);
  }
}

let unaddressable = 0;

/**
 * How many calls could not be addressed, and so are not in the corpus.
 *
 * **In-process only, and that is why `skipped()` exists.** This recorder runs
 * inside jest workers; the generator is a different process and can never read
 * this number, and a counter that cannot reach a reader is a silent drop
 * wearing the word "counted".
 */
export function unaddressableCount(): number {
  return unaddressable;
}

let givenBound = 0;
/** Parameter calls skipped because the context could not answer `arguments()`. */
let parameterBound = 0;

/**
 * How many calls were skipped because their answer depends on a binding —
 * `given`, `inGiven` or `parameter` — that nothing recorded here determines.
 *
 * **A separate count from `unaddressable` on purpose.** That one means "this
 * call has no address in the graph"; this one means "it has an address and an
 * answer, and the answer is not a function of the input". Merging them would
 * hide which of the two a number is.
 */
export function givenBoundCount(): number {
  return givenBound + parameterBound;
}

/**
 * Write a skip to the corpus directory, so it crosses the process boundary the
 * counters above cannot.
 *
 * One line per skipped call, in the same file as the records, distinguished by
 * having `skip` instead of `key`. The generator sums them and reports; a number
 * nobody prints is not a measurement.
 */
function appendSkip(why: 'unaddressable' | 'binding'): void {
  try {
    const fs = require('fs');
    const path = require('path');
    const dir = process.env[CORPUS_VAR] as string;
    fs.mkdirSync(dir, {recursive: true});
    const name = `${process.pid}.${process.env['JEST_WORKER_ID'] ?? '0'}.jsonl`;
    fs.appendFileSync(path.join(dir, name), JSON.stringify({skip: why}) + '\n');
  } catch (e) {
    report(e);
  }
}

/**
 * Append one record.
 *
 * **Append, not rewrite**, and keyed by pid *and* `JEST_WORKER_ID` — jest gives
 * each test file a fresh module registry while pid and worker stay put, and it
 * recycles worker pids; either alone loses records.
 */
function append(rec: RawExprRecord): void {
  try {
    const fs = require('fs');

    const path = require('path');
    const dir = process.env[CORPUS_VAR] as string;
    fs.mkdirSync(dir, {recursive: true});
    const name = `${process.pid}.${process.env['JEST_WORKER_ID'] ?? '0'}.jsonl`;
    fs.appendFileSync(path.join(dir, name), JSON.stringify(rec) + '\n');
  } catch (e) {
    report(e);
  }
}
