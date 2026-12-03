#!/usr/bin/env node
/*
 * Does a suite record the same set of keys twice running?
 *
 *   node recorders/key_stability.js <answers|expr> <malloy|publisher|ours> \
 *        <path-to-malloy> [--publisher <dir>] [--tolerate N]
 *
 * WHY THIS EXISTS
 * ---------------
 * A corpus key needs two properties.
 *
 *   STABLE      the same input hashes the same way on two runs
 *   INJECTIVE   two different inputs never reach one key
 *
 * A stable key that collides is exactly as green as a correct one. An unstable
 * key is *almost* as green: its records just quietly stop reproducing, and the
 * checker reports them as "not produced", which reads like a plumbing fault
 * rather than the design fault it is.
 *
 * Per-run identity can leak into a key in more than one shape. This checks
 * STABLE: it runs a suite twice and compares, so a new shape costs one command
 * to find.
 *
 * THE TRICK IS STEP 3, AND IT IS NOT OBVIOUS
 * ------------------------------------------
 * Diffing key sets gives you twenty opaque hashes and no lead. Pairing the
 * churned records **by their answers** first is what turns that into a two-line
 * diff naming a temp directory: two records that answer identically are almost
 * certainly one query wearing two keys, and then their recorded inputs differ
 * in exactly the volatile part.
 *
 * WHAT A CLEAN RUN PROVES, AND WHAT IT DOES NOT
 * ---------------------------------------------
 * Clean means the key is stable across two runs of one checkout. It says
 * nothing about injectivity — for that, take a count the corpus reports as zero
 * and check upstream can produce it.
 */
'use strict';

const {execFileSync} = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {rsLib} = require('./lib/rs');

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

/** How to run each suite, and which variable turns the recorder on. */
const CORPORA = {
  answers: {
    env: dir => ({MALLOY_ANSWER_CORPUS: dir, MALLOY_ANSWER_CORPUS_FIXTURES: '1'}),
    // pre and post answer differently on purpose; they are different records.
    id: r => `${r.key}:${r.phase}`,
    answer: r => canon({answers: r.answers, joins: r.joins ?? null}),
    input: r => r.fixture,
  },
  expr: {
    env: dir => ({MALLOY_EXPR_CORPUS: dir}),
    id: r => r.key,
    answer: r => canon(r.sql),
    input: r => ({
      source: r.source,
      turtle: r.turtle,
      resultPath: r.resultPath,
      contextPath: r.contextPath,
      expr: r.expr,
      state: r.state,
      queryInfo: r.queryInfo,
      dialect: r.dialect,
    }),
  },
};

function runOnce(corpus, suite, malloyDir, publisherDir, label) {
  const spec = CORPORA[corpus];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-keystab-'));
  process.stderr.write(`  ${label}…\n`);
  const runs = {
    malloy: {
      cwd: malloyDir,
      cmd: 'npx',
      args: ['jest', '--selectProjects', 'malloy-core', 'db-all', 'db-duckdb', 'db-duckdb-core'],
      extra: {MALLOY_DATABASE: 'duckdb'},
    },
    publisher: {cwd: publisherDir, cmd: 'bun', args: ['run', 'test'], extra: {}},
  }[suite];
  if (suite === 'ours') {
    // In-process, so the environment has to be set around the call rather than
    // handed to a child.
    const before = {...process.env};
    Object.assign(process.env, spec.env(dir));
    try {
      rsLib('run_ours').runOursSync(malloyDir);
    } finally {
      for (const k of Object.keys(spec.env(dir))) {
        if (before[k] === undefined) delete process.env[k];
        else process.env[k] = before[k];
      }
    }
  } else {
    if (!runs) throw new Error(`unknown suite: ${suite}`);
    if (!runs.cwd) throw new Error(`suite ${suite} needs a directory`);
    try {
      execFileSync(runs.cmd, runs.args, {
        cwd: runs.cwd,
        env: {...process.env, ...runs.extra, ...spec.env(dir)},
        stdio: ['ignore', 'ignore', 'ignore'],
        maxBuffer: 1 << 28,
      });
    } catch {
      // A suite that fails its own tests still records. Publisher's does: its
      // MCP-envelope assertions fail, unrelated to compilation.
      process.stderr.write(`    (${suite} exited non-zero — reading anyway)\n`);
    }
  }

  const out = new Map();
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      out.set(spec.id(rec), rec);
    }
  }
  fs.rmSync(dir, {recursive: true, force: true});
  return out;
}

/** The differing lines of two pretty-printed inputs, which name the pattern. */
function inputDiff(a, b) {
  const la = JSON.stringify(a, null, 1).split('\n');
  const lb = JSON.stringify(b, null, 1).split('\n');
  const setB = new Set(lb);
  const setA = new Set(la);
  const only = [
    ...la.filter(l => !setB.has(l)).map(l => `-${l.trim()}`),
    ...lb.filter(l => !setA.has(l)).map(l => `+${l.trim()}`),
  ];
  return only;
}

function main() {
  const [corpus, suite, malloyDir] = process.argv.slice(2);
  if (!CORPORA[corpus] || !suite || !malloyDir) {
    process.stderr.write(
      'usage: key_stability.js <answers|expr> <malloy|publisher|ours> ' +
        '<path-to-malloy> [--publisher <dir>] [--tolerate N]\n'
    );
    process.exit(2);
  }
  const pubFlag = process.argv.indexOf('--publisher');
  const publisherDir = pubFlag >= 0 ? process.argv[pubFlag + 1] : undefined;
  const tolFlag = process.argv.indexOf('--tolerate');
  const tolerate = tolFlag >= 0 ? Number(process.argv[tolFlag + 1]) : 0;
  const spec = CORPORA[corpus];

  process.stderr.write(`recording ${suite} twice for the ${corpus} corpus…\n`);
  const a = runOnce(corpus, suite, malloyDir, publisherDir, 'run 1');
  const b = runOnce(corpus, suite, malloyDir, publisherDir, 'run 2');

  const onlyA = [...a.keys()].filter(k => !b.has(k));
  const onlyB = [...b.keys()].filter(k => !a.has(k));
  const shared = [...a.keys()].filter(k => b.has(k));
  const disagree = shared.filter(k => spec.answer(a.get(k)) !== spec.answer(b.get(k)));

  process.stdout.write(
    `${corpus} / ${suite}: run 1 ${a.size} record(s), run 2 ${b.size}\n` +
      `  in both        ${shared.length}\n` +
      `  run 1 only     ${onlyA.length}\n` +
      `  run 2 only     ${onlyB.length}\n` +
      `  ANSWER DIFFERS ${disagree.length}   <- same key, two answers: a real defect\n`
  );

  // Step 3: pair the churn by answer, then diff the inputs. This is what turns
  // a list of hashes into the name of a volatile pattern.
  const byAnswerB = new Map();
  for (const k of onlyB) byAnswerB.set(spec.answer(b.get(k)), b.get(k));
  const pairs = [];
  for (const k of onlyA) {
    const match = byAnswerB.get(spec.answer(a.get(k)));
    if (match) pairs.push([a.get(k), match]);
  }
  if (pairs.length) {
    process.stdout.write(
      `\n${pairs.length} churned pair(s) answer IDENTICALLY — almost certainly ` +
        'one query under two keys.\nTheir inputs differ here:\n'
    );
    for (const [ra, rb] of pairs.slice(0, 5)) {
      const d = inputDiff(spec.input(ra), spec.input(rb));
      process.stdout.write(`\n  ${spec.id(ra)}  vs  ${spec.id(rb)}\n`);
      for (const line of d.slice(0, 6)) {
        process.stdout.write(`    ${line.slice(0, 160)}\n`);
      }
      if (!d.length) {
        process.stdout.write(
          '    (inputs identical — the key sees something not recorded)\n'
        );
      }
    }
    process.stdout.write(
      '\nCanonicalise the differing part in `canonPerRunPaths`, then RUN THIS ' +
        'AGAIN.\nOne fix can uncover another shape, so run it until it reports none.\n'
    );
  }

  // **A run that recorded NOTHING is indistinguishable from a clean one.** Two
  // empty sets share zero keys, churn zero, `ANSWER DIFFERS` zero, exit 0 — so
  // `0 churn` is a sentence an empty directory also produces, and a zero is
  // only evidence if a non-zero was representable.
  //
  // A **named** refusal rather than a threshold, for the reason
  // `check_query_stats.js` pins `notAsked` as an equality: zero records is
  // never a legitimate reading, so it has no climbing phase.
  if (a.size === 0 || b.size === 0) {
    process.stderr.write(
      `\nRECORDED NOTHING: run 1 ${a.size} record(s), run 2 ${b.size}.\n` +
        `A run that records nothing is not a clean run — it is a run that did ` +
        `not happen.\nCheck that the ${suite} suite writes ${corpus} records ` +
        `at all: 'gen_corpora.js' reports the per-suite counts, and only\n` +
        `'publisher-probe' carries the file: resolutions publisher needs.\n`
    );
    process.exit(1);
  }

  // **The two runs must be the same SIZE, not merely agree on the keys they
  // share.** A run recording half as much shows up as churn today, which is the
  // right alarm for the wrong reason: it reads as a volatile key rather than as
  // a suite that stopped early.
  if (a.size !== b.size) {
    process.stderr.write(
      `\nRUN SIZES DIFFER: ${a.size} vs ${b.size}. Churn describes WHICH keys ` +
        `moved;\nthis says the two runs did not record the same AMOUNT, which ` +
        `is a suite fault rather than a key one.\n`
    );
    process.exit(1);
  }

  const churn = onlyA.length + onlyB.length;
  if (disagree.length) process.exit(1);
  process.exit(churn > tolerate ? 1 : 0);
}

main();
