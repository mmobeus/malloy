/*
 * Fork-only. Substitute the Rust `source -> IR` compiler for upstream's.
 *
 * Copyright contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * `MALLOY_RUST_AST=1` — ask `malloy-ast` for this model's `ModelDef` fields,
 * and **use its answer** when it has one.
 *
 * # Why this exists
 *
 * `compare_upstream_ir.js` measures the `source -> IR` seam by REPLAYING
 * recorded compiles and comparing: an internal seam judged by our own oracle.
 * The other seams substitute into upstream's own suites and let upstream's
 * assertions judge them; this hook does the same for this one.
 *
 * One `astContents` call returns all seven SCORED `ModelDef` fields, and the
 * other three recorded keys are translator bookkeeping that `parse-malloy.ts`
 * spreads in itself, immediately below the seam this file hooks.
 *
 * # The need loop is ALREADY OVER when this runs, and that is the whole trick
 *
 * The need loop's answers must come from the LIVE host, not a recording. That
 * does not take a shim running its own loop against the running translator.
 * `doc.compile()` returns EITHER `needs` OR a `modelDef`,
 * and this hook is on the second branch — so by the time it is called **the
 * translator has already resolved every schema, dialect and import the model
 * asked for**. They are sitting in its four `Zone`s. The shim reads them and
 * answers the crate's needs from that, and **never performs I/O**: a need the
 * live zones cannot answer is a REFUSAL, not a fetch. A shim that fetched
 * would change the host's behaviour, which is the one thing a substitution
 * must not do.
 *
 * # Built from the VALUES, not the zone keys
 *
 * `schemaZone` keys are `connection:canonicalPath` and `sqlQueryZone`'s are the
 * translator's own; the crate wants `{tables: {conn: {path: def}}, sql: {conn:
 * {selectStr: def}}}`. This builds that from each entry's OWN `connection`,
 * `tablePath` and `selectStr` — which is exactly what `ours_ir.js`'s
 * `schemasFor` walk keys on. **One spelling of the pairing**: keying off the
 * zone's key format would be a second description of it, checked against the
 * first by nothing.
 *
 * # THE REMOVAL CRITERION FOR THIS SHIM
 *
 * This seam exists to prove one thing: **that upstream's own assertions still
 * hold when a `ModelDef`'s seven scored fields are this port's.** It comes down
 * when there is no TypeScript `doc.compile()` left to substitute FOR — that is,
 * when the crate is the compiler rather than a second opinion about it. Until
 * then it is the only evidence from upstream's own assertions this seam has,
 * because everything else measuring `source -> IR` is a replay against
 * recordings.
 *
 * **It does NOT come down when it goes green.** Green here is the port's goal,
 * not the scaffolding's end: a seam that passes is the one you most want left
 * wired, because that is what keeps it passing.
 *
 * Stated because `rust-core.ts` states its own and says why — *scaffolding
 * without a removal criterion is just infrastructure with a bad name*.
 *
 * # WHEN THIS JOINS THE ACCEPTANCE GATE, AND WHY IT HAS NOT
 *
 * A seam added to the substitution belongs in the acceptance gate, or the
 * gate's name outgrows what it runs. **This one does not belong there yet.**
 * With `MALLOY_RUST_AST_STRICT=1` and no fault, tests still fail on the duckdb
 * row because the crate declines compiles the suite makes, and a gate that is
 * red in its normal state is a gate somebody turns off.
 *
 * **The join condition is one number: the STRICT baseline reaches 0** on a row,
 * which says exactly *the crate never declines a compile upstream makes and
 * never disagrees fatally with one*. That is the burn-down, and it is a better
 * target than the oracle's percentage because it is the thing the gate needs.
 *
 * # The counter is the point, not decoration
 *
 * A substitution with no count is a gate that asserts nothing;
 * `query-substitute.ts` says the same. A gate can stay green over a compiler
 * that throws on every call when nobody reads the counter beside the failures.
 */

const ENABLE_VAR = 'MALLOY_RUST_AST';
const PATH_VAR = 'MALLOY_RUST_AST_PATH';
const STRICT_VAR = 'MALLOY_RUST_AST_STRICT';
const STATS_VAR = 'MALLOY_RUST_AST_STATS';
const FAULT_VAR = 'MALLOY_RUST_AST_FAULT';
/**
 * **`MALLOY_RUST_AST_DRIVE=1` — the crate DRIVES the compile.** With it set,
 * the host's compile loop (`api/foundation/compile.ts`) runs the crate's need
 * loop FIRST, answering each need through upstream's own fetchers — the URL
 * reader, the connection lookup, `fetchSchemaForTables`,
 * `fetchSchemaForSQLStruct` — and only then runs the TypeScript translator,
 * which becomes the ORACLE. `astSubstitute`, at the end of the translator's
 * loop, serves the DRIVE answer for that (url, text) rather than re-deriving
 * one from the translator's zones. Requires `MALLOY_RUST_AST`; inert without
 * it. **The counter is the point**: `tally.drive` says how many compiles were
 * driven, what each asked for, how many rounds it took against how many the
 * translator took, and how many answers at the seam came from the drive against
 * how many fell back to the live zones — a driver that silently falls back is
 * what the negative control (`rootFallback` under STRICT) makes red.
 */
export const DRIVE_VAR = 'MALLOY_RUST_AST_DRIVE';
// fork-only: the extending model's `##!` annotations are the flags a driven compile inherits
import {Annotations} from '../api/foundation/annotation';
import {getModelAnnotations} from './annotation_utils';
// fork-only: the drive derives the same inputs the replay path derives
import {isSourceDef, mkSafeRecord} from './malloy_types';
import {getDialects} from '../dialect';
import type {LiveInputs} from './live-inputs';
import {importsCompileOverBase, noteImportsOverBase} from './live-inputs';
import {liveFunctions} from './functions-live';
export type {LiveInputs};
export {importsCompileOverBase, noteImportsOverBase};
/**
 * **`MALLOY_RUST_AST_DIAG=1` — the crate's diagnostics become `problems`.**
 * Off by default and separate from STRICT, because until the message port
 * lands it fails most error-asserting tests, and the pinned CI rows must keep
 * measuring what they measure.
 */
export const DIAG_VAR = 'MALLOY_RUST_AST_DIAG';

/** What the crate said about a model's problems, for the translator to apply. */
export type CrateProblems =
  /** The crate rejected: these are its diagnostics, in upstream's shape. */
  | {kind: 'rejected'; diagnostics: unknown[]}
  /**
   * The crate answered — and these are its WARNINGS, in upstream's shape,
   * empty when it raised none. An answer must carry them: otherwise a warning
   * on a compile that succeeded never crosses, and the reference's own warning
   * stands in the log, credited to the seam under `MALLOY_RUST_AST_DIAG`.
   */
  | {
      kind: 'answered';
      diagnostics: unknown[];
      /**
       * **The queries the crate SKIPPED on this answer**: a skip is the crate
       * not building a query, so an answer that carries one has not judged that
       * query's errors. Absent when nothing was skipped.
       */
      skips?: string[];
    };

/**
 * **`MALLOY_RUST_AST_DIAG`: the marker for an answer that skipped a query of a
 * model upstream REJECTED.** The crate said nothing of the query it did not
 * build, so emptying upstream's log served a model for a text the language
 * rejects, and keeping it would credit the crate with upstream's detection. One
 * marker error fails both kinds of test, as `rust-diag-tainted` does.
 * `undefined` when the answer skipped nothing.
 */
export function skippedMarker(
  p: CrateProblems
): {code: string; severity: 'error'; message: string} | undefined {
  if (p.kind !== 'answered' || !p.skips || p.skips.length === 0) {
    return undefined;
  }
  return {
    code: 'rust-diag-skipped',
    severity: 'error',
    message: `MALLOY_RUST_AST_DIAG: upstream rejected a model, and the crate answered with ${
      p.skips.length
    } quer${p.skips.length === 1 ? 'y' : 'ies'} skipped: ${p.skips[0].slice(
      0,
      200
    )}`,
  };
}
/**
 * **`MALLOY_RUST_AST_DUMP=<dir>` — both `ModelDef`s, per model, for offline
 * classification.**
 *
 * The question this exists for: when a substituted run fails a test, is our IR
 * actually WRONG, or is it right and something downstream cannot read the shape
 * we hand it? Raw equality cannot answer that — uuids and locations differ every
 * run — and the canonicaliser that can (`recorderCanon`, `reindexUuids`) lives
 * in `alumen/tools/lib/ours_ir.js`.
 *
 * **So this dumps and does not decide.** Reimplementing the oracle's
 * normalisation here would be a second description of it, checked against the
 * first by nothing — which is the disease `provenance.ts` was extracted to kill.
 * `classify_ast_seam.js` reads these and applies the ONE spelling.
 */
const DUMP_VAR = 'MALLOY_RUST_AST_DUMP';

/**
 * **`MALLOY_RUST_AST_CENSUS=1` — the crate reports the constructs each document
 * uses beside its answer**, as the envelope's `census` list, for the construct
 * census. Unset sends no `census` key, so the crate's input is unchanged.
 * Nothing in the shim reads the list; the replay's producer collects it.
 */
const CENSUS_VAR = 'MALLOY_RUST_AST_CENSUS';

function withCensus(schemas: Obj): Obj {
  if (process.env[CENSUS_VAR]) schemas['census'] = true;
  return schemas;
}

/** The six fields the crate emits and `compare_upstream_ir.js` scores. */
const SCORED = [
  'contents',
  'exports',
  'sourceRegistry',
  'queryList',
  'modelAnnotations',
  'givens',
  // **The import tree.** The crate emits it from the imports it resolved; a
  // served (cached) child's own subtree is the host's and is spliced in
  // (`spliceCachedDependencies`).
  'dependencies',
] as const;

/**
 * **Fault injection — the twin of `rust-core.ts`'s `coreFault` and
 * `query-substitute.ts`'s `queryFault`.** `corrupt` serves an answer that is
 * structurally valid and wrong; `throw` refuses every call.
 *
 * All three seams carry it so their reach is measured the SAME way and the
 * numbers can go in one table — `seam_sensitivity.py` reads exactly this.
 */
function astFault(): string | undefined {
  return process.env[FAULT_VAR] || undefined;
}

/**
 * **A `throw` fault waits for a TEST.** A suite whose `describe` body
 * translates a model (`expressions.spec.ts`) reaches the seam at COLLECTION
 * time; a fault thrown there makes jest report the whole suite as *failed to
 * run*, so none of its tests appear on the `throw` side (`p2_gap.py`'s
 * `holes`). The fault is a per-TEST question — *does this test route through
 * the seam?* — so it is applied only while a test is running. Jest's
 * `expect.getState().currentTestName` is defined exactly then; outside jest
 * there is no `expect`, and the fault always applies (the replay and the
 * streams are not test bodies).
 *
 * Pure, so the spec can hand it the three states.
 */
export function faultDeferredAtSetup(
  state: {currentTestName?: string} | undefined
): boolean {
  return state !== undefined && state.currentTestName === undefined;
}

function jestState(): {currentTestName?: string} | undefined {
  const g = globalThis as {
    expect?: {getState?: () => {currentTestName?: string}};
  };
  return g.expect?.getState?.();
}

interface RustAst {
  astContents(
    src: string,
    dialect: string,
    schemasJson: string,
    siblingsJson: string,
    extendingJson: string,
    /** `{declaringUrl?, closure?, declared?, persistWalk?, options?}` —
     * the crate refuses an unknown key. */
    provenanceJson: string
  ): string;
}

let mod: RustAst | null | undefined;

function load(): RustAst | null {
  if (mod !== undefined) return mod;
  if (!process.env[ENABLE_VAR]) {
    mod = null;
    return mod;
  }
  try {
    const path = require('path');
    const dir =
      process.env[PATH_VAR] ??
      (process.env['MALLOY_RS']
        ? path.join(process.env['MALLOY_RS'], 'crates/malloy-ast-wasm/pkg')
        : path.resolve(__dirname, '../../../../../alumen/crates/malloy-ast-wasm/pkg'));
    mod = require(dir) as RustAst;
  } catch (e) {
    // **A loader that fails silently** lets the suite go green having
    // substituted nothing. Fail loudly.
    throw new Error(
      `${ENABLE_VAR} is set but the Rust ast compiler could not be loaded: ` +
        `${e instanceof Error ? e.message : String(e)}\n` +
        'Build it with: wasm-pack build crates/malloy-ast-wasm --target nodejs'
    );
  }
  return mod;
}

/** The drive counter — see `DRIVE_VAR`. Every field is a count. */
export interface DriveTally {
  /** Compiles the host asked the crate to drive. */
  compiles: number;
  answered: number;
  declined: number;
  threw: number;
  /**
   * Compiles the host DECLARED it could not drive — the hook found no text.
   * The pre-parsed branch reads its translator's own zone, so on the duckdb
   * row this should read 0; a non-zero names a new branch.
   */
  notDriven: number;
  /**
   * Compiles the hook did not drive because the text is EMPTY — the replay
   * path declines these as `no-source`, so they are counted here rather than
   * under `compiles`, and the two paths score one population.
   */
  emptyText: number;
  /** Crate rounds across driven compiles; the host's translator rounds beside it. */
  rounds: number;
  upstreamRounds: number;
  needs: {
    url: number;
    /** Of the `url` needs, those the host's model cache answered (no file read). */
    urlCached: number;
    connectionDialect: number;
    tableSchema: number;
    sqlSchema: number;
    unanswerable: number;
  };
  /** At the seam: answers taken from the drive. */
  servedFromDrive: number;
  /** A CHILD translation (an import) re-derived from the live zones — counted, never red. */
  childFallback: number;
  /**
   * A CHILD translation served from the ROOT's drive — the crate compiled that
   * import inside the root's compile and handed it back under `translated`. The
   * translator's own child compile then asks the seam, and the seam answers
   * from here rather than from the zones.
   */
  servedChildFromDrive: number;
  /**
   * A ROOT translation whose host loop is a TEST FIXTURE — the `core` row's
   * `TestTranslator`, which seeds its zones in its constructor and whose tests
   * answer each need by hand; it never enters `compile.ts`, so there is no
   * moment before the translator's first round at which a drive could run.
   * Declared by OBJECT at construction; the crate's need loop then runs against
   * the fixture's zones at the seam — the translator's order, not the drive's,
   * and this counter says so. STRICT still reds a root that is neither driven,
   * declared, nor a fixture.
   */
  fixtureDriven: number;
  /**
   * A ROOT translation whose host loop is the CALLER — the stable API
   * (`api/core.ts`), a stateless protocol that hands its needs back to whoever
   * called it. There is no fetcher inside the library to drive against, so the
   * crate's need loop runs against the zones at the seam, as for a fixture.
   * The `asynchronous` API, which holds fetchers, IS driven (`compiles`).
   */
  callerDriven: number;
  /**
   * A ROOT translation that reached the seam with no drive answer and was not
   * declared undriven: the driver silently fell back. Under STRICT this
   * throws; counted either way.
   */
  rootFallback: number;
}

export interface Tally {
  drive: DriveTally;
  /** The Rust answered and its fields were used. */
  served: number;
  /**
   * The Rust declined by name on a model **upstream compiled** — a real gap.
   * Under STRICT this throws.
   */
  refused: number;
  /**
   * The Rust declined on a model **upstream also rejected** — AGREEMENT.
   *
   * **Counted, never thrown.** `malloy-core` asserts that bad input errors, so
   * on that row a refusal is usually the crate being right, and STRICT would
   * score those as failures. **This is a separate bucket rather than a wider
   * exemption**: bypassing a refusal with a warning is a silent green, so the
   * count has to stay visible and only the THROW goes away.
   */
  agreed: number;
  /** Both answered and disagreed on a scored field. **Never acceptable.** */
  mismatched: number;
  /** Calls seen while disabled, or before a payload could be built. */
  notAsked: number;
}

const freshDrive = (): DriveTally => ({
  compiles: 0,
  answered: 0,
  declined: 0,
  threw: 0,
  notDriven: 0,
  emptyText: 0,
  rounds: 0,
  upstreamRounds: 0,
  needs: {
    url: 0,
    urlCached: 0,
    connectionDialect: 0,
    tableSchema: 0,
    sqlSchema: 0,
    unanswerable: 0,
  },
  servedFromDrive: 0,
  childFallback: 0,
  servedChildFromDrive: 0,
  fixtureDriven: 0,
  callerDriven: 0,
  rootFallback: 0,
});
const tally: Tally = {
  drive: freshDrive(),
  served: 0,
  refused: 0,
  agreed: 0,
  mismatched: 0,
  notAsked: 0,
};
const reasons = new Map<string, number>();
const examples: string[] = [];
/** Distinct model URLs served, unioned by the reader — never summed. */
const keys = new Set<string>();

/**
 * Unique to this *module instance*, not this process — jest gives each test
 * file a fresh module registry while pid and worker id stay put, so a file
 * keyed by pid alone would have each test file clobber the last. Mirrors
 * `query-substitute.ts`, which mirrors `graph-check.ts`.
 */
const INSTANCE = `${process.pid}.${process.env['JEST_WORKER_ID'] ?? '0'}.${process.hrtime.bigint()}`;

function note(reason: string, example?: string): void {
  reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  if (example && examples.length < 20) examples.push(example);
}

function flush(): void {
  const dir = process.env[STATS_VAR];
  if (!dir) return;
  try {
    const fs = require('fs');
    const path = require('path');
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(
      path.join(dir, `${INSTANCE}.json`),
      JSON.stringify({
        tally,
        reasons: [...reasons.entries()],
        examples,
        keys: [...keys],
        // **Which mode produced this file.** Under STRICT the first refusal
        // throws, so a failing test makes no further calls and the totals are
        // smaller — a reader with no mode flag would add two populations.
        strict: !!process.env[STRICT_VAR],
        // **What the function layer had to work with.**
        functions: functionsProbe,
      })
    );
  } catch {
    // Statistics must never break a compile.
  }
}

export function stats(): Tally {
  return {...tally};
}

/**
 * **What a compile is given for functions, and what the probe says it was.**
 *
 * The crate resolves calls against its own registry. Under
 * `MALLOY_RUST_AST_FUNCTIONS=1` this seam sends the host's registry beside the
 * schemas as a CONTROL (`functions`, the compile dialect's table, and each other
 * connection dialect's under `#dialect:<name>`); the crate takes a sent table
 * as a floor and names the entries its own registry disagrees with in the
 * envelope's `functionsFloor`, which `noteFunctionsFloor` counts here. Unset,
 * no `functions` key is sent and the crate's own serves.
 *
 * Written to the stats file beside `tally`, to every dump beside `probe`, and
 * printed per row by `ast_seam_rows.py`. `floorCompiles` and `floor` are the
 * non-zero that makes the zero evidence: a run under the control that reads 0
 * is the host's registry and the crate's agreeing entry for entry.
 */
export interface FunctionsProbe {
  sent: 'host' | 'none';
  liveKeys: number;
  floorCompiles: number;
  floor: string[];
}
let functionsProbe: FunctionsProbe = {
  sent: 'none',
  liveKeys: 0,
  floorCompiles: 0,
  floor: [],
};
const FUNCTIONS_VAR = 'MALLOY_RUST_AST_FUNCTIONS';
/** Whether the host's registry is sent as the control. */
export function sendsFunctions(): boolean {
  return !!process.env[FUNCTIONS_VAR];
}
/** The probe after one table decision — for the fork-only spec. */
export function functionsProbeFor(dialect: string): FunctionsProbe {
  functionsTable(dialect, {});
  return {...functionsProbe, floor: [...functionsProbe.floor]};
}
/**
 * Count a crate envelope's `functionsFloor`: the entries of the sent table the
 * crate's own registry lacks or defines otherwise. Distinct, the first twenty.
 */
export function noteFunctionsFloor(answer: Obj): void {
  const f = answer['functionsFloor'];
  if (!Array.isArray(f) || f.length === 0) return;
  functionsProbe.floorCompiles++;
  for (const k of f) {
    if (
      typeof k === 'string' &&
      functionsProbe.floor.length < 20 &&
      !functionsProbe.floor.includes(k)
    ) {
      functionsProbe.floor.push(k);
    }
  }
}
/** The host's registry for `dialect`, and the probe says it was sent. */
function functionsFor(dialect: string): Obj {
  const live = liveFunctions(dialect);
  functionsProbe = {
    ...functionsProbe,
    sent: 'host',
    liveKeys: Object.keys(live).length,
  };
  return live;
}
/**
 * The function table a compile is sent: the host's as the control under the
 * switch, with each OTHER connection dialect's under `#dialect:<name>`; or
 * nothing, the crate's own registry serving, and the probe says so.
 */
function functionsTable(
  dialect: string,
  zone: Record<string, string>
): Obj | undefined {
  if (!sendsFunctions()) {
    functionsProbe = {...functionsProbe, sent: 'none', liveKeys: 0};
    return undefined;
  }
  return functionsSidecar(dialect, zone);
}

// **NO PRIVATE TEXT CACHE HERE — see `source-texts.ts`.** A `Map<url, text>`
// here would be first-write-wins with no test scope, which is the mispairing
// `source-texts.ts` was built to avoid, and a wrong text computes a confident
// wrong annotation map where a miss is honest. `MALLOY_RUST_AST` is in that
// module's `IDENTITY_VARS`, so the ONE store records for this seam; the seam
// does not read a base's text back by url (the base's annotations arrive as a
// map instead).

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Every distinct `dialect` the EXTEND BASE's own entries carry.
 *
 * `live.extending` is the base model's `contents` — a declaration map whose
 * source entries are structDefs, and a structDef carries the dialect its
 * connection reported. A model that declares no table and no `sql(…)` of its
 * own has an empty `seen` in `buildSchemas`, and on a multi-dialect row the env
 * fallback names nothing, so this is the only sender that knows.
 *
 * **Both levels**, because a `query_source` entry keeps its own dialect on the
 * inlined `structRef` rather than at the top.
 */
function extendingDialects(extending: unknown): string[] {
  if (!isObj(extending)) return [];
  const out = new Set<string>();
  for (const entry of Object.values(extending)) {
    if (!isObj(entry)) continue;
    const own = entry['dialect'];
    if (typeof own === 'string') out.add(own);
    const ref = entry['structRef'];
    if (isObj(ref) && typeof ref['dialect'] === 'string') {
      out.add(ref['dialect'] as string);
    }
  }
  return [...out].sort();
}

/**
 * `{tables, sql, dialects}` in the crate's shape, built from each def's OWN
 * `connection` / `tablePath` / `selectStr` — the same properties
 * `ours_ir.js`'s `schemasFor` walk keys on.
 */
/**
 * **THE COMPILING DIALECT, ONE FUNCTION FOR BOTH PATHS** — the replay's
 * `buildSchemas` and the drive's settled compile. The dialect comes from the
 * schemas SEEN, not from the DEFAULT connection: `multi_connection.spec.ts`'s
 * *postgres raw query* — a postgres `sql(…)` source under a duckdb default —
 * must not be served an answer compiled as duckdb. Order (the reasons are in
 * the blocks below and in `buildSchemas`): the sole dialect the schemas carry,
 * else the most frequent, else the runtime env, else the connection-dialect
 * zone's sole value, else the extend base's sole one. `undefined` when none of
 * those speaks.
 */
function chooseDialect(
  defs: unknown[],
  zone: Record<string, string>,
  extending: unknown
): string | undefined {
  const seen = new Set<string>();
  for (const def of defs) {
    if (isObj(def) && typeof def['dialect'] === 'string')
      seen.add(def['dialect']);
  }
  const RUNTIME_DIALECT: Record<string, string> = {duckdb_wasm: 'duckdb'};
  let dialect: string | undefined;
  if (seen.size === 1) {
    dialect = [...seen][0];
  } else if (seen.size > 1) {
    // The most frequent, because the crate's `dialect` is the DEFAULT for a
    // source that resolves no connection of its own.
    const freq = new Map<string, number>();
    for (const def of defs) {
      if (!isObj(def)) continue;
      const d = def['dialect'];
      if (typeof d === 'string') freq.set(d, (freq.get(d) ?? 0) + 1);
    }
    dialect = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  }
  if (!dialect) {
    // **BOTH SPELLINGS. Three of the five CI rows use the PLURAL.**
    //
    // `dialects.js` mirrors upstream's jobs, and they are not uniform:
    // `duckdb` and `duckdb_wasm` set `MALLOY_DATABASE`, while `core`,
    // `postgres` and `mysql` set `MALLOY_DATABASES` — a comma list. Reading
    // only the singular finds nothing on two of the five rows, and every model
    // whose schemas carry no dialect would refuse there, **reported as a port
    // gap.** A run with `MALLOY_DATABASE` set by hand does not show it.
    //
    // **A list of more than one names no single dialect**, so it decides
    // nothing rather than picking; `core` carries three and relies on its
    // schemas, which is right.
    const one = process.env['MALLOY_DATABASE'] || '';
    const many = (process.env['MALLOY_DATABASES'] || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const env = one || (many.length === 1 ? many[0] : '');
    dialect = env ? (RUNTIME_DIALECT[env] ?? env) : undefined;
  }
  if (!dialect) {
    // **A MODEL WHOSE SCHEMAS ALL ARRIVE THROUGH `extending` DECLARES NO
    // TABLE AND NO `sql(…)` OF ITS OWN**, so `seen` is empty — and on
    // `malloy-core`, a three-dialect row, the env names nothing either. The
    // dialect is still in this shim's own inputs, so a refusal there would be
    // the harness's gap, not the port's.
    //
    // **A SOLE value only, and NO tie-break.** Where `seen.size > 1` the block
    // above takes the most frequent, because those are the schemas this compile
    // actually loaded and frequency means something. Here it would not: a base
    // whose entries carry two dialects (`duckdb|postgres`) is a real ambiguity,
    // and picking one of them is inventing an answer. Such a compile keeps
    // refusing, and the refusal says which dialects it saw.
    //
    // The connection-dialect ZONE goes first because it is a statement about
    // THIS compile's connections; the base's `contents` is a statement about
    // the base. The order is a reading of what each input IS rather than a
    // tie-break.
    const zoneDialects = [...new Set(Object.values(zone ?? {}))].filter(
      d => typeof d === 'string' && d
    );
    if (zoneDialects.length === 1)
      dialect = RUNTIME_DIALECT[zoneDialects[0]] ?? zoneDialects[0];
  }
  if (!dialect) {
    const inherited = extendingDialects(extending);
    if (inherited.length === 1) {
      dialect = RUNTIME_DIALECT[inherited[0]] ?? inherited[0];
    }
  }
  return dialect;
}

/** The function registry for the compile dialect, plus `#dialect:<name>` for every OTHER connection dialect in the zone — one function for both paths. */
function functionsSidecar(dialect: string, zone: Record<string, string>): Obj {
  const RUNTIME_DIALECT: Record<string, string> = {duckdb_wasm: 'duckdb'};
  const fns: Obj = {...functionsFor(dialect)};
  for (const d of new Set(Object.values(zone))) {
    if (typeof d !== 'string' || !d) continue;
    const runtime = RUNTIME_DIALECT[d] ?? d;
    if (runtime === dialect) continue;
    fns[`#dialect:${d}`] = functionsFor(runtime);
  }
  return fns;
}

export function buildSchemas(live: LiveInputs): {
  schemas: Obj;
  dialect: string | undefined;
} {
  // Keyed by connection name and by path or text, all user text: null-prototype
  // records, so a connection named `__proto__` is a key and never reaches
  // Object.prototype through a nested write.
  const tables: Obj = mkSafeRecord<unknown>();
  const sql: Obj = mkSafeRecord<unknown>();
  const seen = new Set<string>();
  for (const def of live.tableDefs) {
    if (!isObj(def)) continue;
    const conn = String(def['connection'] ?? '');
    const p = def['tablePath'];
    if (typeof p !== 'string') continue;
    ((tables[conn] ??= mkSafeRecord<unknown>()) as Obj)[p] = def;
    if (typeof def['dialect'] === 'string') seen.add(def['dialect']);
  }
  // An alias's answer, under the name the text wrote.
  for (const a of live.tableAliases ?? []) {
    const by = tables[a.answeredBy];
    const def = isObj(by) ? by[a.tablePath] : undefined;
    if (def !== undefined)
      ((tables[a.connection] ??= mkSafeRecord<unknown>()) as Obj)[a.path] = def;
  }
  for (const def of live.sqlDefs) {
    if (!isObj(def)) continue;
    const conn = String(def['connection'] ?? '');
    const s = def['selectStr'];
    if (typeof s !== 'string') continue;
    ((sql[conn] ??= mkSafeRecord<unknown>()) as Obj)[s] = def;
    if (typeof def['dialect'] === 'string') seen.add(def['dialect']);
  }
  // **The compiling dialect. THE SCHEMAS ARE AUTHORITATIVE; THE ENV IS A
  // RUNTIME NAME.**
  //
  // Each recorded schema carries the dialect its connection reported, so when
  // they agree that IS the answer. `malloy-core` is a THREE-dialect row
  // (`duckdb,postgres,duckdb_wasm`), so a model's schemas routinely carry more
  // than one; `seen.size > 1` takes the most frequent rather than refusing. A
  // refusal whose reason is about the caller reads as a finding about the
  // subject, so this shim must not refuse where its own inputs hold the answer.
  //
  // `MALLOY_DATABASE` names the RUNTIME a CI row exercises, not a SQL dialect.
  // `duckdb_wasm` is a runtime whose dialect is `duckdb` — the corpus records
  // every one of its cases as `dialect: "duckdb"`, and there is no
  // `duckdb_wasm` dialect anywhere. And `malloy-core` sets `MALLOY_DATABASES`
  // (PLURAL, a list), so the singular is unset there entirely. The env is read
  // only when no schema carries a dialect, and only after being mapped through
  // the runtime -> dialect table.
  const dialect = chooseDialect(
    [...live.tableDefs, ...live.sqlDefs],
    live.dialects ?? {},
    live.extending
  );
  // Connection names are user text: a null-prototype record keeps `__proto__`
  // a connection rather than a prototype.
  const schemas: Obj = withCensus({
    tables,
    sql,
    dialects: Object.assign(mkSafeRecord<unknown>(), live.dialects),
  });
  if (dialect) {
    // **Each OTHER connection dialect's registry, under `#dialect:<name>`.**
    // Upstream looks a function up in the SOURCE's dialect namespace
    // (`expr-func.ts:120`), and this table is the compile's; `to_timestamp` on
    // a BigQuery source is `function-not-found` upstream and would be found in
    // duckdb's table without these entries. Keyed by the connection
    // map's own value, which is what the crate reads a stage's dialect from.
    // Sent as the control alone; the crate's own registry serves otherwise.
    const fns = functionsTable(dialect, live.dialects ?? {});
    if (fns) schemas['functions'] = fns;
  }
  // **The base's exports, beside the function sidecar.** Absent when this
  // compile extends nothing, and an absent key leaves the crate's old
  // behaviour intact.
  if (live.extendingExports)
    schemas['extendingExports'] = live.extendingExports;
  if (live.extendingRegistry)
    schemas['extendingRegistry'] = live.extendingRegistry;
  if (live.extendingAnnotations)
    schemas['extendingAnnotations'] = live.extendingAnnotations;
  if (live.extendingGivens) schemas['extendingGivens'] = live.extendingGivens;
  if (live.importsAlone) schemas['importsAlone'] = true;
  return {schemas, dialect: dialect || undefined};
}

/**
 * An identifier as the crate may still be carrying it — `` `_db_` `` — against
 * the bare name the host keyed: `connectionDialect` can ask for `` `_db_` ``
 * where `connectionDialectZone` holds `_db_`.
 */
function unquoted(s: string): string {
  return s.replace(/^[`'"](.*)[`'"]$/, '$1');
}

/**
 * The one table def at `path`, or undefined if not unique. Over the zone's own defs and not
 * the served map: the seam writes each answer into that map, so a second alias of one
 * connection found two holders.
 */
function soleByPath(defs: unknown[], path: string): unknown {
  const hits = defs.filter(d => isObj(d) && d['tablePath'] === path);
  return hits.length === 1 ? hits[0] : undefined;
}

/** The one sql def whose text is `selectStr`, or undefined if not unique. */
function soleBySelect(defs: unknown[], selectStr: string): unknown {
  const hits = defs.filter(d => isObj(d) && d['selectStr'] === selectStr);
  return hits.length === 1 ? hits[0] : undefined;
}

/**
 * Answer ONE need out of the host's already-resolved memory. `true` if served.
 *
 * **Never performs I/O.** Everything here is a lookup in a map the runtime's
 * own loop already filled; a miss is a miss, not a fetch.
 */
export function serveNeed(
  need: Obj,
  schemas: Obj,
  siblings: Record<string, string>,
  live: LiveInputs
): boolean {
  const kind = String(need['kind'] ?? '');

  if (kind === 'url') {
    const asked = String(need['url'] ?? '');
    // **The crate asks with the path the `import` statement wrote; the zone is
    // keyed by the RESOLVED url.** Resolution, in order: the literal key, the
    // url resolved against this model's own, then a unique key whose path ends
    // with it.
    let text = live.siblings[asked];
    let resolved = asked;
    // **Against `importBaseURL || sourceURL`, as upstream resolves every
    // import** (`parse-malloy.ts`, `addChild`), not `sourceURL` alone.
    const base = live.options?.importBaseURL || live.sourceURL;
    if (text === undefined && base) {
      try {
        const u = new URL(asked, base).toString();
        text = live.siblings[u];
        if (text !== undefined) resolved = u;
      } catch {
        // A source url that is not a url — fall through to the suffix match.
      }
    }
    if (text === undefined) {
      const tail = asked.replace(/^\.\//, '');
      const hits = Object.keys(live.siblings).filter(
        k => k.endsWith('/' + tail) || k === tail
      );
      if (hits.length === 1) {
        text = live.siblings[hits[0]];
        resolved = hits[0];
      }
    }
    if (typeof text !== 'string') {
      // **NO TEXT IS NOT NO ANSWER — the host may hold the MODEL.** A
      // model-cache hit resolves an import without ever reading its
      // file, so `importZone` is empty for it and every lookup above misses.
      // Upstream is unbothered because its import statement reads
      // `trans.importModelDef(url)` — a compiled model — so we offer the crate
      // the same, resolved by the SAME three steps the text used.
      const models = live.importedModels ?? {};
      let model = models[asked];
      let modelUrl = asked;
      if (model === undefined && base) {
        try {
          const u = new URL(asked, base).toString();
          model = models[u];
          if (model !== undefined) modelUrl = u;
        } catch {
          // Not a url — fall through to the suffix match, as the text does.
        }
      }
      if (model === undefined) {
        const tail = asked.replace(/^\.\//, '');
        const hits = Object.keys(models).filter(
          k => k.endsWith('/' + tail) || k === tail
        );
        if (hits.length === 1) {
          model = models[hits[0]];
          modelUrl = hits[0];
        }
      }
      if (model === undefined) return false;
      // Under the key it ASKED with, as the text is, so the crate's lookup
      // finds it.
      const served = (schemas['importedModels'] ??= {}) as Obj;
      served[asked] = model as unknown as Obj;
      // **And the url that answered, as the text arm records it** — the crate
      // keys `dependencies` by it, and a raw `file://b.malloy` served into
      // upstream's cache manager is `Missing invalidation key for dependency`
      // (model_caching.spec.ts).
      ((schemas['siblingUrls'] ??= {}) as Record<string, string>)[asked] =
        modelUrl;
      return true;
    }
    // Under the key it ASKED with, so the crate's lookup finds it.
    siblings[asked] = text;
    // **And the url that ANSWERED, beside it.** Upstream keys an imported
    // source's registry entry by the child's RESOLVED url
    // (`childSrc@internal://test/langtests/child`); without this the crate
    // sees only the spelling the statement wrote (`childSrc@child`), and the
    // two sides disagree on the key.
    const urls = (schemas['siblingUrls'] ??= {}) as Record<string, string>;
    urls[asked] = resolved;
    return true;
  }

  if (kind === 'connectionDialect') {
    const asked = String(need['connection'] ?? '');
    const d = live.dialects[asked] ?? live.dialects[unquoted(asked)];
    // **Absent from a FINISHED translation's zone is a FAILED lookup**:
    // upstream's walker asks for every `x.table(…)`'s connection before
    // translating, so a name it asked and the zone does not hold is one the
    // host could not look up — `null`, as the drive answers it.
    (schemas['dialects'] as Obj)[asked] = typeof d === 'string' ? d : null;
    return true;
  }

  if (kind === 'tableSchema') {
    const conn = String(need['connection'] ?? '');
    const path = String(need['path'] ?? '');
    const tables = schemas['tables'] as Obj;
    const own = tables[unquoted(conn)];
    let def = isObj(own) ? own[path] : undefined;
    // **An ERRORED fetch is read before any fallback**: the zone held this key
    // as failed, and another connection holding the path is another table.
    const errored = live.tableErrors?.[`${unquoted(conn)}:${path}`];
    // **The fallback is for a recording made before `tableAliases`**, whose alias's def is
    // under its own connection's name alone. A live translation names its aliases, and with
    // them an asked name is either held or was never answered.
    if (
      def === undefined &&
      errored === undefined &&
      live.tableAliases === undefined
    ) {
      def = soleByPath(live.tableDefs, path);
    }
    // **And absent from its schema zone is a FAILED fetch** — `{error}`, as the
    // drive answers it; a real table site over it declines by name rather than
    // stalling. The zone's own message when the fetch ERRORED; a key the zone
    // never held is upstream's `import reference failure` (`zone.ts:68`).
    ((tables[conn] ??= mkSafeRecord<unknown>()) as Obj)[path] = def ?? {
      error: errored ?? 'import reference failure',
    };
    return true;
  }

  if (kind === 'sqlSchema') {
    const conn = String(need['connection'] ?? '');
    const sel = String(need['selectStr'] ?? '');
    const sql = schemas['sql'] as Obj;
    const own = sql[unquoted(conn)];
    let def = isObj(own) ? own[sel] : undefined;
    // **An ERRORED fetch is an answer, `{error}`, and is read before any
    // fallback**: the zone's own message, by upstream's key. Another connection
    // holding the same text is another source.
    if (def === undefined && live.sqlErrors !== undefined) {
      const {sqlKey} = require('./sql_block') as {
        sqlKey: (c: string, s: string) => string;
      };
      const message = live.sqlErrors[sqlKey(unquoted(conn), sel)];
      if (message !== undefined) def = {error: message};
    }
    // **BY KEY when the text misses.**
    // Upstream never matches a `sqlSchema` answer on the def's `selectStr`;
    // it matches on the KEY, `sql://<connection>/<hash of the request>`,
    // which is the def's `name` (`sql_block.ts`, `sqlKey`). A langtest's
    // fake answerer (`sql-block.spec.ts`'s `makeSchemaResponse`) writes the
    // FIXED statement into every def's `selectStr` and keys each by the
    // request it answered — so the zone above, indexed by text, can hold two
    // defs both saying `SELECT * FROM aTable` while the outer request's text
    // (`SELECT * FROM (SELECT * FROM aTable)`) finds nothing, and the compile
    // stalls `unanswerable:sqlSchema` on a model upstream compiles. The
    // record's def is found by the name upstream gave it. **And it
    // is how an alias is served**: the key is made from the name the text
    // wrote, whatever connection the def names.
    if (def === undefined) def = sqlDefByKey(live.sqlDefs, unquoted(conn), sel);
    // Last, the one def with this text: a def whose `name` is not upstream's key.
    if (def === undefined) def = soleBySelect(live.sqlDefs, sel);
    if (def === undefined) return false;
    ((sql[conn] ??= mkSafeRecord<unknown>()) as Obj)[sel] = def;
    return true;
  }

  // An unknown kind is not something to guess at.
  return false;
}

/**
 * The recorded sql def whose `name` is upstream's key for this request —
 * `sqlKey(connection, selectStr)` — or `undefined` when no def carries it.
 * Exported for the spec: a request whose key matches NO def is the control.
 */
export function sqlDefByKey(
  defs: unknown[],
  connection: string,
  selectStr: string
): unknown {
  // Lazily, like every other dependency this file takes from the model layer.
  const {sqlKey} = require('./sql_block') as {
    sqlKey: (c: string, s: string) => string;
  };
  const key = sqlKey(connection, selectStr);
  const hits = defs.filter(d => isObj(d) && d['name'] === key);
  return hits.length === 1 ? hits[0] : undefined;
}

/** Stable stringify, so field comparison is about VALUES and not key order. */
function stable(v: unknown): string {
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (isObj(x)) {
      const out: Obj = {};
      for (const k of Object.keys(x).sort()) out[k] = walk(x[k]);
      return out;
    }
    return x;
  };
  return JSON.stringify(walk(v));
}

/**
 * The closure the host could build, plus the extend base recovered from cache.
 *
 * **Returns `[]` below two members** — the crate's contract is that a model
 * inheriting from nothing records no closure at all, and a one-member closure
 * is malformed rather than small.
 *
 * `inheritsFrom` on the final entry names the base, because the record carries
 * it per entry rather than leaving position to imply it — and a
 * chain that branches has no position rule that could.
 */
function closureWithBase(
  live: LiveInputs
): {url: string; text: string; inheritsFrom?: string[]}[] {
  // **The members and their edges come from `parse-malloy.ts`** — each
  // carries its own `inheritsFrom`, and the extend base is a MAP on
  // `schemas.extendingAnnotations`, not a member. A base's text is not looked
  // up by url: the url is ambiguous for every langtest model (base and model
  // share `root.malloy`). Dedupe by (url, text): a base that IS a member under
  // the model's own url is the model's text seen twice.
  const members: {url: string; text: string; inheritsFrom?: string[]}[] = [];
  for (const m of live.closure) {
    if (!members.some(x => x.url === m.url && x.text === m.text))
      members.push(m);
  }
  return members;
}

/**
 * One place where a refusal is classified and one place where STRICT throws.
 *
 * **AGREEMENT and GAP are different findings, never one number.** A crate
 * refusal on a model upstream ALSO rejected is the port being right; on a model
 * upstream compiled it is a real gap. `malloy-core` is a translator suite that
 * asserts bad input errors, so many of its refusals are agreement, and one
 * number would throw them all under STRICT.
 *
 * **The reason string is kept in BOTH buckets.** An agreement that starts
 * happening for a NEW reason is a regression this would otherwise hide, and the
 * bucket exists to make refusals decomposable rather than to shrink them.
 */
/**
 * **What the crate SERVED, so a later translation can ask whether upstream's
 * verdict on it rests on the crate's answer.**
 *
 * `MALLOY_RUST_AST_DIAG` empties upstream's log when the crate ANSWERS a model
 * upstream rejected. When the translation EXTENDS a model the crate served (a
 * test's `internalModel`) or IMPORTS one, upstream's rejection may be about
 * the crate's own earlier answer: `expressions.spec.ts`'s `aggregate forms`
 * reads *"'one' is not defined"* because the served `m` lacks `one`. Emptying
 * that log would pass tests that STRICT fails.
 *
 * Keyed by the served `contents` map, which keeps its identity through the
 * response's shallow spread and into the next translation's `extendingModel`,
 * and by the translation object, for a parent's imports. WeakSets, so nothing
 * is kept alive.
 */
const SERVED_CONTENTS = new WeakSet<object>();
const SERVED_TRANSLATIONS = new WeakSet<object>();

/** Mark one clean serve: `translation` now carries the crate's `modelDef`. */
export function markServed(translation: object, modelDef: unknown): void {
  SERVED_TRANSLATIONS.add(translation);
  const contents = (modelDef as {contents?: unknown} | undefined)?.contents;
  if (contents && typeof contents === 'object') SERVED_CONTENTS.add(contents);
}

/**
 * Does this translation rest on a model the crate served — its extend base, or
 * any import beneath it? When it does, upstream's rejection cannot be credited
 * to either side, and DIAG must not read it as the crate's silence.
 */
export function restsOnServedModel(
  translation: ImportingTranslation,
  extending: {contents?: unknown} | undefined
): boolean {
  const base = extending?.contents;
  if (base && typeof base === 'object' && SERVED_CONTENTS.has(base)) {
    return true;
  }
  const seen = new Set<unknown>();
  const walk = (t: ImportingTranslation): boolean => {
    for (const imported of t.importedTranslators()) {
      if (seen.has(imported)) continue;
      seen.add(imported);
      if (SERVED_TRANSLATIONS.has(imported)) return true;
      if (walk(imported)) return true;
    }
    return false;
  };
  return walk(translation);
}

/** A translation and the translations of the files it imports, each once. */
interface ImportingTranslation {
  importedTranslators(): ImportingTranslation[];
}

/** Record one `MALLOY_RUST_AST_DIAG` substitution as a reason note. */
export function noteDiag(
  what: 'served' | 'silenced' | 'skipped' | 'tainted' | 'warned',
  live: LiveInputs
): void {
  note(`diag:${what}`, live.sourceURL);
  flush();
}

function decline(why: string, upstream: Obj, live: LiveInputs): Obj {
  const agreement = live.upstreamErrored === true;
  // **DUMP THE REFUSED ONES TOO — they are the only oracle for what we cannot
  // build yet.** `include` produces ZERO `accessModifier` anywhere in the query
  // corpora, because it is a translator feature the db suites never exercise.
  // So the recorded corpus cannot say what a refused construct should emit, and
  // upstream's LIVE answer — sitting right here, in `upstream` — is the only
  // place it exists. Dumping only successes would hide that.
  const dd = process.env[DUMP_VAR];
  // **An AGREEMENT is dumped like a refusal**, so the channel that decides
  // whether a refusal counts against the port at all can be seen into. Same
  // shape, plus `upstreamLog`: what upstream rejected, by code, message and url.
  if (dd) {
    try {
      const fs = require('fs');
      const path = require('path');
      fs.mkdirSync(dd, {recursive: true});
      // **KEY BY THE TEXT, NOT THE URL.** The url is not a model identity: one
      // synthetic `internal://loadModel/<uuid>` compiles many different texts,
      // and `INSTANCE` is module-level, so a (url, worker) key is first-wins
      // per worker and files different constructs under one model.
      //
      // The corpus keys a model by a hash of its text and so does this, so the
      // two censuses are countable in the same unit.
      const crypto = require('crypto');
      const key = crypto
        .createHash('sha1')
        .update(live.src ?? '')
        .digest('hex')
        .slice(0, 16);
      fs.writeFileSync(
        path.join(dd, `${agreement ? 'AGREED' : 'REFUSED'}.${key}.json`),
        JSON.stringify({
          url: live.sourceURL,
          refused: why,
          upstreamLog: live.upstreamLog ?? [],
          src: (live.src ?? '').slice(0, 4000),
          // **THE SEAM'S INPUTS, BESIDE THE REFUSAL**, as the SERVED dump
          // carries `probe`, `siblingCount` and `hasExtending`. A refusal asks
          // *where does the thing it names come from, and did we send it?* —
          // a HARNESS gap (we never sent the child's text) or a CRATE protocol
          // defect (it never asked) — and only the inputs can say which.
          //
          // **Urls and lengths, never the texts.** A closure member's text is
          // already on disk as its own model; copying it here would multiply
          // the dump by the closure size to answer a question about presence.
          dialects: live.dialects,
          hasExtending: !!live.extending,
          baseUrl: live.baseUrl,
          probe: live.probe,
          functions: functionsProbe,
          siblings: Object.fromEntries(
            Object.entries(live.siblings ?? {}).map(([k, v]) => [
              k,
              (v ?? '').length,
            ])
          ),
          closure: (live.closure ?? []).map(m => ({
            url: m.url,
            len: (m.text ?? '').length,
          })),
          upstream: Object.fromEntries(SCORED.map(f => [f, upstream[f]])),
        })
      );
    } catch {
      // A dump must never break a compile.
    }
  }
  if (agreement) {
    tally.agreed++;
    note(`agreed: ${why}`, live.sourceURL);
  } else {
    tally.refused++;
    // **Was the crate given a base to resolve against?** A refusal that names
    // a base the crate could not find has two possible causes, and whether
    // `extending` was present tells them apart.
    const ext = live.extending ? 'ext' : 'noext';
    // **The CONSTRUCT, not just the reason.** A refusal message names what the
    // crate saw; it does not name what the user wrote, and the two can
    // differ. One collapsed line of the source is enough to tell
    // `a include { … }` from `a extend { … }` without another instrument.
    const shape = (live.src ?? '').replace(/\s+/g, ' ').slice(0, 150);
    note(`refused[${ext}]: ${why}`, `${live.sourceURL}\n      SRC ${shape}`);
  }
  flush();
  // **Only a GAP throws.** Bypassing a real refusal with a warning is a silent
  // green, so the exemption is as narrow as the evidence: upstream said no
  // about this exact model.
  if (!agreement && process.env[STRICT_VAR]) {
    throw new Error(`${ENABLE_VAR} STRICT: ${why}`);
  }
  return upstream;
}

/**
 * **The crate call, and nothing else — fork-only.** The source check, the
 * schemas, the bounded need loop and `astContents`, returning what the crate
 * finally said. **No tally, no note, no STRICT throw**: those are
 * `astSubstitute`'s accounting and stay there, in the same order, so its
 * counters are unchanged. Exported so a REPLAY (`alumen`
 * `tools/compare_diagnostics.js`) calls the crate exactly as this shim does,
 * rather than through a second copy of this loop.
 */
export type CrateOutcome =
  | {kind: 'no-rust'}
  | {kind: 'no-source'}
  | {kind: 'no-dialect'}
  | {kind: 'threw'; error: unknown}
  | {
      kind: 'declined';
      why: string;
      /**
       * **The crate's upstream-coded diagnostics**, in upstream's `LogMessage`
       * shape. Empty for a decline that is the crate's own boundary; present
       * when the crate REJECTED the model the way upstream would. Nothing in
       * the shim reads it yet.
       */
      diagnostics: unknown[];
      /**
       * **The decline that ended the compile after an error was logged**: the
       * model is rejected by `why`, its first error, and this says the log is
       * the crate's boundary rather than complete. Absent when not cut short.
       */
      truncatedBy?: string;
    }
  | {
      kind: 'answered';
      answer: Obj;
      /** The compiling dialect `buildSchemas` derived. */
      dialect: string;
      /** The siblings AFTER the need loop — it grows them as it serves. */
      siblings: Record<string, string>;
      /**
       * The crate's WARNINGS on this answer, `LogMessage`-shaped — the `ok`
       * envelope's `diagnostics`. `[]` when the envelope carries none.
       */
      diagnostics: unknown[];
    };

/** What the host lends the driver: upstream's own fetchers, and nothing else. */
export interface DriveHost {
  readURL(url: URL): Promise<string>;
  /**
   * **The host's MODEL CACHE, consulted before the file — the way the host
   * loop itself resolves a needed url** (`compile.ts`: *First, check the
   * cache*). A hit hands the crate the compiled model under
   * `importedModels`, as `serveNeed` does for the replay; a drive that read
   * the FILE instead would compile a different `b.malloy` from the one
   * upstream served (`model_caching.spec.ts`).
   */
  cachedModel?(
    url: URL
  ): Promise<{contents: unknown; exports: unknown} | undefined>;
  dialectOf(connection?: string): Promise<string>;
  fetchTable(connection: string, path: string): Promise<Obj | undefined>;
  fetchSQL(connection: string, selectStr: string): Promise<Obj | undefined>;
}

export function driveEnabled(): boolean {
  return !!process.env[DRIVE_VAR] && !!process.env[ENABLE_VAR];
}

const driveKey = (url: string, src: string) => `${url}\n${src}`;
/** Drive outcomes waiting for the seam, keyed by (url, text); one use each. */
const driven = new Map<string, CrateOutcome>();
/** Root urls the host DECLARED it could not drive (a pre-parsed translator carries no text). */
const undriven = new Set<string>();
/**
 * **The children a root's drive translated, by resolved url** — `{contents,
 * exports}` and the root's dialect. Filled by `remember` from the answer's
 * `translated`; consumed by the seam when the translator's own child compile
 * of that url arrives. One use each, as `driven` is.
 */
const drivenChildren = new Map<
  string,
  {
    contents: unknown;
    exports: unknown;
    dependencies: unknown;
    queryList: unknown;
    querySkips: unknown;
    dialect: string;
  }
>();

/** The subtree under `url` in an import tree, or `{}` when it is a leaf or absent. */
function subtreeOf(tree: unknown, url: string): unknown {
  if (!isObj(tree)) return {};
  if (isObj(tree[url])) return tree[url];
  for (const sub of Object.values(tree)) {
    const hit = subtreeOf(sub, url);
    if (isObj(hit) && Object.keys(hit).length) return hit;
  }
  return {};
}

/**
 * **A served (cached) import is a LEAF in the crate's tree; upstream's
 * `getDependencyTree()` returns the pretranslated model's own subtree there.**
 * The host holds it (`importedModels[asked].dependencies`), so it is spliced
 * in under the resolved url, on both paths. Mutates `answer.dependencies`.
 */
function spliceCachedDependencies(answer: Obj, schemas: Obj): void {
  const tree = answer['dependencies'];
  const models = schemas['importedModels'];
  if (!isObj(tree) || !isObj(models)) return;
  const urls = (schemas['siblingUrls'] ?? {}) as Record<string, string>;
  const byResolved: Record<string, unknown> = {};
  for (const [asked, m] of Object.entries(models)) {
    if (isObj(m) && isObj(m['dependencies'])) {
      byResolved[urls[asked] ?? asked] = m['dependencies'];
    }
  }
  const walk = (t: Obj): void => {
    for (const [url, sub] of Object.entries(t)) {
      if (
        isObj(sub) &&
        Object.keys(sub).length === 0 &&
        byResolved[url] !== undefined
      ) {
        t[url] = byResolved[url];
      } else if (isObj(sub)) {
        walk(sub);
      }
    }
  };
  walk(tree);
}

export function noteUpstreamRounds(n: number): void {
  tally.drive.upstreamRounds += n;
  // The seam's own flush ran INSIDE translate(), before the host loop saw
  // `final`; without this the last compile's rounds never reach the file.
  flush();
}

export function noteNotDriven(url: string): void {
  tally.drive.notDriven++;
  undriven.add(url);
}
/**
 * Root translators whose host loop is a test fixture — see `DriveTally.fixtureDriven`.
 * A WeakMap keyed by the translator, so two tests' roots sharing one url
 * cannot excuse each other and nothing is kept alive.
 */
const declaredRoots = new WeakMap<object, 'fixture' | 'caller'>();
export function noteFixtureDriven(root: object): void {
  declaredRoots.set(root, 'fixture');
}
/** Is this root already declared (a fixture or a caller-held loop)? The hook then has nothing to drive. */
export function isDeclaredRoot(root: object): boolean {
  return declaredRoots.has(root);
}
/** The caller holds the loop — see `DriveTally.callerDriven`. */
export function noteCallerDriven(root: object): void {
  declaredRoots.set(root, 'caller');
}
/** The hook saw an EMPTY text: not driven, not declared — the seam recognises `''` itself. */
export function noteEmptyText(): void {
  tally.drive.emptyText++;
}

/**
 * **`MALLOY_RUST_AST_FAULT=drive-skip` — the driver silently does nothing.**
 * The hook in `compile.ts` asks this before driving; under the fault it
 * neither drives nor declares, which is exactly the failure the negative
 * control must redden: a root compile reaches the seam with no drive answer
 * and no declaration.
 */
export function driveSkippedByFault(): boolean {
  return astFault() === 'drive-skip';
}

/**
 * **The crate's need loop, driven against the HOST** — the async twin of
 * `crateAnswer`'s loop. Two copies on purpose: `crateAnswer` is synchronous
 * because the replay tools call it synchronously, and a host fetch is not.
 * Same round budget, same stall rules, same answer shape.
 */
export async function driveCompile(args: {
  url: string;
  src: string;
  importBaseURL: string;
  extending?: unknown;
  restrictedMode?: boolean;
  virtualMap?: Record<string, Record<string, string>>;
  host: DriveHost;
}): Promise<CrateOutcome | undefined> {
  if (!driveEnabled()) return undefined;
  const rust = load();
  if (!rust) return undefined;
  const d = tally.drive;
  d.compiles++;
  const RUNTIME_DIALECT: Record<string, string> = {duckdb_wasm: 'duckdb'};
  // **A PROVISIONAL dialect to start under; the settled compile re-derives it
  // exactly as the replay does** (`chooseDialect`, from the schemas the loop
  // fetched). The default connection is a hint — a host with no default
  // (`No default connection.`, the `persist.spec` graphs) or no connections at
  // all is not a throw here, and a model whose sources live on another
  // connection is compiled under THEIR dialect at the end.
  const extendingForDialect = isObj(args.extending)
    ? args.extending
    : undefined;
  let dialect: string;
  try {
    const raw = await args.host.dialectOf(undefined);
    dialect = RUNTIME_DIALECT[raw] ?? raw;
  } catch {
    dialect = chooseDialect([], {}, extendingForDialect) ?? 'duckdb';
  }
  const schemas: Obj = withCensus({
    tables: mkSafeRecord<unknown>(),
    sql: mkSafeRecord<unknown>(),
    dialects: mkSafeRecord<unknown>(),
  });
  const fns = functionsTable(dialect, {});
  if (fns) schemas['functions'] = fns;
  const extending = isObj(args.extending) ? args.extending : undefined;
  if (extending) {
    // The host's own loop: its imported files compile over no base.
    schemas['importsAlone'] = true;
    if (extending['exports'] !== undefined)
      schemas['extendingExports'] = extending['exports'];
    if (extending['modelAnnotations'] !== undefined)
      schemas['extendingAnnotations'] = extending['modelAnnotations'];
    if (extending['givens'] !== undefined)
      schemas['extendingGivens'] = extending['givens'];
    // **The base's registry ids, derived as `liveInputsOf` derives them.**
    // Without them the crate attributes every inherited source to THIS url
    // (`aircraft@<self>` for upstream's `aircraft@<base>`), on `sourceID`,
    // `sourceRegistry` and `modelAnnotations` at once.
    const contents = extending['contents'];
    if (isObj(contents)) {
      const ids = Object.values(contents)
        .filter(
          e =>
            isSourceDef(e as never) &&
            isObj(e) &&
            typeof e['sourceID'] === 'string'
        )
        .map(e => (e as Obj)['sourceID']);
      schemas['extendingRegistry'] = ids;
    }
  }
  // `mkModelID(url)` is the url itself, so this is the base's real url.
  const baseUrl =
    extending && typeof extending['modelID'] === 'string'
      ? (extending['modelID'] as string)
      : undefined;
  // **Which registered dialects are EXPERIMENTAL** — the replay sends it, and
  // the drive must send the same inputs.
  const experimentalDialects = getDialects()
    .filter(d => d.isExperimental())
    .map(d => d.name);
  // **The flags a driven compile inherits are the extending model's `##!`
  // annotations** — exactly what `parse-malloy.ts` pushes onto
  // `compilerFlagSrc` when it extends (*"Compiler flags from the extending
  // base's `##` annotations"*); without them an experiment gate the base
  // model opened refuses under DRIVE.
  // **And the source's OWN `##!` lines** — upstream's parse (`MalloyToAST`)
  // collects them into `compilerFlagSrc`, and the crate reads flags from
  // `options.compilerFlags` alone, never from the text, so a gate the model's
  // own first line opens needs them too. The line's text with its newline, the
  // spelling the recorder shows (`"##! experimental { x }\n"`); a block form
  // (`##|`) is not collected here.
  let compilerFlags: string[] = [];
  if (extending) {
    try {
      compilerFlags = new Annotations(
        getModelAnnotations(extending as never)
      ).texts('!');
    } catch {
      compilerFlags = [];
    }
  }
  // The line wherever it sits: the suites indent their model text (the
  // `composite_sources` tests' template literals), and the parse takes the
  // token, not the column.
  for (const raw of args.src.split('\n')) {
    const line = raw.trimStart();
    if (line.startsWith('##!')) compilerFlags.push(`${line}\n`);
  }
  const siblings: Record<string, string> = {};
  const answered = new Set<string>();
  let answer: Obj | undefined;
  let stalled: string | undefined;
  for (let round = 0; round < 8; round++) {
    d.rounds++;
    try {
      answer = JSON.parse(
        rust.astContents(
          args.src,
          dialect,
          JSON.stringify(schemas),
          JSON.stringify(siblings),
          extending && extending['contents'] !== undefined
            ? JSON.stringify(extending['contents'])
            : '',
          JSON.stringify({
            declaringUrl: args.url,
            // **The closure the drive can build** — the siblings it fetched so
            // far, each resolved and inheriting the base, then the own text LAST
            // inheriting the base and every sibling: `parse-malloy.ts`'s shape
            // (dependency-first, the base a MAP and not a member). Rebuilt each
            // round, because siblings arrive as needs are served.
            closure: driveClosure(
              args.url,
              args.src,
              siblings,
              schemas,
              baseUrl
            ),
            declared: null,
            persistWalk: false,
            options: {
              restrictedMode: args.restrictedMode ?? false,
              compilerFlags,
              experimentalDialects,
              importBaseURL: args.importBaseURL,
              ...(args.virtualMap ? {virtualMap: args.virtualMap} : {}),
            },
          })
        )
      ) as Obj;
    } catch (e) {
      d.threw++;
      return remember(args, {kind: 'threw', error: e});
    }
    noteFunctionsFloor(answer);
    if (answer['refused']) {
      d.declined++;
      return remember(args, {
        kind: 'declined',
        why: String(answer['refused']),
        diagnostics: Array.isArray(answer['diagnostics'])
          ? (answer['diagnostics'] as unknown[])
          : [],
        ...(typeof answer['truncatedBy'] === 'string'
          ? {truncatedBy: answer['truncatedBy']}
          : {}),
      });
    }
    const needs = answer['needs'];
    if (!Array.isArray(needs) || needs.length === 0) break;
    let progressed = false;
    for (const raw of needs) {
      if (!isObj(raw)) continue;
      const sig = JSON.stringify(raw);
      if (answered.has(sig)) {
        stalled = `asked twice:${String(raw['kind'])}`;
        break;
      }
      answered.add(sig);
      let ok = false;
      try {
        ok = await serveFromHost(raw, schemas, siblings, args, dialect);
      } catch (e) {
        note(
          `drive: a host fetch threw: ${e instanceof Error ? e.message : String(e)}`
        );
        ok = false;
      }
      if (ok) progressed = true;
      else {
        d.needs.unanswerable++;
        stalled = `unanswerable:${String(raw['kind'])}`;
        break;
      }
    }
    if (stalled) break;
    if (!progressed) {
      stalled = 'no progress';
      break;
    }
    answer = undefined;
  }
  if (stalled || !answer) {
    d.declined++;
    return remember(args, {
      kind: 'declined',
      why: `needs ${stalled ?? 'exhausted the round budget'}`,
      diagnostics: [],
    });
  }
  // **The settled dialect** — the replay's derivation over the schemas this
  // loop fetched. When it differs from the provisional one, one more compile
  // under it: every need is already answered, so this is the answer.
  {
    const defs: unknown[] = [];
    for (const byConn of Object.values(schemas['tables'] as Obj)) {
      if (isObj(byConn)) defs.push(...Object.values(byConn));
    }
    for (const byConn of Object.values(schemas['sql'] as Obj)) {
      if (isObj(byConn)) defs.push(...Object.values(byConn));
    }
    const settled = chooseDialect(
      defs,
      schemas['dialects'] as Record<string, string>,
      extendingForDialect
    );
    if (settled !== undefined && settled !== dialect) {
      dialect = settled;
      const fns = functionsTable(
        dialect,
        schemas['dialects'] as Record<string, string>
      );
      if (fns) schemas['functions'] = fns;
      else delete schemas['functions'];
      d.rounds++;
      try {
        answer = JSON.parse(
          rust.astContents(
            args.src,
            dialect,
            JSON.stringify(schemas),
            JSON.stringify(siblings),
            extending && extending['contents'] !== undefined
              ? JSON.stringify(extending['contents'])
              : '',
            JSON.stringify({
              declaringUrl: args.url,
              closure: driveClosure(
                args.url,
                args.src,
                siblings,
                schemas,
                baseUrl
              ),
              declared: null,
              persistWalk: false,
              options: {
                restrictedMode: args.restrictedMode ?? false,
                compilerFlags,
                experimentalDialects,
                importBaseURL: args.importBaseURL,
                ...(args.virtualMap ? {virtualMap: args.virtualMap} : {}),
              },
            })
          )
        ) as Obj;
      } catch (e) {
        d.threw++;
        return remember(args, {kind: 'threw', error: e});
      }
      noteFunctionsFloor(answer);
      if (answer['refused']) {
        d.declined++;
        return remember(args, {
          kind: 'declined',
          why: String(answer['refused']),
          diagnostics: Array.isArray(answer['diagnostics'])
            ? (answer['diagnostics'] as unknown[])
            : [],
          ...(typeof answer['truncatedBy'] === 'string'
            ? {truncatedBy: answer['truncatedBy']}
            : {}),
        });
      }
      if (Array.isArray(answer['needs']) && answer['needs'].length) {
        d.declined++;
        return remember(args, {
          kind: 'declined',
          why: 'needs after the settled dialect',
          diagnostics: [],
        });
      }
    }
  }
  d.answered++;
  spliceCachedDependencies(answer, schemas);
  return remember(args, {
    kind: 'answered',
    answer,
    dialect,
    siblings,
    diagnostics: Array.isArray(answer['diagnostics'])
      ? (answer['diagnostics'] as unknown[])
      : [],
  });
}

/** The closure a drive can send: fetched siblings first, the own text last, each inheriting the base. */
function driveClosure(
  url: string,
  src: string,
  siblings: Record<string, string>,
  schemas: Obj,
  baseUrl: string | undefined
): {url: string; text: string; inheritsFrom?: string[]}[] {
  const resolvedOf = (schemas['siblingUrls'] ?? {}) as Record<string, string>;
  const members: {url: string; text: string; inheritsFrom?: string[]}[] = [];
  const push = (m: {url: string; text: string; inheritsFrom?: string[]}) => {
    if (!members.some(x => x.url === m.url && x.text === m.text))
      members.push(m);
  };
  const base = baseUrl ? [baseUrl] : [];
  const siblingUrls: string[] = [];
  for (const [asked, text] of Object.entries(siblings)) {
    const u = resolvedOf[asked] ?? asked;
    siblingUrls.push(u);
    push({url: u, text, inheritsFrom: base.filter(b => b !== u)});
  }
  push({url, text: src, inheritsFrom: [...base, ...siblingUrls]});
  return members;
}

function remember(
  args: {url: string; src: string},
  o: CrateOutcome
): CrateOutcome {
  driven.set(driveKey(args.url, args.src), o);
  if (o.kind === 'answered' && isObj(o.answer['translated'])) {
    for (const [url, m] of Object.entries(o.answer['translated'])) {
      if (isObj(m)) {
        drivenChildren.set(url, {
          contents: m['contents'],
          exports: m['exports'],
          dependencies: subtreeOf(o.answer['dependencies'], url),
          // the child's own `run:` queries — an import's are the import's
          queryList: m['queryList'],
          querySkips: m['querySkips'],
          dialect: o.dialect,
        });
      }
    }
  }
  return o;
}

/** One need, answered by the host's own fetcher — the drive twin of `serveNeed`. */
async function serveFromHost(
  need: Obj,
  schemas: Obj,
  siblings: Record<string, string>,
  args: {url: string; importBaseURL: string; host: DriveHost},
  compileDialect: string
): Promise<boolean> {
  const d = tally.drive;
  const kind = String(need['kind'] ?? '');
  if (kind === 'url') {
    d.needs.url++;
    const asked = String(need['url'] ?? '');
    const resolved = new URL(asked, args.importBaseURL).toString();
    // The cache first, as the host loop does; the crate gets the MODEL under
    // the key it asked with, and no text for it enters the closure.
    const cached = args.host.cachedModel
      ? await args.host.cachedModel(new URL(resolved))
      : undefined;
    if (cached !== undefined) {
      d.needs.urlCached++;
      ((schemas['importedModels'] ??= {}) as Obj)[asked] =
        cached as unknown as Obj;
      ((schemas['siblingUrls'] ??= {}) as Record<string, string>)[asked] =
        resolved;
      return true;
    }
    const text = await args.host.readURL(new URL(resolved));
    siblings[asked] = text;
    ((schemas['siblingUrls'] ??= {}) as Record<string, string>)[asked] =
      resolved;
    return true;
  }
  if (kind === 'connectionDialect') {
    d.needs.connectionDialect++;
    const asked = String(need['connection'] ?? '');
    // **A FAILED lookup is an ANSWER.** Upstream's needs step asks for every
    // `x.table(…)`'s connection, `x` a source's name included, and a lookup
    // that throws is recorded and passed over; the crate asks the same, so
    // `null` tells it the lookup failed rather than stalling here.
    let raw: string;
    try {
      raw = await args.host.dialectOf(unquoted(asked));
    } catch {
      (schemas['dialects'] as Obj)[asked] = null;
      return true;
    }
    (schemas['dialects'] as Obj)[asked] = raw;
    const RUNTIME_DIALECT: Record<string, string> = {duckdb_wasm: 'duckdb'};
    const runtime = RUNTIME_DIALECT[raw] ?? raw;
    if (runtime !== compileDialect && isObj(schemas['functions'])) {
      (schemas['functions'] as Obj)[`#dialect:${raw}`] = functionsFor(runtime);
    }
    return true;
  }
  if (kind === 'tableSchema') {
    d.needs.tableSchema++;
    const conn = String(need['connection'] ?? '');
    const path = String(need['path'] ?? '');
    // **A FAILED fetch is an ANSWER too** — `{error}`. The crate reads it as
    // answered, and a real table site over it declines by name.
    let def: Obj | undefined;
    let failure = 'the host returned no schema';
    try {
      def = (await args.host.fetchTable(unquoted(conn), path)) as
        Obj | undefined;
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    }
    (((schemas['tables'] as Obj)[conn] ??= {}) as Obj)[path] = def ?? {
      error: failure,
    };
    return true;
  }
  if (kind === 'sqlSchema') {
    d.needs.sqlSchema++;
    const conn = String(need['connection'] ?? '');
    const sel = String(need['selectStr'] ?? '');
    // **A FAILED fetch is an ANSWER** — `{error}`. A lookup or a fetch that
    // throws is the error's own string, as upstream's loop records it
    // (`Malloy.compile`, `(error as Error).toString()`).
    let def: Obj | undefined;
    try {
      def = (await args.host.fetchSQL(unquoted(conn), sel)) as Obj | undefined;
    } catch (e) {
      def = {error: e instanceof Error ? e.toString() : String(e)};
    }
    if (def === undefined) return false;
    (((schemas['sql'] as Obj)[conn] ??= {}) as Obj)[sel] = def;
    return true;
  }
  return false;
}

export function crateAnswer(live: LiveInputs): CrateOutcome {
  const rust = load();
  if (!rust) return {kind: 'no-rust'};
  if (typeof live.src !== 'string' || live.src.length === 0) {
    return {kind: 'no-source'};
  }

  const {schemas, dialect} = buildSchemas(live);
  if (!dialect) return {kind: 'no-dialect'};

  // **A BOUNDED LOOP, AND THE RUNTIME'S LOOP BEING OVER IS WHY IT CAN BE FED
  // FROM MEMORY.**
  //
  // The runtime's outer loop — `translate()` returns `needs`, the host fetches,
  // `update()` fills the zones, `translate()` again — has finished by the time
  // `doc.compile()` yields a `modelDef`. **That populates the zones; it does
  // NOT make the crate's needs a subset of the host's.** The crate asks in its
  // own key space: an `import` path exactly as written where `importZone` is
  // keyed by RESOLVED url, a connection name still carrying its identifier
  // quoting, and the zones hold the answer to most such needs.
  //
  // **So this loops, and still performs NO I/O.** Every answer comes out of
  // memory the host already had. A need the zones genuinely cannot serve —
  // `foo; DROP TABLE x; --`, which upstream rejected before ever fetching — is
  // a refusal BY KIND, because a shim that fetched would change the host's
  // behaviour and that is the one thing a substitution must not do.
  const siblings: Record<string, string> = {...live.siblings};
  const answered = new Set<string>();
  let answer: Obj | undefined;
  let stalled: string | undefined;

  for (let round = 0; round < 8; round++) {
    try {
      answer = JSON.parse(
        rust.astContents(
          live.src,
          dialect,
          JSON.stringify(schemas),
          JSON.stringify(siblings),
          live.extending ? JSON.stringify(live.extending) : '',
          // **ONE provenance object.**
          JSON.stringify({
            declaringUrl: live.sourceURL || '',
            // **The closure. `declared_json` STAYS EMPTY, deliberately.**
            //
            // `declared_json` is `name -> the closure member that declared it`,
            // and the only live source for it is upstream's own
            // `contents[name].location.url` — **which is the answer this seam
            // exists to check**. Feeding it back would make `sourceRegistry`'s
            // keys match by construction and prove nothing.
            //
            // The producer builds it from the compiles IT runs, which is not
            // circular there and has no equivalent here. So: pass the closure,
            // which carries every member's TEXT, and let the measurement say
            // whether the crate can derive the attribution itself. **If
            // `sourceRegistry` still differs, that is a finding about the crate's
            // inputs and not a number to make go away.**
            // **TWO URLS OR NONE.** The crate's own contract:
            // *"`closureOf` writes no closure below two urls"* — a single-member
            // closure is not a small closure, it is a MALFORMED one. `[self]`
            // for a single-file model is an input the crate does not expect,
            // and it makes `contents` diverge.
            closure:
              closureWithBase(live).length === 0 ? null : closureWithBase(live),
            declared: null,
            persistWalk: false,
            // **The translator's OPTIONS.** Not in the text, so the crate
            // cannot know them otherwise; it does not act on them yet, and a
            // model whose problems depend on them is harness work.
            options: live.options ?? null,
          })
        )
      ) as Obj;
    } catch (e) {
      return {kind: 'threw', error: e};
    }

    noteFunctionsFloor(answer);
    if (answer['refused']) {
      return {
        kind: 'declined',
        why: String(answer['refused']),
        diagnostics: Array.isArray(answer['diagnostics'])
          ? (answer['diagnostics'] as unknown[])
          : [],
        ...(typeof answer['truncatedBy'] === 'string'
          ? {truncatedBy: answer['truncatedBy']}
          : {}),
      };
    }

    const needs = answer['needs'];
    if (!Array.isArray(needs) || needs.length === 0) break;

    let progressed = false;
    for (const raw of needs) {
      if (!isObj(raw)) continue;
      const sig = JSON.stringify(raw);
      // **The producer's own guard**: a need asked twice means the key it asks
      // with and the key it reads back have drifted, and looping would spend
      // the budget confirming it.
      if (answered.has(sig)) {
        stalled = `asked twice:${String(raw['kind'])}`;
        break;
      }
      answered.add(sig);
      if (serveNeed(raw, schemas, siblings, live)) progressed = true;
      else {
        stalled = `unanswerable:${String(raw['kind'])}`;
        break;
      }
    }
    if (stalled) break;
    if (!progressed) {
      stalled = 'no progress';
      break;
    }
    answer = undefined;
  }

  if (stalled || !answer) {
    // **BY KIND, because otherwise `refused` cannot be decomposed.** One bucket
    // makes *the crate declined* and *this shim asked wrong* the same number,
    // and that number is the burn-down target — so it has to say which.
    return {
      kind: 'declined',
      why: `needs ${stalled ?? 'exhausted the round budget'}`,
      diagnostics: [],
    };
  }
  spliceCachedDependencies(answer, schemas);
  return {
    kind: 'answered',
    answer,
    dialect,
    siblings,
    diagnostics: Array.isArray(answer['diagnostics'])
      ? (answer['diagnostics'] as unknown[])
      : [],
  };
}

/**
 * **A GIVEN WITH NO DEFAULT CARRIES THE KEY, SET TO `undefined`** —
 * `givens.spec.ts:379` (*absent default is `undefined`, explicit, not missing
 * key*).
 *
 * Upstream builds `GivenDef` in memory with `default` always present and
 * sometimes `undefined`, and the test asserts exactly that pair:
 * `toHaveProperty('default')` AND `toBeUndefined()`.
 *
 * **The crate cannot express it and must not try.** `JSON.stringify` DROPS an
 * `undefined` value, so the recorded IR the replay compares against has no
 * `default` key at all — emitting `"default": null` from the crate would make
 * the langtest pass and break the `givens` replay. The JSON
 * is the RECORD's shape; the object upstream's consumers read is upstream's
 * shape; **this shim is the one place the two meet**, which is why the repair
 * is here and not in `malloy-ast`.
 */
function withExplicitGivenDefaults(givens: unknown): unknown {
  if (givens === undefined || givens === null || typeof givens !== 'object') {
    return givens;
  }
  const out: Obj = {};
  for (const [id, g] of Object.entries(givens as Obj)) {
    if (g === null || typeof g !== 'object') {
      out[id] = g;
      continue;
    }
    const entry = g as Obj;
    // Assigned rather than spread-with-a-default, because `{...entry, default:
    // undefined}` would OVERWRITE a real default with `undefined`.
    out[id] = 'default' in entry ? entry : {...entry, default: undefined};
  }
  return out;
}

/**
 * **AN UNGROUPING CARRIES `refFields`, SET TO `undefined` WHEN THERE ARE NONE**
 * — `expanded-grouping.spec.ts`'s *ungroupings at top level*, which asserts
 * `toMatchObject([{…, refFields: undefined}, …])` and so needs the key PRESENT.
 *
 * `expr-ungroup.ts` builds every ungrouping entry with `refFields:
 * ungroup.fields` — `undefined` for `all(…)` — and `JSON.stringify` drops it,
 * so neither the record nor the crate can carry it. The same seam as
 * `withExplicitGivenDefaults`, for the same reason: the JSON is the record's
 * shape, the object upstream's consumers read is upstream's, and this is the
 * one place the two meet. In place, over every array under
 * `expandedUngroupings` / `ungroupings` whose entries are ungroupings (they
 * carry `ungroupedFields`).
 */
function withExplicitRefFields(v: unknown): unknown {
  if (Array.isArray(v)) {
    for (const x of v) withExplicitRefFields(x);
    return v;
  }
  if (v === null || typeof v !== 'object') {
    return v;
  }
  const o = v as Obj;
  for (const [k, child] of Object.entries(o)) {
    if (
      (k === 'expandedUngroupings' || k === 'ungroupings') &&
      Array.isArray(child)
    ) {
      for (const u of child) {
        if (
          u !== null &&
          typeof u === 'object' &&
          'ungroupedFields' in (u as Obj) &&
          !('refFields' in (u as Obj))
        ) {
          (u as Obj)['refFields'] = undefined;
        }
      }
    }
    withExplicitRefFields(child);
  }
  return v;
}

/**
 * Substitute the Rust's `ModelDef` fields for upstream's, when it has them.
 *
 * Returns the ModelDef to use. **Upstream's own object is returned unchanged**
 * on every path except a clean serve, so a disabled or refusing seam costs the
 * host nothing.
 */
export function astSubstitute(
  upstream: Obj,
  live: LiveInputs,
  // **The crate's own verdict on `problems`**, handed to the translator, which
  // owns the logger — called for an answer and for a rejection, never for a
  // decline (the agreement exemption) or a throw.
  onProblems?: (p: CrateProblems) => void
): Obj {
  const rust = load();
  if (!rust) {
    tally.notAsked++;
    return upstream;
  }
  const fault = astFault();
  if (fault === 'throw' && faultDeferredAtSetup(jestState())) {
    // Collection or setup time inside jest: no test is running, so the
    // fault has nothing to measure yet. Served normally, and said so.
    note('fault:throw-deferred-at-setup');
  } else if (fault === 'throw') {
    // The seam refuses every call. Under STRICT that is fatal, which is what
    // `seam_sensitivity.py`'s `throw` row measures: tests that ROUTE THROUGH.
    //
    // **DELIBERATELY NOT `decline()`.** A planted fault is not a refusal and
    // must never be softened by the agreement split — `throw` has to fail every
    // test that reaches the seam, including the ones upstream also rejects, or
    // the ROUTES-THROUGH number stops counting routing and starts counting
    // agreement. The agreement split narrows what STRICT forgives; it must not
    // narrow what a fault injects.
    tally.refused++;
    note('fault:throw');
    flush();
    if (process.env[STRICT_VAR]) {
      throw new Error(`${ENABLE_VAR}: fault=throw`);
    }
    return upstream;
  }
  // **Under DRIVE the answer was made BEFORE the translator ran**, against the
  // host's fetchers; the seam serves it and counts which it did.
  let outcome: CrateOutcome;
  const liveSrc = typeof live.src === 'string' ? live.src : undefined;
  // **An EMPTY text is neither driven nor declared** — `crateAnswer` returns
  // `no-source` for it below, and the hook counts it under `emptyText`; it
  // must not reach the negative control as a root nobody drove.
  const emptyText = liveSrc === '';
  const drove =
    driveEnabled() && liveSrc !== undefined && !emptyText
      ? driven.get(driveKey(live.sourceURL, liveSrc))
      : undefined;
  if (drove && liveSrc !== undefined) {
    driven.delete(driveKey(live.sourceURL, liveSrc));
    tally.drive.servedFromDrive++;
    outcome = drove;
  } else {
    let servedChild: CrateOutcome | undefined;
    if (driveEnabled() && !emptyText) {
      if (live.isRoot === false) {
        // **A child the root's drive already translated is served from there**:
        // the crate compiled this import inside the root's compile, and the
        // translator's own child compile of it is upstream's second reading of
        // a text the crate has answered.
        const kid = drivenChildren.get(live.sourceURL);
        if (kid) {
          drivenChildren.delete(live.sourceURL);
          tally.drive.servedChildFromDrive++;
          servedChild = {
            kind: 'answered',
            answer: {
              ok: kid.contents,
              exports: kid.exports,
              dependencies: kid.dependencies,
              queryList: kid.queryList,
              querySkips: kid.querySkips,
            },
            dialect: kid.dialect,
            siblings: {},
            diagnostics: [],
          };
        } else {
          tally.drive.childFallback++;
        }
      } else if (live.rootObject && declaredRoots.has(live.rootObject)) {
        if (declaredRoots.get(live.rootObject) === 'fixture') {
          tally.drive.fixtureDriven++;
        } else {
          tally.drive.callerDriven++;
        }
      } else if (undriven.has(live.sourceURL)) {
        // **ONE declaration excuses ONE compile** — consumed like a `driven`
        // entry, or a single pre-parsed compile of a url would exempt every
        // later root compile of it from this control forever.
        undriven.delete(live.sourceURL);
        note(
          'drive: a declared-undriven root compile answered from the live zones',
          live.sourceURL
        );
      } else {
        // **THE NEGATIVE CONTROL.** A root compile the host should have driven
        // reached the seam with nothing recorded and nothing declared: the
        // driver fell back silently. Red under STRICT, counted always.
        tally.drive.rootFallback++;
        note(
          'drive: ROOT compile reached the seam UNDRIVEN — the driver fell back silently',
          live.sourceURL
        );
        flush();
        if (process.env[STRICT_VAR]) {
          throw new Error(
            `${DRIVE_VAR}: the driver silently fell back to the host on a root compile of ${live.sourceURL}`
          );
        }
      }
    }
    outcome = servedChild ?? crateAnswer(live);
  }
  if (outcome.kind === 'no-rust') {
    tally.notAsked++;
    return upstream;
  }
  if (outcome.kind === 'no-source') {
    tally.notAsked++;
    note('the translator holds no source text for this url', live.sourceURL);
    flush();
    return upstream;
  }
  if (outcome.kind === 'no-dialect') {
    tally.refused++;
    // **THE REFUSAL NAMES WHAT IT HAD.** *"no single compiling dialect is
    // derivable from the live schemas"* alone summarises four inputs and names
    // none, so refusals could not be told apart. The counts are the whole
    // diagnosis: a model with 0 tables and 0 sql defs is one whose
    // schemas all arrive through `extending`, and the base's own entries carry
    // the dialect this is looking for.
    note(
      'no single compiling dialect is derivable from the live schemas' +
        ` :: tableDefs=${live.tableDefs.length} sqlDefs=${live.sqlDefs.length}` +
        ` dialectZone=${Object.keys(live.dialects ?? {}).length}` +
        ` extending=${extendingDialects(live.extending).join('|') || 'none'}`
    );
    flush();
    return upstream;
  }
  if (outcome.kind === 'threw') {
    const e = outcome.error;
    tally.refused++;
    // **A PANIC IS NEVER AGREEMENT.** Upstream rejecting a model is a reason
    // for the crate to decline it by name, not to abort — so this stays a
    // gap whatever `upstreamErrored` says.
    note(`the crate threw: ${e instanceof Error ? e.message : String(e)}`);
    flush();
    if (process.env[STRICT_VAR]) throw e;
    return upstream;
  }
  if (outcome.kind === 'declined') {
    if (outcome.diagnostics.length > 0) {
      // **`MALLOY_RUST_AST_FAULT=diag-drop`**: serve a rejection with NO
      // diagnostics, so a test that passed under `MALLOY_RUST_AST_DIAG` only
      // because the crate's error was in the log turns red. The control that
      // proves the substitution is READ — a DIAG run that this fault cannot
      // move would be a switch nothing consults.
      if (fault === 'diag-drop') note('fault:diag-drop');
      onProblems?.({
        kind: 'rejected',
        diagnostics: fault === 'diag-drop' ? [] : outcome.diagnostics,
      });
    }
    return decline(outcome.why, upstream, live);
  }
  // **`MALLOY_RUST_AST_FAULT=diag-inject`**: an ANSWER is served as a rejection
  // carrying one fabricated error, so every test that passes over a clean
  // translation turns red under `MALLOY_RUST_AST_DIAG`. `diag-drop` above
  // measures the tests that pass BECAUSE of a served rejection — which can
  // legitimately be zero while no message is ported — so it cannot be the
  // control; this one cannot be zero if the substituted log is read at all.
  if (fault === 'diag-inject') {
    note('fault:diag-inject');
    onProblems?.({
      kind: 'rejected',
      diagnostics: [
        {code: 'rust-fault', severity: 'error', message: 'diag-inject'},
      ],
    });
  } else {
    const skipped = outcome.answer['querySkips'];
    const skips = Array.isArray(skipped)
      ? skipped.map(q => (typeof q === 'string' ? q : JSON.stringify(q)))
      : [];
    onProblems?.({
      kind: 'answered',
      diagnostics: outcome.diagnostics,
      ...(skips.length ? {skips} : {}),
    });
  }
  const {answer, dialect, siblings} = outcome;

  // `ok` IS the contents map; the other five ride beside it.
  const served: Obj = {
    contents: withExplicitRefFields(answer['ok']),
    exports: answer['exports'],
    sourceRegistry: answer['sourceRegistry'],
    queryList: withExplicitRefFields(answer['queryList']),
    modelAnnotations: answer['modelAnnotations'],
    givens: withExplicitGivenDefaults(answer['givens']),
    dependencies: answer['dependencies'],
  };

  // **EVERY SERVED SOURCE ENTRY CARRIES THE `sourceID` UPSTREAM MINTED FOR
  // IT.** The crate emits none, and this object is not only THIS compile's
  // answer: it is the next compile's INPUT. `importModelDef()` hands a parent
  // the child translation's `modelDef` — this one — and the parent's `setEntry`
  // (`malloy-element.ts:772`) registers a source iff its entry carries an id;
  // `initModelDef` seeds an extend base the same way. So a served child with no
  // ids would make upstream register NOTHING for the parent's imports while the
  // crate, which knows the child declared them, registers every one.
  //
  // **Copied from upstream's entry for the same name, not re-minted here.**
  // `define-source.ts:81` mints `mkSourceID(name, this.location?.url)` for a
  // source THIS text declares and for nothing else — an inherited base entry
  // keeps whatever the base carried, an imported one keeps the child's. The
  // one object that already knows which entries this compile declared is
  // upstream's own `contents`, and the id is an identity (`name@url`), not an
  // answer the crate is scored on: `canonVolatile` drops `sourceID` before
  // `exact` is computed, so this cannot move the replay oracle.
  const upContents = upstream['contents'] as Obj | undefined;
  const ourContents = served['contents'] as Obj | undefined;
  if (upContents && ourContents) {
    for (const [name, entry] of Object.entries(ourContents)) {
      const up = upContents[name] as Obj | undefined;
      const id = up?.['sourceID'];
      if (
        entry &&
        typeof entry === 'object' &&
        typeof id === 'string' &&
        (entry as Obj)['sourceID'] === undefined
      ) {
        (entry as Obj)['sourceID'] = id;
      }
    }
  }

  // **`mismatched` HERE IS RAW EQUALITY, NOT THE ORACLE'S CANONICAL MATCH.**
  // `compare_upstream_ir.js` runs `recorderCanon` and `reindexUuids` over BOTH
  // sides before comparing (`compare_upstream_ir.js:855`), so its `qlMatched`
  // is canonical equality; this is byte equality over live objects whose uuids
  // and locations legitimately differ every run. **The two numbers are about
  // different predicates and must never be put in one sentence.**
  //
  // Raw comparison can report `served 0` over every call, which reads as *the
  // crate agrees with nothing* and is false — it is this comparison disagreeing
  // with itself about what equality means. The counter stays as a DIAGNOSTIC,
  // per field, and **STRICT does not throw on it.**
  //
  // **What STRICT throws on is a REFUSAL**, which is the meaningful gate and
  // the one `MALLOY_RUST_CORE_STRICT` already means: a dialect the port claims
  // but cannot honour is bypassed with a warning, which is right for a real
  // user and a silent green for the port. The real evidence is not this
  // counter at all: it is **upstream's own assertions, run against the
  // substituted answer**, which is what `seam_sensitivity.py` measures.
  //
  // Per FIELD because the six are not equally served here. **`closure_json` is
  // supplied**, so `modelAnnotations` has a live verdict; `declared_json` is
  // still empty ON PURPOSE — see the call site — so `sourceRegistry`'s KEYS may
  // still differ for a reason about the caller.
  let mismatched = false;
  for (const f of SCORED) {
    const got = served[f];
    if (got === undefined) continue;
    const a = stable(got);
    const b = stable(upstream[f]);
    if (a !== b) {
      mismatched = true;
      // **A divergence that shows nothing costs a probe build**, which is the
      // argument for `compare_upstream_ir.js`'s `QLVALUES` and `REGVALUES`. The
      // values go in the example, capped, so the first reader does not have to
      // instrument this file to see what differed.
      note(
        `mismatch:${f}`,
        `${f} @ ${live.sourceURL}\n    OURS ${a?.slice(0, 300)}\n    REC  ${b?.slice(0, 300)}`
      );
    }
  }
  const skips = answer['querySkips'];
  if (Array.isArray(skips) && skips.length) {
    for (const s of skips.slice(0, 3)) {
      note(
        `querySkip: ${typeof s === 'string' ? s : JSON.stringify(s)}`.slice(
          0,
          200
        )
      );
    }
  }
  if (mismatched) {
    tally.mismatched++;
  } else {
    tally.served++;
  }
  keys.add(live.sourceURL);

  // **Both sides, before substitution, when asked. One file per (URL, TEXT) —
  // and that pair is the model identity, not either half of it.**
  //
  // Not `(url, INSTANCE)`: `INSTANCE` is module-level, so that key is
  // `(url, worker)`, and two different texts compiled under one url in one
  // worker would collapse to ONE file, first-write-wins.
  //
  // **The url alone is not it**: `internal://test/langtests/root.malloy` carries
  // many distinct texts on the core row, and de-duplicating by url discards
  // real models.
  //
  // **And the TEXT alone is not it either**, which is the half that looks
  // right and is not. The url is IN the answer — `sourceRegistry` keys are
  // `name@url`, `modelAnnotations` is keyed by url, `location` carries it — so
  // one text compiled under two urls is two different `ModelDef`s, and keying
  // on `sha1(src)` alone would drop real models.
  //
  // Two workers reaching the same `(url, text)` write the same file with
  // the same content, which is the de-duplication we want rather than a clobber.
  const dumpDir = process.env[DUMP_VAR];
  if (dumpDir) {
    try {
      const fs = require('fs');
      const path = require('path');
      const crypto = require('crypto');
      fs.mkdirSync(dumpDir, {recursive: true});
      const safe = live.sourceURL.replace(/[^A-Za-z0-9._-]/g, '_').slice(-120);
      const textKey = crypto
        .createHash('sha1')
        .update(live.src ?? '')
        .digest('hex')
        .slice(0, 16);
      fs.writeFileSync(
        path.join(dumpDir, `${safe}.${textKey}.json`),
        JSON.stringify({
          url: live.sourceURL,
          dialect,
          // **The INPUT, beside the two outputs.** A divergence with no view of
          // what was handed in cannot separate a crate defect from a seam
          // defect.
          probe: live.probe,
          functions: functionsProbe,
          src: (live.src ?? '').slice(0, 4000),
          srcLen: (live.src ?? '').length,
          hasExtending: !!live.extending,
          siblingCount: Object.keys(siblings).length,
          closureSent: closureWithBase(live).map(
            m =>
              `${m.url}#${m.text.length}` +
              (m.inheritsFrom ? `<-${m.inheritsFrom.join(',')}` : '')
          ),
          // **THE CRATE'S OWN EXPLANATION.** `rust-contents.js` forwards
          // `querySkips` and the corpus scores it; without it here, an empty
          // `queryList` is dumped with its reason unread in the answer object.
          querySkips: answer['querySkips'],
          ours: served,
          upstream: Object.fromEntries(SCORED.map(f => [f, upstream[f]])),
        })
      );
    } catch {
      // A dump must never break a compile.
    }
  }

  const out: Obj = {...upstream};
  for (const f of SCORED) {
    if (served[f] !== undefined) out[f] = served[f];
  }
  if (fault === 'corrupt') {
    // **Structurally valid and wrong, across EVERY served field.**
    //
    // Blanking `contents` and `exports` only would make `corrupt` a
    // measurement of *tests that depend on the DECLARATION MAP* rather than
    // *tests that depend on the SEAM*: a test reading only `queryList` would
    // survive it and be counted as dead weight. Garbage must be garbage in
    // every field, so it fails every test that reads the seam.
    out['contents'] = {};
    out['exports'] = [];
    out['queryList'] = [];
    out['sourceRegistry'] = {};
    out['modelAnnotations'] = {};
    out['givens'] = {};
    out['dependencies'] = {};
  }
  flush();
  return out;
}
