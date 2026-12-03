import type {Config} from 'jest';

process.env['TZ'] = 'America/Los_Angeles';

// ESM-only deps that ship plain static import/export: jest's CJS runtime can't
// load them as-is, so they must be transformed (not ignored). See the Class-1
// ESM note in docs/dependency-management/CONTEXT.md. (uuid and @noble/hashes were here until
// they were pinned to CJS-consumable majors — an ESM-only runtime dep leaks
// downstream like a native binary, so the core stays CJS.)
const transformIgnoreModules = ['@motherduck/wasm-client'].join('|');

// **Fork-only specs. NOT PART OF MALLOY** — see RUST-PORT-NOTICE.md.
//
// Unit tests of TypeScript this fork ADDS (`answer-recorder.ts`,
// `provenance.ts`). They cannot live in the `ours` corpus, which holds `.malloy`
// models and has no representation for a TypeScript unit test — so the fork is
// the right home for them.
//
// **They must not sit inside `malloy-core`.** With
// `MALLOY_RUST_QUERY_STRICT=1` that project's figure is reported as *"N of
// Malloy's own tests pass on the Rust core"*, and a row that measures
// someone else's suite must not count ours.
//
// Only the duckdb STRICT run selects `malloy-core`; postgres and mysql select
// `db-all` alone, so this moves the duckdb row and no other.
//
// **ONE list, used twice below** — excluded from `malloy-core`, collected by the
// `fork-only` project. Two lists would drift, and a drift here is silent in
// precisely the direction that re-inflates the row.
const forkOnlySpecs = [
  'packages/malloy/src/model/answer-recorder.spec.ts',
  'packages/malloy/src/model/provenance.spec.ts',
  'packages/malloy/src/model/ast-substitute.spec.ts',
];

const defaultConfig: Config = {
  preset: 'ts-jest',
  setupFilesAfterEnv: ['<rootDir>/test/jest.setup.ts', 'jest-expect-message'],
  testMatch: ['<rootDir>**/*.spec.(ts|js)?(x)'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/', '/out/'],
  // node_modules is left untransformed except the Class-1 ESM-only deps above,
  // which must be run through babel to become loadable under jest's CJS runtime.
  transformIgnorePatterns: [`node_modules/(?!(${transformIgnoreModules})/)`],
  transform: {
    '^.+\\.(ts|tsx)$': ['ts-jest', {tsconfig: '<rootDir>/test/tsconfig.json'}],
    '^.+\\.(js|jsx)$': [
      'babel-jest',
      {
        'presets': ['@babel/preset-env'],
        'plugins': [['@babel/transform-runtime']],
      },
    ],
  },
};

// What the `connector-unit` project claims, excluded from the backend
// projects that would otherwise also match it.
const connectorUnitIgnored = [
  ...(defaultConfig.testPathIgnorePatterns ?? []),
  '\\.unit\\.spec\\.ts$',
];

const config: Config = {
  moduleFileExtensions: ['js', 'jsx', 'ts', 'tsx'],
  setupFilesAfterEnv: ['<rootDir>/test/jest.setup.ts', 'jest-expect-message'],
  testMatch: ['**/?(*.)spec.(ts|js)?(x)'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/', '/out/'],
  transformIgnorePatterns: [`node_modules/(?!(${transformIgnoreModules})/)`],
  transform: {
    '^.+\\.(ts|tsx)$': ['ts-jest', {tsconfig: '<rootDir>/test/tsconfig.json'}],
    '^.+\\.(js|jsx)$': [
      'babel-jest',
      {
        'presets': ['@babel/preset-env'],
        'plugins': [['@babel/transform-runtime']],
      },
    ],
  },
  testTimeout: 100000,
  verbose: true,
  testEnvironment: 'node',
  // **Opt-in worker cap, for running two jest drivers at once.**
  //
  // Unset -- which is every case upstream is ever in, and the default here --
  // this is `undefined` and jest behaves exactly as before. The port's
  // instruments set it when they deliberately run concurrently: two drivers
  // against this one checkout collide on resource pressure rather than on
  // files (both trees are `git status` clean after a full run).
  //
  // A string is what an env var gives; jest accepts `"2"` and `"50%"` alike, so
  // it is passed through rather than coerced.
  //
  // **Spread, not `maxWorkers: … || undefined`.** An explicit `undefined` is
  // NOT the same as omitting the key -- jest validates the key's presence and
  // dies with *"maxWorkers has to be of type string or number"*, which would
  // break the unset case, the one upstream is always in. The key must be absent.
  ...(process.env['JEST_MAX_WORKERS']
    ? {maxWorkers: process.env['JEST_MAX_WORKERS']}
    : {}),
  projects: [
    {
      ...defaultConfig,
      displayName: 'malloy-core',
      // The fork-only specs are excluded HERE and collected by the `fork-only`
      // project below, so this project counts upstream's tests and nothing
      // else. Spreading defaultConfig's own patterns rather than replacing
      // them: dropping `/node_modules/` here would be a very quiet disaster.
      testPathIgnorePatterns: [
        ...(defaultConfig.testPathIgnorePatterns ?? []),
        ...forkOnlySpecs.map(p => `/${p.replace(/\./g, '\\.')}$`),
      ],
      roots: [
        '<rootDir>/packages/malloy/',
        '<rootDir>/packages/malloy-filter/',
        '<rootDir>/packages/malloy-interfaces/',
        '<rootDir>/packages/malloy-malloy-sql/',
        '<rootDir>/packages/malloy-syntax-highlight/',
        '<rootDir>/packages/malloy-tag/',
        '<rootDir>/packages/malloy/',
        '<rootDir>/packages/malloy-query-builder/',
        '<rootDir>/test/src/core/',
      ],
    },
    {
      // The render tests need a DOM (jest.setup.dom.ts). They are kept in
      // their own project so the fake `document` global is not in scope for
      // the duckdb-wasm tests in malloy-core — web-worker's browser detection
      // keys off `typeof document` and breaks under Node when it is present.
      ...defaultConfig,
      displayName: 'malloy-render-test',
      setupFilesAfterEnv: [
        '<rootDir>/test/jest.setup.dom.ts',
        ...(defaultConfig.setupFilesAfterEnv ?? []),
      ],
      roots: ['<rootDir>/test/src/render/'],
    },
    {
      ...defaultConfig,
      displayName: 'malloy-render',
      rootDir: '<rootDir>/packages/malloy-render',
      testMatch: ['<rootDir>/src/**/*.spec.(ts|js)?(x)'],
      setupFilesAfterEnv: [],
      moduleNameMapper: {
        '^@/(.*)$': '<rootDir>/src/$1',
      },
      transform: {
        '^.+\\.(ts|tsx)$': [
          'ts-jest',
          {
            tsconfig: '<rootDir>/tsconfig.json',
          },
        ],
        '^.+\\.(js|jsx)$': [
          'babel-jest',
          {
            'presets': ['@babel/preset-env'],
            'plugins': [['@babel/transform-runtime']],
          },
        ],
      },
    },
    {
      // Connector tests that need no warehouse — `*.unit.spec.ts` under the
      // db-* packages. They live in the same directories as the tests that do
      // need one, so without this project they would run only in that
      // backend's credentialed CI job: a hermetic test of BigQuery config
      // parsing would sit out every PR that didn't touch BigQuery, which is
      // exactly the PR that breaks it. The db-* projects below exclude the
      // same pattern, so each file still runs in exactly one project — a file
      // matched by two would appear twice in `jest --listTests` and fail
      // scripts/ci-test-sanity-check.sh.
      ...defaultConfig,
      displayName: 'connector-unit',
      roots: ['<rootDir>/packages/'],
      testMatch: ['<rootDir>/packages/malloy-db-*/**/*.unit.spec.ts'],
    },
    {
      // **Ours, counted apart.** Not selected by any instrument's
      // `--selectProjects` list, which is deliberate: that is what keeps them
      // out of every recorded figure. They are RUN by `conformance.sh` in
      // the alumen repo -- without that they would stop running anywhere,
      // and the point is to attribute them, not lose them.
      ...defaultConfig,
      displayName: 'fork-only',
      roots: ['<rootDir>/packages/malloy/'],
      testMatch: forkOnlySpecs.map(p => `<rootDir>/${p}`),
    },
    {
      ...defaultConfig,
      displayName: 'db-all',
      roots: ['<rootDir>/test/src/databases/all/'],
    },
    {
      ...defaultConfig,
      displayName: 'db-bigquery',
      testPathIgnorePatterns: connectorUnitIgnored,
      roots: [
        '<rootDir>/packages/malloy-db-bigquery/',
        '<rootDir>/test/src/databases/bigquery/',
      ],
    },
    {
      ...defaultConfig,
      displayName: 'db-duckdb',
      roots: [
        '<rootDir>/packages/malloy-db-duckdb/',
        '<rootDir>/test/src/databases/duckdb-all/',
      ],
      testPathIgnorePatterns: connectorUnitIgnored,
    },
    {
      ...defaultConfig,
      displayName: 'db-duckdb-core',
      roots: ['<rootDir>/test/src/databases/duckdb/'],
    },
    {
      // The teaching builder in scripts/simple_builder is cited as
      // documentation, so its spec runs in CI to keep it from drifting. It
      // builds against DuckDB, hence the duckdb job.
      ...defaultConfig,
      displayName: 'simple-builder',
      roots: ['<rootDir>/scripts/simple_builder/'],
    },
    {
      ...defaultConfig,
      displayName: 'db-postgres',
      roots: [
        '<rootDir>/packages/malloy-db-postgres/',
        '<rootDir>/test/src/databases/postgres/',
      ],
    },
    {
      ...defaultConfig,
      displayName: 'db-presto-trino',
      testPathIgnorePatterns: connectorUnitIgnored,
      roots: [
        '<rootDir>/packages/malloy-db-trino/src/',
        '<rootDir>/test/src/databases/presto-trino/',
      ],
    },
    {
      ...defaultConfig,
      displayName: 'db-publisher',
      testPathIgnorePatterns: connectorUnitIgnored,
      roots: ['<rootDir>/packages/malloy-db-publisher/'],
    },
    {
      ...defaultConfig,
      displayName: 'db-snowflake',
      roots: ['<rootDir>/packages/malloy-db-snowflake/'],
    },
    {
      ...defaultConfig,
      displayName: 'db-mysql',
      roots: ['<rootDir>/packages/malloy-db-mysql/'],
    },
    {
      ...defaultConfig,
      displayName: 'db-sqlserver',
      testPathIgnorePatterns: connectorUnitIgnored,
      roots: [
        '<rootDir>/packages/malloy-db-sqlserver/',
        '<rootDir>/test/src/databases/sqlserver/',
      ],
    },
    {
      ...defaultConfig,
      displayName: 'db-databricks',
      testPathIgnorePatterns: connectorUnitIgnored,
      roots: ['<rootDir>/packages/malloy-db-databricks/'],
    },
  ],
};

module.exports = config;
