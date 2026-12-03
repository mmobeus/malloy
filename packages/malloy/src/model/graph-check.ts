/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * Check an experimental Rust query graph against this one, live, on every
 * query the suite compiles.
 *
 * NOT PART OF MALLOY. Fork-only, like `rust-core.ts` and `answer-recorder.ts`
 * — see RUST-PORT-NOTICE.md. With `MALLOY_RUST_GRAPH` unset, which is the only
 * state upstream is ever in, `check()` returns on its first line.
 *
 * # Why this exists when there is already a corpus
 *
 * `corpus/graph-fixtures.json` is a **snapshot**, and it is keyed by a hash of
 * the turtle, so each distinct query is recorded once. It cannot see a shape that only arises
 * in a combination the snapshot does not contain, and it goes stale the moment
 * upstream changes.
 *
 * Running both graphs inside the compiler makes upstream's own suite the gate:
 * every query, every run, for as long as the suite takes.
 *
 * # Refusal is not disagreement
 *
 * The Rust answers `{"refused": …}` for shapes it does not implement — index
 * segments, IR its type layer cannot express. Those are **counted, not failed**.
 * A port whose boundary is invisible cannot be developed safely, and a check
 * that treats "I do not implement this" as "I disagree with you" would force
 * exactly the approximation this project refuses to make.
 *
 * # Modes
 *
 *   MALLOY_RUST_GRAPH=1        compare and count; report at exit
 *   MALLOY_RUST_GRAPH=strict   as above, and THROW on any disagreement
 *
 * `strict` is what makes the suite a gate rather than a report.
 */

const ENABLE_VAR = 'MALLOY_RUST_GRAPH';
const PATH_VAR = 'MALLOY_RUST_GRAPH_PATH';

/** The surface the Rust graph exposes. JSON in, a JSON envelope out. */
export interface RustGraph {
  graphAnswers(sourceJson: string, turtleJson: string, phase: string): string;
}

let core: RustGraph | null | undefined;

function load(): RustGraph | null {
  if (core !== undefined) return core;
  const enabled = process.env[ENABLE_VAR];
  if (!enabled) {
    core = null;
    return core;
  }
  try {
    const path = require('path');
    const dir =
      process.env[PATH_VAR] ??
      (process.env['MALLOY_RS']
        ? path.join(process.env['MALLOY_RS'], 'crates/malloy-graph-wasm/pkg')
        : path.resolve(__dirname, '../../../../../alumen/crates/malloy-graph-wasm/pkg'));

    core = require(dir) as RustGraph;
  } catch (e) {
    // A loader that failed silently would let the suite go green having
    // checked nothing. Fail loudly, at once, rather than degrade to a no-op.
    throw new Error(
      `${ENABLE_VAR} is set but the Rust graph could not be loaded: ` +
        `${e instanceof Error ? e.message : String(e)}\n` +
        'Build it with: wasm-pack build crates/malloy-graph-wasm --target nodejs'
    );
  }
  return core;
}

export interface Tally {
  matched: number;
  refused: number;
  mismatched: number;
  notCompared: number;
}

const tally: Tally = {matched: 0, refused: 0, mismatched: 0, notCompared: 0};

/**
 * A name unique to this *module instance*, not just this process.
 *
 * jest gives each test file a fresh module registry while pid and worker id
 * stay put, so `tally` resets per test file and a file keyed by pid alone would
 * have each test file clobber the last. `hrtime` distinguishes the
 * generations, and the aggregate is the SUM over files.
 */
const INSTANCE = `${process.pid}.${process.env['JEST_WORKER_ID'] ?? '0'}.${process.hrtime.bigint()}`;

/** Write this instance's tally, if asked. Overwrites only its own file. */
function flush(): void {
  const dir = process.env['MALLOY_RUST_GRAPH_STATS'];
  if (!dir) return;
  try {
    const fs = require('fs');

    const path = require('path');
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(
      path.join(dir, `${INSTANCE}.json`),
      JSON.stringify({tally, reasons: [...reasons.entries()], examples})
    );
  } catch {
    // Statistics must never break a compile.
  }
}
const reasons = new Map<string, number>();
const examples: string[] = [];

export function stats(): Tally {
  return {...tally};
}

/** Stable stringify, so key order never counts as a difference. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return (
      '{' +
      Object.keys(o)
        .sort()
        .filter(k => o[k] !== undefined)
        .map(k => JSON.stringify(k) + ':' + canon(o[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(v === undefined ? null : v);
}

function note(reason: string): void {
  reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
}

/**
 * Compare the Rust graph's answers with this one's.
 *
 * `ours` must be exactly what `answer-recorder.ts` would record, so the two
 * implementations are compared through one description rather than two.
 */
export function check(
  sourceDef: unknown,
  turtleDef: unknown,
  root: unknown,
  phase: string
): void {
  const rust = load();
  if (!rust) return;
  // Described only once the check is known to be on: the walk is cheap but it
  // is not free, and upstream must pay nothing for a fork-only experiment.

  const ours = (
    require('./answer-recorder') as {
      describe(root: unknown): unknown[];
    }
  ).describe(root);
  let verdict: {ok?: unknown[]; refused?: string};
  try {
    const out = rust.graphAnswers(
      JSON.stringify(canonInput(sourceDef)),
      JSON.stringify(canonInput(turtleDef)),
      phase
    );
    verdict = JSON.parse(out);
  } catch (e) {
    tally.notCompared++;
    note(`binding threw: ${e instanceof Error ? e.message : String(e)}`);
    flush();
    return;
  }

  if (verdict.refused !== undefined) {
    tally.refused++;
    note(`refused: ${verdict.refused}`);
    flush();
    return;
  }

  const theirs = canon(verdict.ok);
  const mine = canon(ours);
  if (theirs === mine) {
    tally.matched++;
    flush();
    return;
  }
  tally.mismatched++;
  flush();
  if (examples.length < 5) {
    examples.push(`\n  ours: ${mine}\n  rust: ${theirs}`);
  }
  if (process.env[ENABLE_VAR] === 'strict') {
    throw new Error(
      `Rust graph disagrees with TypeScript:${examples[examples.length - 1]}`
    );
  }
}

/**
 * The same canonicalisation the fixture recorder applies.
 *
 * Positions are replaced rather than deleted: upstream's `Note` requires `at`,
 * so a stripped annotation is no longer valid IR and the Rust type layer's
 * untagged fallback accepts it as something else, giving a wrong answer that
 * looks like the port's. See `answer-recorder.ts`.
 */
const CANON_LOCATION = {
  url: 'internal://<run>',
  range: {start: {line: 0, character: 0}, end: {line: 0, character: 0}},
};

function canonInput(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonInput);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'at' || k === 'location') {
        out[k] = CANON_LOCATION;
        continue;
      }
      if (k === 'url') {
        out[k] = CANON_LOCATION.url;
        continue;
      }
      if (/(^|[a-z])(ID|Id)$/.test(k)) continue;
      out[k] = canonInput(val);
    }
    return out;
  }
  if (typeof v === 'string') {
    return v.replace(/internal:\/\/[^\s"',)]*/g, 'internal://<run>');
  }
  return v;
}

/** One line per outcome, for a runner to print. */
export function report(): string {
  const lines = [
    `rust graph: ${tally.matched} matched, ${tally.refused} refused, ` +
      `${tally.mismatched} MISMATCHED, ${tally.notCompared} not compared`,
  ];
  for (const [why, n] of [...reasons.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`  ${String(n).padStart(6)}  ${why}`);
  }
  return lines.concat(examples).join('\n');
}
