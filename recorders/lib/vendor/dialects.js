/*
 * **Which jest projects each dialect's gate selects. ONE spelling.**
 *
 * `check_query_strict_all.js` and `check_query_stats_all.js` both read this
 * table, and the fork's recorders read a vendored copy. Two descriptions of
 * which projects a dialect selects would be two things to keep in step.
 *
 * # THE KEY DISCRIMINATES DIALECT
 *
 * `query-recorder.ts` builds
 * `runner:spec#test:` + `shortHash([compileKind, sourceHash, entityId,
 * query.name, requestId, DIALECT])`. **The dialect is inside the hash**, so a
 * run that compiles the same model for a second dialect produces a second,
 * distinct record: nothing collides and nothing is eaten.
 *
 * ## The `core` row is not pinned to a dialect
 *
 * `core` is a language and API suite. Its plain specs run on the DuckDB
 * stand-in and record an already-compiled `ModelDef` with `dialect: "duckdb"`
 * inside, so they cannot be re-pointed without fabricating an input upstream
 * never produced, and they are not re-pointed.
 *
 * # THE RULE: every dialect runs every upstream spec it can
 *
 * The live gate runs **upstream's tests, run upstream's way, with the Rust core
 * swapped in by env alone.** So a dialect's row is its database project, which
 * holds the `db-all` files, its own `db-NAME` and set files, and its connection
 * package's specs.
 */

/*
 * # THE ROWS MIRROR UPSTREAM'S CI JOBS
 *
 * Upstream's CI is the authority on how Malloy runs its own tests. A spec's
 * filename picks its database (`test/src/databases.ts`, `jest.config.ts`): a
 * plain spec runs once, on the DuckDB stand-in, in the `core` project; a
 * `*.db-all.spec.ts` runs on every database, and a `*.db-NAME.spec.ts` on the
 * named one or set, in ONE database project named for `MALLOY_DATABASE`, with
 * that database's connection package's specs.
 *
 * ```text
 *   ci-core            jest --selectProjects core malloy-render-test malloy-render
 *                        (no database)
 *   dbtest duckdb      MALLOY_DATABASE=duckdb MALLOY_DBTEST=1 --selectProjects duckdb
 *   dbtest postgres    MALLOY_DATABASE=postgres MALLOY_DBTEST=1 --selectProjects postgres
 *   ...                one job per database in test/src/databases.ts
 * ```
 *
 * `MALLOY_DBTEST=1` narrows a database's `db-all` files by its `dbAllPassing`
 * and `dbAllSkip`, as `npm run dbtest` does; the rows below set it so each runs
 * what its CI job runs. A row's `ciJob` is the job's spelling, `ci-core` or
 * `dbtest NAME`.
 */

/**
 * The gate populations, per ROW. `projects` goes to `--selectProjects`.
 *
 * **`ciJob` names the upstream job the row mirrors, EXPLICITLY**, because the
 * spellings differ: `core` mirrors `ci-core`, and each database row mirrors
 * `dbtest NAME`. A derived name would be a claim about upstream's spelling.
 */
/*
 * # `passed` LIVES HERE
 *
 * `check_query_strict_all.js` runs the SAME jest projects as `check_gate.js`,
 * from the same `DIALECTS`, and the pass count matching the non-strict gate's
 * is what says no test was aborted. A STRICT row that asserts only an exit
 * code and the existence of a `Tests:` line passes a run that executed a
 * fraction of the suite: it exits 0 and prints a smaller number.
 *
 * `projects`, `env` and `passed` are one description of the gate, kept here so
 * two readers cannot drift. It is the only shape available, because
 * `check_gate.js` reads `DATABASES[database]` at module scope and
 * `process.exit(2)`s on an unknown one, so it cannot be `require`d for its
 * rows.
 *
 * **PINS, not floors.** A floor set below the measured count is blind to every
 * test lost between the two.
 *
 * The per-row justifications travel WITH the numbers, because the reasoning is
 * what makes a pin movable in good faith and it belongs with the number rather
 * than with one of its two readers.
 */
const DIALECTS = [
  {
    name: 'core',
    // **The pin is a count OVER the projects below**, so the two move together. A count that
    // moves only by deliberate commit gets a PIN, raised in the same commit as the tests that
    // move it.
    //
    // **It is what passes when the named failures pass.** Each reader's named failures differ (B5
    // three, C1 one), so one count of what passed cannot serve both: B5 reads `passed + its failed
    // named tests`, check_gate.js the same with its own. p2_gap's population reads the same count.
    //
    // The render projects pass in full with the seam off, so every one of their seam-on failures
    // is the seam's. `terminal-model-hook.spec.ts` and `diag-recorder.spec.ts` are fork-only specs
    // in the `core` jest project and are counted; `fork-only`'s specs are not.
    passed: 4024,
    // **The failures B5 accepts on this row, by name** (`lib/known_failing.js`): green only when
    // the failures are exactly these and `passed` is the pin, red when one passes: the allowance
    // is by name, red in both directions.
    knownFailingStrict: [
      // #3114's tests compile queries on `duckdb_experimental`, a dialect the spec registers of its
      // own: the query seam has no arm for it (the query corpus test names the same three).
      ...[
        'a query over a model needs nothing of its own',
        'an accepted dialect needs no flag anywhere',
        'the flag admits an import and use of the dialect',
      ].map(t => ({
        test: `experimental_dialects.spec.ts › experimental dialects ${t}`,
        reason: 'duckdb_experimental is a dialect the spec registers of its own; the query seam has no arm for it and STRICT throws',
      })),
    ],
    ciJob: 'ci-core',
    // **`malloy-render` REACHES THE AST SEAM**: *"never reaches compileQuery"* is true of the
    // query seams and false of the AST seam, so a reason must name the seam it is about.
    // `scripts/simple_builder/simple_builder.spec.ts` is a plain spec, so it is in `core`, and it
    // reaches the AST seam; it is run here and not recorded (`NOT_RECORDED`).
    projects: ['core', 'malloy-render', 'malloy-render-test'],
    // **No database**, as upstream's `ci-core`: the empty value is unset to every reader
    // (`jest.config.ts`, `test_database.ts`, `databasesFromEnvironmentOr`), and it keeps a
    // `MALLOY_DATABASE` in the caller's environment from narrowing a spec's own list.
    env: {MALLOY_DATABASE: ''},
    corpus: 'query-sql.json',
    partial: 'core only; the duckdb rows record the rest of this corpus',
  },
  {
    name: 'duckdb',
    // B5's reading of the row at the pinned release.
    passed: 1059,
    ciJob: 'dbtest duckdb',
    projects: ['duckdb'],
    env: {MALLOY_DATABASE: 'duckdb', MALLOY_DBTEST: '1'},
    corpus: 'query-sql.json',
    partial: 'the duckdb database project only; the core row records core',
  },
  {
    // **`duckdb_wasm` records like every other row, and the near-duplicates are the point.** Its
    // dialect IS `duckdb`, so the SQL is identical, and most of its keys are new only because the
    // `db-all` files write `${databaseName}.table(…)`: the model TEXT differs, so the key does.
    // *Every upstream example is run and recorded* is a claim a reader can check; every exception
    // turns it into one they have to reconstruct.
    name: 'duckdb_wasm',
    // B5's reading of the row at the pinned release.
    passed: 1032,
    ciJob: 'dbtest duckdb_wasm',
    projects: ['duckdb_wasm'],
    env: {MALLOY_DATABASE: 'duckdb_wasm', MALLOY_DBTEST: '1'},
    corpus: 'query-sql.json',
    partial: 'the duckdb_wasm arm; core and duckdb record the rest of this corpus',
  },
  {
    name: 'postgres',
    // B5's reading of the row at the pinned release.
    passed: 908,
    ciJob: 'dbtest postgres',
    projects: ['postgres'],
    env: {MALLOY_DATABASE: 'postgres', MALLOY_DBTEST: '1'},
    corpus: 'query-sql-postgres.json',
  },
  {
    // More skips than postgres, the shared suite opting out of more on mysql, so the pin is lower:
    // a fact about upstream rather than a gap here.
    name: 'mysql',
    // B5's reading of the row at the pinned release.
    passed: 796,
    ciJob: 'dbtest mysql',
    projects: ['mysql'],
    env: {MALLOY_DATABASE: 'mysql', MALLOY_DBTEST: '1'},
    corpus: 'query-sql-mysql.json',
  },
];

/**
 * **Spec files the GATE runs that the ORACLE must not record, and why**, by path from the
 * repository root.
 *
 * **Here rather than in `gen_query_corpus.js`**, because it has a SECOND consumer:
 * `check_query_stats_all.js` compares a LIVE key set against the corpus, and a spec the oracle
 * skips must be absent from both sides or the comparison reports staleness that is a policy
 * decision. Both run a row's recorded population with `recordedArgs`.
 */
const NOT_RECORDED = {
  // Every test calls `freshRoot()` and the database is `:memory:`, and the fork's copy of the spec
  // fixes its two races (a constant root shared by two processes, and the runtime test's
  // `:memory:` connection sharing one DuckDB instance with `build()`'s). It still records 12 of its
  // keys differently in each of three identical runs of `core`, every other spec's keys equal.
  'scripts/simple_builder/simple_builder.spec.ts':
    'nondeterministic: 12 of its keys differ in each of three identical runs. '
    + 'A test suite may be flaky; an ORACLE may not.',
};

/**
 * The jest arguments that run `projects` without the `NOT_RECORDED` specs.
 *
 * `--testPathPatterns`, not `--testPathIgnorePatterns`: given on the command line, an ignore list
 * replaces each project's own, which is what keeps `core` from running the database and render
 * files. jest matches the pattern against the path from the root directory, so it is anchored on
 * an optional directory prefix.
 */
function recordedArgs(projects) {
  const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const skip = Object.keys(NOT_RECORDED).map(escape).join('|');
  return [
    ...(skip ? ['--testPathPatterns', `^(?!(?:.*/)?(?:${skip})$)`] : []),
    '--selectProjects',
    ...projects,
  ];
}

/**
 * **RECORDED, IN A SEPARATE CORPUS FILE.** `malloy-render` and `malloy-render-test` are in the
 * `core` row, and their keys go to a file of their own: `query-sql-render.json`, recorded under the
 * `core` row's env by `gen_query_corpus.js --dialect render`, so `query-sql.json` and every figure
 * floored on it stay one population.
 *
 * A project here is EXCLUDED from its gate row's own corpus file and INCLUDED in the file named;
 * both consumers read this map, so `check_query_stats_all.js` never sees a live key with no corpus
 * to belong to.
 */
const RECORDED_APART = {
  'malloy-render': 'query-sql-render.json',
  'malloy-render-test': 'query-sql-render.json',
};

/**
 * **Every jest project, configured with no database chosen, that NO row selects, and why.**
 *
 * An unselected project is invisible: it can sit in upstream's config and nothing says whether
 * that is a decision or an oversight. `check_query_stats_all.js` asserts every configured project
 * is claimed by a row or named here, in both directions. **A reason, not just a name.**
 *
 * The database projects are not here: each exists only under its `MALLOY_DATABASE`, so they are
 * the job axis (`UNMIRRORED`).
 */
const UNCLAIMED = {
  'fork-only': 'OURS, not upstream. Run and counted apart by conformance.sh step 8.',
  'no-database': "every database file, collected when no database is chosen so that running one "
    + "says how to choose; each row chooses its database, which names its project.",
};

/**
 * **Every upstream CI job our rows do not mirror, and why.**
 *
 * The jobs are upstream's `ci-*` scripts and one `dbtest NAME` per database in
 * `test/src/databases.ts`. `UNCLAIMED` guards projects, and a job is a `(projects, env)` pair, so
 * a whole job can run in no row while every project is claimed; `check_query_stats_all.js`
 * asserts every job is mirrored by a row or named here, in both directions.
 */
const UNMIRRORED = {
  'dbtest bigquery': 'DIALECT NOT YET SUPPORTED — needs cloud credentials.',
  'dbtest snowflake': 'DIALECT NOT YET SUPPORTED — needs cloud credentials.',
  'dbtest databricks': 'DIALECT NOT YET SUPPORTED — needs cloud credentials.',
  'dbtest motherduck': 'DIALECT NOT YET SUPPORTED — needs a MotherDuck account.',
  'dbtest presto': 'DIALECT NOT YET SUPPORTED — its docker script refuses without BQ_CREDENTIALS_KEY.',
  'dbtest trino': 'DIALECT NOT YET SUPPORTED — as presto; the same files and the same blocker.',
  // A SQL Server runs here: `test/mssql/mssql_start.sh` with
  // `MSSQL_IMAGE=mcr.microsoft.com/azure-sql-edge:latest`, the engine native on ARM64. The 2022
  // image needs Rosetta under OrbStack (its emulator implements no `io_setup` and the server stops at
  // start), and Azure SQL Edge has no CLR, so `AT TIME ZONE` fails there and nowhere else.
  'dbtest sqlserver': 'DIALECT NOT YET SUPPORTED — experimental upstream (release 0.0.435, #3099); its job runs its connection specs and `db-sqlserver` files, no `db-all` file (`dbAllPassing` is empty). The crate writes none of its SQL, so the query seam under STRICT refuses every compile; claim the row when its SQL is written.',
  'dbtest mssql_via_duckdb': 'a DuckDB database standing in for SQL Server\'s test tables, with no connection specs of its own; claimed with sqlserver.',
};

module.exports = {
  NOT_RECORDED, RECORDED_APART, DIALECTS, UNCLAIMED, UNMIRRORED, recordedArgs};
