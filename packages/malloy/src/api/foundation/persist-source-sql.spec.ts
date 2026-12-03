/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {Model} from './core';
import type {PersistSource} from './core';
import type {BuildManifest} from '../../model';
import {TestTranslator} from '../../lang/test/test-translator';

// Build a Model directly from translated IR (no live connection) so the
// build path (PersistSource.getSQL()) and the serve path (query compilation
// with a manifest) can be exercised the way persistence uses them.
function modelOf(src: string): Model {
  const tt = new TestTranslator(src);
  const compiled = tt.translate();
  if (!compiled.modelDef) {
    throw new Error(`source did not translate:\n${src}`);
  }
  return new Model(compiled.modelDef, [], []);
}

function persistSourceNamed(model: Model, name: string): PersistSource {
  const source = Object.values(model.getBuildPlan().sources).find(
    s => s.name === name
  );
  if (!source) {
    throw new Error(`no persist source named ${name} in the build plan`);
  }
  return source;
}

describe('PersistSource build key matches serve-time manifest lookup', () => {
  const CONN_DIGEST = 'test-conn-digest';
  const MATERIALIZED = 'MATERIALIZED_TBL';

  // Assert the invariant that matters — build-key == serve-key — through its
  // only observable consequence: a query routes to the materialized table.
  // Build a manifest whose single entry is keyed by the source's build-time
  // BuildID (makeBuildId over getSQL()), then compile a query that references
  // the source with that manifest. The serve path recomputes its own lookup
  // key from the bare source SELECT (query_query.ts). When the keys agree the
  // FROM becomes the materialized table; when they diverge the lookup misses
  // and the source is inlined instead.
  function routedSQL(
    model: Model,
    sourceName: string,
    connectionName: string
  ): string {
    const source = persistSourceNamed(model, sourceName);
    const buildId = source.makeBuildId(CONN_DIGEST, source.getSQL());
    const manifest: BuildManifest = {
      entries: {[buildId]: {tableName: MATERIALIZED}},
    };
    return model.getPreparedQuery().getPreparedResult({
      buildManifest: manifest,
      connectionDigests: {[connectionName]: CONN_DIGEST},
    }).sql;
  }

  // Postgres is the only dialect with `hasFinalStage = true`. If getSQL()
  // finalized the query, its BuildID would be hashed over the `row_to_json`
  // wrapper while the serve path keys off the bare SELECT — the keys would
  // diverge, the lookup would miss, and the query would inline the source
  // instead of routing. This trips on any future divergence between the two
  // paths without ever naming the Postgres codegen.
  test('a postgres persist source routes to the materialized table', () => {
    const model = modelOf(`
      ##! experimental.persistence
      #@ persist
      source: pg_rollup is _pg_.table('aTable') -> {
        group_by: astr
        aggregate: n is count()
      }
      run: pg_rollup -> { select: * }
    `);

    expect(routedSQL(model, 'pg_rollup', '_pg_')).toContain(MATERIALIZED);
  });

  // duckdb has `hasFinalStage = false`, so build and serve keys agree
  // trivially; this guards that the shared getSQL() change stays a no-op for
  // dialects without a final stage.
  test('a duckdb persist source routes to the materialized table', () => {
    const model = modelOf(`
      ##! experimental.persistence
      #@ persist
      source: db_rollup is _db_.table('aTable') -> {
        group_by: astr
        aggregate: n is count()
      }
      run: db_rollup -> { select: * }
    `);

    expect(routedSQL(model, 'db_rollup', '_db_')).toContain(MATERIALIZED);
  });

  // The JOINED arm is the same call one level in: the lookup for a
  // persistent query_source on the joined side of a query recomputes the
  // build key from the inner query's SQL. If that call hashed the FINALIZED
  // spelling on a dialect with a final stage, then on postgres the keys would
  // diverge, the lookup would miss, and the source would inline at the join
  // while the root rung routed correctly. The run's root here is a plain
  // table, so a MATERIALIZED table name in the SQL can only have come through
  // the joined arm.
  test('a postgres persist source routes to the materialized table at a JOIN', () => {
    const model = modelOf(`
      ##! experimental.persistence
      #@ persist
      source: pg_rollup is _pg_.table('aTable') -> {
        group_by: astr
        aggregate: n is count()
      }
      source: pg_base is _pg_.table('aTable') extend {
        join_one: pg_rollup on astr = pg_rollup.astr
      }
      run: pg_base -> {
        group_by: pg_rollup.n
        aggregate: c is count()
      }
    `);

    expect(routedSQL(model, 'pg_rollup', '_pg_')).toContain(MATERIALIZED);
  });

  // And the duckdb sibling, for the same no-op guarantee one level in.
  test('a duckdb persist source routes to the materialized table at a JOIN', () => {
    const model = modelOf(`
      ##! experimental.persistence
      #@ persist
      source: db_rollup is _db_.table('aTable') -> {
        group_by: astr
        aggregate: n is count()
      }
      source: db_base is _db_.table('aTable') extend {
        join_one: db_rollup on astr = db_rollup.astr
      }
      run: db_base -> {
        group_by: db_rollup.n
        aggregate: c is count()
      }
    `);

    expect(routedSQL(model, 'db_rollup', '_db_')).toContain(MATERIALIZED);
  });
});
