/**
 * Malloy's own suite as the Phase 8 corpora record it: the `core` project and the duckdb database
 * project, under `MALLOY_DATABASE=duckdb`, without the specs the oracle does not record
 * (`NOT_RECORDED` in the vendored `dialects.js`, a nondeterministic spec among them).
 *
 * One spelling for the answers, the graph fixtures, the expression walk, the shared capture and
 * the key-stability probe, so they record one population.
 */
const {rsLib} = require('./rs');

const {recordedArgs} = rsLib('dialects');

const DUCKDB_SUITE = {
  args: ['jest', ...recordedArgs(['core', 'duckdb'])],
  env: {MALLOY_DATABASE: 'duckdb'},
};

module.exports = {DUCKDB_SUITE};
