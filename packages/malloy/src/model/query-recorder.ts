/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * Records what `compileQuery` **emits**, so a second implementation can be
 * checked against it.
 *
 * NOT PART OF MALLOY. Fork-only, like `answer-recorder.ts`, `expr-recorder.ts`
 * and `rust-core.ts` — see RUST-PORT-NOTICE.md. With `MALLOY_QUERY_CORPUS`
 * unset, which is the only state upstream is ever in, `record()` returns on its
 * first line and nothing here runs.
 *
 * # Why this seam and not another
 *
 * `compileQuery` returns `CompiledQuery.sql` — **the string that reaches the
 * database**. SQL text is the assertion, executed rows are the authority. So an
 * oracle here checks the compiler's public output. Contrast `exprToSQL`, an
 * *internal* seam however live the comparison is.
 *
 * # Why the whole model is stored, and why it is not deduped
 *
 * `loadQuery` resolves the query against the whole model, so the model is part
 * of the input. Upstream's test models are small — one- and two-source models
 * written to exercise one rule, so there is almost nothing a reachability pass
 * could prune — and nearly every `compileQuery` call has a distinct model, so
 * deduping models into a side map saves little. Many queries carry an inline
 * `structRef` and need no model lookup at all.
 *
 * `graph-fixtures.json` dedupes sources by digest because many of its cases
 * share a source. **That ratio does not hold here**, so this corpus does not
 * inherit the design: a side index that saves little is a second thing that can
 * be wrong.
 *
 * # The key excludes the answer
 *
 * Same rule as `expr-recorder.ts`: two calls that agree about everything going
 * in must agree about what comes out, and if they do not, the generator should
 * collide **loudly** rather than store both. A repeat with a different answer
 * is written for that reason — the collision guard can only fire on what
 * reaches the file.
 */

import {createHash} from 'crypto';
import {canonVolatile, canonIds} from './answer-recorder';
import {sourceTextFor, takeNewSchemas, isExtendEdge} from './source-texts';
import {provenanceSpec, provenanceTest} from './provenance';
import {hasPersistWalk} from './persist_utils';
// **`generateHash`, not a second uuidv5 call.** It is `uuidv5(input,
// MALLOY_UUID)` and it is what upstream itself hashes a model's contents with
// (`api/foundation/readers.ts`'s `hashForInvalidationKey` is the same function
// under another name). Reusing it keeps the namespace uuid in one place.
import {generateHash} from './utils';

const CORPUS_VAR = 'MALLOY_QUERY_CORPUS';

export interface RawQueryRecord {
  key: string;
  /** The `ModelDef` the query resolves against, canonicalised. */
  model: unknown;
  /** The `Query`, **after** `addDefaultRowLimit` has rewritten it. */
  query: unknown;
  /**
   * The answer-determining half of `PrepareResultOptions`.
   *
   * **`(model, query)` does not determine the SQL** — pairs can agree on model
   * and query and disagree on the answer:
   *
   *     WHERE base."airport_count">=999+1     vs   >=99+1
   *     WHERE ((false=false)) or …            vs   ((true=false)) or …
   *     WHERE true                            vs   false
   *
   * The missing input is `resolvedGivens`, a `Map<GivenID, Expr>` that
   * `compileQuery` receives beside the query — the same shape `expr-recorder.ts`
   * records as `givens`.
   *
   * `eventStream` is deliberately excluded: it is a sink, not an input, and
   * serializing it would put a per-run object in the key.
   */
  opts: unknown;
  dialect: string;
  /**
   * `dialect.sqlNowExpr()` **at record time**.
   *
   * Upstream's suite pins "now" by mocking this method, so a recorded answer
   * can contain a frozen `TIMESTAMP '2023-01-03 00:00:00'` where an unmocked
   * dialect emits `LOCALTIMESTAMP`. A replay cannot reproduce a value the host
   * overrode unless the override is recorded.
   *
   * **In the KEY**, for the same reason `expr-recorder.ts` puts it there: two
   * calls agreeing on everything else but not on "now" do not agree about their
   * answer.
   */
  nowExpr?: string;
  /** The answer. Never part of the key. */
  sql: string;
  /**
   * `uuidv5` of the **Malloy source text** this model was compiled from.
   *
   * **Provenance, not identity — for now.** It is attached outside
   * `canonicalInput` exactly as `spec` is, so adding it re-keys nothing and
   * every existing key stays byte-stable. That is deliberate: this field exists
   * to be *measured* before anything is keyed on it.
   *
   * # What it is for
   *
   * Today identity and equality are answered by one mechanism — a sha256 of the
   * compiled internals — and that is why the recorder must canonicalise per-run
   * uuids before keying at all. A key derived from the SOURCE cannot see an
   * internal id, so the canonicalisation stops being load-bearing for identity
   * and `relationalIds` is left to answer equality on its own.
   *
   * # Absent, and when
   *
   * `undefined` when no translator noted a text for this model's URL — a model
   * built directly as IR rather than parsed. **A missing hash is a real answer
   * and must not be filled in with a fallback**: it says this case has no
   * source, which is exactly what a key built on source needs to know.
   */
  sourceHash?: string;
  /**
   * The Malloy SOURCE TEXT itself, deduped into `sourceTexts` by the corpus
   * writer. Provenance, outside the key — `sourceHash` is what a key would use.
   * See `sourceTextOf`.
   */
  source?: string;
  /**
   * **Every text this `ModelDef` was built from, in dependency order.**
   * Provenance, outside the key, like `source` and `sourceHash`.
   *
   * `source` is one text — the one `modelID` names — and for most upstream
   * cases that is the QUERY's text, not the model's. This is the closure:
   * dependencies first, the model `contents` belongs to last. `undefined` when
   * the compile involved a single model, where `source` already says it all.
   * See `closureOf`.
   */
  closure?: Array<{url: string; text: string; hash: string}>;
  /**
   * **Which recorded paths shared ONE OBJECT at record time** — ref-ness,
   * beside the values. `x.fields === q's outputStruct.fields` is the standing
   * example; serialisation writes identical bytes
   * either way, so this is the only place the sharing survives. Provenance,
   * outside the key. See `aliasGroupsOf`.
   */
  aliasGroups?: string[][];
  /**
   * **A persistence walk ran against this ModelDef before the snapshot.**
   *
   * `sourceRegistry`'s `persist` is a lazy cache `isPersistent` writes into the
   * registry entry as a side effect; `findPersistentDependencies` is its only
   * caller, reached from `Model.getBuildPlan()` and from `import-statement.ts`.
   * **So the key's presence is a fact about the host's call sequence and not
   * about the model text**, which is why no rule over the text can reach it:
   * one `#@ persist` text can record BOTH answers across its own cases.
   *
   * Absent means false. Set from `hasPersistWalk`, outside `canonicalInput` so
   * no existing key moves.
   */
  persistWalk?: true;
  /**
   * **The URL this model was compiled at.**
   *
   * `sourceRegistry`'s keys are `<name>@<url>`, and some models key every entry
   * on a real scheme the crate is otherwise never told:
   * `carrier_stats@test://model1.malloy` where ours mints
   * `carrier_stats@internal://loadModel/<u-0>`. `sourceHashOf` reads
   * `modelDef.modelID` to look the source text up by url; this keeps the url.
   *
   * **It is an INPUT, not an answer.** The host tells the compiler where the
   * file lives; nothing about compilation derives it. Without this field the
   * url is legible only inside the recorded `model`, so a producer that
   * supplied it would be reading the answer — inputs may be ours; answers never
   * are.
   *
   * Recorded outside `canonicalInput`, like `persistWalk` and `sourceHash`, so
   * adding it moves no existing key. **Omitted when the url is canonicalised
   * or absent**, which is the common case.
   */
  modelUrl?: string;
  /**
   * The jest test this call was made from — `expect.getState().currentTestName`.
   *
   * **Provenance, like `spec` and `sourceHash`, and outside the key.** It is
   * here because `(spec, sourceHash)` leaves cases sharing a group: a spec that
   * builds one model and runs many queries against it gives them all one source.
   * A source-derived key needs a tiebreaker and this is the candidate that is
   * not an ordinal.
   *
   * `undefined` under `run_ours`, which has no jest; there it is not needed,
   * because one `.malloy` file is one case.
   */
  test?: string;
  /**
   * The call site inside the spec — `<spec>:<line>:<col>`. Provenance.
   *
   * The candidate discriminator for a source-derived key, and the reason it is
   * not an ordinal is in `currentCallSite`'s docstring: an ordinal defeats the
   * per-call dedup and renumbers on insertion, a line number does neither.
   *
   * `undefined` when no spec is known (`run_ours`), and also when the stack
   * holds no frame in the spec file — a call made from a helper module that the
   * test only triggers indirectly. **That second case is a real gap and the
   * census must count it**, because a key needs a discriminator for every case
   * and not for most of them.
   */
  site?: string;
  /**
   * The spec file this call was made from, relative to the malloy checkout.
   *
   * **IN the key.** The same query compiled from two spec files is one input
   * with one answer, so keying on `spec` and `test` records some cases twice.
   * That split is the point: the corpus must show that EVERY upstream test is
   * run and covered, and deduping makes that fuzzier. Identity is call-scoped,
   * not input-scoped: two spec files exercising one query are two examples of
   * upstream exercising it, and a corpus that merges them cannot answer the
   * coverage question. The duplication is the price.
   *
   * # Why a path and not a project name
   *
   * The generator needs to know which **jest project** each case came from,
   * because a postgres corpus can only use the dialect-agnostic one (`db-all`) and the
   * subset arithmetic depends on the split. The obvious field is the project
   * name — and it is the wrong one to record, because the path→project mapping
   * is `jest.config.ts`'s and **a copy of it here is a second copy that goes
   * stale**. A path is a fact this call site actually knows; the project is
   * derived from it in `gen_query_corpus.js`, where the derivation can be
   * asserted total and fail loudly on a path that matches no project or two.
   *
   * It is also strictly more information: `db-all` is many spec files, and
   * "which of them" is a question the project name cannot answer.
   *
   * # Why it is optional
   *
   * `expect` is a jest global. Most recorded calls are made from inside a jest
   * test, but this file is compiled into `packages/malloy` and must not
   * assume that — a `record()` reached from a script would throw on
   * `expect.getState()` and lose the case entirely. `undefined` is a legitimate
   * value meaning *not recorded from a spec*, and the generator counts them
   * rather than dropping them.
   */
  spec?: string;
  /** Set on a REPLAY — see `PendingCall`. A rewrite of one call, not a second. */
  rewritten?: true;
}

/**
 * The spec file jest is currently running, relative to the checkout root.
 *
 * **Defensive on every step**, because the cost of being wrong is asymmetric:
 * a missing `spec` loses one field, and a throw here loses the whole record and
 * every record after it in that worker.
 */
/**
 * The jest test currently running, or `undefined`.
 *
 * Same object `currentSpec()` reads `testPath` from — `expect.getState()`
 * declares `currentTestName?: string` (jest 29.3.1, `expect/build/types.d.ts`).
 * Deliberately **not** falling back to anything under `run_ours`: there is no
 * test there, and inventing a name would make an absence look like a value.
 */
function currentTestName(): string | undefined {
  // **The single spelling**, `provenance.ts`. This component is in the KEY
  // STRING, so a behaviour change there moves every jest key in the query
  // corpora.
  return provenanceTest();
}

/**
 * The CALL SITE inside the spec file — `<spec>:<line>:<col>` — or `undefined`.
 *
 * Identity is file name, test name, test method and line number; this is the
 * last of those. `spec + sourceHash + test` still leaves cases sharing a group,
 * some differing by `opts` alone — which nothing derived from the source can
 * separate, because the difference is in the CALL.
 *
 * # Why a site and not an ordinal
 *
 * An ordinal would defeat the dedup thirty lines below. `seen` drops an
 * identical repeat by key; number the calls and the second identical call gets
 * a fresh key and lands as a second record, so the corpus grows by every
 * repeated call. **Two calls from one
 * line are the same call site and still dedupe; two calls from different lines
 * are genuinely two.** The ordinal also renumbers everything after an inserted
 * call, where a line number moves only what actually moved.
 *
 * Provenance for now, like `sourceHash` and `test` — measured before anything
 * is keyed on it.
 */
function currentCallSite(spec: string | undefined): string | undefined {
  if (!spec) return undefined;
  try {
    // **`Error.stackTraceLimit` defaults to 10 and this stack is deeper than
    // that.** With the default, the spec frame is usually missing — which reads
    // as *"the call site is unreachable"* and is really *"the frame was
    // truncated"*. Raised and restored around the capture so nothing else in
    // the process sees a changed global.
    const priorLimit = Error.stackTraceLimit;
    Error.stackTraceLimit = 200;
    const stack = new Error().stack;
    Error.stackTraceLimit = priorLimit;
    if (typeof stack !== 'string') return undefined;
    // The first frame whose file is the spec being run. `spec` is relative to
    // the checkout root and the frame is absolute, so match on the suffix.
    for (const line of stack.split('\n')) {
      const m = line.match(/\(?([^()\s]+):(\d+):(\d+)\)?\s*$/);
      if (!m) continue;
      if (!m[1].endsWith(spec)) continue;
      return `${spec}:${m[2]}:${m[3]}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function currentSpec(): string | undefined {
  try {
    // **`run_ours` has no jest, so it names the file itself.** Our own models
    // are compiled by a plain runtime loop, where `expect.getState()` does not
    // exist; without the file's own name the corpus could not say which
    // `corpus/nested/*.malloy` produced a case. Cases could not be paired across
    // dialects, and a database rejection could not be attributed to its model,
    // because `selectStr` collides — several models share one.
    //
    // Read here rather than passed as an argument because `spec` is attached
    // outside `canonicalInput` (see the field's docstring): it is provenance,
    // not identity, so it cannot rekey anything.
    // **The single spelling**, `provenance.ts`.
    return provenanceSpec();
  } catch {
    return undefined;
  }
}

/**
 * A `Map` as a **sorted array of pairs**, recursively.
 *
 * `canonVolatile` walks objects with `Object.entries`, which is `[]` for a
 * `Map` — so a Map handed to it records as `{}` whatever it holds. Sorted
 * because Map iteration order is insertion order, and two runs that resolve
 * the same entries in a different order must produce the same key or the
 * corpus churns for no reason.
 *
 * **`PrepareResultOptions` has exactly two Maps** — `resolvedGivens` and
 * `virtualMap` — and both need this treatment. See the whitelist below.
 */
function canonMap(v: unknown, ids: Map<string, number>): unknown {
  if (v instanceof Map) {
    return [...v.entries()]
      .map(([k, val]) => [canonVolatile(k, ids) as string, canonMap(val, ids)])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  return canonVolatile(v, ids);
}

/**
 * `PrepareResultOptions`, reduced to what can change the emitted SQL.
 *
 * **Every value goes through [`canonMap`], not `canonVolatile` directly.** The
 * list is a survey of the interface, and `virtualMap` — the interface's *other*
 * `Map` besides `resolvedGivens` — would record as `{}` through `canonVolatile`
 * alone, hiding what the harness needs to see.
 *
 * The other keys are `number`, `boolean` and two plain `Record`s — **checked,
 * not assumed**.
 */
function answerDetermining(
  opts: unknown,
  ids: Map<string, number>
): Record<string, unknown> {
  const o = (opts ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of [
    'defaultRowLimit',
    'isPartialQuery',
    'buildManifest',
    'connectionDigests',
    'virtualMap',
    'resolvedGivens',
  ]) {
    if (o[k] !== undefined) out[k] = canonMap(o[k], ids);
  }
  return out;
}

/**
 * `canonVolatile` for object **KEYS**, which it does not touch.
 *
 * `ModelDef.modelAnnotations` is keyed by `internal://loadModel/<uuid>`, minted
 * fresh on every run. `canonVolatile` canonicalises per-run ids inside string
 * *values*, so without this the model comes out byte-stable everywhere except
 * its annotation keys — and the key is a hash of the whole input, so nearly
 * every key would churn between two runs of the same tree.
 *
 * The same shape as `expr-recorder.ts`'s givens: an id canonical as a value and
 * per-run as the key it has to be looked up by.
 *
 * Uses the SAME `ids` map as the values, so a uuid appearing as both a key and
 * a value canonicalises to the same `<uuid-N>` in both.
 */
function canonKeysDeep(v: unknown, ids: Map<string, number>): unknown {
  if (Array.isArray(v)) return v.map(x => canonKeysDeep(x, ids));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[canonIds(k, ids)] = canonKeysDeep(val, ids);
    }
    return out;
  }
  return v;
}

function report(e: unknown): void {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`[query-recorder] ${msg}`);
}

/**
 * The identity of the ENTITY being compiled, derived from SOURCE and REQUEST.
 *
 * # Why this replaces a hash of the compiled internals
 *
 * Identity (*which record is this*) and equality (*does this run still agree*)
 * are two distinct needs. Served by one mechanism — a `sha256` of the
 * canonicalised `(model, query, opts)` — the recorder has to canonicalise
 * per-run uuids **before it can key at all**, and changing the canonicaliser
 * re-keys the corpus.
 *
 * **Every component here is text a human wrote or a literal the caller passed.**
 * Nothing in it is canonicalised, so the normaliser can change underneath it.
 *
 * # The unit is the ENTITY, not the model
 *
 * Malloy compiles several kinds of thing: query, persist-build, partial-query,
 * virtual-map. And the source is not always in the model — **many cases carry
 * an inline `structRef`**, where the source travels inside the query. So the
 * entity is resolved rather than named:
 *
 *   - inline `sql_select` -> its `selectStr`
 *   - inline `table`      -> its `tablePath`
 *   - a NAMED ref         -> resolved through `contents` to that source's own
 *     `selectStr`/`tablePath`, because **a name is not an identity when a model
 *     is rebuilt with a different source under the same name** — which is
 *     exactly what `persist.spec.ts`'s `makeBuildId` tests are about.
 *
 * Each component — spec, source, test, entity, query name, kind, and opts with
 * given names AND values — separates cases the earlier ones do not.
 *
 * The given values matter: dropping `resolvedGivens` wholesale as *"not
 * canonicalisation-free"* would merge cases, and given values are uuid-free —
 * they are literals the test supplied, like `["CA","NY","TX"]`. The GivenID's
 * minted model-URL half is dropped; the given NAME and its VALUE are kept.
 */
function compileKind(opts: unknown): string {
  const o = (opts ?? {}) as Record<string, unknown>;
  if (o['buildManifest']) return 'persist-build';
  if (o['isPartialQuery']) return 'partial';
  if (o['virtualMap']) return 'virtual';
  return 'query';
}

function shortHash(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 12);
}

/**
 * A source's TEXT identity, descending through the ones that wrap another.
 *
 * `sql_select` and `table` carry their own text — `selectStr`, `tablePath`.
 * **A `query_source` carries neither**: it is the source Malloy builds from a
 * query, and `query-source.ts` gives it a minted `QuerySource-<uuid>` name
 * because the text named nothing. Its identity is the query it wraps, so this
 * descends rather than giving up and flattening to `kind:query_source`.
 *
 * `depth` is bounded because a wrapped query can wrap another; 8 is far past
 * anything in the corpus and stops a cycle from hanging the recorder.
 */
function sourceTextId(def: unknown, depth = 0): string | undefined {
  const d = def as {
    selectStr?: unknown;
    tablePath?: unknown;
    query?: {structRef?: unknown};
    type?: unknown;
  } | null;
  if (typeof d?.selectStr === 'string') return 'sql:' + shortHash(d.selectStr);
  if (typeof d?.tablePath === 'string') return 'table:' + d.tablePath;
  if (depth < 8 && d?.query) {
    const inner = sourceTextId(d.query.structRef, depth + 1);
    if (inner !== undefined) return `qsrc(${inner})`;
  }
  return undefined;
  // **It stops at the base source, deliberately.** Hashing the wrapped query's
  // pipeline would descend into raw IR, whose `location.url`s are real per-run
  // values at this seam — so the "identity" would churn between runs, which is
  // the exact disease this key exists to cure. In `diamond dependency pattern
  // with extended sources` both `query_source`s resolve to
  // `table:malloytest.flights` with field names `carrier,flight_count` —
  // identical, so **a pipeline hash would not separate them either**.
}

function entityId(modelDef: unknown, query: unknown): string {
  const ref = (query as {structRef?: unknown} | null)?.structRef;
  if (typeof ref === 'string') {
    const contents = (modelDef as {contents?: Record<string, unknown>} | null)?.contents;
    const resolved = contents?.[ref];
    const text = sourceTextId(resolved);
    return text === undefined ? `named:${ref}` : `named:${ref}:${text}`;
  }
  const text = sourceTextId(ref);
  if (text !== undefined) return text;
  return 'kind:' + String((ref as {type?: unknown} | null)?.type ?? '?');
}

/** `opts`, minus the one part of it that carries a minted id. */
function requestId(opts: unknown): string {
  const o = {...((opts ?? {}) as Record<string, unknown>)};
  const rg = o['resolvedGivens'];
  delete o['resolvedGivens'];
  let givens = '';
  if (rg) {
    const pairs: [unknown, unknown][] = Array.isArray(rg)
      ? (rg as [unknown, unknown][])
      : Object.entries(rg as Record<string, unknown>);
    givens =
      'G[' +
      pairs
        // `given/<len>:<NAME>,<len>:<model url>` — keep the NAME, drop the URL.
        .map(
          ([id, val]) =>
            String(id).replace(/,\d+:.*$/, '') + '=' + shortHash(JSON.stringify(val))
        )
        .sort()
        .join(',') +
      ']';
  }
  return givens + shortHash(JSON.stringify(o));
}

/**
 * `baseKey -> (canonicalised input -> ordinal)`, for the last-resort tiebreaker.
 *
 * # Why an ordinal, and why it is allocated by CONTENT
 *
 * Some cases are **irreducible from source text**:
 * `makeBuildId different sourceID` is two anonymous queries in one test against
 * one inline `table` source, and `diamond dependency pattern` is two
 * `query_source`s that both resolve to `table:malloytest.flights` with
 * identical field names. Nothing a human wrote separates either pair, and the
 * generator refuses on any collision — *"an input that does not determine its
 * answer means the key is missing a field."*
 *
 * **Allocated by canonicalised input, not by a bare counter**, and that is what
 * keeps the dedup thirty lines below working: an identical repeat hashes to the
 * ordinal it already had, produces the same key, and `seen` drops it. A bare
 * counter would give the repeat a fresh ordinal and record it twice.
 *
 * **`0` is omitted from the key**, so a test that later grows a second distinct
 * call does not move the first one's identity.
 *
 * The map is per worker, which is sound because jest gives a spec file to one
 * worker and the ordinal is scoped to a `(spec, test)` key.
 */
const ordinals = new Map<string, Map<string, number>>();

function ordinalFor(baseKey: string, inputHash: string): number {
  let m = ordinals.get(baseKey);
  if (m === undefined) {
    m = new Map();
    ordinals.set(baseKey, m);
  }
  let n = m.get(inputHash);
  if (n === undefined) {
    n = m.size;
    m.set(inputHash, n);
  }
  return n;
}

/** Calls seen this process, key -> sql, so an identical repeat is dropped. */
const seen = new Map<string, string>();

let skippedNoSql = 0;

/**
 * How many calls produced no SQL and so are not in the corpus.
 *
 * **Printed even at zero by the generator**, not merely when non-zero.
 * A counter that is silent at zero cannot distinguish "nothing happened" from
 * "nothing ran".
 */
export function skippedNoSqlCount(): number {
  return skippedNoSql;
}

/**
 * The canonicalised input and its key — **everything the corpus keys on, and
 * nothing it answers with.**
 *
 * Split out of `record()` so `query-substitute.ts` can key the *live* calls the
 * same way. Note that some corpus cases come from `corpus/nested/*.malloy`,
 * which upstream's jest suite never compiles, so the live calls can only
 * collapse into the rest.
 *
 * **A second key function would make that a different claim rather than a
 * checkable one.** Same argument as `substituteQuerySQL`'s sorted
 * `resolvedGivens`: the corpus and this seam must not be able to disagree about
 * how an input is spelled.
 *
 * The `ids` map comes back because `record()` must canonicalise the **answer**
 * with the same one — a uuid appearing in both the input and the SQL has to
 * become the same `<uuid-N>` in both.
 */
export function canonicalInput(
  modelDef: unknown,
  query: unknown,
  opts: unknown,
  dialect: string,
  dialectObj?: {sqlNowExpr?: () => string},
  // `compileQuery`'s third argument, which reaches `loadQuery` as
  // `emitFinalStage`. **Recorded only when it is FALSE**, i.e. when it differs
  // from the default -- see the field in `input` below.
  finalize?: boolean
): {ids: Map<string, number>; input: Record<string, unknown>; key: string} {
  // One `ids` map per record, shared by every field of it, so a synthetic id
  // that appears in both the model and the query canonicalises to the same
  // number in both. A given id embeds the model URL, and a value canonicalised
  // in one place and not the other misses its reference.
  const ids = new Map<string, number>();
  const input = {
    // Values, then keys -- `canonVolatile` walks only the first.
    model: canonKeysDeep(canonVolatile(modelDef, ids), ids),
    query: canonKeysDeep(canonVolatile(query, ids), ids),
    opts: canonKeysDeep(answerDetermining(opts, ids), ids),
    dialect,
    nowExpr: dialectObj?.sqlNowExpr?.(),
    // **`finalize: false`, and ONLY when false.**
    //
    // `compileQuery(query, opts, finalize = true)` passes it to `loadQuery` as
    // `emitFinalStage`, and it decides whether postgres wraps the result in
    // `SELECT row_to_json(finalStage)`. It is a sibling argument rather than a
    // `prepareResultOptions` key, so `answerDetermining` never sees it --
    // without this, a case with no wrapper is **indistinguishable from the
    // ones that do get the wrapper**.
    //
    // **Absent means the default**, which is the same convention `opts` uses
    // and is what keeps every existing key stable: recording `true` explicitly
    // would rekey every case, and a rekey is what the expression generator
    // cannot see.
    ...(finalize === false ? {finalize: false} : {}),
  };
  const key = createHash('sha256')
    .update(JSON.stringify(input))
    .digest('hex')
    .slice(0, 16);
  return {ids, input, key};
}

/**
 * `uuidv5` of the Malloy text this `ModelDef` was parsed from, if any.
 *
 * The join is **`ModelDef.modelID`**, against what `MalloyTranslator.update()`
 * noted. `mkModelID(url)` returns the model's URL, or `"internal <uuid>"` with
 * a space for a URL-less model — an illegal URL, so a synthetic id can never
 * collide with a real one and simply misses the registry.
 *
 * # It is NOT `ModelDef.name`, and the record cannot tell you that
 *
 * `name` is the empty string on **every recorded case**. And `modelID` is invisible in the
 * corpus for a second reason: `canonVolatile` drops object keys matching
 * `/(^|[a-z])(ID|Id)$/`, so `modelID` never reaches a record at all. **Both
 * halves of the join are absent from the artifact the join is for** — the raw
 * `ModelDef` here still has it, which is why this reads the argument rather
 * than anything canonicalised.
 *
 * Returns `undefined` rather than throwing or substituting: a model with no
 * recorded text is a fact worth recording, not an error.
 */
/**
 * **The model's own compile URL, when it is a real one.**
 *
 * A canonicalised url is not recorded: `internal://loadModel/<uuid>` is what
 * the crate mints for itself, so recording it would hand the producer an input
 * that says nothing and make nearly every case differ for no gain. The test is the
 * uuid shape, which is the same one `rust-contents.js` already applies to the
 * closure's last entry.
 */
function modelUrlOf(modelDef: unknown): string | undefined {
  const url = (modelDef as {modelID?: unknown} | null)?.modelID;
  if (typeof url !== 'string' || url === '') return undefined;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-/.test(url)) return undefined;
  return url;
}

function sourceHashOf(modelDef: unknown): string | undefined {
  const url = (modelDef as {modelID?: unknown} | null)?.modelID;
  const text = sourceTextFor(typeof url === 'string' ? url : undefined);
  return text === undefined ? undefined : generateHash(text);
}

/**
 * **The source TEXT, beside its hash — fork-only, provenance.**
 *
 * `sourceHashOf` has the text in hand and keeps only a hash of it, so the
 * corpus records WHICH Malloy source a case came from and never WHAT IT SAID.
 * That is fine for a seam that takes **IR** as input: the IR→SQL seam scores
 * against `query-sql.json`'s upstream cases directly, which is how it gets
 * upstream's table-heavy inputs for free.
 *
 * **`source → IR` is a seam whose input is TEXT**, so without the text it could
 * re-parse only our own models and none of upstream's. The other half of the
 * problem is solved already: the record is its own schema server, because
 * `TestTranslator`'s `compileSQL` / `tables` / `urls` / `connectionDialects`
 * answers are all sitting in the recorded `ModelDef` for the same text. The
 * text is the only missing ingredient.
 *
 * Emitted per record; `gen_query_corpus.js` DEDUPES it into a top-level
 * `sourceTexts` table keyed by the same hash, so each distinct text is stored
 * once rather than once per case.
 */
function sourceTextOf(modelDef: unknown): string | undefined {
  const url = (modelDef as {modelID?: unknown} | null)?.modelID;
  return sourceTextFor(typeof url === 'string' ? url : undefined);
}


/**
 * One entry of the compile closure.
 *
 * `edge` is present only on a DIRECT predecessor of the model being recorded --
 * absent means "reached transitively", which is a third state and not a
 * synonym for either kind. `extendChain` is true when the entry is reachable
 * from the model by extend edges alone.
 */
interface ClosureEntry {
  url: string;
  text: string;
  hash: string;
  edge?: 'extend' | 'import';
  extendChain?: boolean;
  /**
   * **This entry's own `inheritsFrom`, canonicalised** — the DAG edge, not the
   * order. `edge` is the direct edge *from the model being recorded*, so
   * ancestor-to-ancestor edges are in no other field, and a consumer rebuilding
   * `modelAnnotations` would have to infer them from the topological order.
   * **That inference is sometimes wrong** — `composite_sources.spec.ts`'s
   * *composite with parameters in separate file* extends a base AND imports
   * `http://foo.malloy/`, so its last entry inherits from both and no
   * position-based rule can say so. Recorded rather than derived.
   */
  inheritsFrom?: string[];
}

/**
 * **The COMPILE CLOSURE — every text this `ModelDef` was built from, in
 * dependency order.**
 *
 * # The defect it closes
 *
 * `sourceHashOf` resolves `modelDef.modelID`, and for a great many upstream
 * tests that url is the QUERY's, not the model's. In `api/stateless.spec.ts`,
 * most recorded cases carry a `contents` key their recorded text never
 * declares:
 *
 * ```text
 *   modelID    internal://query/9ca30972-…
 *   source     "run: flights -> { group_by: carrier }"      <- declares nothing
 *   contents   { flights: … }                                <- from ANOTHER text
 * ```
 *
 * Without the closure such models are excluded from scoring, most of them with
 * no candidate text anywhere in `sourceTexts`.
 *
 * # Why the registry alone will not do
 *
 * `allSources()` is process-global and first-write-wins by design, so in a jest
 * worker it accumulates every text of every test that ran before this one — a
 * `file://base.malloy` belonging to a different test can sit beside the two
 * that matter. **A superset is not a closure.**
 *
 * # `modelAnnotations` already IS the closure
 *
 * Its docstring says so: *"this model plus everything it imported or extended
 * (the whole closure) … `inheritsFrom`, the DAG of edges, extend-base prepended
 * as `import₀`"*. For the case above it holds exactly two entries and not
 * `base.malloy`:
 *
 * ```text
 *   file://test.malloy               inheritsFrom []
 *   internal://query/9ca30972-…      inheritsFrom ["file://test.malloy"]
 * ```
 *
 * So the closure is a topological walk of that DAG, with the text for each url
 * taken from the registry. **Dependencies first**, because the consumer builds
 * them in order: the last entry is the model `contents` belongs to, and every
 * earlier one is a namespace it was compiled against.
 *
 * # It does NOT replace `sourceHash`
 *
 * `sourceHash` stays exactly as it is — key one way, add provenance beside it,
 * move no key. A consumer that only wants the model's
 * own text is unaffected; one that needs to REPRODUCE `contents` reads this.
 *
 * Returns `undefined` when there is nothing to say — no annotations, or a
 * single entry that is just `modelID` itself, which `source` already carries.
 */
/**
 * **Which paths in this `ModelDef` share ONE OBJECT — fork-only, ref-ness.**
 *
 * # Why
 *
 * Upstream back-mutates by ALIASING: a `source: x is q` shares `q`'s
 * `outputStruct.fields` array (`source_def_utils.ts:81`), a `run:` refinement
 * writes through the stored view's `outputStruct` (`refine-utils.ts:101`).
 * The record is serialised JSON, so two equal arrays and one shared array
 * write identical bytes. The groups say which recorded paths were one object
 * at record time, so a consumer that relies on object identity (the
 * queryList/runtime phase) has a recorded answer instead of a divergence
 * nobody can see.
 *
 * # What is recorded, and what is deliberately not
 *
 * - Walked from the RAW `modelDef` (like `sourceHashOf`) — canonicalisation
 *   rebuilds the tree and destroys identity.
 * - Only the structural roots: `contents`, `queryList`, `references`.
 *   `modelAnnotations` keys are per-run urls, and a path through them would
 *   be byte-unstable across regens.
 * - LOCATION-shaped objects are skipped (`{url, range}`, `{start, end}`,
 *   `{line, character}`): upstream shares location objects everywhere, the
 *   sharing is meaningless, and it would swamp the groups that matter.
 * - A group whose path carries a uuid is dropped for the same
 *   byte-stability reason. Paths and groups are sorted, so a regen diffs
 *   clean when nothing moved.
 */
const UUIDISH = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function aliasGroupsOf(modelDef: unknown): string[][] | undefined {
  const md = modelDef as Record<string, unknown> | null;
  if (!md || typeof md !== 'object') return undefined;
  const paths = new Map<object, string[]>();
  const locationish = (o: object): boolean => {
    if (Array.isArray(o)) return false;
    const ks = Object.keys(o).sort().join(',');
    return (
      ks === 'range,url' || ks === 'end,start' || ks === 'character,line'
    );
  };
  const walk = (o: unknown, p: string): void => {
    if (o === null || typeof o !== 'object') return;
    const seen = paths.get(o as object);
    if (seen) {
      seen.push(p);
      return;
    }
    paths.set(o as object, [p]);
    if (Array.isArray(o)) {
      o.forEach((v, i) => walk(v, `${p}[${i}]`));
      return;
    }
    for (const k of Object.keys(o)) walk((o as Record<string, unknown>)[k], `${p}.${k}`);
  };
  for (const root of ['contents', 'queryList', 'references']) {
    if (root in md) walk(md[root], `$.${root}`);
  }
  const groups: string[][] = [];
  for (const [obj, ps] of paths) {
    if (ps.length < 2) continue;
    if (locationish(obj)) continue;
    if (ps.some(x => UUIDISH.test(x))) continue;
    groups.push([...ps].sort());
  }
  groups.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return groups.length ? groups : undefined;
}

/**
 * The compile closure, with its urls in the **model's own uuid namespace**.
 *
 * # Why `ids` is a parameter
 *
 * `modelAnnotations` and `sourceRegistry` are keyed by url, and
 * `canonicalInput` has already rewritten those keys to `<uuid-N>` by the time
 * this runs. A closure stored with **raw** urls would be a disjoint namespace,
 * and the mapping between them would exist nowhere: `<uuid-0>` in an
 * annotation key means *the first distinct uuid the recorder saw walking this
 * model*, and nothing records which raw uuid that was.
 *
 * Sharing `ids` makes an annotation key and a closure url the same string.
 * **It is additive**: `canonIds` replaces only the uuid half of an
 * `internal://…` or `QuerySource-` carrier, so closure urls that are real
 * paths pass through byte for byte.
 *
 * **No key moves.** `identityKey` and `canonicalInput`'s hash are both computed
 * before this is called, over `input` alone, and the closure is attached beside
 * them the way `spec` and `sourceHash` are.
 */
function closureOf(
  modelDef: unknown,
  ids: Map<string, number>
): Array<ClosureEntry> | undefined {
  const ann = (modelDef as {modelAnnotations?: Record<string, {inheritsFrom?: string[]}>} | null)
    ?.modelAnnotations;
  if (!ann || typeof ann !== 'object') return undefined;
  const urls = Object.keys(ann);
  if (urls.length < 2) return undefined;
  const selfID = (modelDef as {modelID?: unknown} | null)?.modelID;
  const self = typeof selfID === 'string' ? selfID : undefined;

  // **Topological, and cycle-safe by construction.** `visiting` breaks a cycle
  // rather than recursing forever: upstream refuses import cycles, so one here
  // would be a recorder bug, and a recorder that hangs is worse than one that
  // records a shorter closure.
  const order: string[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();
  const visit = (u: string): void => {
    if (done.has(u) || visiting.has(u)) return;
    visiting.add(u);
    for (const p of ann[u]?.inheritsFrom ?? []) if (ann[p]) visit(p);
    visiting.delete(u);
    done.add(u);
    order.push(u);
  };
  for (const u of urls) visit(u);

  // **The hash travels with the text**, because `gen_query_corpus.js` dedupes
  // these into the same `sourceTexts` table `sourceHash` keys, and it has no
  // `uuidv5` of its own. Two spellings of one identity would drift.
  //
  // **The EDGE KIND, which is the whole reason this is not just a list of
  // urls.** `inheritsFrom` distinguishes the extend base from the imports and
  // the flat order does not, so a consumer that has only the order has to
  // guess -- and the oracle's guess was a regex that reads `import "x"` and
  // not `import { a } from "x"`. `edge` is the DIRECT edge from
  // this model; `extendChain` is the transitive question, reachable from this
  // model by extend edges only. They are not the same question and the corpus
  // records both so a consumer never has to derive one from the other.
  const direct = new Set(self ? ann[self]?.inheritsFrom ?? [] : []);
  const extendReachable = new Set<string>();
  if (self) {
    const walk = (u: string): void => {
      for (const p of ann[u]?.inheritsFrom ?? []) {
        if (!ann[p] || extendReachable.has(p)) continue;
        if (!isExtendEdge(u, p)) continue;
        extendReachable.add(p);
        walk(p);
      }
    };
    walk(self);
  }

  const out: Array<ClosureEntry> = [];
  for (const u of order) {
    const text = sourceTextFor(u);
    if (text === undefined) continue;
    // **The url is canonicalised and the LOOKUP is not.** `sourceTextFor` and
    // `ann` are keyed by the raw url, so `u` has to stay raw right up to here;
    // only the value that leaves this function is numbered.
    const e: ClosureEntry = {url: canonIds(u, ids), text, hash: generateHash(text)};
    // **Canonicalised with the same map as the key**, so an `inheritsFrom`
    // entry and the closure url it names are one string. Omitted when empty —
    // the roots carry `[]` and an absent field says the same thing for less.
    const inh = ann[u]?.inheritsFrom ?? [];
    if (inh.length) e.inheritsFrom = inh.map(x => canonIds(x, ids));
    if (self !== undefined && u !== self && direct.has(u)) {
      e.edge = isExtendEdge(self, u) ? 'extend' : 'import';
    }
    if (extendReachable.has(u)) e.extendChain = true;
    out.push(e);
  }
  return out.length ? out : undefined;
}

/**
 * **The identity, exported so there is exactly one of it.**
 *
 * `query-substitute.ts` puts the live seam's distinct inputs in the same key
 * space as `corpus/query-sql.json`, under a comment that is the reason this is
 * exported rather than reimplemented: *"the whole point of the distinct count is
 * that it is comparable to `corpus/query-sql.json`, and two key functions cannot
 * be compared, only believed."*
 *
 * It was already sharing one — `canonicalInput().key` — and when that stopped
 * being the identity, `check_query_stats.js` said so on all three dialects
 * within the hour: *"the live key set is not the corpus's `malloy` subset:
 * 1029 live-only, 1093 corpus-only … the two are no longer keyed the same way,
 * and that would make every comparison between them meaningless."* The check
 * exists for exactly this and it earned its place.
 */
export function identityKey(
  modelDef: unknown,
  query: unknown,
  opts: unknown,
  dialect: string,
  canonicalisedInput: unknown
): string {
  const spec = currentSpec();
  const test = currentTestName();
  const runner = process.env['MALLOY_CORPUS_SOURCE'] ? 'run_ours' : 'jest';
  const baseKey =
    `${runner}:${spec ?? '?'}#${test ?? ''}:` +
    shortHash(
      [
        compileKind(opts),
        sourceHashOf(modelDef) ?? 'no-source',
        entityId(modelDef, query),
        String((query as {name?: unknown} | null)?.name ?? ''),
        requestId(opts),
        dialect,
      ].join('::')
    );
  const n = ordinalFor(baseKey, shortHash(JSON.stringify(canonicalisedInput)));
  return n === 0 ? baseKey : `${baseKey}~${n}`;
}

/**
 * **THE TERMINAL MODEL FOR A URL, stashed at `Model` construction — fork-only.**
 *
 * `record()` runs inside `compileQuery`, once per QUERY, with the model **as it
 * stands at that moment**. A `##! experimental.persistence` model materialises
 * its `#@ persist` sources lazily, and a `conn.sql("… %{ q } …")` source cannot
 * get a schema until the interpolated query has compiled — so an early
 * `compileQuery` genuinely sees a partial model, and the suites in question
 * never compile a query late enough for the tail to exist. Compiling such a
 * text through `malloy.Runtime` and reading the FINAL `contents` gives names a
 * mid-compile snapshot lacks:
 *
 * ```text
 *   FINAL [flights,sql_source]        SNAPSHOT [flights]
 *   FINAL [flights,carrier_stats,wrapper]
 *                                     SNAPSHOT [flights,carrier_stats]
 * ```
 *
 * A consumer reads a record as *what upstream produces for this text*, so a
 * mid-compile snapshot would hand it a prefix.
 *
 * **`Model`'s constructor is the hook** because a `Model` is only built from a
 * COMPLETED translation. Keyed by `modelID` (the url), and the entry with the
 * most `contents` wins — a later translation of the same url can only add.
 *
 * **Off unless the corpus var is set**, like everything else in this file.
 */
const terminalModels = new Map<string, unknown>();

function contentsOf(md: unknown): Record<string, unknown> | undefined {
  const c = (md as {contents?: Record<string, unknown>} | null)?.contents;
  return c && typeof c === 'object' ? c : undefined;
}

function contentsSize(md: unknown): number {
  const c = contentsOf(md);
  return c ? Object.keys(c).length : -1;
}

/**
 * **Is `later` the SAME MODEL as `earlier`, further along?**
 *
 * A `modelID` is not unique per translation: `import "test://model1.malloy"`
 * can be shared by unrelated models, and taking the largest `contents` at a
 * url can attach one model's sources to models that declare none of them — so
 * the recorded TEXT would not be the text `contents` was compiled from, a
 * substitution a size test cannot see.
 *
 * **A later translation of the same model can only ADD.** So containment is the
 * predicate and size is only the tie-break inside it: every name the earlier
 * model had must still be there, and there must be at least one more.
 */
function isLaterSameModel(earlier: unknown, later: unknown): boolean {
  const a = contentsOf(earlier);
  const b = contentsOf(later);
  if (!a || !b) return false;
  const ak = Object.keys(a);
  return ak.length < Object.keys(b).length && ak.every(k => k in b);
}

/**
 * **THE STASH KEY IS THE URL *AND THE TEXT*, and this is the third guard.**
 *
 * A url is not an identity. `stateless.spec.ts` compiles every one of its cases
 * as `model_url: 'file://test.malloy'`, so one url carries a dozen unrelated
 * models — and a text that declares `flights` and `sql_source` could come back
 * holding a sibling test's `[flights_base, flights]`.
 *
 * ```text
 *   guard 1  largest contents at this url     an IMPORT's model can win
 *   guard 2  + containment                    a SIBLING TEST's can win
 *   guard 3  + the text's own hash            this
 * ```
 *
 * **Containment is necessary and not sufficient**: `[flights]` is a subset of
 * `[flights_base, flights]`, so a different model at a shared url passes a test
 * meant to ask *is this the same model, later*. `sourceHashOf` answers that
 * question.
 */
function stashKey(modelDef: unknown): string | undefined {
  const url = (modelDef as {modelID?: unknown} | null)?.modelID;
  if (typeof url !== 'string' || !url) return undefined;
  const text = sourceHashOf(modelDef);
  return text === undefined ? undefined : `${url}\u0000${text}`;
}

export function noteModel(modelDef: unknown): void {
  if (!process.env[CORPUS_VAR]) return;
  try {
    const url = stashKey(modelDef);
    if (url === undefined) return;
    const seen = terminalModels.get(url);
    if (seen === undefined || contentsSize(modelDef) > contentsSize(seen)) {
      terminalModels.set(url, modelDef);
    }
    // **AND THE RECORDS ALREADY WRITTEN ARE REWRITTEN**, which is the half
    // `terminalOr` structurally cannot reach — see `PendingCall`.
    replayFor(url, terminalModels.get(url));
    // The stash keeps the largest; `terminalOr` decides whether it MAY be used.
    // Two tests, because "biggest at this url" and "the same model, later" are
    // different questions and only the second is the one being asked.
  } catch {
    // Fail SAFE. Losing the stash costs a prefix; throwing costs the record.
  }
}

/**
 * The model to RECORD for this call — the terminal one when it is strictly
 * larger, and the caller's otherwise.
 *
 * **CONTAINMENT, not size.** A `modelID` is not unique across the models this
 * stash sees, and `contentsSize` alone can attach one model's sources to
 * models that declare none of them, so the recorded TEXT would not be the text
 * `contents` was compiled from. See `isLaterSameModel`.
 *
 * An `import` does NOT build a `Model` for the imported file: `noteModel` fires
 * for the IMPORTING url only. **A `Model` is a RUNTIME object and an imported
 * module is compiled by the TRANSLATOR without becoming one**, so the terminal
 * `contents` for an imported url reaches this hook only because `compile.ts`
 * notes the newly translated dependencies. The source of url collision is a
 * shared url across unrelated models, which `stashKey` documents.
 * `terminal-model-hook.spec.ts` asserts this.
 */
function terminalOr(modelDef: unknown): unknown {
  try {
    const url = stashKey(modelDef);
    if (url === undefined) return modelDef;
    const seen = terminalModels.get(url);
    return seen !== undefined && isLaterSameModel(modelDef, seen) ? seen : modelDef;
  } catch {
    return modelDef;
  }
}

/**
 * **THE CALLS WHOSE MODEL WAS NOT YET TERMINAL, kept so they can be RE-EMITTED.**
 *
 * `terminalOr` can only help a record written AFTER the terminal `Model` was
 * constructed, and **a model whose every `compileQuery` runs before translation
 * finishes has no such record.** The stash alone fixes only a model whose test
 * compiles again afterwards; a model with exactly one record has it written
 * before the thing it describes exists.
 *
 * So the record is RE-EMITTED with the terminal model. **Nothing downstream
 * needs new logic**: `groupModels`, `registryCase` and `compare_ours_ir.js` all
 * take the snapshot with the most `contents`, so a second complete record is
 * picked over the first by rules that already exist.
 *
 * A re-emission carries the ORIGINAL call's `spec`/`test`/`site`, because those
 * identify the `compileQuery` that happened; the replay is a second write of
 * one call, not a second call.
 */
interface PendingCall {
  modelDef: unknown;
  query: unknown;
  opts: unknown;
  dialect: string;
  sql: string;
  dialectObj?: {sqlNowExpr?: () => string};
  finalize?: boolean;
  identity: RecordIdentity;
}

interface RecordIdentity {
  spec?: string;
  test?: string;
  site?: string;
}

/**
 * **Capped per url.** A model with more than this many `compileQuery` calls has
 * plenty of snapshots already — the whole defect is the model with ONE — and an
 * uncapped map would hold a `ModelDef` reference per call for the life of the
 * worker.
 */
const PENDING_CAP = 8;
const pending = new Map<string, PendingCall[]>();
let replaying = false;

/** The same key the stash uses — see `stashKey`. */
function pendingUrlOf(modelDef: unknown): string | undefined {
  return stashKey(modelDef);
}

/** Re-emit every buffered call at `url` that the terminal model supersedes. */
function replayFor(url: string, terminal: unknown): void {
  const list = pending.get(url);
  if (!list || !list.length) return;
  const due = list.filter(c => isLaterSameModel(c.modelDef, terminal));
  if (!due.length) return;
  // **Cleared BEFORE the replay**, so a re-entrant `record()` cannot loop even
  // if the `replaying` guard were ever bypassed.
  pending.set(url, []);
  replaying = true;
  try {
    for (const c of due) {
      writeRecord(
        c.modelDef,
        c.query,
        c.opts,
        c.dialect,
        c.sql,
        c.dialectObj,
        c.finalize,
        c.identity
      );
    }
  } finally {
    replaying = false;
  }
}

export function record(
  modelDef: unknown,
  query: unknown,
  opts: unknown,
  dialect: string,
  sql: string | undefined,
  // Structural, to avoid an import cycle -- `expr-recorder.ts` takes the same
  // shape for the same reason.
  dialectObj?: {sqlNowExpr?: () => string},
  finalize?: boolean
): void {
  if (!process.env[CORPUS_VAR]) return;
  writeRecord(modelDef, query, opts, dialect, sql, dialectObj, finalize);
}

/**
 * One record written. `identity` is supplied only by a REPLAY — see
 * `PendingCall` — where the spec, test and call site belong to the original
 * `compileQuery` and not to the `Model` construction that triggered the rewrite.
 */
function writeRecord(
  modelDef: unknown,
  query: unknown,
  opts: unknown,
  dialect: string,
  sql: string | undefined,
  dialectObj?: {sqlNowExpr?: () => string},
  finalize?: boolean,
  identity?: RecordIdentity
): void {
  try {
    if (!sql) {
      skippedNoSql++;
      appendSkip();
      return;
    }
    // **THE TERMINAL MODEL, not the one this call happened to hold** — see
    // `noteModel`. A record is read as *what upstream produces for this text*,
    // and mid-compile it is a prefix of that.
    //
    // **HOISTED, because every fact recorded ABOUT the model must be about the
    // SAME object the content came from.** Inlined into `canonicalInput` alone,
    // `persistWalk` below would ask `hasPersistWalk` about the CALLER's model
    // while the `sourceRegistry` in the record came from this one — wrong on
    // exactly the `rewritten` records, since a replay writes the terminal
    // model.
    const recordedModel = terminalOr(modelDef);
    // `canonicalInput` still shapes the record's CONTENT — the canonicalised
    // model, query and opts. **Its `key` is no longer the identity**; see
    // `entityId` above for why, and what replaced it.
    const {ids, input} = canonicalInput(
      recordedModel,
      query,
      opts,
      dialect,
      dialectObj,
      finalize
    );
    // **The answer is canonicalised AFTER the input and with the same `ids`.**
    // Order is load-bearing: `ids` numbers uuids in encounter order, so walking
    // the SQL first would renumber the input and move every key in the corpus.
    // **`spec` is attached HERE, outside `canonicalInput`**, which is what
    // keeps it out of the key — the key is a hash of `input` and this is not
    // part of it. See the field's docstring: the same query from two spec files
    // is one case.
    // Hoisted because `currentCallSite` needs it: the site is only meaningful
    // as a frame INSIDE the spec being run, so the spec has to be known first.
    const spec = identity ? identity.spec : currentSpec();
    const test = identity ? identity.test : currentTestName();
    // **The runner, not the suite.** `ours`/`malloy`/`publisher` is derived by
    // the generator from which capture directory a record came out of and can
    // span two projects; the RUNNER is single-valued and known right here.
    // A prefix so a human can see WHERE a case came from without a second
    // lookup — and it makes the harnesses disjoint by construction rather than
    // by observation.
    const runner = process.env['MALLOY_CORPUS_SOURCE'] ? 'run_ours' : 'jest';
    // ONE key function, exported above. See `identityKey`.
    const key = identityKey(modelDef, query, opts, dialect, input);
    const rec: Omit<RawQueryRecord, 'key'> = {
      ...(input as Omit<RawQueryRecord, 'key' | 'sql'>),
      sql: canonVolatile(sql, ids) as string,
      spec,
      // **Alongside `spec`, and outside `canonicalInput` for the same reason.**
      // The key is a hash of `input`; this is not part of it, so no existing
      // key moves. Read from the RAW `modelDef`, not the canonicalised one —
      // `canonVolatile` has already rewritten `name` to `<uuid-N>` in `input`,
      // and the registry is keyed by the real URL.
      sourceHash: sourceHashOf(modelDef),
      source: sourceTextOf(modelDef),
      // **Provenance, beside the hash and outside the key.**
      // See `closureOf`: the texts `contents` was actually built from, which
      // for most upstream cases is NOT the one `sourceHash` names.
      closure: closureOf(modelDef, ids),
      // **Ref-ness, beside the values** — which recorded paths were ONE
      // object at record time, which the serialised values cannot show; see
      // `aliasGroupsOf`.
      aliasGroups: aliasGroupsOf(modelDef),
      // **Did a persistence walk run against this ModelDef?**
      // `sourceRegistry`'s `persist` key is a LAZY CACHE `isPersistent` writes
      // into the registry entry, and `findPersistentDependencies` is its only
      // caller. So the key's presence is a fact about the HOST's call
      // sequence, and **it is not a function of the model text**: cases with
      // identical `entries` and identical `opts` can differ in persist keys.
      //
      // Recorded outside `canonicalInput` for the same reason as `spec` and
      // `sourceHash` — the key is a hash of `input`, so adding this moves no
      // existing key. **Omitted when false**, so most cases carry nothing.
      //
      // **ASKED OF `recordedModel`, NOT OF THE CALLER'S.** A REPLAY records the
      // terminal model, so the registry in the record and the model this flag
      // describes must be the same object or the flag explains data it did not
      // come from — and the crate gates on this flag.
      //
      // The hoist alone is NOT enough: `hasPersistWalk` is derived from the
      // registry, because no object identity survives the copy. See
      // `hasPersistWalk`.
      ...(hasPersistWalk(recordedModel) ? {persistWalk: true as const} : {}),
      // **A REWRITE, not a second call.** Set only on a replay (see
      // `PendingCall`): the same `compileQuery` written again with the terminal
      // model. The live stats run records ONE key per call — the original's —
      // so without this flag the rewritten key reads to
      // `check_query_stats.js` as *a recorded case NO ROW RUNS*, which is what
      // that check exists to catch and is not what this is.
      //
      // Outside `canonicalInput` for the same reason as `spec`, `sourceHash`
      // and `persistWalk`: the key is a hash of `input`, so adding it moves no
      // existing key.
      ...(identity ? {rewritten: true as const} : {}),
      ...(modelUrlOf(modelDef) !== undefined
        ? {modelUrl: modelUrlOf(modelDef) as string}
        : {}),
      test,
      site: identity ? identity.site : currentCallSite(spec),
    };

    const prior = seen.get(key);
    if (prior !== undefined && prior === rec.sql) return;
    seen.set(key, rec.sql);
    // **The schema answers, once each, as their own lines.** They are not part
    // of the record and must not be: a `ModelDef`'s schemas are shared by every
    // case that compiled against it, and writing them per record would write
    // the same `flights` structure a thousand times. `takeNewSchemas()` drains,
    // so each answer is emitted by whichever record happens to follow it and
    // never again. `gen_query_corpus.js` partitions them back out on `kind`.
    appendSchemas();
    append({key, ...rec});
    // **BUFFERED FOR REPLAY, with the model this call actually held.** See
    // `PendingCall`: a model whose every `compileQuery` runs before translation
    // finishes has no later record for `terminalOr` to correct, so the record
    // is written again when the terminal `Model` arrives.
    if (!replaying) {
      const url = pendingUrlOf(modelDef);
      if (url !== undefined) {
        const list = pending.get(url) ?? [];
        if (list.length < PENDING_CAP) {
          list.push({
            modelDef,
            query,
            opts,
            dialect,
            sql,
            dialectObj,
            finalize,
            identity: {spec, test, site: rec.site},
          });
          pending.set(url, list);
        }
      }
    }
  } catch (e) {
    report(e);
  }
}

function writeLine(obj: unknown): void {
  const fs = require('fs');
  const path = require('path');
  const dir = process.env[CORPUS_VAR] as string;
  fs.mkdirSync(dir, {recursive: true});
  // Keyed by pid AND `JEST_WORKER_ID`: jest gives each test file a fresh module
  // registry while pid and worker stay put, and it recycles worker pids.
  const name = `${process.pid}.${process.env['JEST_WORKER_ID'] ?? '0'}.jsonl`;
  fs.appendFileSync(path.join(dir, name), JSON.stringify(obj) + '\n');
}

function appendSkip(): void {
  try {
    writeLine({skip: 'no-sql'});
  } catch (e) {
    report(e);
  }
}

/**
 * Emit every schema answer noted since the last record, one line each.
 *
 * The line is `{kind: 'schema', schemaKind, ref, def}` — a discriminated shape,
 * because `readDir` in `tools/lib/capture.js` hands a generator every line of
 * every `.jsonl` in the directory and a bare extra field would reach
 * `gen_query_corpus.js` as a malformed case rather than as a new kind.
 */
function appendSchemas(): void {
  try {
    for (const s of takeNewSchemas()) {
      writeLine({kind: 'schema', schemaKind: s.kind, ref: s.ref, def: s.def});
    }
  } catch (e) {
    report(e);
  }
}

function append(rec: RawQueryRecord): void {
  try {
    writeLine(rec);
  } catch (e) {
    report(e);
  }
}
