/*
 * Compile our own models through upstream's TypeScript, with the recorder on.
 *
 * We choose what to ask, never what the answer is. So this runs
 * the `ours` models through the *real* compiler — the same one that produces
 * every other record — and lets the recorder capture whatever it says. Nothing
 * here writes an expectation.
 *
 * **The models live in the conformance harness**: its
 * `models/any/` and `models/<dialect>/`, in the spec checkout (`MALLOY_SPEC`, else the pin's `checkout`)
 * or beside this repository. A model is added there and nowhere else.
 *
 * # The models are dialect-neutral; the dialect is supplied here
 *
 * `models/any/` names its connection **`conn`** and the dialect is
 * plugged in by `MALLOY_OURS_DIALECT` (default `duckdb`) — the same split
 * Malloy's tests use between their `db-all` files and their per-database ones. **Nearly all
 * the raw SQL strings across these models are portable ANSI**, so a duckdb
 * label on them would be a label, not a dependency.
 *
 * `models/<dialect>/` holds models whose *Malloy source* is
 * dialect-specific — raw pass-through SQL only one dialect can parse. One today:
 * duckdb's `ARRAY[{'a': 10}]` struct literal.
 *
 * **The connection is NAMED `conn` and the dialect is a property of it.** The
 * text is compiled exactly as it sits on disk, byte for byte, on all three
 * dialects. Rewriting `conn.` to the dialect's own name would make a
 * connection name and a dialect name the same string for the whole corpus,
 * which is not what Malloy does: *"You can name connections whatever you want
 * — they don't need to match the database type"*
 * ([docs](https://docs.malloydata.dev/documentation/setup/database_support#connection-basics)).
 * Upstream's own recorded cases in this very corpus name theirs `_db_`,
 * `connection`, `_pg_`, `_bq_`, `test` and `conn`. `sqlKey` is a function of
 * the connection name, so the recorded keys carry `conn`.
 */
'use strict';

const os = require('os');

/** The conformance harness's checkout (`./spec_checkout`). */
function harnessRoot() {
  return require('./spec_checkout').specCheckout();
}

/** The name every `ours` model uses for its connection. Not a dialect. */
const CONN = 'conn';

/**
 * A SECOND connection name, same dialect and same database.
 *
 * **It exists to make one relation falsifiable and nothing else.** `sqlKey` is
 * `sql://<connection>/<uuidv5 of the SQL ALONE>` — the connection sits in the
 * URL prefix and is NOT in the hash (`model/sql_block.ts:82`). So two sources
 * with the SAME SQL on two connections must produce **the same uuid and
 * different prefixes**, and a port that folded the connection into the hash
 * would produce two different uuids instead.
 *
 * **With one connection, no model in the corpus can express that**: no record
 * names more than one connection and no `selectStr` appears under more than
 * one connection name. That is a HARNESS limit, not a language one, and not a
 * property of the corpus.
 *
 * **Deliberately the same database.** A second dialect would change the SQL and
 * therefore the hash, which tests nothing about the prefix. Same SQL is the
 * whole point.
 */
const CONN2 = 'conn2';

const fs = require('fs');
const path = require('path');
const {overBaseText} = require('./over_base');

/**
 * @param {string} malloyDir  the fork checkout
 * @param {string} outDir     where the recorder should write
 * @returns {number} models compiled
 */
  // **One construction, called twice.** It takes the NAME as an argument,
  // because `sqlKey`'s prefix is the connection's name.
/**
 * One `ours` connection: the dialect's test database under the connection name `name`.
 * `queryOptions` is duckdb's default for a run that gives none (its own is ten rows).
 */
function oursConnection(malloyDir, dialect, name, queryOptions) {
  const dist = p => path.join(malloyDir, 'packages', p);
  if (dialect === 'duckdb') {
    const {DuckDBConnection} = require(dist('malloy-db-duckdb/dist/index.js'));
    // **The test database, READ-ONLY.** An in-memory connection carries no
    // test data, so `conn.table(…)` models could not fetch schemas. This is
    // upstream's own `DuckDBROTestConnection` construction with the fork's
    // path; read-only because the recorder must never write shared state.
    // The pg and mysql arms reach the live `malloytest` data via their env
    // vars. `conn.sql` models see no difference from an in-memory connection.
    return new DuckDBConnection({
      name,
      databasePath: path.join(malloyDir, 'test', 'data', 'duckdb', 'duckdb_test.db'),
      // **And upstream's WORKING DIRECTORY, the fork root** (`DuckDBROTestConnection`'s third
      // argument): a file-path table (`'test/data/malloytest-parquet/carriers.parquet'`) resolves
      // as it does in upstream's own suite, not against wherever this tool was launched.
      workingDirectory: malloyDir,
      readOnly: true,
    }, queryOptions);
  }
  if (dialect === 'postgres') {
    const {PostgresConnection} = require(dist('malloy-db-postgres/dist/index.js'));
    return new PostgresConnection(name);
  }
  if (dialect === 'mysql') {
    // The same construction as upstream's `test/src/runtimes.ts` mysql arm:
    // config from `MYSQL_*` env vars, gated on `MYSQL_USER` — an unset
    // environment yields `{}` and the connect fails by name rather than
    // recording nothing.
    const {MySQLConnection, MySQLExecutor} = require(dist('malloy-db-mysql/dist/index.js'));
    return new MySQLConnection(name, MySQLExecutor.getConnectionOptionsFromEnv(), {});
  }
  // **Named rather than defaulted.** A dialect this does not know would
  // otherwise record an empty set and exit 0, which is the failure this
  // project keeps paying for.
  throw new Error(`run_ours: no connection for dialect ${dialect}`);
}

async function runOurs(malloyDir, outDir, opts = {}) {
  const dist = p => path.join(malloyDir, 'packages', p);
  // Required lazily and by path: this file is only reached when the caller has
  // a malloy checkout, and the fork's dist is not on our module path.
  const malloy = require(dist('malloy/dist/index.js'));

  const dialect = process.env.MALLOY_OURS_DIALECT || 'duckdb';
  // **`opts.root` exists so the two-phase path can be SELF-TESTED**, over a
  // temp directory that cannot touch the harness's models or any committed
  // record. Default is the harness's `models/`.
  const root = opts.root || path.join(harnessRoot(), 'corpus', 'models');
  // `any/` always, plus this dialect's own set when it has one. A dialect with
  // no directory of its own is not an error -- it simply has no input that
  // needs its syntax.
  const dirs = [path.join(root, 'any'), path.join(root, dialect)].filter(d =>
    fs.existsSync(d)
  );
  // **Recursive**: `any/` holds themed batch directories (`any/scalars/`,
  // `any/joins/`, …) and flat models side by side. Sorted by full relative path so two runs walk the
  // same order whatever the filesystem returns; the recorder's keys do not
  // depend on order, but the failure list's readability does.
  // The models in `corpora_excluded.json` are judged by the harness by name and are not walked
  // here: these corpora take the models that were recorded into them, and a model is added to them
  // by leaving it off that list. Over a self-test's root the list names nothing.
  const excluded = new Set(
    opts.root ? [] : JSON.parse(fs.readFileSync(path.join(__dirname, 'corpora_excluded.json'), 'utf8'))
  );
  const collect = d =>
    fs
      .readdirSync(d, {withFileTypes: true})
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .flatMap(e =>
        e.isDirectory()
          ? collect(path.join(d, e.name))
          : e.name.endsWith('.malloy')
            ? [path.join(d, e.name)]
            : []
      );
  const files = dirs
    .flatMap(collect)
    .filter(f => !excluded.has(path.relative(root, f).split(path.sep).join('/')));

  const makeConnection = name => oursConnection(malloyDir, dialect, name);

  // **`CONN` stays the DEFAULT**, so a model that names no connection resolves
  // exactly where it did before and every pre-existing key is untouched. The
  // control for that claim is drift 0 across all four corpora.
  const connection = makeConnection(CONN);
  const connection2 = makeConnection(CONN2);
  const connections = new malloy.FixedConnectionMap(
    new Map([
      [CONN, connection],
      [CONN2, connection2],
    ]),
    CONN
  );
  // `SingleConnectionRuntime` before this; it only ever supplied `.connection`,
  // which nothing here reads — this file uses `runtime.loadModel` and
  // `runtime.buildManifest`, both of which are `Runtime`'s.
  const runtime = new malloy.Runtime({connections});
  let compiled = 0;
  let refused = 0;
  const failures = [];

  const skippedByDecl = [];
  for (const f of files) {
    const raw = fs.readFileSync(f, 'utf8');
    // **A model may declare its dialects**, on a trailing comment line:
    // `// dialects: duckdb postgres`. Absent means all. The line is at the
    // END of the file by convention — a header line would shift every
    // `location` in the compiled IR and rekey the model's records in every
    // corpus, while nothing follows the last line.
    //
    // A model earns this when, say, it hits an upstream refusal on one dialect
    // (multi-stage pipeline in a nested query) or carries a raw-SQL DATETIME
    // literal mysql's server rejects. A skip is PRINTED,
    // never silent — a filtered count must leave the filter behind as
    // evidence.
    // **A model may not name a DIALECT as its connection.** Every `ours` model
    // calls its connection `conn`; the dialect is a property of the connection,
    // not a name in the text. Without this a dialect-named connection can grow
    // back one model at a time and nothing would say so.
    //
    // Scoped to a source call, so prose about a dialect is untouched:
    // `l_row_id_ordinality.malloy` opens with a comment about duckdb and is
    // not matched.
    const named = raw.match(/\b(duckdb|postgres|mysql)\.(sql|table)\s*\(/);
    if (named) {
      failures.push(
        `${path.relative(root, f)}: names the dialect \`${named[1]}\` as its ` +
          'connection; every `ours` model uses `conn` and the dialect is ' +
          'supplied by MALLOY_OURS_DIALECT'
      );
      continue;
    }
    const decl = raw.match(/^\/\/\s*dialects:\s*([a-z0-9_ ]+)\s*$/m);
    if (decl && !decl[1].trim().split(/\s+/).includes(dialect)) {
      skippedByDecl.push(`${path.basename(f)} (declares: ${decl[1].trim()})`);
      continue;
    }
    // **Compiled exactly as it sits on disk.** The connection is named `conn`
    // and carries the dialect; the text is not touched. See the header.
    const src = raw;
    // **Name the file for the recorder.** `query-recorder.ts` reads this when
    // jest's `expect.getState()` is absent, which it always is here, so each
    // `ours` case records the model that produced it, as `models/<path>`:
    // relative, for the same reason the spec path is relative to the fork's, so
    // a corpus does not carry one machine's home directory.
    process.env['MALLOY_CORPUS_SOURCE'] = path.relative(path.dirname(root), f);
    // Hoisted out of the `try` so the `catch` can clear it: a manifest left set
    // would leak into the NEXT model and rekey a case that never asked for one.
    const persistTo = raw.match(/^\/\/\s*persist:\s*(\S+)\s*$/m);
    // **`// givens: {"NAME": value}` — an answer-determining option the `ours`
    // corpus can carry.**
    //
    // `resolvedGivens` is one of the six families `query-recorder.ts` calls
    // answer-determining, beside `buildManifest`, `connectionDigests`,
    // `isPartialQuery`, `defaultRowLimit` and `virtualMap`.
    //
    // **Unlike `// persist:` this is ONE phase, and that is what makes it
    // cheap.** The manifest's key is a hash of phase one's own output, so it
    // needs compile-then-recompile. A given is supplied BY NAME and the runtime
    // resolves the `GivenID` — which embeds a source location — itself:
    // `getSQL({givens: {FLOOR_VAL: 4000}})` moves the emitted
    // predicate from `>=1000` to `>=4000`, so the divergence is in the SQL TEXT
    // and the query corpus witnesses it without executing anything.
    //
    // JSON rather than `NAME=value`, because a given may be an array or a
    // record — upstream's 32 cases carry `arrayLiteral` and `recordLiteral` —
    // and inventing a second syntax for those is how a marker becomes a parser.
    const givensDecl = raw.match(/^\/\/\s*givens:\s*(\{.*\})\s*$/m);
    let givens;
    if (givensDecl) {
      try {
        givens = JSON.parse(givensDecl[1]);
      } catch (e) {
        // A malformed marker is a broken input, printed — not a model that
        // quietly compiles without the givens it asked for, which would record
        // a case that looks like coverage and is not.
        failures.push(
          `${path.basename(f)}: \`// givens:\` is not valid JSON — ${e.message}`
        );
        continue;
      }
    }
    // **`// virtual: {"conn": {"vname": "real.table"}}`** — `virtualMap`, the
    // interface's OTHER Map.
    //
    // A pitfall worth knowing: a recorder that sends every option through
    // `canonVolatile` without `canonMap` for this Map records `virtualMap` as
    // `{}`, and the harness then looks blind to a bucket it is holding. A
    // model here is the standing witness that it stays visible.
    //
    // **This family needs no separate control**, and that is a property of the
    // feature rather than a shortcut: a virtual source with no map does not
    // fall back to a default, it THROWS — *"No virtual-map entry for virtual
    // source 'v' on connection 'duckdb'"*. A marker that silently did nothing
    // would fail loudly, which is the failure mode `// givens:` needed g4 to
    // rule out.
    const virtualDecl = raw.match(/^\/\/\s*virtual:\s*(\{.*\})\s*$/m);
    let virtualMap;
    if (virtualDecl) {
      try {
        // **The connection KEY is used verbatim**, because the connection is
        // named `conn` and the marker names it `conn`. It must move in step
        // with the model text, and **a `grep` for `conn\.` does not find this
        // site**, because it spells it `c === 'conn'`.
        virtualMap = new Map(
          Object.entries(JSON.parse(virtualDecl[1])).map(([c, inner]) => [
            c,
            new Map(Object.entries(inner)),
          ])
        );
      } catch (e) {
        failures.push(
          `${path.basename(f)}: \`// virtual:\` is not valid JSON — ${e.message}`
        );
        continue;
      }
    }
    // **`// row-limit: N`** — `defaultRowLimit`, a plain number, which appends
    // `LIMIT N` to the emitted SQL. The cheapest of the six and the last to
    // arrive; it needs a control, because a model with no limit compiles
    // identically minus one clause.
    const rowLimitDecl = raw.match(/^\/\/\s*row-limit:\s*(\d+)\s*$/m);
    const defaultRowLimit = rowLimitDecl ? Number(rowLimitDecl[1]) : undefined;

    // **`// query-filter: move` — the witness for inventory row E2, and the one
    // input in this corpus that no Malloy TEXT can express.**
    //
    // Upstream merges filters from THREE arms onto a query's first segment
    // (`query_node.ts`): turtle ++ segment ++ source. Two are witnessed heavily
    // -- segment 1,008, source 29. The third is `Query.filterList`, the turtle
    // arm, and it is **populated by 0 of 5,272 recorded cases across all three
    // corpora** -- ours AND upstream's.
    //
    // Five source shapes through the recorder -- view refinement, a filter
    // inside the view, a refined named query, both source-shorthand forms --
    // all land on the segment or the source. The translator never emits a
    // Query carrying one; only a CALLER of `compileQuery` can, via
    // `query_model_impl.ts`'s turtle wrap. So no recorded case exercises the
    // arm **in either implementation** without this marker.
    //
    // **`move` lifts the segment's own filterList onto the query**, so the
    // expression is identical and only the ARM changes. Nothing is synthesised:
    // a `FilterCondition` needs a compiled `Expr`, and inventing one would be a
    // witness to our own construction rather than to upstream's merge.
    //
    // **The model must be MULTI-STAGE to be worth anything.** The query's
    // filters go on stage 0 only, and a mutant that re-applies them to every
    // stage survives every single-stage input. A single-stage model cannot tell
    // the two apart. This is the input that kills it.
    const queryFilter = /^\/\/\s*query-filter:\s*move\s*$/m.test(raw);

    // **`import` needs a URL, and that is why the corpus had none.**
    //
    // `import` is a core source-text construct, and the ONE construct where
    // parsing needs a resolver rather than just a grammar. It is the shape most
    // likely to break a parser port.
    //
    // The difficulty is mechanical: everything here compiles a
    // STRING, and a relative import off a bare string fails —
    // *"import 'internal://loadModel/base.malloy' error: In order to use
    // relative import"*. There is no base URL to resolve against.
    //
    // **So an importing model loads by `file://` URL through an
    // `InMemoryURLReader`** holding every corpus file VERBATIM. The reader is
    // upstream's own export and the map is the source exactly as it sits on
    // disk, so an imported model names `conn` just like every other one. Any
    // place this deviates from the semantics of upstream creates a pocket of
    // false confidence that the port works.
    //
    // **Confined to importing models ON PURPOSE.** Loading everything by URL
    // would move every `location` in the compiled IR from
    // `internal://loadModel/…` to a `file://` path and **rekey all 906 models
    // in three corpora**, a rekey for no gain. A model with no `import` takes
    // the bare-string path.
    // **Both spellings** — `import "x.malloy"` and the selective
    // `import { a is b } from "x.malloy"`; a bare string fails either way
    // (*"In order to use relative imports, you must compile a file via a URL"*).
    const hasImport = /^\s*import\s+(["']|\{)/m.test(raw);
    // **`// refuses: <code>` — a model UPSTREAM REJECTS, on purpose.** The
    // point of the model is the rejection: its logs are recorded by the harness
    // as a diagnose case and judged there. Here the rule inverts: a declared
    // refusal that COMPILES is the failure, and one that throws is not. The
    // CODE is checked by the harness's recorder; this runner only sees the
    // runtime's thrown message.
    const refusesDecl = raw.match(/^\/\/\s*refuses:\s*([a-z0-9-]+)\s*$/m);
    const baseText = overBaseText(raw, f);
    try {
      // **`// persist: <TABLE>` — the two-phase input shape.**
      //
      // Everything else here is one phase: model text in, SQL out. A persist
      // source is not, and without this its only witnesses are in upstream's
      // own spec file. The build manifest is a RUNTIME
      // option whose key is a hash of **phase one's own output**, so no
      // `.malloy` text can express it and no static fixture can either:
      //
      //   phase 1   getBuildPlan() -> source.getSQL() -> makeBuildId(digest, sql)
      //   phase 2   runtime.buildManifest = {entries: {<id>: {tableName}}}
      //             and compile AGAIN — the serve path recomputes the lookup
      //             key from the bare source SELECT and routes when they agree
      //
      // The recorder already captures `buildManifest` and `connectionDigests`
      // as answer-determining (`query-recorder.ts`), and the runtime computes
      // the digests itself once a manifest has entries — so this supplies the
      // manifest and nothing else.
      //
      // **A model that names no table takes the one-phase path**, which is
      // what keeps every other key stable.
      if (persistTo) {
        const plan = (
          await runtime.loadModel(src).loadFinalQuery().getPreparedQuery()
        ).model.getBuildPlan();
        // **`CONN`'s digest, deliberately.** `BuildID` is a hash of the
        // connection digest AND the SQL (`mkBuildID`, `source_def_utils.ts:53`)
        // — unlike `sqlKey`, which hashes the SQL alone. No `persist:` model
        // names `conn2`; if one ever does, this line is the one that has to
        // learn which connection the source it is building actually sits on.
        const digest = connection.getDigest();
        const entries = {};
        for (const s of Object.values(plan.sources || {})) {
          entries[s.makeBuildId(digest, s.getSQL())] = {
            tableName: persistTo[1],
          };
        }
        if (!Object.keys(entries).length) {
          // **A manifest with no entries is not a persist case.** It would
          // compile, record, and assert nothing — the silent-zero failure this
          // project keeps paying for, wearing a new coat.
          throw new Error(
            `// persist: names ${persistTo[1]} but the build plan has no ` +
              'persist sources — is `##! experimental.persistence` present?'
          );
        }
        runtime.buildManifest = {entries};
      }
      // getSQL() compiles without executing, which is all the recorder needs.
      // **`givens` is passed only when declared**, so a model without the
      // marker takes the identical call it took before and its key does not
      // move — the same property `// persist:` was built to keep.
      // **Only the declared options are passed.** A model with no marker takes
      // the identical call it took before and its key does not move — the
      // property `// persist:` was built to keep and every marker since has
      // had to keep too.
      const opts = {};
      if (givens) opts.givens = givens;
      if (virtualMap) opts.virtualMap = virtualMap;
      if (defaultRowLimit !== undefined) opts.defaultRowLimit = defaultRowLimit;
      const o = Object.keys(opts).length ? opts : undefined;
      if (hasImport) {
        // The reader holds every corpus file **verbatim**, keyed by its own
        // `file://` URL — so `import "sibling.malloy"` resolves to the same
        // text this loop would have compiled directly. A rewritten copy would
        // make an unrewritten sibling look like an import-specific divergence.
        const contents = {};
        for (const g of files) {
          contents[`file://${g}`] = fs.readFileSync(g, 'utf8');
        }
        const reader = new malloy.InMemoryURLReader(new Map(Object.entries(contents)));
        // The SAME connection map as the main runtime, so an imported model can
        // name `conn2` too. A `SingleConnectionRuntime` would fail on one,
        // silently absent coverage rather than an error.
        const rt2 = new malloy.Runtime({connections, urlReader: reader});
        await rt2.loadModel(new URL(`file://${f}`)).loadFinalQuery().getSQL(o);
      } else if (queryFilter) {
        // Two phase, like `// persist:`: compile once to get the query def,
        // move the filter between arms, compile again from the def.
        const pq = await runtime.loadModel(src).loadFinalQuery().getPreparedQuery();
        const qd = JSON.parse(JSON.stringify(pq.query || pq._query));
        const seg = qd.pipeline && qd.pipeline[0];
        if (!seg || !(seg.filterList || []).length) {
          throw new Error(
            '`// query-filter: move` needs a filter on the first segment to ' +
              'move -- add a `where:` to stage 0.'
          );
        }
        qd.filterList = seg.filterList;
        qd.pipeline[0] = {...seg};
        delete qd.pipeline[0].filterList;
        await runtime.loadModel(src)._loadQueryFromQueryDef(qd).getSQL(o);
      } else if (baseText !== null) {
        // `// over: <file>`: the text compiled over the base model (lib/over_base.js).
        await runtime.loadModel(baseText).extendModel(src).loadFinalQuery().getSQL(o);
      } else {
        await runtime.loadModel(src).loadFinalQuery().getSQL(o);
      }
      if (persistTo) runtime.buildManifest = undefined;
      if (refusesDecl) {
        failures.push(
          `${path.relative(root, f)}: declares \`// refuses: ${refusesDecl[1]}\` and COMPILED`
        );
        continue;
      }
      compiled++;
    } catch (e) {
      if (persistTo) runtime.buildManifest = undefined;
      if (refusesDecl) {
        refused++;
        continue;
      }
      // A model that will not compile contributes nothing, and is named: the harness's models
      // hold rows the language refuses or throws on and helpers no query reads (the shelf of
      // unported rows, the refusal witnesses, an import's child), each the language's own
      // answer. The guard against a source that quietly records zero is the floor below.
      failures.push(`${path.relative(root, f)}: ${String(e.message).split('\n')[0]}`);
    }
  }
  delete process.env['MALLOY_CORPUS_SOURCE'];
  // **BOTH**, or the process holds a duckdb file handle open and the run does
  // not exit. Closing only the first is the shape that turns "added a second
  // connection" into "the generator hangs".
  await connection.close();
  await connection2.close();

  if (skippedByDecl.length) {
    process.stderr.write(
      `  ${skippedByDecl.length} model(s) not declared for ${dialect}, skipped:\n    ` +
        skippedByDecl.join('\n    ') +
        '\n'
    );
  }

  if (refused) {
    // A refusal is REPORTED, never hidden.
    process.stderr.write(
      `  ${refused} model(s) declare \`// refuses:\` and were refused, as declared\n`
    );
  }
  if (failures.length) {
    process.stderr.write(
      `  ${failures.length} of ${files.length} model(s) did not compile and contribute nothing:\n    ` +
        failures.join('\n    ') +
        '\n'
    );
  }
  if (compiled === 0) {
    // The reasons go in the message too: a caller that catches it, as the givens and persist
    // self-tests do, reads why each model failed there.
    throw new Error(
      `run_ours: none of ${files.length} model(s) compiled; a source that records zero` +
        (failures.length ? `:\n    ${failures.join('\n    ')}` : '')
    );
  }
  process.stderr.write(`  ${compiled} model(s) compiled and recorded\n`);
  return compiled;
}

/**
 * Synchronous entry point for the generator, which is sync throughout.
 *
 * Runs the async compile in a child process rather than making the whole
 * generator async — the recorder writes files, so the child's output reaches us
 * through the corpus directory, not through its return value.
 */
function runOursSync(malloyDir) {
  const {execFileSync} = require('child_process');
  const out = execFileSync(
    process.execPath,
    ['-e',
      `require(${JSON.stringify(__filename)}).runOurs(${JSON.stringify(malloyDir)})` +
      `.then(n => { process.stdout.write(String(n)); process.exit(0); })` +
      `.catch(e => { process.stderr.write(e.message + "\\n"); process.exit(1); })`,
    ],
    {encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'inherit']}
  );
  return Number(out.trim()) || 0;
}

module.exports = {runOurs, runOursSync, oursConnection, harnessRoot, CONN, CONN2};
