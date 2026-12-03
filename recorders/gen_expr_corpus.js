#!/usr/bin/env node
/*
 * What the expression walk emits, recorded from upstream's own suites.
 *
 *   node recorders/gen_expr_corpus.js <path-to-malloy> [--publisher <dir>] [--accept-drift]
 *
 * WHAT THIS IS FOR
 * ----------------
 * The oracle for `expression_compiler.ts`, built BEFORE the Rust. The graph had
 * an oracle before it had an implementation; the walk gets the same.
 *
 * WHY A POSITION IS PART OF EVERY KEY
 * -----------------------------------
 * `exprToSQL(resultSet, context, expr, state)` takes two live objects, and the
 * same expression emits different SQL at different positions — one of the first
 * records taken reads
 *
 *     CASE WHEN group_set=2 THEN COUNT(1) END
 *
 * where the `2` is the result node's group set. So each record carries the
 * result-tree path and the namespace path, which are exactly the coordinates a
 * Rust implementation can rebuild from `(source, turtle)`. That is why the
 * graph had to land first.
 *
 * WHAT IT IS WORTH, AND WHAT IT IS NOT
 * ------------------------------------
 * This records SQL TEXT: text is the assertion, executed results are the
 * authority. A drift here means "something changed", not "something
 * broke" — the conformance loop across three databases remains the thing that
 * says which. Recorded deliberately as the brittle half.
 *
 * SOURCES ARE DEDUPED, as in gen_graph_fixtures.js: they are large and shared.
 */
'use strict';

const {execFileSync} = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {rsLib} = require('./lib/rs');
const {corpusPath, writeCorpus} = require('./lib/corpus');
const {capturedDir, readDir} = require('./lib/capture');
const {assertNoSuiteVanished, dropSuitesFrom} = require('./lib/suite_floor');
const {writeFileAtomic} = rsLib('write_atomic');
const {assertOracleIsNotSubstituted} = rsLib('oracle_purity');
assertOracleIsNotSubstituted();

const OUT = corpusPath('expr-walk.json');

function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') {
    return (
      '{' +
      Object.keys(v)
        .sort()
        .map(k => JSON.stringify(k) + ':' + canon(v[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(v === undefined ? null : v);
}

const digest = v =>
  crypto.createHash('sha256').update(canon(v)).digest('hex').slice(0, 16);

/**
 * The skip census, totalled across every source of records.
 *
 * **It is written into the artifact, not only to stderr.** Generator stderr
 * scrolls; a field in the file the corpus test loads does not. A claim that the
 * skip census is empty, made from an *absence of output*, could not be checked
 * afterwards without re-running the suites. A corpus that records what it DECLINED is strictly more
 * honest than one that records only what it kept.
 */
const CENSUS = {unaddressable: 0, binding: 0};

/**
 * Report a suite's skips. **Printed even at zero**, which is the whole point.
 *
 * `unaddressable` counts nodes absent from their own parent's `structs()` — an
 * upstream tree-invariant violation — so 0 means the invariant held, not that
 * the counter measures nothing. And a `binding` zero means every
 * binding-determined call was replayable, which is a fact worth printing.
 *
 * **Do not wrap this in `if (skipped.unaddressable || skipped.binding)`**: an
 * empty census and a recorder that never loaded would then produce the same
 * output, silence.
 */
function reportSkips(label, skipped) {
  CENSUS.unaddressable += skipped.unaddressable;
  CENSUS.binding += skipped.binding;
  process.stderr.write(
    `  ${label}: skipped ${skipped.binding} call(s) whose answer a binding ` +
      `determines; ${skipped.unaddressable} unreachable from ` +
      'their own parent\n'
  );
}

function runSuite(label, cwd, cmd, args, extraEnv, suite) {
  // A shared capture, if `gen_corpora.js` took one. Absent, this runs the
  // suite itself exactly as before — see `lib/capture.js` for why that
  // fallback is not optional.
  const pre = capturedDir('expr', suite);
  const dir = pre ?? fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-expr-'));
  if (pre) {
    process.stderr.write(`reading ${label} from the shared capture…\n`);
  } else {
    process.stderr.write(`running ${label} with the expression recorder on…\n`);
    try {
      execFileSync(cmd, args, {
        cwd,
        env: {...process.env, ...extraEnv, MALLOY_EXPR_CORPUS: dir},
        stdio: ['ignore', 'ignore', 'ignore'],
        maxBuffer: 1 << 28,
      });
    } catch (e) {
      // A failing suite still records; the caller decides whether that matters.
      // **But a suite killed by a SIGNAL is not a suite with failing tests**, so
      // this line reports the two differently. A worker segfault leaves the
      // recorded population INCOMPLETE, and the only thing standing between that
      // and a silently shrunken corpus is `assertNoSuiteVanished`. `stdio` is
      // ignored here, so this line is the only trace either way: it says which
      // happened.
      // `status` is null when the child never ran (spawn failure), so fall
      // through to `code` rather than printing an uninformative `exit ?`.
      const how = e.signal
        ? `KILLED BY ${e.signal}`
        : e.status != null
          ? `exit ${e.status}`
          : `never ran (${e.code ?? String(e.message).split('\n')[0]})`;
      process.stderr.write(`  (${label} ${how} — recording anyway)\n`);
      if (e.signal) {
        process.stderr.write(
          '   a signal means workers died: the population may be INCOMPLETE, and\n' +
            '   only the vanish guard is between that and a shrunken corpus\n'
        );
      }
    }
  }
  const byKey = new Map();
  const skipped = {unaddressable: 0, binding: 0};
  {
    for (const rec of readDir(dir)) {
      // A skip line, not a record. The recorder cannot hand us a number --
      // it runs in jest workers and we are a different process -- so it writes
      // one line per skipped call and we sum them here. Both of its in-process
      // counters were exported and read by nobody, which is a silent drop
      // wearing the word "counted".
      if (rec.skip) {
        skipped[rec.skip] = (skipped[rec.skip] ?? 0) + 1;
        continue;
      }
      agreeOrThrow(byKey.get(rec.key), rec, 'this suite');
      byKey.set(rec.key, rec);
    }
  }
  if (!pre) fs.rmSync(dir, {recursive: true, force: true});
  // Force these non-zero with `MALLOY_EXPR_CORPUS_CONTROL=unaddressable` or
  // `=binding`, and use `--emit-only` so a control run cannot write the corpus.
  reportSkips(label, skipped);
  return byKey;
}

/**
 * Two records under one key must answer alike, whoever produced them.
 *
 * The key is a hash of the whole INPUT, so a disagreement means the walk is not
 * a function of what this records — which would make the corpus unusable as an
 * oracle, and must be loud rather than resolved by last-write-wins.
 *
 * It guards a merge within a suite and across suites alike;
 * `gen_answer_corpus.js` and `gen_graph_fixtures.js` carry the same check.
 */
function agreeOrThrow(held, rec, who) {
  if (!held || canon(held.sql) === canon(rec.sql)) return;
  throw new Error(
    `same input, two answers for ${rec.key} ` +
      `(from ${held.from ?? 'held'} vs ${who}):\n  ${held.sql}\n  ${rec.sql}`
  );
}

function record(malloyDir, publisherDir) {
  const byKey = runSuite(
    "Malloy's own suite",
    malloyDir,
    'npx',
    [
      'jest',
      '--selectProjects',
      'malloy-core',
      'db-all',
      'db-duckdb',
      'db-duckdb-core',
      // **NOT `simple-builder`**, though upstream's `ci-duckdb` selects it: its
      // recorded population varies across identical runs. Its tests are `build -> rebuild -> gc -> gc` over a
      // PERSISTED source, so what compiles depends on state a previous run
      // left behind. Upstream RUNS it (pass/fail, stateful is fine); we
      // RECORD from it into an oracle, which stateful disqualifies.
    ],
    {MALLOY_DATABASE: 'duckdb'},
    'malloy'
  );
  for (const r of byKey.values()) r.from = 'malloy';

  // Ours: inputs we wrote, to reach shapes the upstream suites do not compile.
  // Additive only: expectations still from upstream's compiler, marked and
  // counted separately. `or` is a case that needs this: upstream
  // never compiles one whose operands are inside the walk's implemented prefix,
  // so the rule had no witness at all.
  {
    const pre = capturedDir('expr', 'ours');
    const dir = pre ?? fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-expr-ours-'));
    if (pre) {
      process.stderr.write('reading our own models from the shared capture…\n');
    } else {
      process.stderr.write('compiling our own models with the expression recorder on…\n');
      const before = process.env.MALLOY_EXPR_CORPUS;
      process.env.MALLOY_EXPR_CORPUS = dir;
      try {
        rsLib('run_ours').runOursSync(malloyDir);
      } finally {
        if (before === undefined) delete process.env.MALLOY_EXPR_CORPUS;
        else process.env.MALLOY_EXPR_CORPUS = before;
      }
    }
    const mine = new Map();
    // **Our own models' skips were counted nowhere**, under a comment saying
    // they were "counted in runSuite" — which this block does not call. So a
    // binding-determined call in one of the 18 inputs we wrote was dropped in
    // silence, by the one path where an input is ours to fix. Found while
    // making the census print at zero; the same defect one level over.
    const oursSkipped = {unaddressable: 0, binding: 0};
    for (const rec of readDir(dir)) {
      if (rec.skip) {
        oursSkipped[rec.skip] = (oursSkipped[rec.skip] ?? 0) + 1;
        continue;
      }
      mine.set(rec.key, rec);
    }
    reportSkips('ours', oursSkipped);
    let added = 0;
    for (const [k, rec] of mine) {
      // Across two suites, the same question the merge above asks within one.
      if (byKey.has(k)) {
        agreeOrThrow(byKey.get(k), rec, 'ours');
        continue;
      }
      rec.from = 'ours';
      byKey.set(k, rec);
      added++;
    }
    if (!pre) fs.rmSync(dir, {recursive: true, force: true});
    process.stderr.write(`  ours: ${added} record(s) added\n`);
  }

  if (publisherDir) {
    const pub = runSuite(
      "publisher's suite",
      publisherDir,
      'bun',
      ['run', 'test'],
      {},
      'publisher'
    );
    let added = 0;
    for (const [k, r] of pub) {
      if (byKey.has(k)) {
        agreeOrThrow(byKey.get(k), r, 'publisher');
        continue;
      }
      r.from = 'publisher';
      byKey.set(k, r);
      added++;
    }
    process.stderr.write(`  publisher contributed ${added} record(s)\n`);
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function shape(records) {
  const sources = {};
  // Turtles are deduped too, and that is not a micro-optimisation: 4,788
  // records over ~600 distinct turtles inlined the whole TurtleDef each time
  // and produced a 50MB file. Many expressions are compiled per query.
  const turtles = {};
  const cases = [];
  for (const r of records) {
    const sd = digest(r.source);
    if (!sources[sd]) sources[sd] = r.source;
    const td = digest(r.turtle);
    if (!turtles[td]) turtles[td] = r.turtle;
    cases.push({
      key: r.key,
      from: r.from,
      // **Carried, not recomputed** — and it is only here because it was found
      // MISSING. `expr-recorder.ts` writes `provenance`; this generator selects
      // fields explicitly, so a field it does not name never reaches the file.
      // That is the THIRD time in one increment that explicit selection silently
      // dropped an addition (see `gen_graph_fixtures.js`), and the corpus read
      // `provenance 0` while the recorder was writing it on every record.
      ...(r.provenance ? {provenance: r.provenance} : {}),
      source: sd,
      turtle: td,
      resultPath: r.resultPath,
      contextPath: r.contextPath,
      expr: r.expr,
      state: r.state,
      queryInfo: r.queryInfo,
      dialect: r.dialect,
      // `sqlNowExpr()` as the recording dialect answered it. Upstream's suite
      // MOCKS this, so 30 filter answers carry a frozen timestamp; a replay
      // that assumed LOCALTIMESTAMP would mismatch every one of them.
      nowExpr: r.nowExpr,
      // `QueryStruct.arguments()` at the call — declared `parameters` overridden
      // by `arguments` and then by `sourceArguments`, the last of which is a
      // live object the source def does not carry. Present only on cases whose
      // expression references a `parameter`, so no other key moves.
      //
      // **Every case here is built field by field**, so a field the recorder
      // adds has to be named here too, or the record carries it and the corpus
      // does not.
      arguments: r.arguments,
      // The model's givens merged with the run's resolved ones, attached only
      // when the expression references one.
      givens: r.givens,
      sql: r.sql,
    });
  }
  return {sources, turtles, cases};
}

function main() {
  const malloyDir = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : require('./lib/fork').forkPath();
  if (!malloyDir) {
    process.stderr.write(
      'usage: gen_expr_corpus.js <path-to-malloy> [--publisher <dir>]\n'
    );
    process.exit(2);
  }
  const accept = process.argv.includes('--accept-drift');
  const pubFlag = process.argv.indexOf('--publisher');
  const publisherDir = pubFlag >= 0 ? process.argv[pubFlag + 1] : undefined;
  // lib/placeholders.js writes this checkout's root as /publisher in every recorded value.
  if (publisherDir) process.env.MALLOY_PUBLISHER_DIR = path.resolve(publisherDir);

  const fresh = shape(record(malloyDir, publisherDir));

  // Used by check_expr_corpus.js: record and print, write nothing. One
  // recorder rather than two that can disagree about what they capture.
  if (process.argv.includes('--emit-only')) {
    process.stdout.write(JSON.stringify(fresh));
    return;
  }

  // **The drift guard reads `drifted` AND `missing`, and refuses on both** —
  // the query generator's pattern. Comparing only surviving keys' SQL would let
  // a REKEY (one key vanishing, a new one arriving) pass every guard: the floor
  // and ceiling in the census are counts, and *a count cannot see a
  // substitution*.
  if (fs.existsSync(OUT) && !accept) {
    const {missingCeiling, missingMessage} = require('./lib/missing_ceiling');
    const held = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    const now = new Map(fresh.cases.map(c => [c.key, c.sql]));
    const drifted = [];
    const gone = [];
    for (const c of held.cases) {
      if (!now.has(c.key)) {
        gone.push(c.key);
      } else if (now.get(c.key) !== c.sql) {
        drifted.push(c.key);
      }
    }
    const missing = gone.length;
    const heldKeys = new Set(held.cases.map(c => c.key));
    const addedKeys = fresh.cases.filter(c => !heldKeys.has(c.key)).map(c => c.key);
    const added = addedKeys.length;
    const ceiling = missingCeiling(held.cases.length);
    process.stderr.write(
      `  drift: ${drifted.length} changed, ${missing} not produced ` +
        `(ceiling ${ceiling}), ${added} new\n`
    );
    if (drifted.length > 0) {
      process.stderr.write(
        `\n${drifted.length} recorded answer(s) CHANGED. Upstream compiles ` +
          'these expressions differently than when the corpus was recorded. ' +
          'Run check_expr_corpus.js, understand the change, then ' +
          '--accept-drift.\n  ' +
          drifted.slice(0, 5).join('\n  ') +
          '\n'
      );
      process.exit(1);
    }
    if (missing > ceiling) {
      process.stderr.write(
        missingMessage(missing, held.cases.length, {gone, added: addedKeys})
      );
      process.exit(1);
    }
  }

  const {generatedFrom} = require('./lib/generated_from');

  const nodeKinds = {};
  for (const c of fresh.cases) {
    const k = (c.expr && c.expr.node) || '(none)';
    nodeKinds[k] = (nodeKinds[k] || 0) + 1;
  }

  assertNoSuiteVanished(
    OUT,
    fresh.cases.reduce((m, c) => ((m[c.from] = (m[c.from] || 0) + 1), m), {}),
    dropSuitesFrom(process.argv)
  );
  writeCorpus(
    'expr-walk.json',
    JSON.stringify({
      description:
        'What exprToSQL emits, per (source, turtle, result path, namespace ' +
        'path, expr, state). SQL TEXT is the assertion; executed results are ' +
        'the authority.',
      generatedFrom: generatedFrom(malloyDir, 'recorders/gen_expr_corpus.js', {
        publisherDir,
      }),
      counts: {
        cases: fresh.cases.length,
        sources: Object.keys(fresh.sources).length,
        turtles: Object.keys(fresh.turtles).length,
        bySuite: fresh.cases.reduce(
          (m, c) => ((m[c.from] = (m[c.from] || 0) + 1), m),
          {}
        ),
        byTopNode: Object.fromEntries(
          Object.entries(nodeKinds).sort((a, b) => b[1] - a[1])
        ),
        // **What the recorder DECLINED, carried into the artifact.** Written
        // whatever its value, so a later session can check "the skip census is
        // empty" by reading this file rather than by re-running three suites —
        // which is what made that claim uncheckable when it was first made.
        skipped: {...CENSUS},
      },
      sources: fresh.sources,
      turtles: fresh.turtles,
      cases: fresh.cases,
    }) + '\n',
    writeFileAtomic
  );
  process.stderr.write(
    `wrote ${fresh.cases.length} case(s) over ` +
      `${Object.keys(fresh.sources).length} source(s) -> corpus/expr-walk.json\n`
  );
}

main();
