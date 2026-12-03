#!/usr/bin/env node
/*
 * The recorded closure EDGE KIND, and the one control that can refute it.
 *
 *     node recorders/selftest_extend_edges.js <path-to-malloy>
 *
 * # What is being recorded, and why it needed recording
 *
 * `compare_upstream_ir.js:closureBases()` decides which recorded closure
 * entries to feed the crate as `extending`. Deciding by regex over the model's
 * own text, such as
 *
 *     const imported = [...m.text.matchAll(/^\s*import\s+"([^"]*)"/gm)]
 *
 * reads `import "x"` and not `import { a } from "x"`, so a braced import has its
 * IMPORTED file fed back in as an extend base. That is exactly the failure the
 * oracle's own comment says it prevents, reached by the one spelling the regex
 * cannot read.
 *
 * `ModelAnnotationEntry.inheritsFrom` has the answer. The fork's `closureOf()`
 * records it as `edge: 'extend' | 'import'` rather than flattening it away.
 *
 * # THE CONTROL, and it is the whole reason this file exists
 *
 * `closureOf`'s own docstring names the hazard that kills the naive version:
 *
 *   > `allSources()` is process-global and first-write-wins by design, so in a
 *   > jest worker it accumulates every text of every test that ran before this
 *   > one. **A superset is not a closure.**
 *
 * `ModelID` is the translator's `sourceURL`. So the tempting spelling --
 * *remember that `base.malloy` is an extend base* -- is a **node**-keyed note,
 * and in one jest worker the same url can be an extend base in one compile and
 * an ordinary `import` in the next. A node-keyed note would mark it `extend`
 * forever after, and nothing downstream could tell.
 *
 * **Case B is that exact sequence, in one process**, and it is the acceptance
 * test for the design rather than for the code: a node-keyed registry FAILS it,
 * the edge-keyed one passes. Keying the note on the base alone makes case B
 * report `extend` where it must report `import`.
 *
 * # Why `api/stateless` and not a runtime
 *
 * It needs no connection and no database: `compiler_needs.table_schemas`
 * pre-supplies the schema, which is the same path `stateless.spec.ts` uses for
 * its own 26 tests -- including a `extend_model_url: 'file:///m/base.malloy'` case
 * this one is shaped after. Two compiles, one process, no I/O but the corpus.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MALLOY = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : require('./lib/fork').forkPath();
if (!MALLOY) {
  process.stderr.write('usage: node recorders/selftest_extend_edges.js <path-to-malloy>\n');
  process.exit(2);
}

/** The temp corpus root, set BEFORE the package is required. */
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-edges-'));
process.env['MALLOY_QUERY_CORPUS'] = OUT;

const api = require(path.join(MALLOY, 'packages/malloy/dist/api/stateless'));

const SCHEMA = {
  connection_name: 'connection',
  name: 'flights',
  schema: {fields: [{kind: 'dimension', name: 'carrier', type: {kind: 'string_type'}}]},
};
const CONNECTIONS = [{name: 'connection', dialect: 'duckdb'}];
const BASE_URL = 'file:///m/base.malloy';
const OTHER = 'file:///m/other.malloy';
/**
 * **Path-shaped urls, and the trailing slash is why.** `file://base.malloy`
 * parses as a HOST, and WHATWG normalisation turns it into
 * `file://base.malloy/` -- so the `import` asks for a url the supplied file is
 * not keyed under and the compile stalls asking for it, with no error logged.
 * The same normalisation is why `closureAnswers` ignores a trailing slash.
 */
const BASE = {
  url: 'file:///m/base.malloy',
  contents: "source: flights_base is connection.table('flights')",
};

/**
 * Case A -- `base.malloy` arrives as an EXTEND base.
 *
 * `compileQuery` wraps the query in its own `internal://query/<uuid>` model and
 * passes `model_url` as that wrapper's EXTEND base (`core.ts:598`) -- so the
 * recorded model is the query and `base.malloy` is its extend predecessor.
 * That is the same shape `closureOf`'s docstring probed on
 * `api/stateless.spec.ts`, where **16 of 17 recorded cases** carry a `contents`
 * key their own recorded text never declares.
 *
 * Nothing in the query's TEXT says `base.malloy` is a base. That is the point:
 * an extend base is supplied by the caller, so no regex over the text could
 * ever have seen this edge, and position could not have carried it either.
 */
const CASE_A = {
  query_malloy: 'run: flights_base -> { group_by: carrier }',
  model_url: 'file:///m/base.malloy',
  compiler_needs: {
    table_schemas: [SCHEMA],
    files: [BASE],
    connections: CONNECTIONS,
  },
};

/**
 * Case B -- the SAME url, the SAME process, arriving as a plain IMPORT.
 *
 * The query extends `other.malloy` and *imports* `base.malloy`, so one closure
 * carries both edge kinds and `base.malloy` has swapped roles since case A.
 *
 * **Braced deliberately.** `import { x } from "y"` is the form a regex over
 * the text cannot read, so a fallback that quietly kept the regex would pass
 * case A and fail here.
 */
const CASE_B = {
  query_malloy:
    'import { flights_base } from "file:///m/base.malloy"\n' +
    'run: flights_base -> { group_by: carrier }',
  model_url: 'file:///m/other.malloy',
  compiler_needs: {
    table_schemas: [SCHEMA],
    files: [BASE, {url: 'file:///m/other.malloy', contents: '// nothing to do with base\n'}],
    connections: CONNECTIONS,
  },
};

/** Every record the compile wrote, across every shard in the temp root. */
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
  if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

function main() {
  const a = api.compileQuery(CASE_A);
  const b = api.compileQuery(CASE_B);
  for (const [name, r] of [['A', a], ['B', b]]) {
    const logs = (r.logs || []).filter(l => l.severity === 'error');
    if (logs.length) {
      process.stderr.write(`case ${name} did not compile: ${JSON.stringify(logs)}\n`);
      process.exit(1);
    }
  }

  const recs = recordsIn(OUT);
  // **Told apart by `other.malloy`, not by the query url**, which carries a
  // fresh uuid per call and is therefore unquotable from outside the process.
  // Case B is the one whose closure names it; case A is the one that does not.
  // Both name `base.malloy` -- that is the whole point of the pair.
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

  // ---- the ordering invariant `closureBases` throws on, asserted here too ----
  //
  // **`self` is read off the closure, not off `model.modelID`.** The recorder
  // canonicalises per-run uuids inside the model before hashing it -- the
  // recorded `modelAnnotations` says `internal://query/<uuid-0>` -- so the
  // record cannot be asked what its own url was. The last closure entry is the
  // model, which is the invariant `closureBases` throws on, so it is the one
  // spelling available to both.
  const selfOf = c => c.closure[c.closure.length - 1];

  check('the recorded model is the LAST closure entry, and it is the query', () => {
    for (const [n, c] of [['A', A], ['B', B]]) {
      const last = selfOf(c).url;
      if (!last.startsWith('internal://query/')) {
        throw new Error(`case ${n}: last entry is ${last}, not the query wrapper`);
      }
    }
  });

  check('A: the extend base is marked `extend`', () => {
    eq(entry(A, BASE_URL).edge, 'extend', 'edge');
  });

  check('A: the extend base is on the extend CHAIN', () => {
    eq(entry(A, BASE_URL).extendChain, true, 'extendChain');
  });

  // **The control.** Same url, same process, second compile. A note keyed on
  // the BASE alone answers `extend` here and is wrong; the edge-keyed one
  // answers `import`.
  check('B: the SAME url, imported this time, is marked `import`', () => {
    eq(entry(B, BASE_URL).edge, 'import', 'edge');
  });

  check('B: an imported base is NOT on the extend chain', () => {
    eq(entry(B, BASE_URL).extendChain, undefined, 'extendChain');
  });

  check('B: and its real extend base still is', () => {
    eq(entry(B, OTHER).edge, 'extend', 'edge');
    eq(entry(B, OTHER).extendChain, true, 'extendChain');
  });

  // **The two together are the control; either alone is an example.** A global
  // note passes A and fails B. A note cleared after every compile fails A if A
  // ran second. Only a note keyed on the EDGE answers both.
  check('the two cases disagree about the same url', () => {
    const ea = entry(A, BASE_URL).edge;
    const eb = entry(B, BASE_URL).edge;
    if (ea === eb) {
      throw new Error(
        `both compiles report \`${ea}\` for ${BASE_URL} -- the note is ` +
          'keyed on the model, not the edge, and cannot tell the two apart'
      );
    }
  });

  check('the model itself never carries an edge kind', () => {
    eq(selfOf(A).edge, undefined, 'A self.edge');
    eq(selfOf(B).edge, undefined, 'B self.edge');
    eq(selfOf(A).extendChain, undefined, 'A self.extendChain');
  });

  // **Both kinds in ONE closure**, which is the shape a flat list destroys
  // and the reason a per-entry field was needed rather than a per-model flag.
  check('B carries both edge kinds in one closure', () => {
    const kinds = B.closure.map(e => e.edge).filter(Boolean).sort();
    eq(kinds.join(','), 'extend,import', 'edge kinds');
  });

  process.stdout.write(`\nPOPULATION: ${recs.length} recorded case(s) over 2 compile(s)\n`);
  if (failures.length) {
    process.stdout.write(`FAILED: ${failures.length} of ${passed + failures.length}\n`);
    process.exit(1);
  }
  process.stdout.write(`${passed} of ${passed} closure-edge assertion(s) hold\n`);
  fs.rmSync(OUT, {recursive: true, force: true});
}

main();
