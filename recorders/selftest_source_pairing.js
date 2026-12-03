#!/usr/bin/env node
/*
 * The recorded closure TEXT pairing, and the two-compile control that refutes
 * a worker-global registry.
 *
 *     node recorders/selftest_source_pairing.js <path-to-malloy>
 *
 * # The defect this guards against
 *
 * A `source-texts.ts` registry of `url -> text`, first write wins,
 * PROCESS-global, is wrong for upstream's api and composite suites: they share
 * one URL across tests whose contents differ — `file://test.malloy` serves
 * eleven models — so the second test's text is discarded and its closure edge
 * is hashed against the FIRST test's text. That yields `differing` keys the
 * port can never move, and the name-level pairing detector has a population of
 * zero on the shape by construction.
 *
 * So the registry is keyed by `(jest test, url)` — LOCATION identity beside
 * hash identity — with a fallback only when every scope agrees on one text.
 *
 * # THE CONTROL, same design as `selftest_extend_edges.js`
 *
 * Two compiles in one process, same URL, different contents, under two
 * planted jest scopes (this file sets `globalThis.expect.getState` exactly
 * the way jest does — the accessor cannot tell the difference, which is the
 * point). A url-keyed registry pairs BOTH records with case A's text and
 * fails; the scope-keyed one pairs each with its own.
 *
 * Neither case alone is a control: a registry cleared per compile passes both
 * singly and destroys the beforeAll-then-test resolution the fallback exists
 * for. Only the pair, in one process, in this order, tells the designs apart.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MALLOY = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : require('./lib/fork').forkPath();
if (!MALLOY) {
  process.stderr.write('usage: node recorders/selftest_source_pairing.js <path-to-malloy>\n');
  process.exit(2);
}

/** The temp corpus root, set BEFORE the package is required. */
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-pairing-'));
process.env['MALLOY_QUERY_CORPUS'] = OUT;

/**
 * Plant the jest global the scope accessor reads. Set BEFORE the require so
 * no code path ever sees a half-installed shape.
 */
let CURRENT_TEST = 'pairing case A';
globalThis.expect = {getState: () => ({currentTestName: CURRENT_TEST})};

const api = require(path.join(MALLOY, 'packages/malloy/dist/api/stateless'));

const SCHEMA = {
  connection_name: 'connection',
  name: 'flights',
  schema: {fields: [{kind: 'dimension', name: 'carrier', type: {kind: 'string_type'}}]},
};
const CONNECTIONS = [{name: 'connection', dialect: 'duckdb'}];
const SHARED = 'file:///m/shared.malloy';
const OTHER = 'file:///m/other.malloy';

/** Case A's text for the shared URL — the bare stub. */
const TEXT_A = "source: flights_base is connection.table('flights')";
/** Case B's text for the SAME url — a different program entirely. */
const TEXT_B =
  "source: flights_base is connection.table('flights') extend {\n" +
  '  view: by_carrier is { group_by: carrier }\n' +
  '}';

const CASE_A = {
  query_malloy: 'run: flights_base -> { group_by: carrier }',
  model_url: SHARED,
  compiler_needs: {
    table_schemas: [SCHEMA],
    files: [{url: SHARED, contents: TEXT_A}],
    connections: CONNECTIONS,
  },
};

/**
 * Case B: the same url serves DIFFERENT contents, and the closure also names
 * `other.malloy` so the two records can be told apart from outside — the
 * query wrapper's url carries a fresh uuid per call and cannot be quoted.
 */
const CASE_B = {
  query_malloy:
    `import { flights_base } from "${SHARED}"\n` +
    'run: flights_base -> by_carrier',
  model_url: OTHER,
  compiler_needs: {
    table_schemas: [SCHEMA],
    files: [
      {url: SHARED, contents: TEXT_B},
      {url: OTHER, contents: '// nothing to do with shared\n'},
    ],
    connections: CONNECTIONS,
  },
};

function recordsIn(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* a partial line is not this test's subject */
      }
    }
  }
  return out;
}

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    process.stdout.write(`  ok    ${name}\n`);
    passed++;
  } catch (e) {
    process.stdout.write(`  FAIL  ${name} - ${e.message.split('\n')[0]}\n`);
    failures.push(name);
  }
}

function eq(got, want, what) {
  // `String(...)` first: `JSON.stringify(undefined)` is `undefined`, and the
  // one failure that renders it is the refusal assertion — the message must
  // not crash on exactly the state it exists to report.
  const show = v => String(JSON.stringify(v)).slice(0, 80);
  if (got !== want) throw new Error(`${what}: got ${show(got)}, want ${show(want)}`);
}

function main() {
  CURRENT_TEST = 'pairing case A';
  const a = api.compileQuery(CASE_A);
  CURRENT_TEST = 'pairing case B';
  const b = api.compileQuery(CASE_B);
  for (const [name, r] of [['A', a], ['B', b]]) {
    const logs = (r.logs || []).filter(l => l.severity === 'error');
    if (logs.length) {
      process.stderr.write(`case ${name} did not compile: ${JSON.stringify(logs)}\n`);
      process.exit(1);
    }
  }

  const recs = recordsIn(OUT);
  const withClosure = recs.filter(r => Array.isArray(r.closure));
  const names = (r, url) => r.closure.some(e => e.url === url);
  const pick = (want, label) => {
    const hit = withClosure.filter(r => names(r, OTHER) === want);
    if (hit.length !== 1) {
      throw new Error(`expected exactly 1 closure for case ${label}, got ${hit.length}`);
    }
    return hit[0];
  };
  const entry = (c, url) => {
    const e = c.closure.find(x => x.url === url);
    if (!e) throw new Error(`${url} is not in the closure: ${c.closure.map(x => x.url).join(', ')}`);
    return e;
  };

  let A, B;
  check('both compiles recorded a closure', () => {
    A = pick(false, 'A');
    B = pick(true, 'B');
    if (A.key === B.key) throw new Error('both cases resolved to one record');
  });
  if (failures.length) {
    process.stdout.write('FAILED: nothing else can be asserted\n');
    process.exit(1);
  }

  check("A: the shared url's closure entry carries case A's OWN text", () => {
    eq(entry(A, SHARED).text, TEXT_A, 'text');
  });

  // **The control.** A worker-global url-keyed registry answers TEXT_A here —
  // case A wrote first and first-write-wins discarded case B's fetch — and
  // that single wrong byte run is the whole defect class.
  check("B: the SAME url, a different test, carries case B's OWN text", () => {
    eq(entry(B, SHARED).text, TEXT_B, 'text');
  });

  check('the two records disagree about the same url, hash included', () => {
    const ha = entry(A, SHARED).hash;
    const hb = entry(B, SHARED).hash;
    if (ha === hb) {
      throw new Error(
        `both compiles hash ${SHARED} to ${ha} -- the registry is keyed on ` +
          'the url alone and cannot hold two texts for it'
      );
    }
  });

  // **The fallback the scope key must not destroy**: a text noted OUTSIDE any
  // test (a beforeAll compile reads as scope '') must still resolve inside
  // one, so long as no other scope disagrees. `other.malloy` has exactly one
  // text worker-wide, noted under case B's scope; ask for it under a THIRD
  // scope and it must still be there.
  check('an unambiguous url resolves across scopes — the beforeAll shape', () => {
    CURRENT_TEST = 'a test that never compiled anything';
    eq(entry(B, OTHER).text, '// nothing to do with shared\n', 'text');
    // the record was written earlier; what this asserts is that the WRITTEN
    // pairing came from the unambiguous fallback, which ran under case B's
    // scope for a url whose only text was noted there too. The third-scope
    // read below is the live half:
    const st = require(path.join(MALLOY, 'packages/malloy/dist/model/source-texts'));
    eq(st.sourceTextFor(OTHER), '// nothing to do with shared\n', 'live lookup');
  });

  // **And an AMBIGUOUS url under a foreign scope refuses.** Wrong-but-present
  // is the failure this whole file exists for; absent is honest.
  check('an ambiguous url under a foreign scope returns nothing, not a guess', () => {
    CURRENT_TEST = 'a test that never compiled anything';
    const st = require(path.join(MALLOY, 'packages/malloy/dist/model/source-texts'));
    eq(st.sourceTextFor(SHARED), undefined, 'live lookup');
  });

  process.stdout.write(`\nPOPULATION: ${recs.length} recorded case(s) over 2 compile(s), 2 scope(s)\n`);
  if (failures.length) {
    process.stdout.write(`FAILED: ${failures.length} of ${passed + failures.length}\n`);
    process.exit(1);
  }
  process.stdout.write(`${passed} of ${passed} source-pairing assertion(s) hold\n`);
  fs.rmSync(OUT, {recursive: true, force: true});
}

main();
