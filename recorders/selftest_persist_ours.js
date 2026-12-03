#!/usr/bin/env node
/*
 * Self-test for `run_ours`' `// persist: <TABLE>` two-phase path.
 *
 *   node recorders/selftest_persist_ours.js <path-to-malloy>
 *   node recorders/selftest_persist_ours.js --self-test     # over this checkout
 *
 * WHY IT IS A SEPARATE FILE
 * -------------------------
 * `run_ours.js` is a library reached only when the caller has a malloy
 * checkout, so it cannot self-test the way the `.py` tools do. This drives it
 * over a **temp corpus root** (`opts.root`) so nothing it does can reach
 * the harness's models or a committed record.
 *
 * WHAT IT PINS, AND WHY BOTH DIRECTIONS
 * --------------------------------------
 * The two-phase path derives a build manifest from the model's OWN build plan
 * and compiles a second time with it set. A test that only watched it route
 * would pass just as well if the SQL named that table for some other reason —
 * *a harness only ever seen to agree is a harness nobody has watched fail*.
 *
 *   routes    `// persist: SELFTEST_TBL`  -> the recorded SQL names the table
 *   control   the same model without it   -> it does NOT
 *   loud      `// persist:` on a model with no persist source -> compile FAILS
 *
 * The control is the half that makes the first line evidence.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {rsLib} = require('./lib/rs');

const {runOurs} = rsLib('run_ours');

const PERSIST_MODEL = `
##! experimental.persistence
#@ persist
source: db_rollup is conn.sql("SELECT 'a' as astr UNION ALL SELECT 'b'") -> {
  group_by: astr
  aggregate: n is count()
}
run: db_rollup -> { select: * }
`;
const PLAIN_MODEL = `
source: s is conn.sql("SELECT 'a' as astr UNION ALL SELECT 'b'")
run: s -> { group_by: astr }
`;

function corpusWith(text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-pst-'));
  const dir = path.join(root, 'any');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'zz_persist_selftest.malloy'), text);
  return root;
}

function recordedSQL(outDir) {
  let sql = '';
  for (const f of fs.readdirSync(outDir)) {
    for (const line of fs.readFileSync(path.join(outDir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        sql += JSON.parse(line).sql || '';
      } catch {
        /* not a record line */
      }
    }
  }
  return sql;
}

async function compile(malloy, text) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-pst-out-'));
  const prev = process.env['MALLOY_QUERY_CORPUS'];
  process.env['MALLOY_QUERY_CORPUS'] = out;
  try {
    await runOurs(malloy, out, {root: corpusWith(text)});
    return {ok: true, sql: recordedSQL(out)};
  } catch (e) {
    // **The WHOLE message.** `runOurs` throws a combined
    // "N of M nested model(s) failed to compile:" line and puts the per-model
    // reason on the lines after it, so `split('\n')[0]` reads the header and
    // asserts against a string that never contains the cause. Cropped, a guard
    // that fired looks like a guard that did not.
    return {ok: false, err: String(e.message)};
  } finally {
    if (prev === undefined) delete process.env['MALLOY_QUERY_CORPUS'];
    else process.env['MALLOY_QUERY_CORPUS'] = prev;
  }
}

async function main(argv) {
  // `--self-test` runs it over this checkout, as the other tools' self-tests do.
  const malloy = argv.includes('--self-test') ? require('./lib/fork').forkPath() : argv[0] || require('./lib/fork').forkPath();
  if (!malloy || !fs.existsSync(malloy)) {
    process.stderr.write(
      'usage: node recorders/selftest_persist_ours.js <path-to-malloy>\n'
    );
    return 2;
  }
  const checks = [];
  const ok = (name, cond) => checks.push([name, cond]);

  const routed = await compile(malloy, `${PERSIST_MODEL}\n// persist: SELFTEST_TBL\n`);
  ok('a `// persist:` model compiles', routed.ok);
  ok('  and the recorded SQL routes to the named table',
    routed.ok && routed.sql.includes('SELFTEST_TBL'));

  const control = await compile(malloy, PERSIST_MODEL);
  ok('the CONTROL — same model, no marker — compiles', control.ok);
  ok('  and does NOT route (so the routing is the manifest\'s doing)',
    control.ok && !control.sql.includes('SELFTEST_TBL'));

  // Two ways a marker can be wrong, and they fail in different places.
  const loud = await compile(malloy, `${PLAIN_MODEL}\n// persist: SELFTEST_TBL\n`);
  ok('a marker on a model with no persistence at all FAILS', !loud.ok);
  ok('  and UPSTREAM names the reason, before our guard is reached',
    !loud.ok && /experimental\.persistence/.test(loud.err || ''));

  // Persistence enabled, but nothing marked `#@ persist` — the build plan is
  // empty and the manifest would be too. This is the case our own guard is
  // for, and a silent pass here is a case that records and asserts nothing.
  const empty = await compile(
    malloy,
    `##! experimental.persistence\n${PLAIN_MODEL}\n// persist: SELFTEST_TBL\n`
  );
  ok('a marker with persistence on but NO `#@ persist` source FAILS', !empty.ok);
  ok('  and our guard names it',
    !empty.ok && /no persist sources/.test(empty.err || ''));

  let bad = 0;
  for (const [name, passed] of checks) {
    if (!passed) bad++;
    process.stdout.write(`${passed ? 'ok  ' : 'FAIL'}  ${name}\n`);
  }
  process.stdout.write(`\n${checks.length - bad} of ${checks.length} passed\n`);
  return bad ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(c => process.exit(c));
}
