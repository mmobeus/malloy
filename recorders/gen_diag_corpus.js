#!/usr/bin/env node
/*
 * The diagnostics oracle: a Malloy source -> the translator's final `problems`.
 *
 *   node recorders/gen_diag_corpus.js <path-to-malloy> [--accept-drift] [--drop-suite <name>]
 *
 * `specs/diagnostics.md` is the contract: upstream's
 * langtests compare `problems` POSITION BY POSITION on code, severity, exact
 * message, range and `data`, and `toLog` fails on any extra entry.
 *
 * WHY A NEW CORPUS AND NOT A FIELD ON AN OLD ONE
 * ----------------------------------------------
 * `query-sql.json` is recorded at `compileQuery`, which only a model that
 * TRANSLATED ever reaches. A model upstream rejects is not in any corpus
 * recorded before this one — and the rejected models are where the error
 * assertions live. The fork's `model/diag-recorder.ts` records at
 * `MalloyTranslator.translate`, the one place every final `problems` list
 * exists, `TestTranslator` included.
 *
 * WHICH SUITE
 * -----------
 * The `core` gate row (`lib/dialects.js`) without the specs the oracle does
 * not record, and then the `*.db-all.spec.ts` files under the duckdb row's
 * env, each with its own env. The `db-all` files are the specs every database
 * runs, and a spec upstream moves there from `core` would otherwise leave this
 * corpus (streaming.spec's 18 documents at 0bb253203); one dialect records
 * their documents, since the text is the same on each. The langtests are the
 * population that matters. Jest runs under `node --no-sparkplug`, as the
 * fork's own test scripts do.
 *
 * THE KEY EXCLUDES THE ANSWER
 * ---------------------------
 * A record is keyed by its INPUTS — url, source text, and the replay inputs
 * (`live`) when the recorder carries them — never by its `problems`. Two
 * compiles that agree on every input must agree on the answer; if they do not,
 * this refuses loudly rather than storing both, the query recorder's rule.
 * A record with no source text cannot be replayed and is counted, not kept.
 *
 * `live` (the shim's `LiveInputs`) CARRIES UPSTREAM'S ANSWER in two fields,
 * `upstreamErrored` and `upstreamLog`. Keying on those would put the answer in
 * the key, so they are stripped before keying and storing, with the
 * diagnostic-only `probe`. The crate call (`crateAnswer`) reads neither.
 *
 * THE LARGE INPUTS ARE POOLED
 * ---------------------------
 * Every langtest compiles against one prelude, so `extending` and the schema
 * lists repeat on nearly every record. Each is stored once in `pool` by
 * digest and a record holds `{$ref: <digest>}`; the replay rehydrates.
 *
 * THE DATABASE ENV IS REQUIRED
 * ----------------------------
 * The database environment fails silently, and the recorder is its quietest
 * victim. Without it the row's `streaming` and `multi_connection`
 * specs fail on connection, and a failed test records what it reached.
 */

'use strict';

const {execFileSync} = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {rsLib} = require('./lib/rs');
const {corpusPath} = require('./lib/corpus');
const {readDir} = require('./lib/capture');
const {assertNoSuiteVanished, dropSuitesFrom} = require('./lib/suite_floor');
const {writeFileAtomic} = rsLib('write_atomic');
const {assertOracleIsNotSubstituted} = rsLib('oracle_purity');
const {DIALECTS, recordedArgs} = rsLib('dialects');

const OUT = corpusPath('diagnostics.json');
/**
 * What is recorded: each a row's env and the jest arguments run under it. The duckdb run is its
 * database project's `db-all` files alone.
 */
const RUNS = [
  {row: 'core'},
  {row: 'duckdb', args: ['--testPathPatterns', '\\.db-all\\.spec\\.[jt]sx?$', '--selectProjects', 'duckdb']},
];

/** Stable JSON: object keys sorted, so a digest is a function of content. */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map(k => `${JSON.stringify(k)}:${stable(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}
const digest = v => crypto.createHash('sha256').update(stable(v)).digest('hex').slice(0, 16);

/**
 * The inputs. Never the answer. `host` is what the HOST told the translator
 * beyond the shim's `live`: fetch errors in its zones and the pretranslated
 * models it was handed. The first collision on real data was one source text,
 * `import "child"`, with the child's fetch FAILING in one test and arriving
 * PRETRANSLATED in another — same `live`, two answers.
 */
const keyOf = r => digest({url: r.url, source: r.source, live: r.live ?? null, host: r.host ?? null});

/**
 * **A MINTED id is random per run, and a key containing one is not a key.**
 * Every one in this corpus is a VERSION-4 uuid — random by definition, so
 * never an input — and they reach the key three ways, each visible by comparing
 * two regenerations:
 *
 *   internal://loadModel/<v4>, internal://extendModel/<v4>   none shared across two runs
 *   QuerySource-<v4>                                          a name minted inside an extending model
 *   host.pretranslated's hash                                 a DERIVED v5 over a model holding v4s —
 *                                                             canonicalised in the fork's recorder
 *
 * Left in the key, they re-key hundreds of (url, text) pairs on every
 * regeneration, far over the drift guard's ceiling, so the corpus could only be
 * rewritten with `--accept-drift` and the guard would be decorative.
 *
 * Each distinct v4 in a record becomes a stable, still-valid v4 numbered by
 * FIRST APPEARANCE in that record, so the relations a replay needs survive (a
 * `sourceURL` equal to its closure member's url, a problem's `at.url` equal to
 * its source) and the randomness does not. **A v5 is left alone**: it is
 * derived from content, and is exactly the identity a key should keep. Applied to
 * the whole record, upstream's `problems` included, as the IR recorder
 * canonicalises volatile urls.
 */
const V4 = /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g;
function canonMinted(r) {
  const seen = new Map();
  const s = JSON.stringify(r).replace(V4, id => {
    if (!seen.has(id)) seen.set(id, `00000000-0000-4000-8000-${String(seen.size + 1).padStart(12, '0')}`);
    return seen.get(id);
  });
  return JSON.parse(s);
}

/** `live` fields that are upstream's ANSWER or diagnostics — never inputs. */
const NOT_INPUTS = ['upstreamErrored', 'upstreamLog', 'probe'];
/** `live` fields large and repeated enough to pool by digest. */
const POOLED = ['extending', 'tableDefs', 'sqlDefs', 'extendingExports', 'extendingAnnotations', 'extendingRegistry'];

function poolLive(live, pool) {
  if (!live || typeof live !== 'object') return live;
  const out = {};
  for (const [k, v] of Object.entries(live)) {
    if (NOT_INPUTS.includes(k) || v === undefined) continue;
    if (POOLED.includes(k)) {
      const d = digest(v);
      pool[d] = v;
      out[k] = {$ref: d};
    } else {
      out[k] = v;
    }
  }
  return out;
}

function record(malloyDir) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-diag-'));
  for (const run of RUNS) {
    const row = DIALECTS.find(d => d.name === run.row);
    if (!row) throw new Error(`lib/dialects.js has no '${run.row}' row`);
    const args = run.args ?? recordedArgs(row.projects);
    process.stderr.write(`recording ${args.join(' ')} under the ${run.row} row's env into ${dir}…\n`);
    try {
      execFileSync(
        process.execPath,
        ['--no-sparkplug', './node_modules/.bin/jest', ...args],
        {
          cwd: malloyDir,
          stdio: ['ignore', 'ignore', 'inherit'],
          env: {...process.env, ...row.env, MALLOY_DIAG_CORPUS: dir},
        }
      );
    } catch {
      // A suite that exits non-zero still records; `assertNoSuiteVanished` is what
      // turns "contributed nothing" into an error.
    }
  }
  return readDir(dir);
}

function shape(raw) {
  const census = {records: raw.length, noSource: 0, noSourceBySpec: {}, duplicates: 0};
  const pool = {};
  const byKey = new Map();
  for (const rRaw of raw) {
    const r0 = canonMinted(rRaw);
    if (typeof r0.source !== 'string') {
      census.noSource++;
      const s = r0.spec ?? '?';
      census.noSourceBySpec[s] = (census.noSourceBySpec[s] || 0) + 1;
      continue;
    }
    const r = {...r0, ...(r0.live !== undefined ? {live: poolLive(r0.live, pool)} : {})};
    const key = keyOf(r);
    const answer = stable(r.problems);
    const held = byKey.get(key);
    if (held) {
      if (stable(held.problems) !== answer) {
        throw new Error(
          `collision: ${key} (${r.url}) — the same inputs produced two different ` +
            `problem lists.\n  first:  ${held.provenance}\n  second: jest:${r.spec ?? '?'}#${r.test ?? '?'}\n` +
            'The key is missing an input the answer depends on; do not store both.'
        );
      }
      census.duplicates++;
      continue;
    }
    byKey.set(key, {
      key,
      from: 'malloy',
      url: r.url,
      source: r.source,
      compiled: r.compiled,
      problems: r.problems,
      ...(r.live !== undefined ? {live: r.live} : {}),
      ...(r.host !== undefined ? {host: r.host} : {}),
      provenance: `jest:${r.spec ?? '?'}#${r.test ?? '?'}`,
    });
  }
  const cases = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
  return {cases, census, pool};
}

function main() {
  const malloyDir = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : require('./lib/fork').forkPath();
  if (!malloyDir) {
    process.stderr.write('usage: gen_diag_corpus.js <path-to-malloy> [--accept-drift]\n');
    process.exit(2);
  }
  assertOracleIsNotSubstituted("reference/corpora/diagnostics.json");
  if (!process.env.PGHOST || !process.env.MYSQL_HOST) {
    process.stderr.write(
      'the database env block is not exported — the row\'s ' +
        'postgres/mysql specs would fail on connection and record what they reached\n'
    );
    process.exit(2);
  }
  const accept = process.argv.includes('--accept-drift');
  const {cases, census, pool} = shape(record(malloyDir));

  if (fs.existsSync(OUT) && !accept) {
    const {missingCeiling, missingMessage} = require('./lib/missing_ceiling');
    const held = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    const now = new Map(cases.map(c => [c.key, stable(c.problems)]));
    const drifted = [];
    const gone = [];
    for (const c of held.cases) {
      if (!now.has(c.key)) gone.push(c.key);
      else if (now.get(c.key) !== stable(c.problems)) drifted.push(c.key);
    }
    const heldKeys = new Set(held.cases.map(c => c.key));
    const added = cases.filter(c => !heldKeys.has(c.key)).map(c => c.key);
    const ceiling = missingCeiling(held.cases.length);
    process.stderr.write(
      `  drift: ${drifted.length} changed, ${gone.length} not produced ` +
        `(ceiling ${ceiling}), ${added.length} new\n`
    );
    if (drifted.length) {
      process.stderr.write(
        `\n${drifted.length} recorded problem list(s) CHANGED. Understand the ` +
          'change, then --accept-drift.\n  ' + drifted.slice(0, 5).join('\n  ') + '\n'
      );
      process.exit(1);
    }
    if (gone.length > ceiling) {
      process.stderr.write(missingMessage(gone.length, held.cases.length, {gone, added}));
      process.exit(1);
    }
  }

  const bySuite = cases.reduce((m, c) => ((m[c.from] = (m[c.from] || 0) + 1), m), {});
  const withProblems = cases.filter(c => c.problems.length > 0).length;
  const notCompiled = cases.filter(c => !c.compiled).length;
  const byFirstCode = {};
  for (const c of cases) {
    const k = c.problems.length ? c.problems[0].code : '(none)';
    byFirstCode[k] = (byFirstCode[k] || 0) + 1;
  }
  if (!cases.length || !withProblems) {
    // **A recording harness must fail loudly when a source records nothing.**
    throw new Error(
      `recorded ${cases.length} case(s), ${withProblems} with problems — the ` +
        'recorder did not run, or MALLOY_DIAG_CORPUS did not reach it'
    );
  }

  const {generatedFrom} = require('./lib/generated_from');
  assertNoSuiteVanished(OUT, bySuite, dropSuitesFrom(process.argv));
  writeFileAtomic(
    OUT,
    JSON.stringify({
      description:
        "A Malloy source -> the translator's final `problems`, per input. The " +
        'contract is specs/diagnostics.md: code, severity, exact message, range, ' +
        'data, and the list order and length.',
      generatedFrom: generatedFrom(malloyDir, 'recorders/gen_diag_corpus.js'),
      counts: {
        cases: cases.length,
        withProblems,
        notCompiled,
        bySuite,
        byFirstCode: Object.fromEntries(
          Object.entries(byFirstCode).sort((a, b) => b[1] - a[1])
        ),
        // What the recorder produced and this file did not keep, carried into
        // the artifact so "nothing was dropped" is readable, not re-runnable.
        census,
        pooled: Object.keys(pool).length,
      },
      pool,
      cases,
    }) + '\n'
  );
  process.stderr.write(
    `wrote ${cases.length} case(s), ${withProblems} with problems, ` +
      `${notCompiled} not compiled -> reference/corpora/diagnostics.json\n`
  );
}

if (require.main === module) main();
module.exports = {keyOf, shape, stable, poolLive, NOT_INPUTS};
