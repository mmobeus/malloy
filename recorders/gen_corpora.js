#!/usr/bin/env node
/*
 * Regenerate all three corpora from ONE recording of each suite.
 *
 *   node recorders/gen_corpora.js <path-to-malloy> [--publisher <dir>] [--accept-drift]
 *
 * WHAT THIS REPLACES
 * ------------------
 * Running `gen_answer_corpus.js`, `gen_graph_fixtures.js` and
 * `gen_expr_corpus.js` in turn compiled every query in Malloy's suite,
 * publisher's suite and our own models **six times** — three generators, and
 * `gen_answer_corpus.js` recording twice per invocation because its drift check
 * and its write each called `record()`.
 *
 * On 18 cores Malloy's jest suite takes about 14s and publisher's about 120s,
 * so the suites alone were ~13 minutes of work that one pass does in ~2.
 *
 * WHAT IT DOES NOT DO
 * -------------------
 * **No merging, shaping, keying or drift logic lives here.** Each generator
 * still does all of its own, against the same jsonl it would have produced for
 * itself — see `lib/capture.js`. This driver only decides *when the suites
 * run*. That boundary is the reason a shared capture cannot quietly change what
 * any corpus contains, and it is worth more than the speed.
 *
 * Each generator remains runnable alone, with no capture, exactly as before.
 * An oracle that can only be rebuilt by one driver is a fragile oracle.
 */
'use strict';

const {execFile} = require('child_process');
const fs = require('fs');
const path = require('path');

const GENERATORS = [
  ['answers', 'gen_answer_corpus.js'],
  ['fixtures', 'gen_graph_fixtures.js'],
  ['expressions', 'gen_expr_corpus.js'],
  ['queries', 'gen_query_corpus.js'],
];

function run(script, args, env) {
  return new Promise(resolve => {
    const started = Date.now();
    const child = execFile(
      process.execPath,
      [path.join(__dirname, script), ...args],
      {env, maxBuffer: 1 << 28},
      (err, stdout, stderr) => {
        resolve({
          code: err ? (err.code ?? 1) : 0,
          stderr: String(stderr || ''),
          seconds: (Date.now() - started) / 1000,
        });
      }
    );
    child.stdin?.end();
  });
}

async function main() {
  const malloyDir = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : require('./lib/fork').forkPath();
  if (!malloyDir) {
    process.stderr.write(
      'usage: gen_corpora.js <path-to-malloy> [--publisher <dir>] [--accept-drift]\n'
    );
    process.exit(2);
  }
  const pubFlag = process.argv.indexOf('--publisher');
  const publisherDir = pubFlag >= 0 ? process.argv[pubFlag + 1] : undefined;
  // lib/placeholders.js writes this checkout's root as /publisher in every recorded value.
  if (publisherDir) process.env.MALLOY_PUBLISHER_DIR = path.resolve(publisherDir);
  const accept = process.argv.includes('--accept-drift');

  const {captureAll} = require('./lib/capture');
  const wall = Date.now();
  const root = captureAll(malloyDir, publisherDir);

  try {
    const args = [malloyDir];
    if (publisherDir) args.push('--publisher', publisherDir);
    if (accept) args.push('--accept-drift');
    const env = {...process.env, MALLOY_CORPUS_CAPTURE: root};

    // Concurrently: three independent readers of one capture, writing three
    // different files. Nothing is shared but the input directory, which none of
    // them writes to.
    process.stderr.write(`\nshaping three corpora from the capture…\n`);
    const results = await Promise.all(
      GENERATORS.map(([, script]) => run(script, args, env))
    );

    let failed = 0;
    for (const [i, [label]] of GENERATORS.entries()) {
      const r = results[i];
      process.stderr.write(`\n=== ${label} (${r.seconds.toFixed(1)}s, exit ${r.code}) ===\n`);
      // The generators say useful things on stderr — the per-suite record
      // counts, the skip census, and the drift refusal. Relaying it rather
      // than summarising keeps this driver from becoming a second, lossier
      // account of what happened.
      process.stderr.write(r.stderr.replace(/^/gm, '  '));
      if (r.code !== 0) failed++;
    }

    process.stderr.write(
      `\ntotal ${((Date.now() - wall) / 1000).toFixed(1)}s` +
        `${failed ? `, ${failed} generator(s) FAILED` : ', all written'}\n`
    );
    // A drift refusal is an exit code, not a warning. Propagate it: this
    // driver must never be the thing that turns a refusal into a green run.
    process.exit(failed ? 1 : 0);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
}

main();
