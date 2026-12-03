/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * Records the translator's final **`problems`**, so a second implementation's
 * diagnostics can be checked against them.
 *
 * NOT PART OF MALLOY. Fork-only, like `query-recorder.ts` and
 * `answer-recorder.ts` — see RUST-PORT-NOTICE.md. With `MALLOY_DIAG_CORPUS`
 * unset, which is the only state upstream is ever in, `recordTranslation()`
 * returns on its first line and nothing here runs.
 *
 * # Why a new recording point
 *
 * `query-recorder.ts` records at `compileQuery`, which only a model that
 * TRANSLATED ever reaches. A model upstream rejects never gets there, so no
 * corpus recorded before this file carries a single failed translation — and
 * the failed translations are where upstream's error assertions live
 * (`specs/diagnostics.md` §5).
 *
 * Every translation, `TestTranslator` included, ends in
 * `MalloyTranslator.translate`, and the langtest matchers read
 * `problemResponse().problems` — the root logger's whole log — after it. So
 * that is the one place a final `problems` list exists for every model.
 *
 * # What a record carries
 *
 * The source's text — the translator's own `importZone` entry for its url, not
 * `source-texts.ts`, which stores nothing unless the QUERY corpus is being
 * recorded — and its hash (`generateHash`, the function upstream hashes
 * model contents with), whether the translation produced a `modelDef`, and each
 * logged entry's `code`, `severity`, `message`, `at` and `data` — the fields
 * `specs/diagnostics.md` names as contract — plus `errorTag` and
 * `replacement`, which are not contract but cost nothing to keep and are that
 * spec's open question 3. `data` is kept verbatim, `undefined` included (JSON
 * drops the key), because the matcher compares it by `JSON.stringify`.
 *
 * # A recorder must never change what the compiler returns
 *
 * The write is wrapped. A recording failure is reported on stderr and the
 * translation's answer is untouched.
 */

import * as fs from 'fs';
import * as path from 'path';
import type {LogMessage} from '../lang/parse-log';
import {provenanceSpec, provenanceTest} from './provenance';
import {generateHash} from './utils';

const CORPUS_VAR = 'MALLOY_DIAG_CORPUS';

export interface RawDiagRecord {
  url: string;
  sourceHash: string | null;
  source: string | null;
  /** Did the translation produce a `modelDef`? */
  compiled: boolean;
  problems: Array<{
    code: string;
    severity: string;
    message: string;
    at?: {url: string; range: unknown};
    data?: unknown;
    errorTag?: string;
    replacement?: string;
  }>;
  /** The shim's `LiveInputs` — what a replay hands the crate. */
  live?: unknown;
  /** Fetch errors per zone, and each pretranslated model's hash — see `hostInputsOf`. */
  host?: {
    errors: Record<string, Record<string, string>>;
    pretranslated: Record<string, string>;
  };
  spec?: string;
  test?: string;
}

/** The pretranslated models by HASH: identity is what the key needs, and the
 * models themselves are large and are not handed to the crate by the shim. */
function hostRecord(h: {
  errors: Record<string, Record<string, string>>;
  pretranslated: Record<string, unknown>;
}): {
  errors: Record<string, Record<string, string>>;
  pretranslated: Record<string, string>;
} {
  const pretranslated: Record<string, string> = {};
  for (const [url, m] of Object.entries(h.pretranslated)) {
    pretranslated[url] = generateHash(canonV4(JSON.stringify(m)));
  }
  return {errors: h.errors, pretranslated};
}

/**
 * **A pretranslated model carries MINTED ids** — `QuerySource-<v4>` names,
 * `internal://loadModel/<v4>` urls — random per run, so a hash over its JSON
 * would be a different key every regeneration. Each distinct version-4 uuid
 * becomes a stable one numbered by first appearance, as `gen_diag_corpus.js`
 * does for the whole record; a v5, being derived from content, is left alone.
 */
const V4 =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g;
function canonV4(s: string): string {
  const seen = new Map<string, string>();
  return s.replace(V4, id => {
    if (!seen.has(id)) {
      seen.set(
        id,
        `00000000-0000-4000-8000-${String(seen.size + 1).padStart(12, '0')}`
      );
    }
    return seen.get(id)!;
  });
}

/** One record per translator: `translate` returns a cached final answer. */
const recorded = new WeakSet<object>();

export function recordTranslation(
  translator: object,
  url: string,
  source: string | undefined,
  final: boolean,
  compiled: boolean,
  problems: LogMessage[],
  live: () => unknown,
  host: () => {
    errors: Record<string, Record<string, string>>;
    pretranslated: Record<string, unknown>;
  }
): void {
  if (!process.env[CORPUS_VAR]) return;
  // **A recording never runs under the substitution.** `hostRecord` hashes the pretranslated model with `JSON.stringify`
  // UNSORTED, the one key-order-dependent hash in either repo; it is fed
  // upstream's model and stays stable only while upstream's is what it sees.
  // Under `MALLOY_RUST_AST` the crate's answer would reach it with the crate's
  // key order, and every record's identity would move. Refusing is the guard
  // the runbook can rely on; sorting would re-key the corpus that exists.
  if (process.env['MALLOY_RUST_AST']) {
    throw new Error(
      `${CORPUS_VAR} and MALLOY_RUST_AST are both set: a diagnostics recording ` +
        'must see upstream\'s own models (the pretranslated hash is key-order ' +
        'dependent). Unset one.'
    );
  }
  if (!final || recorded.has(translator)) return;
  recorded.add(translator);
  try {
    const rec: RawDiagRecord = {
      url,
      sourceHash: source === undefined ? null : generateHash(source),
      source: source ?? null,
      compiled,
      problems: problems.map(p => ({
        code: p.code,
        severity: p.severity,
        message: p.message,
        ...(p.at ? {at: {url: p.at.url, range: p.at.range}} : {}),
        data: p.data,
        ...(p.errorTag !== undefined ? {errorTag: p.errorTag} : {}),
        ...(p.replacement !== undefined ? {replacement: p.replacement} : {}),
      })),
      live: live(),
      host: hostRecord(host()),
      spec: provenanceSpec(),
      test: provenanceTest(),
    };
    const dir = process.env[CORPUS_VAR] as string;
    const name = `${process.pid}.${process.env['JEST_WORKER_ID'] ?? '0'}.jsonl`;
    fs.appendFileSync(path.join(dir, name), JSON.stringify(rec) + '\n');
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error(`[diag-recorder] ${(e as Error).message}`);
  }
}
