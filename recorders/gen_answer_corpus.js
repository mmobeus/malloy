#!/usr/bin/env node
/*
 * Record what the query graph answers, from Malloy's own test suite.
 *
 *   node recorders/gen_answer_corpus.js <path-to-malloy-checkout> \\
 *     [--publisher <path-to-publisher-probe>] [--accept-drift] \\
 *     [--drop-suite <name>] [--only malloy|ours|publisher --emit-only]
 *
 * **`--publisher` decides what gets WRITTEN, so its absence is destructive.**
 * Omit it and publisher's 228 records are not recorded; the write is then
 * refused by `assertNoSuiteVanished` unless you name the loss with
 * `--drop-suite publisher`. That refusal is the guard, and `--accept-drift` no
 * longer satisfies it -- see `lib/suite_floor.js` for why the two flags are
 * split.
 *
 * The graph (`FieldInstanceResult`) cannot be ported in pieces: everything
 * above it is graph-bound, so it must land whole, and while it does the
 * acceptance gate — upstream's own tests — cannot see it. This corpus is the
 * oracle for that window.
 *
 * WHY ANSWERS, NOT SHAPE
 * ----------------------
 * The graph is cyclic (`parent` back-edges), so there is no serialized form to
 * diff — and shape is the wrong question anyway. Two implementations may hold
 * different objects and agree about every fact the compiler asks for. So the
 * recording is of *answers*: `fieldNames`, `groupSet`, `getLimit`,
 * `parentGroupSet`, `getRepeatedResultType`, `calculateDefaultOrderBy`, and the
 * child structure. All pure reads.
 *
 * WHY THE INPUTS ARE NOT OURS
 * ---------------------------
 * Every record is keyed by a hash of the `TurtleDef` that produced the graph,
 * and every one of those comes from running **upstream's suite**. A corpus
 * whose inputs we chose tests only what we already thought of — the property
 * that made the filter corpora trustworthy and the first publisher probe
 * worthless.
 *
 * THE SAME RULE AS EVERY OTHER CORPUS HERE
 * ----------------------------------------
 * Regenerating overwrites the recording, so it refuses to overwrite one that no
 * longer matches without `--accept-drift`. Run `check_answers.js` first and
 * understand what moved.
 */
'use strict';

const {execFileSync} = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {rsLib} = require('./lib/rs');
const {corpusPath, writeCorpus} = require('./lib/corpus');

// The same stable stringify the checker compares with, so "differs" means the
// same thing in both places. Two definitions of equality is somewhere for a
// disagreement to hide, which is the reason this is imported rather than
// re-written here.
const {canon} = require('./lib/answers');
const {capturedDir, readDir} = require('./lib/capture');
const {assertNoSuiteVanished, dropSuitesFrom} = require('./lib/suite_floor');
const {writeFileAtomic} = rsLib('write_atomic');
const {assertOracleIsNotSubstituted} = rsLib('oracle_purity');
assertOracleIsNotSubstituted();
const {missingCeiling, missingMessage} = require('./lib/missing_ceiling');

const OUT = corpusPath('answers.json');

/** Run one suite with the recorder on and return what it wrote, keyed. */
function runSuite(label, cwd, cmd, args, extraEnv, suite) {
  // A shared capture, if `gen_corpora.js` took one — the same suite feeding all
  // three corpora instead of being compiled once per generator. Absent, this
  // runs the suite itself exactly as it always has: the capture is an
  // optimisation, and an oracle that can only be regenerated under one driver
  // is a fragile oracle.
  const pre = capturedDir('answers', suite);
  const dir = pre ?? fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-answers-'));
  if (pre) {
    process.stderr.write(`reading ${label} from the shared capture…\n`);
  } else {
    process.stderr.write(`running ${label} with the recorder on…\n`);
    try {
      execFileSync(cmd, args, {
        cwd,
        env: {...process.env, ...extraEnv, MALLOY_ANSWER_CORPUS: dir},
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
  for (const rec of readDir(dir)) absorb(byKey, stripFixture(rec));
  if (!pre) fs.rmSync(dir, {recursive: true, force: true});
  return byKey;
}

/**
 * Drop what only the fixture corpus wants.
 *
 * A shared capture is taken with `MALLOY_ANSWER_CORPUS_FIXTURES` on, because
 * `gen_graph_fixtures.js` needs the input and the flag is a strict superset.
 * This corpus does not: `answers.json` is 959K and the fixtures are 9.5MB, and
 * the difference is exactly this field. Stripping it here rather than in
 * `capture.js` keeps one generator's shaping rules out of another's.
 */
function stripFixture(rec) {
  if (rec.fixture === undefined && rec.def === undefined) return rec;
  const {fixture: _f, def: _d, ...rest} = rec;
  return rest;
}

/**
 * Add one record to a map, preferring the `post` capture point.
 *
 * The recorder writes each query at two points — see answer-recorder.ts — and
 * the two do not see the same set of queries, so neither alone is the corpus:
 *
 * - `post` is taken after group assignment, so `groupSet`, `depth`,
 *   `parentGroupSet` and `childGroups` are measurements rather than constructor
 *   defaults. Taken any earlier, they are **constant across every node** — four
 *   of nine recorded fields asserting nothing. It is also the only point that
 *   sees stages 2..n of a multi-stage pipeline.
 * - `pre` is the only point that sees index and raw queries, whose `generateSQL`
 *   is overridden and never computes groups. Their zeroed grouping fields are
 *   the truth, and the `phase` on the record is what says so. The zeros alone
 *   cannot.
 *
 * Explicit rather than last-write-wins: `readdirSync` order and interleaving
 * across jest workers are both arbitrary.
 */
function absorb(byKey, rec) {
  const held = byKey.get(rec.key);
  if (held && held.phase === 'post' && rec.phase !== 'post') return;
  // SAME KEY, SAME PHASE, DIFFERENT ANSWER IS NOT A MERGE. It means either the
  // graph is not a function of what the key hashes, or the key does not hash
  // everything the graph reads — and both make the corpus unusable as an oracle
  // while looking exactly like a healthy one.
  //
  // The same guard is in `gen_expr_corpus.js`. Without it, two tests that hash
  // alike and answer differently (upstream's `join right` and `join inner`
  // were such a pair) merge silently: last-write-wins keeps whichever ran last.
  //
  // Phase is part of the comparison, not of the key: `pre` and `post` answer
  // differently on purpose, and that is a measurement rather than a conflict.
  if (held && held.phase === rec.phase) agreeOrThrow(held, rec, 'this suite');
  byKey.set(rec.key, rec);
}

/**
 * Two records under one key must answer alike, whoever produced them.
 *
 * One definition, three call sites — within a suite's own merge, and across
 * each of the two suites that are folded in afterwards. Splitting it is how the
 * within-suite check ended up existing while the cross-suite one did not.
 */
function agreeOrThrow(held, rec, who) {
  if (held.phase !== rec.phase) return; // pre and post differ on purpose
  if (
    canon(held.answers) === canon(rec.answers) &&
    canon(held.joins) === canon(rec.joins)
  ) {
    return;
  }
  throw new Error(
    `same input, two answers for ${rec.key} (phase ${rec.phase}, ` +
      `turtle ${rec.turtleName}, from ${held.from ?? 'held'} vs ${who}):\n` +
      `  held:  ${JSON.stringify(held.answers).slice(0, 400)}\n` +
      `  now:   ${JSON.stringify(rec.answers).slice(0, 400)}\n` +
      `  joins held: ${JSON.stringify(held.joins ?? null).slice(0, 300)}\n` +
      `  joins now:  ${JSON.stringify(rec.joins ?? null).slice(0, 300)}`
  );
}

/**
 * Record from Malloy's own suite, and optionally from publisher's.
 *
 * **Publisher is optional on purpose.** Not everyone regenerating this has a
 * probe checkout, and a corpus that could not be rebuilt without one would be
 * fragile. With it the corpus is wider; without it, still valid. It is pinned
 * (`f6e47d24c`) and the pin is a commit *plus* a recipe — the
 * checkout must carry `file:` resolutions at the fork, which is why
 * `publisher.dirty` is permanently true in the provenance. See
 * `tools/publisher-probe/README.md`.
 *
 * Every record carries `from`, naming the suite that produced it. Without that,
 * a publisher upgrade changing a model is indistinguishable from upstream drift
 * — and the drift alarm is the one thing that must not lie.
 */
/**
 * Which sources this run records. `--only <suite>` restricts it.
 *
 * **The full run is the default and stays the default.** A subset mode is a way
 * to check less while believing you checked everything, so every consumer of this
 * must NAME what it skipped. `check_answers.js` does.
 */
function selectedSuites(argv) {
  const i = argv.indexOf('--only');
  if (i < 0) return undefined;
  const want = argv[i + 1];
  const known = ['malloy', 'ours', 'publisher'];
  if (!known.includes(want)) {
    process.stderr.write(`--only takes one of ${known.join(', ')}; got ${want}\n`);
    process.exit(2);
  }
  return new Set([want]);
}

/** The suites a run skipped, for a caller that must report them. */
let SKIPPED = [];

/**
 * Is this suite in the slice? **Pure** — `wants` is this plus the `SKIPPED`
 * bookkeeping, and `provenance` needs the question without the side effect.
 * One predicate rather than two spellings of it: a slice that the corpus and
 * its provenance block disagreed about is precisely the shape `--only` refuses
 * to write a corpus over.
 */
const inSlice = (only, s) => !only || only.has(s);

function record(malloyDir, publisherDir, only) {
  const wants = s => {
    if (inSlice(only, s)) return true;
    if (!SKIPPED.includes(s)) SKIPPED.push(s);
    return false;
  };
  const byKey = wants('malloy') ? runSuite(
    "Malloy's own suite",
    malloyDir,
    'npx',
    // **No `simple-builder`** — its recorded population oscillates across runs
    // (17/15/17); it is stateful by design. See gen_query_corpus.js.
    ['jest', '--selectProjects', 'malloy-core', 'db-all', 'db-duckdb', 'db-duckdb-core'],
    {MALLOY_DATABASE: 'duckdb'},
    'malloy'
  ) : new Map();
  for (const r of byKey.values()) r.from = 'malloy';

  // Ours: inputs we wrote, to reach structure the upstream suites do not.
  // Additive only: expectations still from upstream's compiler, marked and
  // counted separately.
  if (wants('ours')) {
    const pre = capturedDir('answers', 'ours');
    const dir = pre ?? fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-answers-ours-'));
    let n = 0;
    if (pre) {
      process.stderr.write('reading our own nested models from the shared capture…\n');
    } else {
      process.stderr.write('compiling our own nested models with the recorder on…\n');
      const before = process.env.MALLOY_ANSWER_CORPUS;
      process.env.MALLOY_ANSWER_CORPUS = dir;
      try {
        n = rsLib('run_ours').runOursSync(malloyDir);
      } finally {
        if (before === undefined) delete process.env.MALLOY_ANSWER_CORPUS;
        else process.env.MALLOY_ANSWER_CORPUS = before;
      }
    }
    // Resolve phases within our own run first, then merge. Doing it in one
    // pass against `byKey` would let a `pre` record claim the key and make the
    // `post` record that follows look like a duplicate.
    const mine = new Map();
    for (const rec of readDir(dir)) absorb(mine, stripFixture(rec));
    let added = 0;
    for (const [k, rec] of mine) {
      // An upstream suite already asked this — keep its attribution, but the
      // answers still have to agree. `absorb` guards a merge WITHIN one suite;
      // this is the same question ACROSS two, and skipping it silently would
      // leave the same hole between suites.
      if (byKey.has(k)) {
        agreeOrThrow(byKey.get(k), rec, 'ours');
        continue;
      }
      rec.from = 'ours';
      byKey.set(k, rec);
      added++;
    }
    if (!pre) fs.rmSync(dir, {recursive: true, force: true});
    process.stderr.write(
      `  ours: ${pre ? mine.size + ' record(s) captured' : n + ' model(s) compiled'}, ` +
        `${added} record(s) added\n`
    );
  }

  if (publisherDir && wants('publisher')) {
    const pub = runSuite("publisher's suite", publisherDir, 'bun', ['run', 'test'], {}, 'publisher');
    let added = 0;
    for (const [k, r] of pub) {
      // Malloy's suite wins the attribution — and must win the same answer.
      if (byKey.has(k)) {
        agreeOrThrow(byKey.get(k), r, 'publisher');
        continue;
      }
      r.from = 'publisher';
      byKey.set(k, r);
      added++;
    }
    process.stderr.write(`  publisher contributed ${added} record(s) not already present\n`);
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Provenance, via the shared helper — not a second description of it.
 *
 * An earlier version of this file computed its own, and got the thing that
 * helper exists to prevent: it recorded the FORK's HEAD as `upstream`, naming a
 * commit that does not exist upstream at all. The helper takes the merge-base
 * against the pristine mirror, which is the version of upstream our checkout
 * actually agrees with.
 *
 * Publisher is recorded too when it contributed, because 141 of these records
 * are its models. Without its commit those records claim no origin, and
 * `from: 'publisher'` alone cannot tell a model change from upstream drift.
 */
function provenance(malloyDir, publisherDir, only) {
  const {generatedFrom} = require('./lib/generated_from');
  // **This slice check cannot currently be false, and it is kept deliberately.**
  // `--only` refuses to run without `--emit-only`, and `--emit-only` returns
  // before anything is written, so provenance is only ever reached on a full
  // run where `only` is undefined.
  //
  // Kept because it is the *correct* predicate for the thing it guards — a
  // block naming a checkout that contributed nothing to this corpus is the lie
  // `--only` refuses a corpus write over — and the day
  // `--emit-only` learns to write is the day it starts mattering. Recorded as
  // unreachable rather than deleted or left looking live: **a guard that cannot
  // fire is worth exactly its comment.**
  return generatedFrom(malloyDir, 'recorders/gen_answer_corpus.js', {
    publisherDir:
      publisherDir && inSlice(only, 'publisher') ? publisherDir : null,
  });
}

function main() {
  const malloyDir = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : require('./lib/fork').forkPath();
  if (!malloyDir) {
    process.stderr.write('usage: gen_answer_corpus.js <path-to-malloy>\n');
    process.exit(2);
  }
  const accept = process.argv.includes('--accept-drift');
  const pubFlag = process.argv.indexOf('--publisher');
  const publisherDir = pubFlag >= 0 ? process.argv[pubFlag + 1] : undefined;
  // lib/placeholders.js writes this checkout's root as /publisher in every recorded value.
  if (publisherDir) process.env.MALLOY_PUBLISHER_DIR = path.resolve(publisherDir);

  // **Recorded ONCE, then used for both the drift check and the write.**
  //
  // Calling `record()` twice — once to compare and once to write — would be
  // two full runs of every suite, and worse than slow: the records written
  // would not be the records drift-checked, so any run-to-run difference
  // between them would land in the file with the alarm having approved a
  // different set. Per-run identity takes several shapes; the drift guard
  // must not be one of the things that cannot see them.
  const only = selectedSuites(process.argv);
  if (only && !process.argv.includes('--emit-only')) {
    process.stderr.write(
      '--only is for checking a slice, not for writing the corpus: a corpus ' +
      'written from one suite would silently lose the others.\n'
    );
    process.exit(2);
  }
  const records = record(malloyDir, publisherDir, only);
  if (SKIPPED.length) {
    process.stderr.write(`  SKIPPED (--only): ${SKIPPED.join(', ')}\n`);
  }

  // Used by check_answers.js: record and print, write nothing. Keeps one
  // recorder rather than two that can disagree about what they capture.
  if (process.argv.includes('--emit-only')) {
    process.stdout.write(JSON.stringify({records}));
    return;
  }

  if (fs.existsSync(OUT) && !accept) {
    const priorRecords = JSON.parse(fs.readFileSync(OUT, 'utf8')).records;
    const {drifted, missing} = require('./lib/answers').compare(
      priorRecords,
      records
    );
    if (drifted.length > 0) {
      process.stderr.write(
        `refusing to overwrite: ${drifted.length} record(s) no longer match upstream.\n` +
          'Run check_answers.js, understand the change, then pass --accept-drift.\n'
      );
      process.exit(1);
    }
    // **`missing` is bounded here, not only `drifted`.** `assertNoSuiteVanished`
    // fires only when a suite's count reaches **zero** (`suite_floor.js`:61),
    // so a corpus that replaced every key while keeping its suite mix would
    // walk straight through it and be written with exit 0.
    //
    // This corpus's standing churn is a handful of records, well under the
    // ceiling, so the guard stays quiet until something structural moves.
    const ceiling = missingCeiling(priorRecords.length);
    process.stderr.write(
      `  ${missing.length} record(s) not produced (ceiling ${ceiling})\n`
    );
    if (missing.length > ceiling) {
      // The NEW keys are computed here rather than reused: this scope's
      // `added` is a RECORDING counter (how many records each suite
      // contributed), not the set of keys absent from the prior corpus. Using
      // it would have thrown `.map is not a function` on the failure path --
      // the one path that must not fail.
      const priorKeys = new Set(priorRecords.map(r => r.key));
      const addedKeys = records.filter(r => !priorKeys.has(r.key)).map(r => r.key);
      process.stderr.write(
        missingMessage(missing.length, priorRecords.length, {
          gone: missing.map(r => (r && r.key) || r),
          added: addedKeys,
        })
      );
      process.exit(1);
    }
    process.stderr.write('no drift; rewriting for provenance only\n');
  }
  const nodes = records.reduce((n, r) => n + r.answers.length, 0);
  // **A suite that contributed before must contribute now.** A whole suite
  // going to zero is a different failure from a rate of records vanishing, and
  // this catches the one the ceiling above is too coarse to see.
  assertNoSuiteVanished(
    OUT,
    records.reduce((m, r) => ((m[r.from] = (m[r.from] || 0) + 1), m), {}),
    dropSuitesFrom(process.argv)
  );
  writeCorpus(
    'answers.json',
    JSON.stringify(
      {
        description:
          'What the query graph answers, recorded from Malloy\'s own test suite. ' +
          'Keyed by a hash of the TurtleDef going in, so any implementation that ' +
          'reads the IR can be checked against it.',
        generatedFrom: provenance(malloyDir, publisherDir, only),
        counts: {
          records: records.length,
          nodes,
          bySuite: records.reduce((m, r) => ((m[r.from] = (m[r.from] || 0) + 1), m), {}),
          nodesPerGraph: +(nodes / records.length).toFixed(2),
        },
        records,
      },
      null,
      1
    ) + '\n',
    writeFileAtomic
  );
  process.stderr.write(
    `wrote ${records.length} record(s), ${nodes} result node(s) -> corpus/answers.json\n`
  );
}

main();
