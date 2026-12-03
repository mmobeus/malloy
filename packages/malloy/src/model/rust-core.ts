/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * Loader for an experimental Rust implementation of filter → SQL compilation.
 *
 * NOT PART OF MALLOY. This file exists only in a personal learning fork
 * (see RUST-PORT-NOTICE.md at the repo root) and should never be used by
 * anyone. With `MALLOY_RUST_CORE` unset — the default, and the only state
 * upstream Malloy is ever in — everything here is inert and the TypeScript
 * implementation runs unchanged.
 *
 * A second loader rather than importing `malloy-filter`'s: this is a different
 * package, and `packages/malloy` must not start depending on a sibling's
 * internal module to satisfy a fork-only experiment. The two are near-identical
 * by design — the duplication is the cheaper of two bad options, and the
 * alternative would show up as a real change to the dependency graph.
 *
 * Enable with:
 *
 *   MALLOY_RUST_CORE=1 MALLOY_DATABASE=duckdb npx jest --selectProjects db-all
 *
 * Override the location with `MALLOY_RUST_CORE_PATH` if the Rust repo is not a
 * sibling of this one, and the compilation mode with `MALLOY_RUST_CORE_MODE`.
 */

/** The surface the Rust core exposes. JSON strings in, a SQL string out. */
export interface RustSqlCore {
  /**
   * Compile a parsed filter clause to a SQL boolean expression.
   *
   * Throws on a clause that does not match its type, and on any construct the
   * port has not implemented. **It does not approximate** — that refusal is the
   * point, since a near-miss would be a silently different query.
   */
  compileFilterSql(
    malloyType: string,
    clauseJson: string,
    column: string,
    queryInfoJson: string,
    hostDialectJson: string,
    mode: string,
    dialect: string
  ): string;
}

const ENABLE_VAR = 'MALLOY_RUST_CORE';
const PATH_VAR = 'MALLOY_RUST_CORE_PATH';
const MODE_VAR = 'MALLOY_RUST_CORE_MODE';
const STATS_VAR = 'MALLOY_RUST_CORE_STATS';
const FAULT_VAR = 'MALLOY_RUST_CORE_FAULT';

/**
 * **Fault injection, for measuring what this seam actually GATES.**
 *
 * `MALLOY_RUST_CORE_FAULT=corrupt` wraps every served answer so it selects no
 * rows; `=throw` refuses every call. Unset — the default and the only state
 * anyone but this repo's own tooling should see — costs one `undefined` lookup
 * per call and changes nothing.
 *
 * # Why this belongs in the shim and not in a patched build
 *
 * Taking the measurement by editing `crates/malloy-filter-wasm/src/lib.rs`,
 * rebuilding the wasm, running the gate, restoring, and rebuilding again is
 * four transitions, each a chance to leave the tree stale. **A measurement that
 * expensive is taken once and then quoted long after it stops being true.** An
 * env var makes it repeatable, and repeatable is what keeps a number honest.
 *
 * # What a fault run MEANS
 *
 * Tests that fail under `throw` **route through** this seam. Tests that fail
 * under `corrupt` **depend on its answer**. The gap between those two counts is
 * the seam's dead weight: calls it serves whose result nothing asserts.
 */
export function coreFault(): string | undefined {
  return process.env[FAULT_VAR] || undefined;
}

/**
 * # THE REMOVAL CRITERION FOR THIS SHIM
 *
 * This seam exists to prove one thing: **that upstream's own assertions still
 * hold when `compileFilterSql` is this port's.** It comes down when a
 * black-box layer covers that claim — a live `source -> SQL` compile of
 * upstream's models, or a row-level oracle that can see a filter defect
 * (*SQL text is the assertion, results are the authority*).
 *
 * Stated here because scaffolding without a removal criterion is just
 * infrastructure with a bad name.
 *
 * # WHY THIS COUNTER EXISTS
 *
 * Without a counter, a substituting shim's reach is a belief: nothing in a
 * green run tells a call it served from a call that never reached it. With one,
 * as `query-substitute.ts` has, its reach is a fact on every run.
 *
 * **A substitution without a hit counter cannot report its own irrelevance.**
 */
export interface Tally {
  /** The Rust answered and its SQL was used. */
  served: number;
  /** A CLAIMED dialect whose host instance disagreed; TypeScript was used. */
  bypassed: number;
  /** The dialect is not claimed by the port; TypeScript was used, correctly. */
  notClaimed: number;
  /** Calls seen while the shim is disabled. */
  notAsked: number;
}

const tally: Tally = {served: 0, bypassed: 0, notClaimed: 0, notAsked: 0};

/** A copy, so a reader cannot mutate the count it is reading. */
export function stats(): Tally {
  return {...tally};
}

/** Counted at the single entry point in `filter_compilers.ts`. */
export function countFilterCall(k: keyof Tally): void {
  tally[k]++;
  flush();
}

/**
 * **One file per process/worker, not one shared file.** jest runs workers in
 * separate processes, so a single path would have them overwrite each other and
 * the reader would quote whichever landed last. `query-substitute.ts` and
 * `graph-check.ts` carry the same constant for the same reason.
 */
const INSTANCE = `${process.pid}.${process.env['JEST_WORKER_ID'] ?? '0'}.${process.hrtime.bigint()}`;

/**
 * Written on every counted call rather than at exit: a worker that is killed,
 * or a run that throws under STRICT, still leaves its count on disk. An exit
 * hook would lose exactly the runs worth measuring.
 */
function flush(): void {
  const dir = process.env[STATS_VAR];
  if (!dir) return;
  try {
    const fs = require('fs');
    const path = require('path');
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(
      path.join(dir, `${INSTANCE}.json`),
      JSON.stringify({tally, strict: !!process.env[STRICT_VAR]})
    );
  } catch {
    // A counter must never break the run it is counting.
  }
}

/**
 * How closely the generated SQL must track upstream's text.
 *
 * `verbatim` is the default because it is the only mode that preserves
 * `BuildID`s, and a drop-in replacement that silently invalidated every
 * materialization would not be one. `faithful` promises the same *rows* and is
 * free to spell them better.
 *
 * An unknown value is rejected by the Rust rather than falling back here, so a
 * typo cannot quietly run a mode nobody asked for.
 */
export function rustCoreMode(): string {
  return process.env[MODE_VAR] ?? 'verbatim';
}

/** In the alumen checkout `MALLOY_RS` names, else in `alumen` checked out beside the `malloy` repo. */
const DEFAULT_RELATIVE_PATH = '../../../../../alumen/crates/malloy-filter-wasm/pkg';
const IN_ALUMEN = 'crates/malloy-filter-wasm/pkg';

/**
 * The dialects the port claims.
 *
 * A dialect is here only when it has a recorded corpus proving its SQL is
 * byte-identical, and passes the execution oracle in all three modes. Every
 * other dialect stays on TypeScript — checked **by name** rather than
 * discovered by catching an error, so the boundary is auditable and a genuine
 * failure is never mistaken for "not our dialect".
 *
 * All-or-nothing per dialect, deliberately: half a dialect fails in ways that
 * look like Malloy's fault rather than the port's.
 */
export const RUST_DIALECTS: ReadonlySet<string> = new Set(['duckdb', 'postgres', 'mysql']);

/** Does the port claim this dialect? */
export function rustClaimsDialect(name: string): boolean {
  return RUST_DIALECTS.has(name);
}

/**
 * Clauses that between them reach **every dialect member filter compilation
 * touches**, used to ask whether a host's dialect behaves like the one the Rust
 * reimplements. See `dialectIsHonoured`.
 *
 * Literal data rather than parser calls, so the probe is pinned and adds no
 * dependency. Each line names what it is here for.
 */
const PROBE_CLAUSES: {type: string; tz?: string; clause: object}[] = [
  // the boolean-column heuristic, which regex-matches using the quote character
  {type: 'boolean', clause: {operator: 'true'}},
  // sqlLiteralString, and its escape style
  {type: 'string', clause: {operator: '=', values: ["a'b"]}},
  // sqlLike, and likeEscape
  {type: 'string', clause: {operator: 'starts', values: ['foo']}},
  // sqlTimestampLiteral
  {type: 'timestamp', clause: {operator: 'in', in: {moment: 'literal', literal: '2024', units: 'year'}}},
  // sqlCast, sqlTruncate, sqlOffsetTime
  {type: 'date', clause: {operator: 'in', in: {moment: 'today'}}},
  // sqlTimeExtractExpr (day of week) and the mod operator
  {type: 'timestamp', clause: {operator: 'in', in: {moment: 'monday', which: 'last'}}},
  // the civil-time conversion pair
  {type: 'timestamp', tz: 'Asia/Kolkata', clause: {operator: 'in', in: {moment: 'today'}}},
  {
    type: 'timestamp',
    tz: 'Asia/Kolkata',
    clause: {operator: 'in', in: {moment: 'ago', units: 'day', n: '3'}},
  },
];

/** The column the probe compiles against. Any string works; this one is short. */
const PROBE_COLUMN = 'probe_col';

const honoured = new WeakMap<object, string[]>();

/**
 * Would the Rust produce the same SQL as this host's dialect?
 *
 * # Why this exists
 *
 * The shim can forward **nullary** dialect members — `sqlNowExpr()` and
 * `hasModOperator` — because a host can evaluate them and hand over the result.
 * Everything else (`sqlCast`, `sqlTruncAndOffset`, `sqlLike`, …) is called
 * mid-walk with expressions the Rust builds, so a host that overrides *those*
 * would be silently ignored and get the stock dialect's SQL instead.
 *
 * `registerDialect` is public API, so that is a real surface rather than a
 * hypothetical one.
 *
 * # Why a behavioural probe rather than a type check
 *
 * The obvious implementation asks "is this the stock class?" — comparing
 * prototypes, or method identity. That answers a narrower question than the one
 * that matters: a subclass which overrides nothing relevant is fine, and an
 * instance patched in a way we *can* forward is fine too. What matters is
 * whether the two implementations would **disagree**, which is a property of
 * behaviour.
 *
 * So: compile a handful of clauses both ways and compare. The probe is a
 * miniature corpus, and it reaches every dialect member the filter compiler
 * can consult.
 *
 * # Fails closed
 *
 * Any error — a dialect that throws on a probe, a Rust refusal, a shape it does
 * not recognise — counts as *not honoured*. Being wrong in that direction costs
 * a fallback to TypeScript; being wrong in the other costs silently different
 * SQL.
 *
 * @returns the probe descriptions that disagreed; empty means honoured.
 */
export function dialectDisagreements<D extends {name: string}, C, Q>(
  d: D,
  rust: RustSqlCore,
  compileWithTypeScript: (t: string, c: C, x: string, d: D, qi: Q) => string,
  hostDialect: (d: D) => unknown
): string[] {
  const seen = honoured.get(d as object);
  if (seen) {
    // **THE CACHE HOLDS THE FINDING; THE CONSEQUENCE MUST STILL FIRE.**
    // Returning here without `reportBypass` would make the STRICT throw happen
    // ONCE per dialect and let every later call fall through to TypeScript
    // silently — exactly what STRICT promises not to do. `reportBypass`
    // de-duplicates its own WARNING via `warned`, so the non-strict path stays
    // quiet; only the strict throw repeats, which is what strict is for.
    if (seen.length > 0) reportBypass(d.name, seen);
    return seen;
  }

  const bad: string[] = [];
  for (const probe of PROBE_CLAUSES) {
    const qi = probe.tz ? {queryTimezone: probe.tz} : {};
    let ours: string;
    let theirs: string;
    try {
      theirs = compileWithTypeScript(probe.type, probe.clause as C, PROBE_COLUMN, d, qi as Q);
      // `=probe` makes the PROBE fail while leaving the call site alone — the
      // shape a broken/absent Rust actually presents.
      if (coreFault() === 'probe') throw new Error('MALLOY_RUST_CORE_FAULT=probe');
      ours = rust.compileFilterSql(
        probe.type,
        JSON.stringify(probe.clause),
        PROBE_COLUMN,
        JSON.stringify(qi),
        JSON.stringify(hostDialect(d)),
        'verbatim',
        d.name
      );
    } catch (e) {
      bad.push(`${probe.type} ${JSON.stringify(probe.clause)}: ${(e as Error).message}`);
      continue;
    }
    if (ours !== theirs) {
      bad.push(`${probe.type} ${JSON.stringify(probe.clause)}\n      host: ${theirs}\n      rust: ${ours}`);
    }
  }

  honoured.set(d as object, bad);
  if (bad.length > 0) reportBypass(d.name, bad);
  return bad;
}

const STRICT_VAR = 'MALLOY_RUST_CORE_STRICT';
const warned = new Set<string>();

/**
 * A dialect the port claims but cannot honour is **never silently swapped**.
 *
 * With `MALLOY_RUST_CORE_STRICT` set it throws, which is what the acceptance
 * gate uses: our own runs must never quietly degrade to TypeScript and report
 * a green number that proves nothing. Without it, a real user gets correct
 * results from the TypeScript and one warning naming what differed — falling
 * back is right for them, and doing it *quietly* is not.
 */
function reportBypass(name: string, bad: string[]): void {
  const detail = `${bad.length} probe(s) differ:\n    ${bad.join('\n    ')}`;
  const message =
    `${ENABLE_VAR} is set and the dialect "${name}" is claimed, but this host's ` +
    `dialect does not behave like the one the Rust implements, so the Rust is ` +
    `being bypassed for it.\n  ${detail}`;
  if (process.env[STRICT_VAR]) throw new Error(message);
  if (warned.has(name)) return;
  warned.add(name);
  // eslint-disable-next-line no-console
  console.warn(`WARNING: ${message}`);
}

let cached: RustSqlCore | undefined;
let loadError: Error | undefined;
let attempted = false;

function isEnabled(): boolean {
  const value = process.env[ENABLE_VAR];
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

/**
 * Returns the Rust core, or `undefined` when it is not enabled.
 *
 * **Throws when it is enabled but cannot be loaded, and keeps throwing.** A
 * silent fall back to TypeScript would let a run report success while proving
 * nothing about the Rust. The failure is cached and re-thrown rather than
 * retried: caching only success would give one visible failure followed by
 * meaningless passes. The sibling loader in `malloy-filter` does the same.
 */
export function rustSqlCore(): RustSqlCore | undefined {
  if (!isEnabled()) return undefined;
  if (attempted) {
    if (loadError) throw loadError;
    return cached;
  }
  attempted = true;

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('path');
  const location =
    process.env[PATH_VAR] ??
    (process.env['MALLOY_RS']
      ? path.join(process.env['MALLOY_RS'], IN_ALUMEN)
      : path.resolve(__dirname, DEFAULT_RELATIVE_PATH));

  const fail = (message: string): never => {
    loadError = new Error(message);
    throw loadError;
  };

  let loaded: Partial<RustSqlCore>;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    loaded = require(location);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return fail(
      `${ENABLE_VAR} is set but the Rust SQL core could not be loaded from ${location}\n` +
        `  ${detail}\n` +
        'Build it with:  wasm-pack build crates/malloy-filter-wasm --target nodejs\n' +
        `Or set ${PATH_VAR} to the built package directory.`
    );
  }

  if (typeof loaded.compileFilterSql !== 'function') {
    return fail(
      `The Rust core at ${location} does not export compileFilterSql(). ` +
        'It may be stale — rebuild it with wasm-pack.'
    );
  }

  cached = loaded as RustSqlCore;
  return cached;
}
