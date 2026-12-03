/**
 * Where a recorded corpus lives: the spec repository's reference/ (`./fork`'s ROOT), or MALLOY_SPEC_REFERENCE
 * when it names another (a copy to record into, or a planted one). The filter corpora are its
 * filters/, the suites' population the checkout's corpus/suites/population/, the rest its corpora/,
 * but for the three kept with the implementation that reads them (the fixtures, below).
 *
 *   const {corpusPath, writeCorpus} = require('./lib/corpus');
 *   corpusPath('diagnostics.json')        // <reference>/corpora/diagnostics.json
 *   corpusPath('corpus/filter-sql.json')  // <reference>/filters/filter-sql.json (the old spelling)
 *   corpusPath('query-sql.json')          // the population's query-sql.json, read from its .zst
 *   corpusPath('expr-walk.json')          // malloy-rs's fixture, read from its .zst
 *   writeCorpus('query-sql.json', text, writeFileAtomic)   // the population's query-sql.json.zst
 *   writeCorpus('expr-walk.json', text, writeFileAtomic)   // malloy-rs's fixtures/reference/expr-walk.json.zst
 *
 * The suites' population (the SQL upstream's suites write, per test: the query-sql files) is
 * tracked compressed under corpus/suites/population/, each file `<name>.zst`. The fixtures (the
 * expression walk's, the graph's and the per-node answers: keyed on how the reference computes,
 * and read by one implementation's tests alone) are tracked compressed in that implementation,
 * malloy-rs (MALLOY_RS, else the sibling of the spec checkout), under fixtures/reference/. Either
 * one's path here is a decompressed copy under its repository's target/, taken again whenever its
 * `.zst` changes. A reference directory named by MALLOY_SPEC_REFERENCE that holds the plain file
 * under corpora/ (a planted copy) is read, and written, as it is.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');

const CHECKOUT = require('./fork').ROOT;
const DEFAULT_REFERENCE = path.join(CHECKOUT, 'reference');
const REFERENCE = process.env.MALLOY_SPEC_REFERENCE
  ? path.resolve(process.env.MALLOY_SPEC_REFERENCE)
  : DEFAULT_REFERENCE;
const POPULATION_DIR = path.join(CHECKOUT, 'corpus', 'suites', 'population');
const CACHE_DIR = path.join(CHECKOUT, 'target', 'population');

/** The implementation that keeps the fixtures, and where. */
const RS_CHECKOUT = process.env.MALLOY_RS
  ? path.resolve(process.env.MALLOY_RS)
  : path.resolve(CHECKOUT, '..', 'malloy-rs');
const FIXTURES_DIR = path.join(RS_CHECKOUT, 'fixtures', 'reference');
const FIXTURES_CACHE = path.join(RS_CHECKOUT, 'target', 'fixtures');

/** The filter corpora, by name; every other corpus is under `corpora/`. */
const FILTERS = new Set([
  ...['filter-sql', 'filter-sql-postgres', 'filter-sql-mysql'].map((n) => `${n}.json`),
  ...['boolean', 'number', 'string', 'temporal'].flatMap((n) => [`${n}.json`, `${n}.md`]),
]);

/** The suites' population, by name: tracked as `<name>.zst` under corpus/suites/population/. */
const POPULATION = new Set(['query-sql.json', 'query-sql-postgres.json', 'query-sql-mysql.json', 'query-sql-render.json']);

/** The fixtures, by name: tracked as `<name>.zst` under malloy-rs's fixtures/reference/. */
const FIXTURES = new Set(['expr-walk.json', 'graph-fixtures.json', 'answers.json']);

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** Where a compressed corpus is tracked and where its decompressed copy is kept. */
const placeOf = (base) => (POPULATION.has(base)
  ? {dir: POPULATION_DIR, cache: CACHE_DIR}
  : {dir: FIXTURES_DIR, cache: FIXTURES_CACHE});

/** The decompressed copy of a compressed corpus, taken again when its `.zst` changed. */
function compressedCopy(base) {
  const {dir, cache} = placeOf(base);
  const zst = path.join(dir, `${base}.zst`);
  const copy = path.join(cache, base);
  if (!fs.existsSync(zst)) return copy;
  const from = sha256(fs.readFileSync(zst));
  const stamp = `${copy}.from`;
  if (!fs.existsSync(copy) || !fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8').trim() !== from) {
    fs.mkdirSync(cache, {recursive: true});
    fs.writeFileSync(copy, execFileSync('zstd', ['-d', '-q', '-c', zst], {maxBuffer: 1 << 30}));
    fs.writeFileSync(stamp, `${from}\n`);
  }
  return copy;
}

/** A planted copy's plain file: under a reference directory other than this checkout's. */
const planted = (base) => (REFERENCE !== DEFAULT_REFERENCE ? path.join(REFERENCE, 'corpora', base) : null);

const compressed = (base) => POPULATION.has(base) || FIXTURES.has(base);

/** A corpus file's path, by its name or its old `corpus/<name>`. */
function corpusPath(name) {
  const base = name.replace(/^corpus\//, '');
  if (compressed(base)) {
    const p = planted(base);
    return p && fs.existsSync(p) ? p : compressedCopy(base);
  }
  return path.join(REFERENCE, FILTERS.has(base) ? 'filters' : 'corpora', base);
}

/** Writes a corpus file through `writeAtomic(path, data)`: a population file or a fixture
 * compressed where it is tracked (zstd -19), or plain into a planted reference; any other at its path. */
function writeCorpus(name, text, writeAtomic) {
  const base = name.replace(/^corpus\//, '');
  if (!compressed(base)) {
    writeAtomic(corpusPath(base), text);
    return corpusPath(base);
  }
  if (planted(base)) {
    writeAtomic(planted(base), text);
    return planted(base);
  }
  const {dir} = placeOf(base);
  fs.mkdirSync(dir, {recursive: true});
  const zst = path.join(dir, `${base}.zst`);
  writeAtomic(zst, execFileSync('zstd', ['-19', '-q', '-c'], {input: text, maxBuffer: 1 << 30}));
  return zst;
}

module.exports = {CHECKOUT, REFERENCE, FILTERS, POPULATION, POPULATION_DIR, FIXTURES, FIXTURES_DIR, RS_CHECKOUT, corpusPath, writeCorpus};
