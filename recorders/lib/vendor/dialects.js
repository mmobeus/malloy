/*
 * **Which jest projects each dialect's gate selects. ONE spelling.**
 *
 * `check_query_strict_all.js` and `check_query_stats_all.js` both read this
 * table. Two descriptions of which projects a dialect selects would be two
 * things to keep in step, identical by luck and not by anything enforcing it.
 *
 * # WHY POSTGRES AND MYSQL DO NOT SELECT `malloy-core`
 *
 * **Because upstream does not.** `package.json` runs `malloy-core` as its own
 * job, `ci-core`, separate from every dialect job — see the rows below, which
 * mirror that. 14 of its 15 core specs also pin the dialect in source, so
 * pointing them elsewhere would observe no compilation anyway.
 *
 * # THE KEY DISCRIMINATES DIALECT
 *
 * `query-recorder.ts` builds
 * `runner:spec#test:` + `shortHash([compileKind, sourceHash, entityId,
 * query.name, requestId, DIALECT])`. **The dialect is inside the hash.**
 * Verified against the artifact rather than the source: **921 spec#test
 * prefixes appear in both `query-sql.json` and `query-sql-postgres.json`, and
 * ZERO of them share a full key.**
 *
 * So a run that compiles the same model for a second dialect produces a second,
 * distinct record — nothing collides and nothing is eaten. It is the right
 * question to ask: a key missing a discriminator eats whole query shapes.
 *
 * ## The `core` row is not pinned to one dialect
 *
 * That is how upstream runs it, and it needs no new project: a sliced project
 * would invent a path upstream does not have.
 *
 * `malloy-core` is a language/API suite: it makes a few hundred calls (269
 * calls, 247 distinct, recorded as 230 cases), so most of its tests assert
 * *about* a small set of compilations. Those cases also record an
 * already-compiled `ModelDef` with `dialect: "duckdb"` inside, so they cannot
 * be re-pointed without fabricating an input upstream never produced, and they
 * are not re-pointed.
 */

/*
 * # THE RULE: every dialect runs EVERY upstream project it can
 *
 * For every dialect, every upstream test and example is in the gate's sights,
 * because the live gate runs them against the Rust port.
 *
 * The live gate's purpose is **upstream's tests, run upstream's way, with the
 * Rust core swapped in by env alone**. So a dialect's row is:
 *
 *     the parameterised suites it can be pointed at   (db-all, and malloy-core
 *                                                      for duckdb only)
 *   + that dialect's OWN project                      (db-duckdb, db-postgres, …)
 *
 * **Every dialect's own project is in its row.** With the Rust core on, the
 * postgres and mysql ones pass, and they reach the seam:
 *
 * ```text
 *   db-postgres   4 suites · 44 tests · exit 0     21 served · 0 refused · 21 distinct
 *   db-mysql      3 suites · 15 tests · exit 0      6 served · 0 refused ·  6 distinct
 * ```
 *
 * Without them, 59 tests and 27 live compilations of upstream's own
 * dialect-specific suites would be outside the gate, and a regression in them
 * invisible.
 */

/*
 * # THE ROWS MIRROR UPSTREAM'S CI JOBS
 *
 * `package.json` is the authority on how Malloy runs its own tests:
 *
 * ```text
 *   ci-core       jest --selectProjects malloy-core malloy-render malloy-render-test
 *                   (NO database pinned)
 *   ci-duckdb     MALLOY_DATABASE=duckdb    ... db-all db-duckdb db-duckdb-core simple-builder
 *   ci-postgres   MALLOY_DATABASE=postgres  ... db-all db-postgres
 *   ci-mysql      MALLOY_DATABASE=mysql     ... db-all db-mysql
 * ```
 *
 * **`malloy-core` is its OWN job upstream, and it pins no database.** Inside
 * the duckdb row, which pins one, `streaming.spec.ts`, which accepts
 * `[bigquery, postgres, duckdb, duckdb_wasm]`, is narrowed to duckdb, and
 * `multi_connection.spec.ts`, which REQUIRES duckdb *and* postgres, runs in no
 * row at all.
 *
 * **The env cannot simply be widened on one combined row**, and this is
 * measured rather than argued: `db-all` is dialect-parameterised too, so
 * `MALLOY_DATABASES=duckdb,postgres` across the whole row runs db-all's
 * postgres arm as well — 3,724 passed / 1,115 served becomes 4,480 / 1,913,
 * duplicating work the postgres row already does. **The env is a property of
 * the invocation, so a different env needs a different row.**
 *
 * ```text
 *   core     malloy-core                       duckdb,postgres   2,819 passed · 262 served · 240 distinct
 *   duckdb   db-all db-duckdb db-duckdb-core   duckdb              915 passed · 863 served · 863 distinct
 *   overlap between the two                                          0 keys
 *   union                                                        1,103 distinct
 * ```
 *
 * **The split adds 10 keys, and they are the point**: streaming's postgres arm (7) and
 * `multi_connection` (3). Both rows feed `query-sql.json`, which is why
 * `corpus` and `partial` are here — see `check_query_stats_all.js`.
 *
 * `malloy-render` and `simple-builder` are in `UNCLAIMED` below with reasons;
 * that is the only place we knowingly differ from `ci-core`/`ci-duckdb`.
 */

/**
 * The gate populations, per ROW. `projects` goes to `--selectProjects`.
 *
 * **`ciJob` names the upstream job the row mirrors, EXPLICITLY.** Our row is
 * `duckdb_wasm` — the DIALECT's spelling, which is what `MALLOY_DATABASE`
 * takes and what `allDatabases` uses. Upstream's job is `ci-duckdb-wasm`, with
 * a hyphen. **Deriving it as `` `ci-${name}` `` is an undeclared assumption
 * that holds for four rows**, a fact restated rather than stated, and the
 * `UNMIRRORED` check goes red on the fifth:
 *
 * ```text
 *   FAIL: 1 upstream CI job(s) are neither mirrored by a gate row nor
 *   declared in lib/dialects.js's UNMIRRORED: ci-duckdb-wasm
 * ```
 *
 * Written down, the next row with an awkward name fails to build rather than
 * fails to be noticed.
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
    // **The pin is a count OVER the projects below**, so the two move together: a reader comparing
    // across a change to one would otherwise be comparing two populations. A count that moves only
    // by deliberate commit gets a PIN, raised in the same commit as the tests that move it.
    //
    // **It is what passes when the named failures pass.** Each reader's named failures differ (B5
    // four, C1 one), so one count of what passed cannot serve both: B5 reads `passed + its failed
    // named tests`, check_gate.js the same with its own. p2_gap's population reads the same count.
    //
    // The render projects pass in full with the seam off, so every one of their seam-on failures
    // is the seam's. `terminal-model-hook.spec.ts` and `diag-recorder.spec.ts` are fork-only specs
    // in the `malloy-core` jest project and are counted; `ast-substitute.spec.ts`'s tests are
    // `fork-only` and are not.
    passed: 3538,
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
        test: `experimental-dialects.spec.ts › experimental dialects ${t}`,
        reason: 'duckdb_experimental is a dialect the spec registers of its own; the query seam has no arm for it and STRICT throws',
      })),
    ],
    ciJob: 'ci-core',
    // **`connector-unit` is in the row** because upstream's `ci-core` selects it: the hermetic `*.unit.spec.ts` tests under the db-* packages (the
    // BigQuery credentials, 18 tests), which need no warehouse and would otherwise run only in
    // that backend's credentialed job. The row follows `ci-core`; the pin moves with B5's count.
    // **`malloy-render` REACHES THE AST SEAM**: 167 calls, 45 refused, 122
    // answered. *"Never reaches compileQuery"* is true of the query seams and
    // false of the AST seam, so a reason must name the seam it is about.
    projects: ['malloy-core', 'malloy-render', 'malloy-render-test', 'connector-unit'],
    // **Upstream pins nothing here**, which makes `describeIfDatabaseAvailable`
    // fall back to a spec's full acceptable list — including bigquery, which we
    // have no credentials for and which fails. So this names the dialects we
    // support that its parameterised specs accept. Narrowing by env is
    // upstream's own mechanism (`databasesFromEnvironmentOr`), not a new path.
    //
    // **`duckdb_wasm` is named because `streaming.spec.ts` accepts
    // `[bigquery, postgres, duckdb, duckdb_wasm]`.** `UNCLAIMED` guards
    // projects and `UNMIRRORED` guards jobs, so **neither can see a dialect arm
    // missing from a row that is otherwise complete**, a hole one level below
    // where either instrument can reach.
    //
    // Bigquery stays out, and that is the only exclusion and it has the only
    // reason.
    env: {MALLOY_DATABASES: 'duckdb,postgres,duckdb_wasm'},
    corpus: 'query-sql.json',
    partial: 'malloy-core only; the duckdb row records the rest of this corpus',
  },
  {
    name: 'duckdb',
    // **`simple-builder` is in the row because it reaches the AST seam**: **4
    // passed seam-OFF, 4 failed seam-ON STRICT, 4 calls to `MALLOY_RUST_AST`.** *"A build script under `scripts/`, not a dialect
    // suite"* describes what the project IS and says nothing about what it
    // REACHES — the same shape as `malloy-render`'s reason and wrong the same
    // way. It compiles Malloy, so it reaches the AST seam.
    // B5's reading of the row at the pinned release.
    passed: 961,
    ciJob: 'ci-duckdb',
    projects: ['db-all', 'db-duckdb', 'db-duckdb-core', 'simple-builder'],
    // `MALLOY_DATABASE` singular, and `databasesFromEnvironmentOr` accepts
    // either. Singular because it names exactly one dialect and the plural
    // would invite the widening measured to be wrong in the header above.
    env: {MALLOY_DATABASE: 'duckdb'},
    corpus: 'query-sql.json',
    partial: 'the db-* projects only; the core row records malloy-core',
  },
  {
    // **`duckdb_wasm` — upstream's `ci-duckdb-wasm`.**
    //
    // *"It uses the duckdb dialect … so it buys nothing for this work"* is an
    // answer to *which SQL surfaces must the port implement* and not to the
    // question the live gate asks.
    //
    // **It records like every other row, and the near-duplicates are the
    // point.** Its dialect IS `duckdb` (`DuckDBWASMConnection extends
    // DuckDBCommon`), so the SQL is identical and 822 of its 848 keys are new
    // only because `db-all` writes `${databaseName}.table(…)` in 273 places —
    // the model TEXT differs, so the key does. Recording them grows
    // `query-sql.json` ~40% for cases whose SQL we already hold.
    //
    // That is no argument for running it without recording: an exception makes
    // it less clear that ALL of the examples are run and recorded, and if
    // upstream runs near duplicates, so do we.
    //
    // **The invariant is worth more than the bytes.** *Every upstream example
    // is run and recorded* is a claim a reader can check; every exception
    // turns it into one they have to reconstruct, which is why
    // `UNCLAIMED`/`UNMIRRORED` exist.
    //
    // A test suite may be stateful, an ORACLE may not, so the row is run twice
    // before it feeds a corpus:
    //
    //   run1 899 passed · 0 failed · 848 keys · 14s
    //   run2 899 passed · 0 failed · 848 keys · 14s   run1-only 0, run2-only 0
    name: 'duckdb_wasm',
    // B5's reading of the row at the pinned release.
    passed: 938,
    ciJob: 'ci-duckdb-wasm',
    projects: ['db-all', 'db-duckdb'],
    env: {MALLOY_DATABASE: 'duckdb_wasm'},
    corpus: 'query-sql.json',
    partial: 'the duckdb_wasm arm; core and duckdb record the rest of this corpus',
  },
  {
    name: 'postgres',
    // B5's reading of the row at the pinned release.
    passed: 840,
    ciJob: 'ci-postgres',
    projects: ['db-all', 'db-postgres'],
    env: {MALLOY_DATABASES: 'postgres'},
    corpus: 'query-sql-postgres.json',
  },
  {
    name: 'mysql',
    // B5's reading of the row at the pinned release. More skips than postgres
    // — the shared suite opts out of more on mysql — so the pin is lower, and
    // that is a fact about upstream rather than a gap here.
    passed: 736,
    ciJob: 'ci-mysql',
    projects: ['db-all', 'db-mysql'],
    env: {MALLOY_DATABASES: 'mysql'},
    corpus: 'query-sql-mysql.json',
  },
];

/**
 * **Every upstream jest project that NO dialect gate selects, and why.**
 *
 * This exists because an unselected project is invisible: a project can sit in
 * upstream's config, unselected, and nothing says whether that is a decision
 * or an oversight.
 *
 * `check_query_stats_all.js` asserts that every configured project is either
 * claimed by a dialect above or named here. So when upstream adds a project —
 * or when we add **snowflake and bigquery** — the gate fails until somebody
 * decides which it is. A new suite cannot arrive unnoticed.
 *
 * **A reason, not just a name.** "Excluded" with no reason is how an
 * oversight lasts.
 */
/**
 * **Projects the GATE runs that the ORACLE must not record, and why.**
 *
 * **Here rather than in `gen_query_corpus.js`**, because it has a SECOND
 * consumer: `check_query_stats_all.js` compares a LIVE key set against the
 * corpus, and a project the oracle deliberately skips must be absent from both
 * sides or the comparison reports staleness that is a policy decision.
 *
 * **One spelling, in the file that owns the rows**, for the subtraction as
 * well as the list.
 */
const NOT_RECORDED = {
  // Kept for the reason below: measured to oscillate 17 -> 15 -> 17 across three
  // identical runs. It is not in the gate list either, and this entry is here so
  // that adding it to the gate does not silently add it to the oracle.
  // **Nothing carries over between runs**: every test calls `freshRoot()` and
  // the database is `:memory:`. The two real hazards are CONCURRENT, a constant
  // ROOT shared by two processes, and IN-PROCESS, the runtime test's `:memory:`
  // connection sharing one DuckDB instance with `build()`'s. Both are fixed in
  // the fork's copy of the spec. A run that loses the in-process race stops
  // early and records fewer compiles, which would explain the 17/15/17
  // oscillation, but that is a reason to re-measure before recording, not a
  // result.
  'simple-builder':
    'nondeterministic — measured to record 17, 15, 17 cases across three identical '
    + 'runs, and not re-measured since its two races were fixed. '
    + 'A test suite may be flaky; an ORACLE may not.',
};

/**
 * **RECORDED, IN A SEPARATE CORPUS FILE.** `malloy-render` and
 * `malloy-render-test` are in the `core` row, and their keys go to a file of
 * their own: `query-sql-render.json`, recorded under the `core` row's env by
 * `gen_query_corpus.js --dialect render`, so `query-sql.json` and every figure
 * floored on it stay one population.
 *
 * A project here is EXCLUDED from its gate row's own corpus file and INCLUDED
 * in the file named — both consumers read this map, the same way both read
 * `NOT_RECORDED`, so `check_query_stats_all.js` never sees a live key with no
 * corpus to belong to.
 */
const RECORDED_APART = {
  'malloy-render': 'query-sql-render.json',
  'malloy-render-test': 'query-sql-render.json',
};

const UNCLAIMED = {
  'fork-only': 'OURS, not upstream. Run and counted apart by conformance.sh step 8.',
  // `malloy-render` and `malloy-render-test` are claimed by the `core` row:
  // *"never reaches compileQuery"* is true of the query seams and false of the
  // AST seam. **A reason must name the seam it is about.**
  'db-publisher': "the publisher's own suite; reached through check_answers.js --publisher.",
  'db-bigquery': 'DIALECT NOT YET SUPPORTED — claim this row when bigquery lands.',
  'db-snowflake': 'DIALECT NOT YET SUPPORTED — claim this row when snowflake lands.',
  'db-presto-trino': 'DIALECT NOT YET SUPPORTED.',
  'db-databricks': 'DIALECT NOT YET SUPPORTED.',
  // A SQL Server runs here: `test/mssql/mssql_start.sh` with
  // `MSSQL_IMAGE=mcr.microsoft.com/azure-sql-edge:latest`, the engine native on ARM64. The 2022
  // image needs Rosetta under OrbStack (its emulator implements no `io_setup` and the server stops at
  // start), and Azure SQL Edge has no CLR, so `AT TIME ZONE` fails there and nowhere else.
  'db-sqlserver': 'DIALECT NOT YET SUPPORTED — experimental upstream (release 0.0.435, #3099). The crate reads it as the translator does and writes none of its SQL, so the query seam under STRICT refuses every compile; claim the row when its SQL is written.',
};

/**
 * **Every upstream `ci-*` JOB our rows do not mirror, and why.**
 *
 * # UNCLAIMED GUARDS PROJECTS, SO IT CANNOT SEE A MISSING JOB
 *
 * `UNCLAIMED` asks *is every configured jest project claimed or named?* and it
 * answers `unaccounted 0 · ghosts 0`. **A whole upstream CI job can be absent
 * while that stays true**, because a job is a `(projects, env)` pair and the
 * projects may each be claimed by some *other* row.
 *
 * `ci-duckdb-wasm` is the example:
 *
 * ```text
 *   ci-duckdb-wasm   MALLOY_DATABASE=duckdb_wasm  --selectProjects db-all db-duckdb
 * ```
 *
 * Both projects are claimed — `db-all` by three rows, `db-duckdb` by the duckdb
 * row — so `UNCLAIMED` is silent even with **an entire job of upstream's CI in
 * no row of ours at all.** That is the same gap one level down, from
 * *projects nobody selects* to *dialect arms nobody runs*, and the instrument
 * that closes the first cannot reach the second.
 *
 * # WHY duckdb_wasm IS NOT IN BIGQUERY'S CLASS
 *
 * *"It uses the duckdb dialect … so it buys nothing for this work"* is **true
 * for sizing SQL surfaces, and not an answer to the question the live gate
 * asks**: the live gate runs upstream's tests against the Rust port, so every
 * one of them belongs in its sights.
 *
 * Unlike bigquery and snowflake it needs **no credentials and no service**:
 * `@duckdb/duckdb-wasm` is already in `node_modules`, `test/src/runtimes.ts`
 * constructs it like any other, and upstream runs it as a first-class job.
 *
 * `check_query_stats_all.js` asserts every `ci-*` job in upstream's
 * `package.json` is either mirrored by a row above or named here — in both
 * directions, so a job we invent is caught too.
 *
 * **A reason, not just a name.**
 */
const UNMIRRORED = {
  'ci-bigquery': 'DIALECT NOT YET SUPPORTED — needs cloud credentials.',
  'ci-snowflake': 'DIALECT NOT YET SUPPORTED — needs cloud credentials.',
  'ci-databricks': 'DIALECT NOT YET SUPPORTED — needs cloud credentials.',
  'ci-motherduck': 'DIALECT NOT YET SUPPORTED — needs a MotherDuck account.',
  'ci-presto': 'DIALECT NOT YET SUPPORTED — its docker script refuses without BQ_CREDENTIALS_KEY.',
  'ci-trino': 'DIALECT NOT YET SUPPORTED — as presto; the same project and the same blocker.',
  'ci-publisher': "the publisher's own suite; reached through check_answers.js --publisher, not through a gate row.",
  'ci-sqlserver': 'DIALECT NOT YET SUPPORTED — the shared suite, which upstream runs by hand and allows red while the dialect is experimental (test/CONTEXT.md); the crate writes none of its SQL.',
  'ci-sqlserver-smoketest': 'DIALECT NOT YET SUPPORTED — the db-sqlserver project alone, upstream\'s green smoke job; claimed with db-sqlserver.',
};

module.exports = {
  NOT_RECORDED, RECORDED_APART, DIALECTS, UNCLAIMED, UNMIRRORED};
