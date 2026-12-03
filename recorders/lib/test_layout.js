/**
 * Which part of Malloy's suite a spec file belongs to, by the rule `jest.config.ts` applies.
 *
 * A spec's filename picks its database: `*.db-NAME.spec.ts` runs in a database project, and so
 * does a connection package's spec (a database's `connectionTests` glob in
 * `test/src/databases.ts`). The render specs have their two projects, and every other spec is
 * `core`. The database project is named for `MALLOY_DATABASE`, which a path cannot know, so a
 * database file's class is its filename's part (`db-all`, `db-duckdb`, …) or its connection
 * package (`connection malloy-db-postgres`): one label per file, whichever row ran it.
 */
const path = require('path');
const {spawnSync} = require('child_process');

const FORK = path.resolve(__dirname, '..', '..');
const RENDER_PACKAGE = 'packages/malloy-render/';
const RENDER_TESTS = 'test/src/render/';

let connectionGlobs = null;

/** Each database's `connectionTests` glob, read from the fork's `test/src/databases.ts`. */
function readConnectionGlobs() {
  if (connectionGlobs) return connectionGlobs;
  const r = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      '--input-type=module',
      '-e',
      'const m = await import(process.argv[1]);'
        + ' process.stdout.write(JSON.stringify(Object.values(m.databases)'
        + '.map(d => d.connectionTests).filter(Boolean)));',
      path.join(FORK, 'test/src/databases.ts'),
    ],
    {encoding: 'utf8'}
  );
  if (r.status !== 0) {
    throw new Error(`could not read test/src/databases.ts: ${r.stderr || r.status}`);
  }
  connectionGlobs = [...new Set(JSON.parse(r.stdout))];
  if (!connectionGlobs.length) {
    throw new Error('test/src/databases.ts names no connectionTests glob: the layout moved');
  }
  return connectionGlobs;
}

/** The class of a spec path from the repository root; `null` for no spec. */
function fileClassOf(spec) {
  if (!spec) return null;
  const part = path.basename(spec).match(/\.db-([^.]+)\.spec\.[jt]sx?$/)?.[1];
  if (part !== undefined) return `db-${part}`;
  const glob = readConnectionGlobs().find(g => path.matchesGlob(spec, g));
  if (glob) return `connection ${glob.split('/')[1]}`;
  if (spec.startsWith(RENDER_PACKAGE)) return 'malloy-render';
  if (spec.startsWith(RENDER_TESTS)) return 'malloy-render-test';
  return 'core';
}

module.exports = {fileClassOf};
