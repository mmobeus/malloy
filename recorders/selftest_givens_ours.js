#!/usr/bin/env node
/*
 * Self-test for `run_ours`' `// givens: {…}` path.
 *
 *   node recorders/selftest_givens_ours.js <path-to-malloy>
 *   node recorders/selftest_givens_ours.js --self-test     # over this checkout
 *
 * WHY IT IS A SEPARATE FILE
 * -------------------------
 * Same reason as `selftest_persist_ours.js`: `run_ours.js` is a library reached
 * only when the caller has a malloy checkout, so it cannot self-test the way
 * the `.py` tools do. This drives it over a **temp corpus root** (`opts.root`)
 * so nothing it does can reach the harness's models or a committed record.
 *
 * WHAT IT PINS, AND WHY THE CONTROL IS THE POINT
 * ----------------------------------------------
 * A supplied given changes the emitted SQL — `>= 1000` becomes `>= 4000`. The
 * failure that matters is not "the marker errors"; it is **the marker silently
 * doing nothing**, which produces a case that compiles, records, counts toward
 * `resolvedGivens` coverage, and asserts the DEFAULT. That case would look like
 * coverage and be none.
 *
 * So the same model is compiled twice — with the marker and without — and the
 * two recorded SQLs must DIFFER, with each carrying its own literal. *A harness
 * only ever seen to agree is a harness nobody has watched fail.*
 *
 * A `resolvedGivens` case is witnessed in the SQL TEXT, so unlike the persist
 * shapes it needs no table and no execution: the query corpus can see it.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {rsLib} = require('./lib/rs');
const {runOurs} = rsLib('run_ours');

/** A given with a DEFAULT, so "supplied" and "not supplied" both compile. */
const GIVEN_MODEL = `
##! experimental.givens
given: FLOOR_VAL :: number is 1000
run: conn.sql("SELECT 1 as v UNION ALL SELECT 5000 as v") -> {
  where: v >= $FLOOR_VAL
  group_by: v
}
`;

function corpusWith(text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-gvn-'));
  const dir = path.join(root, 'any');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'zz_givens_selftest.malloy'), text);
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-gvn-out-'));
  const prev = process.env['MALLOY_QUERY_CORPUS'];
  process.env['MALLOY_QUERY_CORPUS'] = out;
  try {
    await runOurs(malloy, out, {root: corpusWith(text)});
    return {ok: true, sql: recordedSQL(out)};
  } catch (e) {
    // The WHOLE message — `runOurs` puts the per-model reason after a header
    // line, and cropping to the first line asserts against a string that never
    // carries the cause. Learned by `selftest_persist_ours.js`, one file over.
    return {ok: false, err: String(e.message)};
  } finally {
    if (prev === undefined) delete process.env['MALLOY_QUERY_CORPUS'];
    else process.env['MALLOY_QUERY_CORPUS'] = prev;
  }
}

async function main(argv) {
  // `--self-test` runs it over this checkout, as the battery's self-tests run every tool.
  const malloy = argv.includes('--self-test') ? require('./lib/fork').forkPath() : argv[0] || require('./lib/fork').forkPath();
  if (!malloy || !fs.existsSync(malloy)) {
    process.stderr.write(
      'usage: node recorders/selftest_givens_ours.js <path-to-malloy>\n'
    );
    return 2;
  }
  const checks = [];
  const ok = (name, cond) => checks.push([name, cond]);

  const supplied = await compile(
    malloy,
    `${GIVEN_MODEL}\n// givens: {"FLOOR_VAL": 4000}\n`
  );
  const control = await compile(malloy, GIVEN_MODEL);

  ok('a `// givens:` model compiles', supplied.ok);
  ok('  and the recorded SQL carries the SUPPLIED value',
    supplied.ok && /4000/.test(supplied.sql));
  ok('the CONTROL — same model, no marker — compiles', control.ok);
  ok('  and carries the DEFAULT instead',
    control.ok && /1000/.test(control.sql) && !/4000/.test(control.sql));
  // **The whole point.** If the marker did nothing, both branches above could
  // still pass on a model whose default happened to appear; this cannot.
  ok('  so the two SQLs DIFFER, which is the marker doing the work',
    supplied.ok && control.ok && supplied.sql !== control.sql);

  const bad = await compile(malloy, `${GIVEN_MODEL}\n// givens: {not json}\n`);
  ok('a malformed marker FAILS rather than compiling without its givens',
    !bad.ok);
  ok('  and names the model and the reason',
    !bad.ok && /givens/.test(bad.err) && /JSON/i.test(bad.err));

  // A model with no marker must take the byte-identical old path. The control
  // above already proves it compiles; this proves no `givens` key leaks into a
  // neighbour, which is how `// persist:` could have rekeyed an unrelated case.
  const plain = await compile(
    malloy,
    'source: s is conn.sql("SELECT 1 as v")\nrun: s -> { group_by: v }\n'
  );
  ok('a model with no marker at all still compiles', plain.ok);
  ok('  and records SQL that mentions no given literal',
    plain.ok && !/4000/.test(plain.sql));

  let failed = 0;
  for (const [name, passed] of checks) {
    if (!passed) failed++;
    process.stdout.write(`${passed ? 'ok  ' : 'FAIL'}  ${name}\n`);
  }
  process.stdout.write(`\n${checks.length - failed} of ${checks.length} passed\n`);
  if (failed) {
    if (!supplied.ok) process.stderr.write(`\nsupplied: ${supplied.err}\n`);
    if (!control.ok) process.stderr.write(`\ncontrol: ${control.err}\n`);
  }
  return failed ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(c => process.exit(c));
}
