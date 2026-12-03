#!/usr/bin/env node
/*
 * The function registry's live oracle: upstream's assembled table per dialect, written to
 * `reference/corpora/functions-live.json` so an implementation's own registry can be compared with
 * it entry for entry.
 *
 *   node recorders/gen_functions_live.js [--out FILE]
 *   node recorders/gen_functions_live.js --self-test
 *
 * One function builds the table in the fork's recorders layer (`liveFunctions` in
 * `model/functions-live.ts`: the standard library expanded by upstream's own expander, the
 * dialect's own functions and overrides applied, keyed `name/arity`, `name/arity#2`… and the bare
 * `name` for the variadic or first overload, every key of the overload kept) and this script
 * calls it, so the fixture is not a second description of it; an implementation's seam may send
 * the same table. Keys are written sorted, so two runs over one fork are byte-equal and a diff is
 * a change in the registry.
 *
 * Regenerate when upstream's registry moves (an upstream sync) and read the
 * diff; the crate's registry test (`malloy-functions`) then says what moved.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {corpusPath} = require('./lib/corpus');

const FORK = require('./lib/fork').forkPath();
const DIALECTS = ['postgres', 'standardsql', 'duckdb', 'snowflake', 'trino', 'presto', 'mysql', 'databricks', 'sqlserver'];

function sorted(v) {
  if (Array.isArray(v)) return v.map(sorted);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sorted(v[k]);
    return out;
  }
  return v;
}

function live() {
  const {liveFunctions} = require(path.join(FORK, 'packages/malloy/dist/model/functions-live.js'));
  const dialects = {};
  for (const d of DIALECTS) dialects[d] = sorted(liveFunctions(d));
  return {
    generatedBy: 'recorders/gen_functions_live.js',
    note: "upstream's assembled function registry per dialect, as the seam sends it: the standard library expanded, the dialect's own functions and overrides applied, keyed name/arity, name/arity#N and name",
    dialects,
  };
}

function selfTest() {
  let ok = true;
  const say = (good, label) => { if (!good) ok = false; console.log(`  ${good ? 'ok  ' : 'FAIL'}  ${label}`); };
  const t = live();
  for (const d of DIALECTS) {
    const fns = t.dialects[d];
    const u = fns['upper/1'];
    say(u && u.params.length === 1 && u.dialect[d] && JSON.stringify(u.dialect[d].e).includes('UPPER('),
      `${d}: upper/1 is one parameter with an UPPER template for the dialect`);
    say(fns['concat'] && fns['concat'].params.length && fns['concat'].params[fns['concat'].params.length - 1].isVariadic === true,
      `${d}: the bare name concat is the variadic overload`);
    say(Object.keys(fns).length > 100, `${d}: more than 100 keys (${Object.keys(fns).length})`);
  }
  say(JSON.stringify(live()) === JSON.stringify(t), 'two assemblies are byte-equal (deterministic)');
  const dd = t.dialects.duckdb, pg = t.dialects.postgres;
  say(Object.keys(dd).some(k => !(k in pg)) || Object.keys(pg).some(k => !(k in dd)),
    "duckdb and postgres differ somewhere  <- the control: the dialects' own functions");
  console.log(ok ? 'self-test passed' : 'SELF-TEST FAILED');
  return ok ? 0 : 1;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--self-test')) process.exit(selfTest());
  const outIdx = argv.indexOf('--out');
  const out = outIdx === -1 ? corpusPath('functions-live.json') : argv[outIdx + 1];
  const t = live();
  fs.writeFileSync(out, JSON.stringify(t, null, 1) + '\n');
  for (const d of DIALECTS) console.error(`${d}: ${Object.keys(t.dialects[d]).length} key(s)`);
  console.error(`wrote ${out}`);
}

module.exports = {live, sorted};
