#!/usr/bin/env node
/*
 * The whole-query oracle: `compileQuery` input -> the SQL that reaches the DB.
 *
 *   node recorders/gen_query_corpus.js <path-to-malloy> [--publisher <dir>] [--accept-drift]
 *
 * **Tier 1**, like the filter corpora. The recorded answer is
 * `CompiledQuery.sql` — SQL text is the assertion, executed rows are the
 * authority — where `expr-walk.json` records `exprToSQL`, an *internal* seam.
 * See `query-recorder.ts` for the hook.
 *
 * WHY THE MODEL IS STORED WHOLE AND NOT DEDUPED
 * ---------------------------------------------
 * Over the gate population the models are almost all distinct: **median
 * `contents` is 1**, nearly every call carries its own model, and about half
 * carry an inline `structRef` that needs no model lookup at all. Deduping
 * models into a side map would save a few percent.
 *
 * `graph-fixtures.json` dedupes sources because its cases share far fewer
 * sources. **That ratio does not transfer to this seam**, so this corpus
 * deliberately does not inherit that design. A side index bought at a few
 * percent is a second thing that can be wrong.
 *
 * PUBLISHER IS EXCLUDED, AND WHY
 * ------------------------------
 * Every other corpus here takes publisher's suite. This one cannot: with it
 * attached, `JSON.stringify` on the assembled file hits V8's string-length cap
 * (`RangeError: Invalid string length`). Publisher's models are real rather
 * than test-sized, **over 30x the model size per record** of Malloy's suite.
 *
 * **And neither lever helps.** Deduping models saves nothing — publisher's
 * models are as unique as Malloy's. Storing only the entry a named `structRef`
 * points at does not help either, because **most of publisher's queries carry
 * an INLINE `structRef`**: the source travels inside the query, so publisher's
 * queries alone are far too large even with the model dropped entirely.
 *
 * So the oracle is Malloy's suite, which is the population the live gate runs
 * anyway. **This is a real coverage limit, printed on every run** rather than
 * left to be inferred from a corpus that never mentions publisher — a bound the
 * reader cannot see is the thing `--only` prints its skipped suites for.
 *
 * WHAT THE KEY IS
 * ---------------
 * `sha256(model, query, opts, dialect)` — the whole INPUT, never the answer.
 * That includes `prepareResultOptions.resolvedGivens`: without it, pairs of
 * calls agree on model and query and disagree on the SQL, among them
 * `>=999+1` against `>=99+1` and `WHERE true` against `WHERE false`.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {rsLib} = require('./lib/rs');
const {corpusPath, writeCorpus} = require('./lib/corpus');
const {execFileSync} = require('child_process');
const {capturedDir, readDir} = require('./lib/capture');
const {assertNoSuiteVanished, dropSuitesFrom} = require('./lib/suite_floor');
const {writeFileAtomic} = rsLib('write_atomic');
const {assertOracleIsNotSubstituted} = rsLib('oracle_purity');
assertOracleIsNotSubstituted();
const {generatedFrom} = require('./lib/generated_from');
const {missingCeiling, missingMessage} = require('./lib/missing_ceiling');

/**
 * What to record, per dialect. **One generator, not two.**
 *
 * A postgres corpus records the dialect-agnostic selection. A sibling
 * `gen_query_corpus_postgres.js` would duplicate every guard below — drift,
 * the missing ceiling, `assertNoSuiteVanished` — and a second copy of a rule
 * diverges from the first silently, with every check green. A guard that
 * exists in one generator and not the other is the same failure with more at
 * stake.
 *
 * **The selections differ and that is the point.** duckdb records all four
 * projects; postgres can only use the **dialect-agnostic** one, because the
 * other three are the compiler's own tests and duckdb-specific by construction
 * (derivable from the `project` field).
 *
 * Every guard below keys off `OUT`, so a per-dialect `OUT` carries drift
 * detection, the missing ceiling and the suite-vanish floor to the new corpus
 * without any of them being reimplemented.
 */
/*
 * **The projects come from `lib/dialects.js`, not a copy of its table.**
 *
 * A copy here goes stale the moment the gate gains a project: this generator
 * keeps recording without it, and the live key check goes red with the corpus
 * stale against the suite.
 *
 * **The gate's selection and the ORACLE's may legitimately differ**, and the
 * `simple-builder` note below is the standing example: a suite may be stateful,
 * an oracle may not. So this derives from the gate's list and subtracts, with
 * the reason recorded per exclusion — rather than restating it and drifting.
 */
const {DIALECTS: GATE, NOT_RECORDED, RECORDED_APART} = rsLib('dialects');


/**
 * **Every gate ROW that feeds this corpus file** — one or more.
 *
 * Since the `core`/`duckdb` split, `query-sql.json` is recorded by TWO rows
 * with DIFFERENT envs (`MALLOY_DATABASES=duckdb,postgres` and
 * `MALLOY_DATABASE=duckdb`). The env is a property of the jest invocation, so
 * two envs mean two invocations, merged into one corpus.
 *
 * **Derived from the gate rather than restated**, so the oracle records exactly
 * what the gate runs. Two tables would let the corpus go stale against the
 * suite the moment they diverge.
 */
const rowsFor = out => {
  const rows = GATE.filter(d => d.corpus === out);
  if (!rows.length) throw new Error(`no gate row feeds ${out} in lib/dialects.js`);
  return rows.map(r => ({
    ...r,
    // A project recorded APART leaves its row's own file.
    projects: r.projects.filter(p => !(p in NOT_RECORDED) && !(p in RECORDED_APART)),
  }));
};

/**
 * **The rows that feed a corpus recorded APART** — the gate rows carrying a
 * `RECORDED_APART` project routed to `out`, each narrowed to those projects
 * and keeping its own env. The render projects run under the `core` row's
 * env and are recorded into their own file.
 */
const rowsForApart = out => {
  const rows = GATE.filter(r => r.projects.some(p => RECORDED_APART[p] === out));
  if (!rows.length) throw new Error(`no gate row carries a project recorded into ${out}`);
  return rows.map(r => ({
    ...r,
    projects: r.projects.filter(p => RECORDED_APART[p] === out),
  }));
};

const DIALECTS = {
  duckdb: {
    out: 'query-sql.json',
    // **`simple-builder` is not recorded**, though upstream's ci-duckdb selects
    // it: recording from it made the corpus's simple_builder cases vary across
    // identical runs. The spec starts each test from an empty directory and a
    // `:memory:` database, so state left by a previous run is not the cause;
    // `NOT_RECORDED`'s reason says what is left to measure.
    rows: rowsFor('query-sql.json'),
  },
  postgres: {
    out: 'query-sql-postgres.json',
    rows: rowsFor('query-sql-postgres.json'),
  },
  // **The third dialect.** The same dialect-agnostic selection as postgres —
  // a mysql corpus is a third population, sharing no keys with either sibling,
  // and the `MYSQL_*` env vars must point at a VERIFIED database before
  // recording: a doubled fixture changes no SQL string, so nothing downstream
  // of this generator can catch it.
  mysql: {
    out: 'query-sql-mysql.json',
    rows: rowsFor('query-sql-mysql.json'),
  },
  // **Not a dialect: the render projects, recorded apart.**
  render: {
    out: 'query-sql-render.json',
    rows: rowsForApart('query-sql-render.json'),
  },
};

const dialectFlag = process.argv.indexOf('--dialect');
const DIALECT = dialectFlag >= 0 ? process.argv[dialectFlag + 1] : 'duckdb';
if (!DIALECTS[DIALECT]) {
  process.stderr.write(
    `unknown --dialect ${DIALECT}; known: ${Object.keys(DIALECTS).join(', ')}\n`
  );
  process.exit(2);
}
const SPEC = DIALECTS[DIALECT];
const OUT = corpusPath(SPEC.out);

/**
 * Run one suite, or read it from the shared capture if `gen_corpora.js` took
 * one. Every generator stays runnable alone: a capture is an optimisation, and
 * an oracle that only regenerates under one driver is a fragile oracle.
 */
function runSuite(label, cwd, cmd, args, extraEnv, suite) {
  // **The shared capture is duckdb's, and reading it for another dialect would
  // be catastrophic rather than merely wrong**: `gen_corpora.js` captures one
  // run under `MALLOY_DATABASE=duckdb`, so a postgres generation that reused it
  // would write duckdb answers into `query-sql-postgres.json` and exit 0. Every
  // count would be plausible, and the corpus would be a lie in the one file
  // nobody re-derives.
  //
  // A capture is an optimisation; correctness is not negotiable for it.
  const pre = DIALECT === 'duckdb' ? capturedDir('query', suite) : null;
  if (pre) {
    process.stderr.write(`reading ${label} from the shared capture…\n`);
    return readDir(pre);
  }
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'malloy-query-'));
  process.stderr.write(`recording ${label}…\n`);
  try {
    execFileSync(cmd, args, {
      cwd,
      stdio: ['ignore', 'ignore', 'inherit'],
      env: {...process.env, ...extraEnv, MALLOY_QUERY_CORPUS: dir},
    });
  } catch {
    // A suite that exits non-zero still records. Upstream has failures we do
    // not own, and so does publisher. `assertNoSuiteVanished` is what turns
    // "contributed nothing" into an error: a swallowed exit can otherwise drop
    // a suite's cases with every check green.
  }
  return readDir(dir);
}

/**
 * The four jest projects this corpus records, by their `roots` in
 * `jest.config.ts`. **Trailing slashes are load-bearing** — without them
 * `packages/malloy/` also prefixes `packages/malloy-db-duckdb/`, and
 * `test/src/databases/duckdb/` also prefixes `test/src/databases/duckdb-all/`,
 * which are different projects.
 *
 * **This is a derivation, not a second source.** `spec` is what the recorder
 * knows; the project is computed from it here, and `projectOf` refuses a path
 * that matches none or more than one rather than guessing. If `jest.config.ts`
 * moves a root, a regeneration fails loudly instead of silently refiling cases
 * — which is the whole reason the recorder stores a path and not a name.
 *
 * Why it matters: a postgres corpus can only use the **dialect-agnostic**
 * project (`db-all`). Whether the projects' subsets are disjoint decides
 * whether a per-dialect corpus is comparable to this one, and the project is a
 * field in the artefact, so that needs no separate jest runs to measure.
 */
const PROJECTS = {
  'malloy-core': [
    'packages/malloy/',
    'packages/malloy-filter/',
    'packages/malloy-interfaces/',
    'packages/malloy-malloy-sql/',
    'packages/malloy-syntax-highlight/',
    'packages/malloy-tag/',
    'packages/malloy-query-builder/',
    'test/src/core/',
  ],
  'db-all': ['test/src/databases/all/'],
  'db-duckdb': ['packages/malloy-db-duckdb/', 'test/src/databases/duckdb-all/'],
  'db-duckdb-core': ['test/src/databases/duckdb/'],
  // **Hand-maintained, and the throw in `projectOf` guards it**: a spec under
  // an unlisted root, such as `packages/malloy-db-postgres/src/postgres.spec.ts`
  // without this entry, stops a regeneration loudly BEFORE it writes a corpus.
  // The table cannot be derived from `jest --showConfig` naively, because
  // `fork-only`'s root is `packages/malloy/`, which `malloy-core` also claims,
  // and `projectOf` requires exactly ONE hit.
  'db-postgres': ['packages/malloy-db-postgres/', 'test/src/databases/postgres/'],
  'db-mysql': ['packages/malloy-db-mysql/'],
  // **The render projects, recorded apart:**
  // `jest.config.ts` roots `malloy-render-test` at `test/src/render/` and
  // `malloy-render` at `packages/malloy-render/`.
  'malloy-render-test': ['test/src/render/'],
  'malloy-render': ['packages/malloy-render/'],
  // **Selecting a jest project means adding its root HERE too**, and the throw
  // in `projectOf` is what enforces it: a spec matching no project would
  // otherwise fall out of the split while every total still summed. A project
  // added to the recording lists without its entry here fails the next
  // regeneration — loudly, before writing a corpus.
  'simple-builder': ['scripts/simple_builder/'],
};

/**
 * Which project a spec path belongs to.
 *
 * Returns `null` for an unrecorded spec — the recorder's `spec` is optional and
 * `undefined` means *not recorded from a jest test*, which is legitimate and
 * gets counted rather than dropped. **Throws when a path matches none or two**,
 * because either answer means this table has drifted from `jest.config.ts` and
 * every count derived from it would be wrong in a way no total can reveal.
 */
function projectOf(spec) {
  if (!spec) return null;
  const hits = Object.entries(PROJECTS)
    .filter(([, roots]) => roots.some(r => spec.startsWith(r)))
    .map(([name]) => name);
  if (hits.length === 1) return hits[0];
  throw new Error(
    hits.length === 0
      ? `spec ${spec} matches no project in PROJECTS — jest.config.ts has a ` +
          'root this table does not, and the split would be wrong'
      : `spec ${spec} matches ${hits.length} projects (${hits.join(', ')}) — ` +
          'the roots in PROJECTS overlap and the split would double-count'
  );
}

/**
 * **Every flag this tool accepts, and the ARITY of each.**
 *
 * # `--drop-suite` IS NOT READ IN THIS FILE
 *
 * It is consumed by `dropSuitesFrom(process.argv)` in `lib/suite_floor.js`,
 * which this file hands the whole `argv` to. **A validator built by grepping
 * this file for flag literals -- the obvious way to write one -- would reject a
 * legitimate invocation.** The accepted set has to come from the CONSUMERS of
 * `argv`, not from one file's strings.
 *
 * Arity matters because a flag that takes a value must not have its value
 * mistaken for a stray token: `--dialect postgres` is two argv entries.
 */
const KNOWN_FLAGS = {
  '--dialect': 1,
  '--publisher': 1,
  '--drop-suite': 1,   // read in lib/suite_floor.js, not here
  '--accept-drift': 0,
  '--self-test': 0,
  // Undocumented in USAGE on purpose: it exists so the self-test can prove
  // the preflight fires without paying for a recording, the same reasoning as
  // `--__parse-only` below.
  '--preflight-only': 0,
};

const USAGE =
  'usage: gen_query_corpus.js <path-to-malloy> [--dialect <d>] ' +
  '[--publisher <dir>] [--drop-suite <name>]... [--accept-drift]\n';

/**
 * **Refuse input this tool does not understand, BEFORE anything records.**
 *
 * Without this, `node recorders/gen_query_corpus.js --self-test` would take
 * the flag as `argv[2]`, the FORK PATH, and run three recording rows against a
 * path that does not exist -- printing `0 record(s) added` three times before
 * dying on the fourth.
 *
 * **Two things make that bad rather than merely untidy.** This is the most
 * destructive tool in the repo -- it rewrites the corpus every oracle scores
 * against, and a plausible, clean, WRONG artifact is the costliest output a
 * tool can have. And `0 record(s) added` is the null result of a DIFFERENT
 * action, printed in the spelling that means *nothing changed*: a zero that
 * cannot mean what it says.
 *
 * Other instruments here refuse what they do not understand too --
 * `check_gate.js` exits 2 on an unknown `--database`.
 */
function parseArgv(argv) {
  const bad = (msg) => {
    process.stderr.write(`  ${msg}\n${USAGE}`);
    process.exit(2);
  };
  const malloyDir = argv[0];
  if (!malloyDir) bad('no path to the malloy fork was given');
  if (malloyDir.startsWith('-')) {
    bad(`the first argument is the fork path, and \`${malloyDir}\` is a flag`);
  }
  // **An existing DIRECTORY, checked here rather than discovered three
  // recording rows later**, after `0 record(s) added` has printed three times.
  if (!fs.existsSync(malloyDir) || !fs.statSync(malloyDir).isDirectory()) {
    bad(`\`${malloyDir}\` is not a directory`);
  }
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (!(tok in KNOWN_FLAGS)) {
      bad(
        tok.startsWith('-')
          ? `unknown flag \`${tok}\``
          : `unexpected argument \`${tok}\` (only one path is taken)`
      );
    }
    if (KNOWN_FLAGS[tok] === 1) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        bad(`\`${tok}\` needs a value`);
      }
      i += 1;
    }
  }
  return {malloyDir};
}

/**
 * **The database preflight.** Without the database environment a
 * regeneration can SUCCEED while missing exactly the postgres-needing cases
 * inside `malloy-core`, absorbed by a missing ceiling built for flake. The
 * recorder — the tool whose output everything else scores against — checks
 * first.
 *
 * Two arms, both refusing loudly BEFORE anything records:
 *
 * 1. **Presence.** The nine variables of the export block below must be
 *    PRESENT (empty counts — `MYSQL_PASSWORD=` is the standard value). With the
 *    env unset and the containers healthy, jest's connectors do not share the
 *    preflight's defaults, so a default here would re-mask exactly what it is
 *    meant to catch. No defaults on this arm.
 * 2. **The data, not the server.** *Is it up* and *is the data in the database
 *    I am about to query* are two questions, so each probe SELECTs from the
 *    `aircraft` fixture rather than merely connecting. Both services are
 *    checked for EVERY dialect selection — `malloy-core` carries
 *    multi-connection cases, so the duckdb corpus needs postgres and mysql
 *    too.
 */
const DB_ENV = [
  'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD',
  'MYSQL_USER', 'MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_PASSWORD', 'MYSQL_DATABASE',
];
const EXPORT_BLOCK =
  '  export PGHOST=localhost PGPORT=5432 PGUSER=root PGPASSWORD=postgres\n' +
  '  export MYSQL_USER=root MYSQL_HOST=localhost MYSQL_PORT=3306\n' +
  '  export MYSQL_PASSWORD= MYSQL_DATABASE=malloytest\n';

function preflightDatabases(malloyDir) {
  const absent = DB_ENV.filter(k => !(k in process.env));
  if (absent.length) {
    process.stderr.write(
      `the database environment is not exported: ${absent.join(', ')} unset.\n` +
        'A recording without it silently drops the postgres-needing cases\n' +
        'inside malloy-core. Export the block and re-run:\n' +
        EXPORT_BLOCK
    );
    process.exit(2);
  }
  const probes = [
    ['postgres', `
      const {Client} = require(${JSON.stringify(malloyDir)} + '/node_modules/pg');
      const c = new Client({host: process.env.PGHOST, port: Number(process.env.PGPORT),
        user: process.env.PGUSER, password: process.env.PGPASSWORD,
        database: process.env.PGDATABASE || 'root', connectionTimeoutMillis: 5000});
      c.connect().then(() => c.query('SELECT 1 FROM malloytest.aircraft LIMIT 1'))
        .then(() => c.end()).then(() => process.exit(0))
        .catch(e => { console.error(e.message); process.exit(1); });
    `],
    ['mysql', `
      const mysql = require(${JSON.stringify(malloyDir)} + '/node_modules/mysql2/promise');
      mysql.createConnection({host: process.env.MYSQL_HOST, port: Number(process.env.MYSQL_PORT),
        user: process.env.MYSQL_USER, password: process.env.MYSQL_PASSWORD,
        database: process.env.MYSQL_DATABASE, connectTimeout: 5000})
        .then(c => c.query('SELECT 1 FROM aircraft LIMIT 1').then(() => c.end()))
        .then(() => process.exit(0))
        .catch(e => { console.error(e.message); process.exit(1); });
    `],
  ];
  for (const [service, script] of probes) {
    try {
      execFileSync(process.execPath, ['-e', script], {stdio: ['ignore', 'ignore', 'pipe']});
    } catch (e) {
      process.stderr.write(
        `cannot read the ${service} fixture (${String(e.stderr || '').trim() || 'no detail'}).\n` +
          `The recorder REFUSES rather than writing a corpus missing its ${service} arm\n` +
          'Check the service and the export block:\n' +
          EXPORT_BLOCK
      );
      process.exit(2);
    }
  }
  process.stderr.write('  preflight: both database fixtures answer\n');
}

function main() {
  const {malloyDir} = parseArgv(process.argv.slice(2));
  const pubFlag = process.argv.indexOf('--publisher');
  const publisherDir = pubFlag >= 0 ? process.argv[pubFlag + 1] : undefined;

  const byKey = new Map();
  const bySuite = {};
  const crossProject = [];
  let skipped = 0;
  let collisions = 0;
  // **The schema answers, which are a different KIND of line, not a case.**
  // `query-recorder.ts` emits `{kind: 'schema', schemaKind, ref, def}` once per
  // distinct answer the compiler was told — see `noteSchemas` in the fork's
  // `source-texts.ts`. They are partitioned out here rather than filtered,
  // because a line this file does not understand must not reach `byKey` as a
  // case with no `key`.
  const schemas = {table: {}, sql: {}};
  let schemaLines = 0;
  // **The sql zone's disagreements, collected at the fold — the only place
  // both answers still exist.** The fold below is last-wins, so a key told two
  // different field sets collapses silently; for TABLES that is the recorded
  // reality (a spec pre-supplies a mock, an earlier test recorded the real
  // table, and the producer serves the model's OWN contents precisely because
  // the told map cannot be trusted per-key there). For SQL nothing prefers
  // own-cases, so a disagreeing key would be served wrongly to somebody — the
  // class has no residents, and this list is what keeps zero meaning zero.
  const sqlDisagreements = [];

  const merge = (raw, from) => {
    let added = 0;
    for (const rec of raw) {
      if (rec.kind === 'schema') {
        schemaLines++;
        const bucket = schemas[rec.schemaKind];
        // **Keyed by (CONNECTION, path), because a path alone is not an
        // identity.** A key of `selectStr` / `tablePath` alone is reached by
        // several answers that differ in the label (connection / dialect /
        // name), and by some that differ in the FIELDS — a real wrong answer,
        // where the last one would win.
        //
        // `malloytest.flights` is recorded by `duckdb`, `duckdb2`, `postgres`
        // and `duckdb_wasm` — all 16 fields, and the TYPES differ. The `core`
        // gate row runs `MALLOY_DATABASES=duckdb,postgres,duckdb_wasm`, so one
        // corpus file legitimately holds several dialects' connections.
        //
        // **The connection is enough; the dialect is not needed in the key.**
        // Each corpus file is one recording campaign, so `conn` means duckdb in
        // `query-sql.json` and postgres in `query-sql-postgres.json`. That is
        // also exactly what the recorder's `ref` already is
        // (`duckdb:malloytest.flights`).
        if (bucket) foldSchemaLine(schemas, sqlDisagreements, rec);
        continue;
      }
      if (rec.skip) {
        skipped++;
        continue;
      }
      const prior = byKey.get(rec.key);
      if (prior) {
        // **The collision guard.** Two calls agreeing about every input must
        // agree about the answer. A collision means an input is missing from
        // the key, as `resolvedGivens` once was.
        if (prior.sql !== rec.sql) {
          collisions++;
          process.stderr.write(
            `COLLISION ${rec.key}: same input, two answers\n` +
              `  A: ${prior.sql.slice(0, 200)}\n` +
              `  B: ${rec.sql.slice(0, 200)}\n`
          );
        }
        // **A key reaching two projects is the disjointness claim failing**,
        // and it is invisible in a total: the second record is dropped either
        // way, so the case is filed under whichever project happened to run
        // first. Recording every spec checks the claim continuously and for
        // free.
        //
        // **Not fatal.** Disjointness is an observation about upstream's suite,
        // not an invariant this project can enforce; if it stops holding, the
        // arithmetic needs revisiting and a hard failure here would only stop
        // anyone finding out.
        if (rec.spec) prior.specs.add(rec.spec);
        // **`sourceHash` and `test` accumulate for the SAME reason `spec`
        // does.** One key can span two spec files, and the dedup here keeps
        // whichever record jest's worker scheduling delivered first. A scalar
        // would churn between regenerations, and the drift check compares keys
        // and SQL, so a field outside both is exactly what it cannot see.
        if (rec.sourceHash) prior.sourceHashes.add(rec.sourceHash);
        if (rec.test) prior.tests.add(rec.test);
        if (rec.site) prior.sites.add(rec.site);
        continue;
      }
      const {spec, sourceHash, test, site, ...rest} = rec;
      // **A SET, not the first one seen.** `spec` arrives per call, and the
      // same query is compiled from more than one spec file -- `fe75aab25bb54f99`
      // is in both `api/asynchronous.spec.ts` and `api/sessioned.spec.ts`. The
      // dedup below keeps the first record to arrive, and **which one that is
      // depends on jest worker scheduling**, so a single `spec` would make the
      // corpus churn between regenerations on a field that carries no answer.
      // The drift check compares keys and SQL, so a field outside both is
      // exactly what it cannot see.
      //
      // Sorted at output, so two runs that encounter the same specs in a
      // different order produce the same bytes. Same rule as `canonMap`'s, one
      // layer out: *two runs that resolve the same entries in a different order
      // must produce the same file or the corpus churns for no reason.*
      byKey.set(rec.key, {
        ...rest,
        from,
        specs: new Set(spec ? [spec] : []),
        sourceHashes: new Set(sourceHash ? [sourceHash] : []),
        tests: new Set(test ? [test] : []),
        sites: new Set(site ? [site] : []),
      });
      added++;
    }
    bySuite[from] = (bySuite[from] || 0) + added;
    process.stderr.write(`  ${from}: ${added} record(s) added\n`);
  };

  // **The preflight, before the first recording row** — skipped
  // only when EVERY source below will read from the shared capture, because a
  // fully-captured run touches no database and refusing it would block the
  // one legitimately offline path. The capture test is `runSuite`'s own
  // (`capturedDir`, duckdb-only), not a re-implementation.
  const allCaptured =
    DIALECT === 'duckdb' &&
    SPEC.rows.every(r => capturedDir('query', r.name));
  if (!allCaptured) preflightDatabases(malloyDir);
  if (process.argv.includes('--preflight-only')) {
    process.stderr.write('  --preflight-only: stopping before any recording\n');
    process.exit(0);
  }

  // **One invocation per gate ROW, merged.** `from` stays `'malloy'` for all of
  // them -- it names the SOURCE of the case (upstream, not ours) and
  // `corpusMalloyKeys` filters on it. The capture key is the row name, so a
  // shared capture cannot hand one row's recording to another.
  for (const row of SPEC.rows) {
    merge(
      runSuite(
        `Malloy's own suite (${DIALECT}/${row.name})`,
        malloyDir,
        'npx',
        ['jest', '--selectProjects', ...row.projects],
        row.env,
        row.name
      ),
      'malloy'
    );
  }

  // **Publisher is excluded on size, and the exclusion is printed.** See the
  // header: neither dedupe nor model-pruning reduces it. `gen_corpora.js`
  // passes `--publisher` to every generator, so this arrives set and is
  // declined here rather than upstream.
  if (publisherDir) {
    process.stderr.write(
      "  publisher: EXCLUDED -- 554.7 MB against malloy's 26.3 MB (model " +
        'median 323,167 B vs 9,627). Not deduplicable: 99% unique. This ' +
        'corpus covers Malloy\'s suite only.\n'
    );
  }

  if (collisions) {
    process.stderr.write(
      `\n${collisions} key collision(s): an input that does not determine its ` +
        'answer means the key is missing a field. Fix the recorder, not this ' +
        'file.\n'
    );
    process.exit(1);
  }

  // **Sets become sorted arrays, and the project is derived from the set.**
  // A key whose specs land in two projects breaks the disjointness the
  // projects' subset arithmetic rests on; it is reported below rather than
  // being fatal, because disjointness is a property of upstream's suite and
  // not an invariant this project can enforce.
  let cases = [...byKey.values()]
    .map(c => {
      const specs = [...c.specs].sort();
      const projects = [...new Set(specs.map(projectOf).filter(Boolean))].sort();
      if (projects.length > 1) {
        crossProject.push(`${c.key} ${projects.join(' + ')}`);
      }
      // **Sorted arrays, same rule as `specs`.** Emitted as a scalar
      // `sourceHash` / `test` when the set holds exactly one, so the common
      // shape stays groupable, and as an ARRAY when it holds more — which
      // keeps a genuinely ambiguous case visible instead of resolving it by a
      // race. The census below counts both, so the split is measured rather
      // than assumed.
      const sourceHashes = [...c.sourceHashes].sort();
      const tests = [...c.tests].sort();
      const sites = [...c.sites].sort();
      delete c.sourceHashes;
      delete c.tests;
      delete c.sites;
      return {
        ...c,
        specs,
        sourceHash: sourceHashes.length === 1 ? sourceHashes[0]
          : sourceHashes.length ? sourceHashes : undefined,
        test: tests.length === 1 ? tests[0] : tests.length ? tests : undefined,
        site: sites.length === 1 ? sites[0] : sites.length ? sites : undefined,
        // `null` when no spec was recorded -- our own nested models, which do
        // not come from a jest test at all. Never silently folded into a
        // project: that is the miscount this whole field exists to prevent.
        project: projects.length === 1 ? projects[0] : projects.length ? projects : null,
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));

  // **The drift guard reads `drifted` AND `missing`, and refuses on both.**
  // A caller reading only the first can print `no drift` while records vanish.
  // A record that CHANGED and a record that VANISHED are different failures.
  //
  // **`missing` is bounded rather than forbidden.** The suite does not compile
  // an identical set of queries every run, so a handful missing is expected; a
  // large number means the hook stopped firing, which is a different problem.
  // Without a threshold, a regeneration that replaced **every** key would be
  // written silently with exit 0. A reason with no number is not a bound.
  //
  // The ceiling and its message live in `lib/missing_ceiling.js`, with a
  // `--self-test`. **One module, because `gen_answer_corpus.js` has the same
  // gap** and two copies of a threshold is how they drift apart.
  const accept = process.argv.includes('--accept-drift');
  if (fs.existsSync(OUT) && !accept) {
    const prior = JSON.parse(fs.readFileSync(OUT, 'utf8')).cases || [];
    const now = new Map(cases.map(c => [c.key, c.sql]));
    const drifted = [];
    const gone = [];
    for (const c of prior) {
      if (!now.has(c.key)) {
        gone.push(c.key);
      } else if (now.get(c.key) !== c.sql) {
        drifted.push(c.key);
      }
    }
    const missing = gone.length;
    const priorKeys = new Set(prior.map(p => p.key));
    const addedKeys = cases.filter(c => !priorKeys.has(c.key)).map(c => c.key);
    const added = addedKeys.length;
    const ceiling = missingCeiling(prior.length);
    process.stderr.write(
      `  drift: ${drifted.length} changed, ${missing} not produced ` +
        `(ceiling ${ceiling}), ${added} new\n`
    );
    if (drifted.length) {
      process.stderr.write(
        `\n${drifted.length} recorded answer(s) CHANGED. Upstream compiles ` +
          'these queries differently than when the corpus was recorded. That ' +
          'is either an upstream change or a bug -- decide which, ' +
          'then re-run with --accept-drift.\n  ' +
          drifted.slice(0, 5).join('\n  ') +
          '\n'
      );
      process.exit(1);
    }
    if (missing > ceiling) {
      process.stderr.write(missingMessage(missing, prior.length, {gone, added: addedKeys}));
      process.exit(1);
    }
  }

  assertNoSuiteVanished(
    OUT,
    cases.reduce((m, c) => ((m[c.from] = (m[c.from] || 0) + 1), m), {}),
    dropSuitesFrom(process.argv)
  );

  const dialects = {};
  for (const c of cases) dialects[c.dialect] = (dialects[c.dialect] || 0) + 1;

  // **Derived every run, never pinned.** A literal count of a set that grows
  // by design will rot, and re-pinning it to a smaller literal is not a fix.
  // `null` is its own bucket — a case with no `spec` is a case that did not
  // come from a jest test, and silently folding those into a project would be
  // the quiet miscount this whole field exists to prevent.
  const byProject = {};
  for (const c of cases) {
    const p =
      c.project === null || c.project === undefined
        ? '(no spec)'
        : Array.isArray(c.project)
          ? c.project.join('+')
          : c.project;
    byProject[p] = (byProject[p] || 0) + 1;
  }

  // **Fold the per-record `source` into ONE side table.** The join is
  // `sourceHash`, which every case with a text already carries, so each
  // distinct text is stored once however many cases share it. This serves the
  // `source -> IR` seam, the first seam whose INPUT is text; the record is its
  // own schema server, so no connection is needed to re-parse.
  //
  // A case whose model was built as IR rather than parsed has no text and no
  // hash; it contributes nothing here, which is the same honest absence
  // `sourceHash` already documents.
  const sourceTexts = {};
  for (const c of cases) {
    if (typeof c.source === 'string' && c.sourceHash) {
      sourceTexts[c.sourceHash] = c.source;
    }
    delete c.source;
    // **The COMPILE CLOSURE's texts go into the same table**, keyed by the same
    // `uuidv5` the recorder computed — see `closureOf` in `query-recorder.ts`.
    // The case keeps `{url, hash}`, not the strings: a closure repeats its base
    // text in every case that compiled against it, and 1,932 copies of
    // `malloytest.flights` is the duplication `sourceTexts` exists to avoid.
    //
    // `sourceHash` names the text `modelID` pointed at, which for most
    // upstream cases is the QUERY's; the closure names the texts `contents`
    // was actually built from, dependencies first. Both are kept: key one way
    // and add provenance beside it.
    if (Array.isArray(c.closure)) {
      for (const e of c.closure) {
        if (e && typeof e.text === 'string' && e.hash) sourceTexts[e.hash] = e.text;
      }
      // **`edge` and `extendChain` ride along.** They are why the closure is
      // not a bare list of urls: `inheritsFrom` knows which predecessor is the
      // extend base and which are imports, and the flat order does not. Dropping them here
      // would leave the oracle guessing -- the field would be recorded and then
      // discarded one hop later, which is worse than not recording it.
      c.closure = c.closure.map(e => {
        const out = {url: e.url, hash: e.hash};
        if (e.edge) out.edge = e.edge;
        if (e.extendChain) out.extendChain = true;
        // **The DAG edge, beside the order.** `edge` is the direct edge FROM
        // the recorded model, so without this ancestor-to-ancestor edges are in
        // no field and a consumer has to infer them from position. That
        // inference is wrong on models that extend a base AND import a second
        // file. Dropping it here would record the field and discard it one hop
        // later, which is the mistake the `edge` comment above names.
        if (e.inheritsFrom) out.inheritsFrom = e.inheritsFrom;
        return out;
      });
    }
  }

  // **The sql-zone singleton pin, checked BEFORE the write.** Printed even at
  // zero: silence cannot tell "no disagreement" from "the check did not run".
  // On a hit the corpus is NOT written: the on-disk corpus stays at its
  // certified state and the members are named, which is "fails loudly" instead
  // of last-wins-silently.
  {
    const keys = new Set(sqlDisagreements.map(d => `${d.connection} ${d.key}`));
    process.stderr.write(
      `  told.sql keys with two disagreeing answers: ${keys.size} (pinned 0)\n`
    );
    if (keys.size) {
      for (const d of sqlDisagreements.slice(0, 10)) {
        process.stderr.write(
          `    ${d.connection} ${JSON.stringify(d.key.slice(0, 80))}\n` +
            `      A ${d.a.slice(0, 120)}\n      B ${d.b.slice(0, 120)}\n`
        );
      }
      process.stderr.write(
        '  REFUSING to write: the told.sql map is ambiguous — the mock-SQL ' +
          'class has its first resident and the corpus on disk ' +
          'is untouched\n'
      );
      process.exit(1);
    }
  }

  const written = writeCorpus(
    SPEC.out,
    JSON.stringify(
      {
        description:
          `compileQuery input -> the SQL that reaches the database, ${DIALECT}. ` +
          'Tier 1: the recorded answer is the string a database executes, not ' +
          'an internal value.',
        // **Which dialect this corpus IS, in the file.** Not inferable from the
        // cases: every record carries its own `dialect`, but a reader asking
        // "what population is this" would have to aggregate all of them.
        dialect: DIALECT,
        // **The jest selection that produced it.** A per-dialect corpus is a
        // different POPULATION, not the same one twice, so the selection is
        // part of what the numbers mean and belongs beside them.
        //
        // **Per ROW**, because `query-sql.json` is recorded by two invocations
        // with different envs. Flattening them to one list would lose the env,
        // which is the thing that distinguishes them.
        rows: SPEC.rows.map(r => ({name: r.name, projects: r.projects, env: r.env})),
        // **No publisher block: it contributed nothing to this corpus.** An
        // absent key means "not asked", which is the honest shape -- naming a
        // checkout whose records were declined would claim provenance this
        // file does not have.
        generatedFrom: generatedFrom(malloyDir, 'recorders/gen_query_corpus.js'),
        sourceTexts,
        // **What the compiler was TOLD, beside what it produced.** The oracle's
        // `schemasFor()` serves a model's schema out of its own recorded
        // `contents` — which works only for entries that reach `contents`. An
        // interpolating `conn.sql("… %{ x }")` whose entry is missing from the
        // snapshot has no server at all, and the crate would refuse it as a
        // HARNESS gap. The compiler was told that schema, so it is kept here.
        schemas,
        counts: {
          cases: cases.length,
          sourceTexts: Object.keys(sourceTexts).length,
          withClosure: cases.filter(c => Array.isArray(c.closure)).length,
          schemas: {
            // **Per connection.** A bare total does not move when two
            // connections' answers collide under one path.
            connections: Object.keys(schemas.table)
              .concat(Object.keys(schemas.sql))
              .filter((c, i, a) => a.indexOf(c) === i).length,
            table: Object.values(schemas.table).reduce((n, m) => n + Object.keys(m).length, 0),
            sql: Object.values(schemas.sql).reduce((n, m) => n + Object.keys(m).length, 0),
          },
          bySuite,
          byProject,
          dialects,
          // **Printed even at zero.** A counter silent at zero cannot tell
          // "nothing was skipped" from "nothing ran".
          skipped,
        },
        cases,
      },
    ) + '\n',
    writeFileAtomic
  );

  // **`OUT`, not a literal.** A message naming a file must name the file it
  // wrote: a fixed `-> corpus/query-sql.json` would report a postgres
  // generation as writing the duckdb corpus.
  process.stderr.write(
    `wrote ${cases.length} case(s) -> ${written}\n` +
      `  skipped ${skipped} call(s) that produced no SQL\n` +
      `  dialects ${JSON.stringify(dialects)}\n` +
      `  projects ${JSON.stringify(byProject)}\n` +
      // **Printed even at zero**: a schema table that is silent when empty
      // cannot tell "the funnel recorded nothing" from "the fork was not
      // rebuilt".
      `  schemas ${Object.values(schemas.table).reduce((n, m) => n + Object.keys(m).length, 0)} table + ` +
      `${Object.values(schemas.sql).reduce((n, m) => n + Object.keys(m).length, 0)} sql ` +
      `over ${new Set(Object.keys(schemas.table).concat(Object.keys(schemas.sql))).size} connection(s), ` +
      `from ${schemaLines} line(s)\n`
  );

  // **The disjointness observation, reported either way.** Silence here would
  // be indistinguishable from "the check did not run".
  if (crossProject.length) {
    process.stderr.write(
      `  ${crossProject.length} key(s) reached MORE THAN ONE project -- the ` +
        "subset arithmetic assumes they are disjoint:\n    " +
        crossProject.slice(0, 10).join('\n    ') +
        '\n'
    );
  } else {
    process.stderr.write('  no key reached two projects (they are disjoint)\n');
  }
}

/**
 * **The fields signature: what "two answers DISAGREE" means.** (name, type)
 * pairs, sorted. Most multi-answer keys differ only in the LABEL (connection /
 * dialect / name) and a few in the FIELDS. Labels must not count; fields
 * decide.
 */
function fieldsSig(def) {
  if (!def || !Array.isArray(def.fields)) return '(nofields)';
  return JSON.stringify(def.fields.map(f => [f && f.name, f && f.type]).sort());
}

/**
 * **One schema line into the fold.** A last-wins write; in addition, a `sql`
 * line whose FIELDS disagree with the key's standing answer is pushed onto
 * `sqlDisagreements` before being written over it. The TABLE zone is exempt BY
 * DESIGN: its in-stream disagreements are the mock class, and the producer
 * serves a model's own contents there precisely because this map cannot be
 * per-key trusted for tables. Extracted so `selfTest()` can drive the
 * predicate directly rather than re-implementing it.
 */
function foldSchemaLine(schemas, sqlDisagreements, rec) {
  const bucket = schemas[rec.schemaKind];
  const path_ =
    rec.schemaKind === 'sql' ? (rec.def || {}).selectStr : (rec.def || {}).tablePath;
  const conn = (rec.def || {}).connection;
  if (!bucket || typeof path_ !== 'string' || typeof conn !== 'string') return;
  if (!bucket[conn]) bucket[conn] = {};
  const prior = bucket[conn][path_];
  if (rec.schemaKind === 'sql' && prior !== undefined && fieldsSig(prior) !== fieldsSig(rec.def)) {
    sqlDisagreements.push({
      connection: conn,
      key: path_,
      a: fieldsSig(prior),
      b: fieldsSig(rec.def),
    });
  }
  bucket[conn][path_] = rec.def;
}

/**
 * **`--self-test` is checked BEFORE `main`, so it cannot reach the recording
 * path.** A self-test discovered by the verification tooling runs on every
 * verification, so the most destructive tool in the repo carries a control in
 * the standing set, and the flag proves it cannot start a recording.
 */
function selfTest() {
  let ok = true;
  let ran = 0;
  const say = (good, label) => {
    ran += 1;
    if (!good) ok = false;
    console.log(`  ${good ? 'ok  ' : 'FAIL'}  ${label}`);
  };
  // Run parseArgv in a child so `process.exit(2)` is observable rather than
  // fatal to the test itself.
  const {execFileSync} = require('child_process');
  const call = (args) => {
    try {
      execFileSync(process.execPath, [__filename, ...args, '--__parse-only'], {
        stdio: 'pipe',
      });
      return {code: 0, err: ''};
    } catch (e) {
      return {code: e.status, err: String(e.stderr || '')};
    }
  };
  const FORK = require('./lib/fork').forkPath();

  const unknown = call(['--nonesuch']);
  say(unknown.code === 2 && !unknown.err.includes('record(s) added'),
      'an unknown flag exits 2 and records NOTHING  <- the control');
  say(unknown.err.includes('the first argument is the fork path'),
      'and the message says WHY, not just that it failed');

  const missing = call([require('path').join(process.env.HOME, 'no-such-dir-here')]);
  say(missing.code === 2 && missing.err.includes('is not a directory'),
      'a path that is not a directory exits 2 before any recording row');

  // **NOT `--dialect`**, which is validated at module load by an older guard
  // with a better message (`unknown …; known: duckdb, postgres, mysql`): it
  // would exit 2 from that guard instead of from `parseArgv`, the right code
  // for the wrong reason, which only an assertion on the TEXT catches.
  // Asserted separately below, since two guards on one flag is a fact about
  // this file rather than a mistake.
  const noValue = call([FORK, '--drop-suite']);
  say(noValue.code === 2 && noValue.err.includes('needs a value'),
      'a value-taking flag with no value exits 2');

  const badDialect = call([FORK, '--dialect', 'nonesuch']);
  say(badDialect.code === 2 && badDialect.err.includes('known: '),
      'and an unknown DIALECT is still caught by its own guard, naming the known ones');

  const good = call([FORK, '--dialect', 'postgres', '--drop-suite', 'x',
                     '--accept-drift']);
  say(good.code === 0,
      'the LEGITIMATE flags are accepted, `--drop-suite` among them  <- the other control');

  // **The preflight controls: the dead-service condition, PLANTED.** The
  // refusal is watched firing on all three arms — env absent, postgres dead,
  // mysql dead — and watched PASSING on the real fixtures, because a
  // preflight that always refuses would score three of these green.
  const DB_STD = {
    PGHOST: 'localhost', PGPORT: '5432', PGUSER: 'root', PGPASSWORD: 'postgres',
    MYSQL_USER: 'root', MYSQL_HOST: 'localhost', MYSQL_PORT: '3306',
    MYSQL_PASSWORD: '', MYSQL_DATABASE: 'malloytest',
  };
  const callPreflight = (envPatch) => {
    const env = {...process.env, ...DB_STD, ...envPatch};
    delete env.MALLOY_CORPUS_CAPTURE; // a captured run skips the preflight
    for (const [k, v] of Object.entries(envPatch)) if (v === undefined) delete env[k];
    try {
      execFileSync(process.execPath, [__filename, FORK, '--preflight-only'], {
        stdio: 'pipe', env,
      });
      return {code: 0, err: ''};
    } catch (e) {
      return {code: e.status, err: String(e.stderr || '')};
    }
  };
  const noHost = callPreflight({PGHOST: undefined});
  say(noHost.code === 2 && noHost.err.includes('PGHOST') &&
      noHost.err.includes('export PGHOST=localhost'),
      'an unset PGHOST refuses before recording and names the export block');
  const deadPg = callPreflight({PGPORT: '1'});
  say(deadPg.code === 2 && deadPg.err.includes('postgres') && deadPg.err.includes('REFUSES'),
      'a dead postgres refuses, named, before recording');
  const deadMy = callPreflight({MYSQL_PORT: '1'});
  say(deadMy.code === 2 && deadMy.err.includes('mysql'),
      'a dead mysql refuses, named, before recording');
  const alive = callPreflight({});
  say(alive.code === 0,
      'and with both fixtures answering, the preflight PASSES  <- the other direction');

  // **The fold controls, through `foldSchemaLine` itself** — not a
  // re-implementation (the shape `floorVerdict`'s docstring warns about).
  {
    const sch = {table: {}, sql: {}};
    const dis = [];
    const line = (kind, key, fields, extra) => ({
      kind: 'schema',
      schemaKind: kind,
      def: Object.assign(
        kind === 'sql'
          ? {connection: 'conn', selectStr: key, fields}
          : {connection: 'conn', tablePath: key, fields},
        extra || {}
      ),
    });
    foldSchemaLine(sch, dis, line('sql', 'SELECT 1', [{name: 'a', type: 'number'}]));
    foldSchemaLine(sch, dis, line('sql', 'SELECT 1', [{name: 'a', type: 'number'}]));
    say(dis.length === 0, 'an identical duplicate sql answer is not a disagreement');
    foldSchemaLine(sch, dis,
      line('sql', 'SELECT 1', [{name: 'a', type: 'number'}], {dialect: 'postgres'}));
    say(dis.length === 0,
        'a label-only difference (dialect) is not a disagreement — FIELDS decide');
    foldSchemaLine(sch, dis, line('sql', 'SELECT 1', [{name: 'a', type: 'string'}]));
    say(dis.length === 1 && dis[0].key === 'SELECT 1',
        'a sql answer disagreeing in FIELDS is caught and names its key  <- the control');
    foldSchemaLine(sch, dis, line('table', 't.mock', [{name: 'x', type: 'number'}]));
    foldSchemaLine(sch, dis, line('table', 't.mock', [{name: 'x', type: 'string'}]));
    say(dis.length === 1 && sch.table.conn['t.mock'].fields[0].type === 'string',
        'the TABLE zone stays exempt and last-wins — its disagreements are the mock class, served from own-contents');
  }

  console.log(ok ? `${ran} of ${ran} controls pass` : 'SELF-TEST FAILED');
  return ok ? 0 : 1;
}

if (process.argv.includes('--self-test')) {
  process.exit(selfTest());
}
// **A parse-only mode for the self-test above**, so the accepting case can be
// proved without regenerating the corpus. Deliberately undocumented in USAGE:
// it exists for the control, and a reader reaching for it wants `--help`.
if (process.argv.includes('--__parse-only')) {
  parseArgv(process.argv.slice(2).filter((a) => a !== '--__parse-only'));
  process.exit(0);
}
main();
