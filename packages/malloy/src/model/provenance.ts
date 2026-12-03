/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * SPDX-License-Identifier: MIT
 */

/**
 * **Where a recorded case came from** — `runner:spec#test:<entity>`.
 *
 * NOT PART OF MALLOY. Fork-only, like `rust-core.ts` — see RUST-PORT-NOTICE.md.
 *
 * # Why this file exists
 *
 * `answer-recorder.ts`, `expr-recorder.ts` and `query-recorder.ts` all record
 * provenance, and the copies are only useful while they produce the same
 * string, because a resync sweep (`tools/resync_sweep.js`) compares provenance
 * across corpora. One spelling here keeps them from diverging.
 *
 * A query-as-source must be named `qsrc(<inner>)`, e.g. `qsrc(table:aTable)`,
 * not `struct:query_source:QuerySource-<uuid-0>`: the second names a
 * **canonicalised uuid**, which is exactly the volatility `struct:` exists to
 * avoid naming.
 *
 * # What is shared and what is NOT
 *
 * The **spelling** of provenance is shared. The **decision to record** is not:
 * each recorder still owns its own seam, its own `seen` map and its own
 * canonicalisation. This module holds pure functions over a `sourceDef` and two
 * globals, and knows nothing about any corpus.
 */

import {createHash} from 'crypto';

/**
 * The entity a case is ABOUT, as text a human wrote wherever possible.
 *
 * `selectStr` and `tablePath` are the two that are genuinely source text. A
 * query-as-source carries its source inside `query.structRef`, so it is
 * followed — bounded, because a malformed IR must not spin.
 *
 * **The `struct:` fallback is deliberate and must stay visible.** `__stage0`
 * and `QuerySource-<uuid>` are structural names, not source text, and naming
 * them as such is what keeps the absence readable rather than disguised.
 */
export function entityTextId(def: unknown, depth = 0): string {
  const d = def as {
    selectStr?: unknown;
    tablePath?: unknown;
    query?: {structRef?: unknown};
    type?: unknown;
    name?: unknown;
  } | null;
  if (typeof d?.selectStr === 'string') {
    return 'sql:' + createHash('sha256').update(d.selectStr).digest('hex').slice(0, 10);
  }
  if (typeof d?.tablePath === 'string') return 'table:' + d.tablePath;
  if (depth < 8 && d?.query) {
    const inner = entityTextId(d.query.structRef, depth + 1);
    if (!inner.startsWith('struct:')) return `qsrc(${inner})`;
  }
  // **Structural, and it says so.** `__stage0` is not source text.
  return `struct:${String(d?.type ?? '?')}:${String(d?.name ?? '?')}`;
}

/**
 * The spec file being run, or the `ours` model naming itself. Globals only.
 *
 * `cwd` is the project root under jest; keeping the path relative keeps the
 * corpus free of one machine's home directory — the same reason
 * `canonVolatile` exists.
 */
export function provenanceSpec(): string | undefined {
  try {
    const ours = process.env['MALLOY_CORPUS_SOURCE'];
    if (typeof ours === 'string' && ours.length > 0) return ours;
    const g = globalThis as {expect?: {getState?: () => {testPath?: string} | undefined}};
    const p = g.expect?.getState?.()?.testPath;
    if (typeof p !== 'string') return undefined;
    const cwd = process.cwd();
    return p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p;
  } catch {
    return undefined;
  }
}

/**
 * The jest test currently running, or `undefined`.
 *
 * **Deliberately no fallback under `run_ours`**: there is no test there, and
 * inventing a name would make an absence look like a value.
 */
export function provenanceTest(): string | undefined {
  try {
    const g = globalThis as {
      expect?: {getState?: () => {currentTestName?: string} | undefined};
    };
    const n = g.expect?.getState?.()?.currentTestName;
    return typeof n === 'string' && n.length > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** Which harness is running — `run_ours` sets `MALLOY_CORPUS_SOURCE`. */
export function provenanceRunner(): string {
  return process.env['MALLOY_CORPUS_SOURCE'] ? 'run_ours' : 'jest';
}

/**
 * `runner:spec#test:<entity>` — the whole string, for a recorder that wants it.
 *
 * **Defensive on every step**, because the cost of being wrong is asymmetric: a
 * missing component loses one field, and a throw here loses the whole record and
 * every record after it in that worker.
 */
export function provenanceFor(sourceDef: unknown): string | undefined {
  try {
    const spec = provenanceSpec();
    const test = provenanceTest() ?? '';
    return `${provenanceRunner()}:${spec ?? '?'}#${test}:${entityTextId(sourceDef)}`;
  } catch {
    return undefined;
  }
}
