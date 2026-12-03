#!/usr/bin/env node
/*
 * The answer corpus, with its INPUT — so a second implementation can re-run
 * the algorithm instead of reading the answer off `outputStruct`.
 *
 *   node recorders/gen_graph_fixtures.js <path-to-malloy> [--publisher <path>] [--accept-drift]
 *
 * WHY THIS EXISTS SEPARATELY FROM answers.json
 * --------------------------------------------
 * `answers.json` is the drift alarm: it records what upstream's TypeScript
 * answers, keyed by a hash of the turtle, and it works. What it does not carry
 * is the **source namespace**, and `expandFields` resolves every `fieldref`
 * against exactly that. `repeatedResultType` and `defaultOrderBy` both turn on
 * the resolved field's kind, so the turtle alone cannot drive a re-run.
 *
 * A port could resolve names from `pipeline[0].outputStruct`, which IS in the
 * hashed def — and would then be deriving the answer from the answer, passing
 * the corpus while being wrong on every input the corpus does not contain.
 *
 * SOURCES ARE DEDUPED
 * -------------------
 * The records share far fewer sources, and a source def is large. Each is
 * stored once under a digest and referenced. Without that this file is tens of
 * megabytes of mostly-repeated JSON.
 *
 * SAME DRIFT RULE AS EVERY OTHER CORPUS HERE
 * ------------------------------------------
 * Regenerating overwrites a recording, so it refuses to overwrite one whose
 * answers no longer match without `--accept-drift`.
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

const OUT = corpusPath('graph-fixtures.json');

/** Stable stringify, so key order never counts as a difference. */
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

function digest(v) {
  return crypto.createHash('sha256').update(canon(v)).digest('hex').slice(0, 16);
}

/** Prefer the `post` capture point; see recorders/gen_answer_corpus.js. */
function absorb(byKey, rec) {
  const held = byKey.get(rec.key);
  if (held && held.phase === 'post' && rec.phase !== 'post') return;
  // Same guard as the other two generators: same key, same phase, different
  // answer is not a merge. It means the key does not hash everything that is
  // read.
  //
  // This generator carries the INPUT too, so it can say more than the others
  // can: identical inputs mean the compiler is not a function of its input;
  // different inputs mean the key is under-specified. Different bugs, and the
  // message should not make the reader guess which one they have.
  agreeOrThrow(held, rec, 'this suite');
  byKey.set(rec.key, rec);
}

/**
 * Two records under one key must answer alike, whoever produced them.
 *
 * One definition, three call sites — within a suite's own merge and across each
 * of the two folded in afterwards. Split, one of the checks can go missing
 * while the other still looks like the guard.
 */
function agreeOrThrow(held, rec, who) {
  if (!held || held.phase !== rec.phase) return; // pre/post differ on purpose
  if (
    canon(held.answers) === canon(rec.answers) &&
    canon(held.joins) === canon(rec.joins)
  ) {
    return;
  }
  // This generator carries the INPUT, so it can say more than the others can:
  // identical inputs mean the compiler is not a function of its input;
  // different inputs mean the key is under-specified. Different bugs, and the
  // message should not make the reader guess which one they have.
  const inputSame = canon(held.fixture) === canon(rec.fixture);
  throw new Error(
    `same key, two answers for ${rec.key} (phase ${rec.phase}, ` +
      `turtle ${rec.turtleName}, from ${held.from ?? 'held'} vs ${who}) — ` +
      'the recorded INPUTS are ' +
      (inputSame
        ? 'IDENTICAL, so the compiler is not a function of its input'
        : 'DIFFERENT, so the key does not hash everything that is read') +
      `\n  held: ${JSON.stringify(held.answers).slice(0, 300)}` +
      `\n  now:  ${JSON.stringify(rec.answers).slice(0, 300)}`
  );
}

function runSuite(label, cwd, cmd, args, extraEnv, suite) {
  // A shared capture, if `gen_corpora.js` took one. It is always recorded with
  // `MALLOY_ANSWER_CORPUS_FIXTURES` on, which is exactly what this generator
  // sets for itself — so for this corpus the capture is the same recording,
  // not a compatible one.
  const pre = capturedDir('answers', suite);
  const dir = pre ?? fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-fixtures-'));
  if (pre) {
    process.stderr.write(`reading ${label} from the shared capture…\n`);
  } else {
    process.stderr.write(`running ${label} with the fixture recorder on…\n`);
    try {
      execFileSync(cmd, args, {
        cwd,
        env: {
          ...process.env,
          ...extraEnv,
          MALLOY_ANSWER_CORPUS: dir,
          MALLOY_ANSWER_CORPUS_FIXTURES: '1',
        },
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
  for (const rec of readDir(dir)) absorb(byKey, rec);
  if (!pre) fs.rmSync(dir, {recursive: true, force: true});
  return byKey;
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

  {
    const pre = capturedDir('answers', 'ours');
    const dir = pre ?? fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-fixtures-ours-'));
    if (pre) {
      process.stderr.write('reading our own nested models from the shared capture…\n');
    } else {
      process.stderr.write('compiling our own nested models…\n');
      const before = {
        c: process.env.MALLOY_ANSWER_CORPUS,
        f: process.env.MALLOY_ANSWER_CORPUS_FIXTURES,
      };
      process.env.MALLOY_ANSWER_CORPUS = dir;
      process.env.MALLOY_ANSWER_CORPUS_FIXTURES = '1';
      try {
        rsLib('run_ours').runOursSync(malloyDir);
      } finally {
        if (before.c === undefined) delete process.env.MALLOY_ANSWER_CORPUS;
        else process.env.MALLOY_ANSWER_CORPUS = before.c;
        if (before.f === undefined)
          delete process.env.MALLOY_ANSWER_CORPUS_FIXTURES;
        else process.env.MALLOY_ANSWER_CORPUS_FIXTURES = before.f;
      }
    }
    const mine = new Map();
    for (const rec of readDir(dir)) absorb(mine, rec);
    let added = 0;
    for (const [k, rec] of mine) {
      // Same question across two suites as `absorb` asks within one. Skipping
      // it silently would leave the same hole between suites.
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

/** Split records into deduped sources plus cases that reference them. */
function shape(records) {
  const sources = {};
  const cases = [];
  let missing = 0;
  for (const r of records) {
    if (!r.fixture) {
      // A record with no fixture cannot be replayed. Counted and reported
      // rather than dropped silently — a fixture corpus that quietly holds
      // less than the answer corpus is the failure this project keeps paying
      // for.
      missing++;
      continue;
    }
    const sd = digest(r.fixture.source);
    if (!sources[sd]) sources[sd] = r.fixture.source;
    cases.push({
      key: r.key,
      from: r.from,
      // **Carried, not recomputed.** `answer-recorder.ts` records where a case
      // came from; this generator selects fields explicitly, so a field it does
      // not name is a field that silently does not reach the fixture. Provenance
      // is what lets a resync sweep tell a re-key from a coverage change
      // and what makes source -> IR indexing possible.
      ...(r.provenance ? {provenance: r.provenance} : {}),
      phase: r.phase,
      turtleName: r.turtleName,
      source: sd,
      turtle: r.fixture.turtle,
      answers: r.answers,
      // The join tree, when the recorder captured one. NOT optional to copy:
      // fields are selected explicitly, so leaving this out would silently
      // record 0 cases with joins while the recorder produces them for every
      // query.
      ...(r.joins ? {joins: r.joins} : {}),
    });
  }
  return {sources, cases, missing};
}

function main() {
  const malloyDir = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : require('./lib/fork').forkPath();
  if (!malloyDir) {
    process.stderr.write(
      'usage: gen_graph_fixtures.js <path-to-malloy> [--publisher <dir>]\n'
    );
    process.exit(2);
  }
  const accept = process.argv.includes('--accept-drift');
  const pubFlag = process.argv.indexOf('--publisher');
  const publisherDir = pubFlag >= 0 ? process.argv[pubFlag + 1] : undefined;
  // lib/placeholders.js writes this checkout's root as /publisher in every recorded value.
  if (publisherDir) process.env.MALLOY_PUBLISHER_DIR = path.resolve(publisherDir);

  const fresh = shape(record(malloyDir, publisherDir));

  // **Both halves of the drift guard** — changed answers AND vanished keys —
  // as in gen_expr_corpus.js. Comparing only surviving keys would let a rekey
  // pass silently; the census floor is a count, and a count cannot see a
  // substitution.
  if (fs.existsSync(OUT) && !accept) {
    const {missingCeiling, missingMessage} = require('./lib/missing_ceiling');
    const held = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    const now = new Map(fresh.cases.map(c => [c.key, c]));
    const drifted = [];
    const gone = [];
    for (const h of held.cases) {
      const c = now.get(h.key);
      if (!c) {
        gone.push(h.key);
      } else if (canon(h.answers) !== canon(c.answers)) {
        drifted.push(h.key);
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
        `\n${drifted.length} case(s) answer differently. Understand the ` +
          'change, then pass --accept-drift.\n  ' +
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

  assertNoSuiteVanished(
    OUT,
    fresh.cases.reduce((m, c) => ((m[c.from] = (m[c.from] || 0) + 1), m), {}),
    dropSuitesFrom(process.argv)
  );
  writeCorpus(
    'graph-fixtures.json',
    JSON.stringify(
      {
        description:
          'The answer corpus WITH its input: the source namespace each turtle ' +
          'resolves against, deduped by digest. Enough to re-run the graph ' +
          'algorithm rather than read the answer off outputStruct.',
        generatedFrom: generatedFrom(malloyDir, 'recorders/gen_graph_fixtures.js', {
          publisherDir,
        }),
        counts: {
          cases: fresh.cases.length,
          sources: Object.keys(fresh.sources).length,
          withoutFixture: fresh.missing,
          bySuite: fresh.cases.reduce(
            (m, c) => ((m[c.from] = (m[c.from] || 0) + 1), m),
            {}
          ),
        },
        sources: fresh.sources,
        cases: fresh.cases,
      }
      // COMPACT, unlike the other corpora here. Those get read by eye when
      // they drift; this one is 8.5MB of machine input, 20MB indented, and
      // nobody reviews it line by line. The drift check compares parsed
      // values, not text, so the formatting carries no information.
    ) + '\n',
    writeFileAtomic
  );
  process.stderr.write(
    `wrote ${fresh.cases.length} case(s) over ${Object.keys(fresh.sources).length} ` +
      `source(s)${fresh.missing ? `, ${fresh.missing} without a fixture` : ''} ` +
      '-> corpus/graph-fixtures.json\n'
  );
}

main();
