/*
 * Fork-only. Substitute the Rust whole-query compiler for this one.
 *
 * Copyright contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * `MALLOY_RUST_QUERY=1` — ask `malloy-query` for the SQL, and **use its answer**
 * when it has one.
 *
 * # Why this exists
 *
 * `corpus/query-sql.json` is a replay: recorded `compileQuery` calls are
 * compared byte for byte. That is real tier-1 evidence — the recorded answer is
 * the string a database executes — but **nothing upstream depends on any of
 * it**. `MALLOY_RUST_CORE` substitutes `compileFilterSql` and nothing else, so
 * that gate's sensitivity is entirely filters.
 *
 * This is the seam that changes that.
 *
 * # A separate variable, deliberately
 *
 * Not folded into `MALLOY_RUST_CORE`. That gate's results carry a specific
 * meaning, and widening what the variable substitutes would silently change
 * what every measurement taken with it was about. `MALLOY_RUST_GRAPH` is
 * separate for the same reason.
 *
 * # This seam gets comparison AND substitution, which the filter seam cannot
 *
 * By the time this is called upstream has already produced its own SQL, so both
 * answers are in hand. So it compares *and* substitutes: a disagreement is
 * counted (and, under STRICT, thrown) rather than being invisible the way it is
 * where only one implementation runs. `MALLOY_RUST_CORE`'s `verbatim` mode
 * cannot do this: in verbatim mode no output comparison can prove which
 * implementation ran, because verbatim is defined as byte-identical.
 *
 * # The counter is the point, not decoration
 *
 * Without a usage counter, green cannot distinguish *compiled everything* from
 * *never asked*. A substitution with no count is a gate that asserts nothing,
 * and this one starts with the count.
 */

// **The corpus's key function, not a second one.** See `keys` below: the whole
// point of the distinct count is that it is comparable to
// `corpus/query-sql.json`, and two key functions cannot be compared, only
// believed.
import * as queryRecorder from './query-recorder';

const ENABLE_VAR = 'MALLOY_RUST_QUERY';
const PATH_VAR = 'MALLOY_RUST_QUERY_PATH';
const STRICT_VAR = 'MALLOY_RUST_QUERY_STRICT';
const STATS_VAR = 'MALLOY_RUST_QUERY_STATS';
const FAULT_VAR = 'MALLOY_RUST_QUERY_FAULT';

/**
 * **Fault injection — the twin of `rust-core.ts`'s `coreFault`.** `corrupt`
 * makes every served answer select no rows; `throw` refuses every call. Unset
 * by default and free.
 *
 * Both seams carry it so their reach is measured the SAME way and the two
 * numbers can be put in one table. A per-seam control that differed by seam
 * would produce figures nobody could compare.
 */
function queryFault(): string | undefined {
  return process.env[FAULT_VAR] || undefined;
}

interface RustQuery {
  compileQuery(
    modelJson: string,
    queryJson: string,
    optsJson: string,
    nowExpr: string
  ): string;
}

let core: RustQuery | null | undefined;

function load(): RustQuery | null {
  if (core !== undefined) return core;
  if (!process.env[ENABLE_VAR]) {
    core = null;
    return core;
  }
  try {
    const path = require('path');
    const dir =
      process.env[PATH_VAR] ??
      (process.env['MALLOY_RS']
        ? path.join(process.env['MALLOY_RS'], 'crates/malloy-query-wasm/pkg')
        : path.resolve(__dirname, '../../../../../alumen/crates/malloy-query-wasm/pkg'));
    core = require(dir) as RustQuery;
  } catch (e) {
    // **A loader that failed silently** would let the suite go green having
    // substituted nothing. Fail loudly.
    throw new Error(
      `${ENABLE_VAR} is set but the Rust query compiler could not be loaded: ` +
        `${e instanceof Error ? e.message : String(e)}\n` +
        'Build it with: wasm-pack build crates/malloy-query-wasm --target nodejs'
    );
  }
  return core;
}

export interface Tally {
  /** The Rust answered and its SQL was used. */
  served: number;
  /** The Rust declined by name; upstream's answer was used. */
  refused: number;
  /** Both answered and disagreed. **Never acceptable.** */
  mismatched: number;
  /** Calls seen while disabled, or before the model could be serialized. */
  notAsked: number;
}

const tally: Tally = {served: 0, refused: 0, mismatched: 0, notAsked: 0};
const reasons = new Map<string, number>();
const examples: string[] = [];

/**
 * The **distinct** inputs behind the call count, keyed exactly as
 * `corpus/query-sql.json` keys its cases.
 *
 * # Why this is here and not inferred
 *
 * A distinct count **read off the corpus** is not the live one: the corpus also
 * holds `ours` cases from `corpus/nested/*.malloy`, which upstream's jest suite
 * never compiles, so it overstates the population the gate can produce.
 *
 * **With this set the distinct count is a row**, and `check_query_stats.js`
 * asserts it — including that the live keys are exactly the corpus's `malloy`
 * subset, which turns *"the live population is the corpus population minus
 * ours"* from a claim into a comparison.
 *
 * # Only under STATS, deliberately
 *
 * Keying means canonicalising the whole model on every call, which is real
 * work. `MALLOY_RUST_QUERY=1` alone pays none of it; the counter run is a
 * deliberate measurement and can afford it.
 *
 * # Unioned across workers, never summed
 *
 * Each jest worker writes its own file and **the same query is compiled in
 * several of them**, so adding the per-worker distinct counts would produce a
 * number larger than the truth and smaller than the call count — which is
 * exactly the shape of a figure nobody would question. The keys go in the file;
 * the reader unions them.
 */
const keys = new Set<string>();

/**
 * Unique to this *module instance*, not this process — jest gives each test
 * file a fresh module registry while pid and worker id stay put, so a file
 * keyed by pid alone would have each test file clobber the last. Mirrors
 * `graph-check.ts`.
 */
const INSTANCE = `${process.pid}.${process.env['JEST_WORKER_ID'] ?? '0'}.${process.hrtime.bigint()}`;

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
        // The keys themselves, not a count -- see `keys` above. The reader has
        // to union across workers and cannot do that from per-worker totals.
        keys: [...keys],
        // **Which mode produced this file**, because the two are different
        // populations and the numbers are not interchangeable. Non-strict sees
        // every call the suite makes; under STRICT the first refusal throws, so
        // a failing test makes no further calls and the totals are smaller.
        // A reader with no mode flag could take `served` and `refused` from two
        // different runs and add them.
        strict: !!process.env[STRICT_VAR],
      })
    );
  } catch {
    // Statistics must never break a compile.
  }
}

export function stats(): Tally {
  return {...tally};
}

function note(reason: string): void {
  reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
}

/**
 * Ask the Rust for this query's SQL.
 *
 * Returns the SQL to use — the Rust's when it answered, upstream's otherwise.
 * **Never throws unless STRICT is set**, because a port that breaks a user's
 * compile is worse than a port that quietly declines.
 */
export function substituteQuerySQL(
  modelDef: unknown,
  query: unknown,
  prepareResultOptions: unknown,
  upstreamSql: string,
  /** The dialect's NAME, which is what the corpus keys on. */
  dialectName: string,
  dialect: {sqlNowExpr?: () => string} | undefined,
  /**
   * `compileQuery`'s third argument, reaching `loadQuery` as `emitFinalStage`.
   *
   * **Not a `prepareResultOptions` key**, so the spread below cannot carry it —
   * the same reason the recorder takes it separately. Without it the Rust
   * defaults to `true` and wraps an index build or a persist source in
   * `row_to_json(finalStage)` on postgres.
   */
  finalize?: boolean
): string {
  const rust = load();
  if (!rust) return upstreamSql;
  const strict = !!process.env[STRICT_VAR];

  // **Keyed before the call, so a `notAsked` still counts as a distinct input.**
  // Keying after would make the population a function of whether the Rust
  // answered, which is the one thing the total exists to be independent of.
  if (process.env[STATS_VAR]) {
    try {
      keys.add(
        // **`identityKey`, not `canonicalInput().key`.** The corpus keys on
        // identity rather than a hash of canonicalised content, and so does
        // this seam, because a live key set that is not the corpus's key set
        // can only be believed, never compared.
        queryRecorder.identityKey(
          modelDef,
          query,
          prepareResultOptions,
          // The corpus keys on the dialect NAME; the caller hands us the object.
          dialectName ?? '',
          queryRecorder.canonicalInput(
            modelDef,
            query,
            prepareResultOptions,
            dialectName ?? '',
            dialect,
            // Keyed only when false, exactly as the recorder keys it. Forwarding
            // it to the Rust and not here would make those cases' keys miss the
            // corpus's set comparison with every counter green.
            finalize
          ).input
        )
      );
    } catch {
      // Keying must never break a compile, and a key we could not compute is
      // not a call we did not make -- the tally is the authority on the total.
    }
  }

  let out: string;
  try {
    // **A Map does not survive `JSON.stringify`, and there are two of them.**
    // Sorted pairs, recursively, in the same shape the recorder writes — so
    // the corpus and this seam cannot disagree about how either is spelled.
    //
    // `...opts` carries everything else intact, so `buildManifest` and
    // `connectionDigests` need no threading; only the Maps (`resolvedGivens`,
    // `virtualMap`) would be lost. A virtual source crossing with
    // `virtualMap: {}` would send the Rust down the no-map branch.
    const opts = prepareResultOptions as Record<string, unknown> | undefined;
    const sortedPairs = (v: unknown): unknown =>
      v instanceof Map
        ? [...v.entries()]
            .map(([k, val]) => [k, sortedPairs(val)])
            .sort((a, b) =>
              String(a[0]) < String(b[0])
                ? -1
                : String(a[0]) > String(b[0])
                  ? 1
                  : 0
            )
        : v;
    const optsJson = JSON.stringify(
      Object.fromEntries(
        [
          ...Object.entries(opts ?? {}).map(([k, v]) => [k, sortedPairs(v)]),
          // Sibling argument, not an option — see the parameter's docstring.
          // Only when false, matching the recorder, so the two agree.
          ...(finalize === false ? [['finalize', false] as [string, unknown]] : []),
        ]
      )
    );
    out = rust.compileQuery(
      JSON.stringify(modelDef),
      JSON.stringify(query),
      optsJson,
      dialect?.sqlNowExpr?.() ?? ''
    );
  } catch (e) {
    // Serializing or crossing the boundary failed. That is not a refusal --
    // the Rust never saw the query -- and calling it one would inflate a
    // number this whole module exists to make honest.
    tally.notAsked++;
    note(`did not reach the Rust: ${e instanceof Error ? e.message : String(e)}`);
    flush();
    if (strict) throw e;
    return upstreamSql;
  }

  const answer = JSON.parse(out) as {ok?: string; refused?: string};
  if (answer.refused !== undefined) {
    tally.refused++;
    note(answer.refused);
    flush();
    if (strict) {
      throw new Error(
        `${STRICT_VAR}: the Rust query compiler refused: ${answer.refused}`
      );
    }
    return upstreamSql;
  }

  const sql = answer.ok ?? '';
  if (sql !== upstreamSql) {
    tally.mismatched++;
    if (examples.length < 5) {
      examples.push(`expected:\n${upstreamSql}\ngot:\n${sql}`);
    }
    flush();
    // **A wrong answer is never acceptable**, and unlike a refusal it is not a
    // boundary — it is a bug. Reported even when not strict, because the
    // default here still substitutes and a silent disagreement would ship.
    throw new Error(
      `the Rust query compiler produced different SQL:\nexpected:\n${upstreamSql}\ngot:\n${sql}`
    );
  }

  tally.served++;
  const fault = queryFault();
  if (fault === 'throw') {
    flush();
    throw new Error('MALLOY_RUST_QUERY_FAULT=throw: forced seam refusal');
  }
  flush();
  return fault === 'corrupt' ? `SELECT * FROM (${sql}) AS f WHERE 1=0` : sql;
}
