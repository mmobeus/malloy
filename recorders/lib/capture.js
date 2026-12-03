/*
 * Record every suite ONCE, and let all three generators read that recording.
 *
 * WHY THIS EXISTS
 * ---------------
 * `gen_answer_corpus.js`, `gen_graph_fixtures.js` and `gen_expr_corpus.js` each
 * need Malloy's jest suite, our own models, and publisher's suite. Run by each
 * generator, those are the same compiles three times over, differing only in
 * which recorder env var was set. And a generator that records once for the
 * drift comparison and again for the write writes **a corpus that was never the
 * one it drift-checked.** Recording once and reading that recording avoids both.
 *
 * WHY IT IS SAFE TO SHARE ONE RECORDING
 * -------------------------------------
 * The three recorders are independent and write to separate directories:
 * `MALLOY_ANSWER_CORPUS` and `MALLOY_EXPR_CORPUS` are read per call, and
 * `MALLOY_ANSWER_CORPUS_FIXTURES` only decides whether the answer record
 * *additionally* carries its input. It is a strict superset — `canonSource` is
 * computed either way, for the key — so a capture taken with fixtures on serves
 * the answer corpus too, provided the reader drops the extra field. That is
 * `gen_answer_corpus.js`'s job and it is why this file does not do it here:
 * one generator's shaping rules must not leak into another's.
 *
 * THE LAYOUT
 * ----------
 *     <root>/answers/{malloy,ours,publisher}/*.jsonl
 *     <root>/expr/{malloy,ours,publisher}/*.jsonl
 *
 * A generator asks for a directory by (kind, suite) and reads it exactly as it
 * would read one it had just filled itself. **No merging, shaping, or drift
 * logic lives here** — that is the whole point. Each generator keeps its own,
 * so a shared capture cannot quietly change what any of them writes.
 */
'use strict';

const {execFileSync} = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const KINDS = ['answers', 'expr', 'query'];
const SUITES = ['malloy', 'ours', 'publisher', 'ours-postgres', 'ours-mysql'];

/**
 * The directory holding a pre-recorded suite, or `undefined` when no capture is
 * active — in which case the caller runs the suite itself, exactly as before.
 *
 * Returning `undefined` rather than throwing is deliberate: every generator
 * must stay runnable on its own, because a capture is an optimisation and an
 * oracle that only regenerates under one specific driver is a fragile oracle.
 */
function capturedDir(kind, suite) {
  const root = process.env.MALLOY_CORPUS_CAPTURE;
  if (!root) return undefined;
  const dir = path.join(root, kind, suite);
  return fs.existsSync(dir) ? dir : undefined;
}

/**
 * Every `.jsonl` line in a directory, parsed, each checkout's root a placeholder
 * (`./placeholders`). Shared so "read a capture" has one meaning, and so no recorded value reaches
 * a generator's hashing or a corpus with a home path in it.
 */
function readDir(dir) {
  const {placeholders, roots} = require('./placeholders');
  const table = roots();
  const out = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
    for (const [i, line] of fs.readFileSync(path.join(dir, f), 'utf8').split('\n').entries()) {
      if (line.trim()) out.push(placeholders(JSON.parse(line), `${f}:${i + 1}`, table));
    }
  }
  return out;
}

function mkLayout(root) {
  for (const k of KINDS) {
    for (const s of SUITES) {
      fs.mkdirSync(path.join(root, k, s), {recursive: true});
    }
  }
}

function envFor(root, suite) {
  return {
    MALLOY_ANSWER_CORPUS: path.join(root, 'answers', suite),
    // Always on. The answer corpus drops the extra field; the fixture corpus
    // needs it; recording it twice is what this file exists to stop.
    MALLOY_ANSWER_CORPUS_FIXTURES: '1',
    MALLOY_EXPR_CORPUS: path.join(root, 'expr', suite),
    // The whole-query oracle. Tier 1: `compileQuery` returns the
    // string that reaches the database, where `exprToSQL` is an internal seam.
    MALLOY_QUERY_CORPUS: path.join(root, 'query', suite),
  };
}

/**
 * Run each suite once with all recorders on. Returns the capture root.
 *
 * A suite that exits non-zero still records — publisher's has known-failing
 * MCP-envelope tests. The generators decide what that means;
 * this only reports it.
 */
function captureAll(malloyDir, publisherDir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-capture-'));
  mkLayout(root);

  const run = (label, cwd, cmd, args, extraEnv, suite) => {
    process.stderr.write(`capturing ${label} with all recorders on…\n`);
    const started = Date.now();
    try {
      execFileSync(cmd, args, {
        cwd,
        env: {...process.env, ...extraEnv, ...envFor(root, suite)},
        stdio: ['ignore', 'ignore', 'ignore'],
        maxBuffer: 1 << 28,
      });
    } catch (e) {
      // A failing suite still records; the caller decides whether that matters.
      // **But a suite killed by a SIGNAL is not a suite with failing tests.** A
      // worker segfault leaves the recorded population INCOMPLETE, and the only
      // thing standing between that and a silently shrunken corpus is
      // `assertNoSuiteVanished`. `stdio` is ignored here, so this line is the
      // only trace either way: it says which happened.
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
    process.stderr.write(`  ${label}: ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
  };

  run(
    "Malloy's own suite",
    malloyDir,
    'npx',
    // **No `simple-builder`** — stateful, so its records oscillate between runs.
    // See gen_query_corpus.js. This is the SHARED capture, so getting it wrong
    // here would have moved every generator that reads it.
    ['jest', '--selectProjects', 'malloy-core', 'db-all', 'db-duckdb', 'db-duckdb-core'],
    {MALLOY_DATABASE: 'duckdb'},
    'malloy'
  );

  // Ours runs in-process, so the env has to be set around the call rather than
  // handed to a child. Restored afterwards for the same reason the generators
  // restore it: this process goes on to do other things.
  {
    process.stderr.write('capturing our own models with all recorders on…\n');
    const started = Date.now();
    const before = {
      c: process.env.MALLOY_ANSWER_CORPUS,
      f: process.env.MALLOY_ANSWER_CORPUS_FIXTURES,
      e: process.env.MALLOY_EXPR_CORPUS,
    };
    Object.assign(process.env, envFor(root, 'ours'));
    try {
      const n = require('./rs').rsLib('run_ours').runOursSync(malloyDir);
      process.stderr.write(
        `  ours: ${n} model(s), ${((Date.now() - started) / 1000).toFixed(1)}s\n`
      );
    } finally {
      const restore = (k, v) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      restore('MALLOY_ANSWER_CORPUS', before.c);
      restore('MALLOY_ANSWER_CORPUS_FIXTURES', before.f);
      restore('MALLOY_EXPR_CORPUS', before.e);
    }
  }

  // **The same models again, per non-duckdb dialect.** `corpus/nested/any/` is
  // dialect-neutral and `run_ours` substitutes the connection name, so each is
  // the same input compiled by a different dialect rather than a second set of
  // models.
  //
  // **Only the QUERY generator reads these.** `answers` and `expr` are
  // duckdb-keyed oracles; recording another dialect into `ours` would pollute
  // them, and recording into `ours-<dialect>` leaves them alone because nothing
  // asks for those suites. The files are written and ignored, which is cheaper
  // than a per-kind env-juggling path and says so here.
  //
  // A loop, not a copy per dialect: a third copy of the env-juggling block is
  // where the copies would start to drift.
  for (const dialect of ['postgres', 'mysql']) {
    process.stderr.write(`capturing our own models under ${dialect}…\n`);
    const started = Date.now();
    const before = {
      c: process.env.MALLOY_ANSWER_CORPUS,
      f: process.env.MALLOY_ANSWER_CORPUS_FIXTURES,
      e: process.env.MALLOY_EXPR_CORPUS,
      d: process.env.MALLOY_OURS_DIALECT,
    };
    Object.assign(process.env, envFor(root, `ours-${dialect}`));
    process.env.MALLOY_OURS_DIALECT = dialect;
    try {
      const n = require('./rs').rsLib('run_ours').runOursSync(malloyDir);
      process.stderr.write(
        `  ours-${dialect}: ${n} model(s), ${((Date.now() - started) / 1000).toFixed(1)}s\n`
      );
    } finally {
      const restore = (k, v) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      restore('MALLOY_ANSWER_CORPUS', before.c);
      restore('MALLOY_ANSWER_CORPUS_FIXTURES', before.f);
      restore('MALLOY_EXPR_CORPUS', before.e);
      restore('MALLOY_OURS_DIALECT', before.d);
    }
  }

  if (publisherDir) {
    run("publisher's suite", publisherDir, 'bun', ['run', 'test'], {}, 'publisher');
  }

  return root;
}

module.exports = {captureAll, capturedDir, readDir};
