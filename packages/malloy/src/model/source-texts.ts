/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * **Fork-only.** The Malloy SOURCE TEXT of every model a translator was given,
 * keyed by the URL that becomes `ModelDef.name`.
 *
 * # Why this exists
 *
 * `query-recorder.ts` records at `compileQuery`, which is handed a `ModelDef`
 * and a `Query` — the IR, never the text it came from. Without this file a
 * record could say *which spec file* produced it (`spec`) and never *which
 * Malloy source*, and the only identity available would be a hash of the
 * compiled internals — which is why the recorder must canonicalise per-run
 * uuids before keying: an un-normalised `QuerySource-<uuid>` moves records
 * between two identical runs.
 *
 * **The text is available at one funnel.** Every
 * `new MalloyTranslator(url, importURL, {urls: {[url]: source}})` is handed
 * exactly this map, and `MalloyTranslator.update()` is the single funnel:
 * the constructor passes the root model's preload through it, and
 * `compile.ts:463` passes each resolved IMPORT through it too. One hook there
 * sees both.
 *
 * # Why it is a leaf with no imports
 *
 * `lang/parse-malloy.ts` calls this. `lang/` must not gain an edge into the
 * module graph under `model/` or `api/` — `api/foundation/compile.ts` already
 * imports `lang/`, so a `lang → model → api` edge would close a cycle. This
 * file imports nothing at all, which makes that impossible rather than
 * unlikely. The hashing lives in `query-recorder.ts`, which is already inside
 * `model/` and can reach `./utils`.
 *
 * # Bounded, and silent when nothing is recording
 *
 * `noteSources` is a no-op unless one of the identity variables is set, so a
 * normal compile pays a couple of `process.env` reads per `update()` and stores
 * nothing.
 */

/**
 * The variables that mean *somebody is going to ask for an identity*.
 *
 * Duplicated rather than imported: importing would give this file the
 * dependency its docstring exists to prevent, and a string constant cannot
 * drift into a cycle.
 *
 * # Why the STATS variable is here too
 *
 * `MALLOY_QUERY_CORPUS` is set when the corpus is being *recorded*.
 * `MALLOY_RUST_QUERY_STATS` is set when the live seam is counting its distinct
 * inputs — and both derive the SAME identity, which includes the model's
 * source hash. Gated on the corpus variable alone, the live seam would see an
 * empty registry and key every case as `no-source`: a key set the same size as
 * the corpus's and disjoint from it, which makes every comparison between them
 * meaningless (`check_query_stats.js` fails on it). **An identity that depends
 * on recording being switched on is not an identity.**
 */
const IDENTITY_VARS = [
  'MALLOY_QUERY_CORPUS',
  'MALLOY_RUST_QUERY_STATS',
  // **The `source -> IR` seam needs `url -> text` too, and must not keep its
  // own.** `modelAnnotations` is one entry per closure member and each entry's
  // notes come from that member's TEXT; the extend base's text is not in the
  // translator's `importZone`, so the seam has to recover it from what the
  // host handed over earlier.
  //
  // **A private `Map<url, text>` in `ast-substitute.ts` would be unsafe.**
  // First-write-wins with NO SCOPE is exactly the mispairing this module's
  // header documents — divergent texts for one shared URL at scope `''` — and a
  // wrong text does not miss, it computes a confident wrong annotation map.
  // `sourceTextFor`'s third arm returns `undefined` instead, which is the
  // honest bucket.
  //
  // So the seam turns this store ON rather than growing a second one.
  'MALLOY_RUST_AST',
];

function wanted(): boolean {
  for (const v of IDENTITY_VARS) if (process.env[v]) return true;
  return false;
}

/**
 * The jest test currently running, or `''` outside one.
 *
 * **Duplicated from `provenance.ts` rather than imported**, the same argument
 * as `IDENTITY_VARS` two screens up: importing would give this leaf the
 * dependency its docstring exists to prevent, and an accessor over a global
 * cannot drift into a cycle. `''` (not `undefined`) so a non-jest recording
 * run (`run_ours`) has one well-defined scope rather than an invented name.
 */
function currentScope(): string {
  try {
    const g = globalThis as {
      expect?: {getState?: () => {currentTestName?: string} | undefined};
    };
    const n = g.expect?.getState?.()?.currentTestName;
    return typeof n === 'string' ? n : '';
  } catch {
    return '';
  }
}

/**
 * `url -> (test scope -> the Malloy source text the translator was given)`.
 *
 * Unbounded within a process **by design**: a recording run is a jest worker
 * or a `run_ours` loop, both of which exit. It is never populated when the
 * corpus variable is unset, so a long-lived runtime never fills it.
 *
 * # Why the TEST is in the key — the pairing defect
 *
 * A process-global `url -> text`, first write wins, would apply
 * per-translator reasoning at per-worker scope. Upstream's api and composite
 * suites share one URL across tests whose contents differ
 * (`file://test.malloy` serves eleven models; `http://foo.malloy/` serves
 * two), so the second test's text would be DISCARDED and its closure edge
 * later hashed against the FIRST test's text: `differing` keys the port can
 * never move, invisible to the name-level detector by construction. The
 * recorder separates LOCATION identity from hash identity everywhere else —
 * `spec`, `test`, the call site — and this registry must not key on content
 * location alone.
 *
 * **First write wins WITHIN a scope** — the root preload and a self-import
 * resolve to one URL in one compile, and the first is what the parse used.
 * Across scopes the writes coexist.
 *
 * # The residue, precisely — and what actually guards it
 *
 * Scope `''` is every OUT-OF-TEST compile: `beforeAll`, and **module
 * registration**, because this constructor-time note fires when a spec builds
 * translators at `describe` time. `composite-field-usage.spec.ts` writes many
 * divergent texts for one shared URL at scope `''`; the first wins and the
 * rest are discarded.
 * The class stays dead for two reasons, neither of them "no such writes
 * exist": no suite MINTS a record (reaches compileQuery) at scope `''`, and a
 * test-scoped read over divergent scope-`''` texts falls to `sourceTextFor`'s
 * third arm (`undefined`, the honest bucket) rather than mispairing. The
 * first reason is a live-by-absence property nothing watches — a
 * `beforeAll(async () => runtime…run())` anywhere would silently mint
 * scope-`''` records against first-write-wins texts. A watcher would count
 * records minted at scope `''` and pin the count at 0.
 */
const sources = new Map<string, Map<string, string>>();

/**
 * Note every `url -> source` a translator was handed, under the running test.
 */
export function noteSources(urls: Record<string, string> | undefined): void {
  if (!wanted()) return;
  if (!urls) return;
  const scope = currentScope();
  for (const url of Object.keys(urls)) {
    const text = urls[url];
    if (typeof text !== 'string') continue;
    let byScope = sources.get(url);
    if (!byScope) {
      byScope = new Map<string, string>();
      sources.set(url, byScope);
    }
    if (!byScope.has(scope)) byScope.set(scope, text);
  }
}

/**
 * The source text recorded for a URL, or `undefined` if none was seen.
 *
 * Resolution, in order — and the third arm is the honest one:
 *
 * 1. the text THIS test's compile was given for the URL;
 * 2. failing that, the url's text if every scope agrees on ONE — a compile in
 *    a `beforeAll` (scope `''`) read back inside a test must keep resolving,
 *    and an unambiguous URL cannot be mispaired;
 * 3. failing that, `undefined`. A shared URL with divergent texts and no
 *    scoped hit is exactly the pairing defect above, and an absent text is a
 *    `not-in-sourceTexts` bucket the compare reports honestly, where a wrong
 *    text is an unfixable `differing` nobody can see into.
 */
export function sourceTextFor(url: string | undefined): string | undefined {
  if (typeof url !== 'string') return undefined;
  const byScope = sources.get(url);
  if (!byScope) return undefined;
  const scoped = byScope.get(currentScope());
  if (scoped !== undefined) return scoped;
  const distinct = new Set(byScope.values());
  return distinct.size === 1 ? distinct.values().next().value : undefined;
}

/**
 * **Every schema ANSWER the translator was told, fork-only.**
 *
 * # Why the answer and not the request
 *
 * Shimming the connection — `fetchSchemaForSQLStruct` / `fetchSchemaForTables`
 * on `BaseConnection`, which every real dialect extends — **would miss the API
 * suites entirely.** `packages/malloy/src/api/*.spec.ts`
 * pre-supplies schemas through `compiler_needs.table_schemas` and constructs no
 * connection at all; `stateless.spec.ts` is 26 tests of exactly that shape.
 *
 * `MalloyTranslator.update()` is downstream of both — `compile.ts:544` pushes a
 * connection's `fetchSchemaForSQLStruct` answer through it, `compile.ts:581`
 * pushes `fetchSchemaForTables`, and a spec's hand-written `compiler_needs` goes
 * through the same call. **Recording a connection records what a connection was
 * asked. Recording here records what the COMPILER was told**, which is the thing
 * the crate has to reproduce.
 *
 * # Why the corpus needs it at all
 *
 * `schemasFor()` in the oracle serves a model's schema out of its own recorded
 * `contents` — the record is its own schema server. That works only for
 * entries that REACH `contents`. An interpolating `conn.sql("… %{ x }")` whose
 * entry is missing from the snapshot has no server, and the crate refuses it
 * as a HARNESS gap. The compiler was told that schema, so it is kept here.
 *
 * Keyed exactly as the translator keys its zones, so a consumer needs no second
 * spelling: tables by `connectionName:tablePath`, SQL by the `sqlKey` the
 * compiler already built (`connection:selectStr`).
 */
const schemas = new Map<string, {kind: 'table' | 'sql'; ref: string; def: unknown}>();

/**
 * Note every schema answer reaching the translator.
 *
 * **First write wins**, like `noteSources`: a zone is updated once per answer
 * and a re-ask returns the same structure. No-op unless a corpus is recording.
 */
export function noteSchemas(
  tables: Record<string, unknown> | undefined,
  compileSQL: Record<string, unknown> | undefined
): void {
  if (!wanted()) return;
  const take = (kind: 'table' | 'sql', m: Record<string, unknown> | undefined) => {
    if (!m) return;
    for (const ref of Object.keys(m)) {
      const k = kind + ':' + ref;
      if (!schemas.has(k)) schemas.set(k, {kind, ref, def: m[ref]});
    }
  };
  take('table', tables);
  take('sql', compileSQL);
}

/**
 * The schema answers noted since the last call, and mark them taken.
 *
 * **Drained rather than dumped**, because the registry is process-global and a
 * recorder that wrote all of it per record would write O(n^2) bytes. The caller
 * emits each answer once, as its own line.
 */
const emitted = new Set<string>();

export function takeNewSchemas(): Array<{kind: string; ref: string; def: unknown}> {
  const out: Array<{kind: string; ref: string; def: unknown}> = [];
  for (const [k, v] of schemas) {
    if (emitted.has(k)) continue;
    emitted.add(k);
    out.push(v);
  }
  return out;
}

/** How many schema answers this process has seen. Diagnostics only. */
export function notedSchemaCount(): number {
  return schemas.size;
}

/** How many `(url, test)` texts this process has seen. Diagnostics only. */
export function notedSourceCount(): number {
  let n = 0;
  for (const byScope of sources.values()) n += byScope.size;
  return n;
}

/**
 * **Which closure edges are EXTENDS rather than IMPORTS, fork-only.**
 *
 * # The defect
 *
 * `ModelAnnotationEntry.inheritsFrom` is *"direct import/extend predecessors,
 * extend-base prepended as `import₀`"* — the DAG has the edge kinds, and
 * `query-recorder.ts:closureOf()` flattens them away. Without this record the
 * oracle has to guess, and a regex over the model's own text reads
 * `import "x"` and not `import { a } from "x"`, so a braced import's file is
 * fed back in as an extend base.
 *
 * # Why POSITION cannot carry it
 *
 * `initModelDef` registers the base before any `import` runs, so
 * `inheritsFrom[0]` is the extend base **only when there is one**; with no base
 * it is the first import. Deriving the discriminator from position is the same
 * defect one level down.
 *
 * # Why the EDGE and not the model
 *
 * The obvious spelling — *"remember that `base.malloy` is an extend base"* —
 * is wrong here, and `closureOf`'s own docstring says why: a process-global
 * registry is a superset, not a closure. `ModelID` is the translator's
 * `sourceURL`, so in one jest worker the same url can be an extend base in one
 * compile and an ordinary `import` in the next, and a url-keyed note would mark
 * it `extend` forever after.
 *
 * **So the recorded fact is the EDGE `child extends base`, not the node.**
 * The two-compile control in `selftest_extend_edges.js` is exactly this case:
 * url-keying fails it, edge-keying passes it.
 *
 * # And the complement is closed
 *
 * `contributeModelAnnotations` has exactly two callers — `initModelDef` (the
 * extend base) and `ImportStatement` (an import) — so `inheritsFrom` is
 * extends-plus-imports and recording the extends gives the imports for free.
 * A dead registry therefore reads as *"everything was imported"*, which empties
 * `closureBases` for every scored model at once. That is a loud failure, not
 * a silent one, and it is the reason the complement is safe to take.
 */
const extendEdges = new Set<string>();

const edgeKey = (child: string, base: string) => child + ' ' + base;

/**
 * Note that `child` was compiled as an EXTENSION of `base`.
 *
 * Called from `parse-malloy.ts` beside `doc.initModelDef(extendingModel)` —
 * the one place in the pipeline that knows a compile has an extend base and
 * which model it is. Idempotent: the translator re-enters that step once per
 * `Need` round trip, and `initModelDef` itself is guarded by `didInitModel`.
 */
export function noteExtendBase(
  child: string | undefined,
  base: string | undefined
): void {
  if (!wanted()) return;
  if (!child || !base) return;
  if (typeof child !== 'string' || typeof base !== 'string') return;
  extendEdges.add(edgeKey(child, base));
}

/** Was `base` the extend base of `child`, rather than one of its imports? */
export function isExtendEdge(child: string, base: string): boolean {
  return extendEdges.has(edgeKey(child, base));
}

/** How many extend edges this process has seen. Diagnostics only. */
export function notedExtendEdgeCount(): number {
  return extendEdges.size;
}
