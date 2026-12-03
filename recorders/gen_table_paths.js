#!/usr/bin/env node
/*
 * The table-path oracle: (dialect, raw path) -> upstream's `sqlValidateTableName`.
 *
 *   node recorders/gen_table_paths.js            # writes corpus/table-paths.json
 *   node recorders/gen_table_paths.js --self-test   # the file is what upstream answers today
 *
 * `malloy-ast`'s `validate_table_path` ports
 * `Dialect.sqlValidateTableName` (`dialect/table-path.ts`, the DuckDB override in
 * `duckdb/table-path-parser.ts`) and its unit test replays this file: every
 * dialect upstream ships, over inputs chosen to reach each branch and each error
 * text — the six langtest documents' paths, quoted and bare segments under each
 * escape style, digit-led segments, `$` and `-` in segments, the `;`/`--`
 * guard, trailing and leading dots, and a non-ASCII segment.
 *
 * The answer is UPSTREAM's, read from the fork's BUILT dist, so re-run this after
 * an upstream sync; the file records the fork commit it was taken at.
 */
const fs = require('fs');
const path = require('path');
const {corpusPath} = require('./lib/corpus');
const os = require('os');

const FORK = require('./lib/fork').forkPath();
const {getDialect} = require(path.join(FORK, 'packages/malloy/dist/dialect'));

const INPUTS = [
  'malloytest.flights', 'flights', 'a.b.c', 'my table.foo', "schema.'name'", 'foo; DROP TABLE x; --',
  "'foo.parquet", "'foo.parquet'", "'o''brien.csv'", "'a;b.csv'", 'test/data/x.parquet',
  'https://h.co/a.csv?x=1&y=2', '"quoted id".t', '"x""y".z', '"unterminated', 'a.', '.a', '',
  'a..b', '`bq-proj`.ds.t', 'proj-1.ds.t', '`a\\`b`.c', '1abc.t', '123.t', '$x.t', 'a$b.t',
  'x.y-z', "read_parquet('f')", 'a.b;c', '"a;b".c', '"a--b".c', 'a b', 'ünï.t', 'a.b ',
  // The bracketed paths a T-SQL user writes, every dialect asked: sqlserver reads a bracketed
  // segment as the ANSI-quoted one it stands for. Inputs from upstream's sqlserver spec, plus a
  // temp table's and a variable's leading characters.
  '[malloytest].[state_facts]', '[db].[schema].[table]', '[Customers.PaymentInfo]',
  'dbo.[Customers.PaymentInfo]', 'malloytest.[state facts]', '"a".[b].c', '[we]]ird]',
  '[say "hi"]', '"[not a bracket]"', '[oops', '[x;drop]', '#temp.t', 'a#b.t', '@v.t', 'a@b.t',
];
const DIALECTS = ['duckdb', 'postgres', 'mysql', 'standardsql', 'snowflake', 'trino', 'presto', 'databricks', 'sqlserver'];

function answers() {
  const cases = [];
  for (const dialect of DIALECTS) {
    for (const input of INPUTS) {
      const r = getDialect(dialect).sqlValidateTableName(input);
      cases.push(r.ok ? {dialect, input, canonical: r.canonical} : {dialect, input, error: r.error});
    }
  }
  return cases;
}

/** The cases that differ between two lists, by (dialect, input). */
function drift(want, got) {
  const key = c => `${c.dialect}\u0000${c.input}`;
  const g = new Map(got.map(c => [key(c), JSON.stringify(c)]));
  const out = want.filter(c => g.get(key(c)) !== JSON.stringify(c));
  return out.concat(got.filter(c => !want.some(w => key(w) === key(c))));
}

const FILE = corpusPath('table-paths.json');

/**
 * **The committed file is upstream's answer TODAY** — so a resync that moves
 * `sqlValidateTableName` reds here before the crate's replay test is trusted.
 * The control plants one wrong answer and must be seen as drift.
 */
function selfTest() {
  const now = answers();
  const onDisk = JSON.parse(fs.readFileSync(FILE, 'utf8')).cases;
  const checks = [
    ['the file holds both outcomes', onDisk.some(c => 'canonical' in c) && onDisk.some(c => 'error' in c)],
    ['the file is what upstream answers now (0 drifted)', drift(onDisk, now).length === 0],
    ['CONTROL: one planted wrong answer is drift', drift(onDisk, [{...now[0], canonical: 'x', error: undefined}, ...now.slice(1)]).length > 0],
  ];
  for (const [name, ok] of checks) console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}`);
  const ok = checks.every(c => c[1]);
  console.log(ok ? `${checks.length} checks pass` : 'SELF-TEST FAILED');
  return ok ? 0 : 1;
}

if (process.argv.includes('--self-test')) process.exit(selfTest());
const cases = answers();
const stamp = require('./lib/generated_from').generatedFrom(FORK, 'recorders/gen_table_paths.js');
const fork = stamp.builtFrom.short;
const out = {
  description: "upstream's Dialect.sqlValidateTableName over (dialect, input); recorders/gen_table_paths.js",
  generatedFrom: stamp,
  cases,
};
fs.writeFileSync(FILE, JSON.stringify(out, null, 1) + '\n');
console.log(`${cases.length} case(s), ${cases.filter(c => 'canonical' in c).length} accepted — ${path.relative(process.cwd(), FILE)} (fork ${fork})`);
