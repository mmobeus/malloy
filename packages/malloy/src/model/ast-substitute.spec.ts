/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * SPDX-License-Identifier: MIT
 */

/**
 * **The function layer says what the compile was given, and the registry's
 * door.**
 *
 * NOT PART OF MALLOY. Fork-only, like the module it tests; runs in the
 * `fork-only` jest project, not in `malloy-core`.
 *
 * `MALLOY_RUST_AST_FUNCTIONS=1` sends the host's registry as a CONTROL; unset
 * sends none and the crate resolves calls against its own. The probe says
 * which, and counts the compiles whose envelope named a disagreement
 * (`functionsFloor`), so a zero under the control is seen to be able to read
 * non-zero — a zero is only evidence if a non-zero was representable.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  functionsProbeFor,
  noteFunctionsFloor,
  markServed,
  restsOnServedModel,
  skippedMarker,
  sqlDefByKey,
  faultDeferredAtSetup,
  buildSchemas,
  serveNeed,
} from './ast-substitute';
import {sqlKey} from './sql_block';
import type * as AstSubstitute from './ast-substitute';

const VAR = 'MALLOY_RUST_AST_FUNCTIONS';

describe('the function table a compile is given, and the probe', () => {
  const saved = process.env[VAR];
  afterEach(() => {
    if (saved === undefined) delete process.env[VAR];
    else process.env[VAR] = saved;
  });

  test('unset: nothing is sent, and the probe says so', () => {
    delete process.env[VAR];
    const p = functionsProbeFor('duckdb');
    expect(p.sent).toBe('none');
    expect(p.liveKeys).toBe(0);
  });

  test('set: the host registry is sent as the control', () => {
    process.env[VAR] = '1';
    const p = functionsProbeFor('duckdb');
    expect(p.sent).toBe('host');
    // The host registry is real: well over a hundred keys, not an empty map
    // that would make the floor vacuous.
    expect(p.liveKeys).toBeGreaterThan(100);
  });

  test('a floor the crate names is counted, distinct, and representable', () => {
    process.env[VAR] = '1';
    const before = functionsProbeFor('duckdb');
    noteFunctionsFloor({functionsFloor: ['upper/1', 'upper/1', 'chr/1']});
    noteFunctionsFloor({});
    noteFunctionsFloor({functionsFloor: []});
    const p = functionsProbeFor('duckdb');
    expect(p.floorCompiles).toBe(before.floorCompiles + 1);
    expect(p.floor).toEqual(expect.arrayContaining(['upper/1', 'chr/1']));
    expect(p.floor.filter(k => k === 'upper/1')).toHaveLength(1);
  });
});

describe("restsOnServedModel — DIAG may not read upstream's verdict on the crate's own answer", () => {
  type Tr = {importedTranslators(): Tr[]};
  const tr = (imported: Tr[] = []): Tr => ({
    importedTranslators: () => imported,
  });

  test('a translation extending a SERVED model rests on it', () => {
    const t = tr();
    const served = {contents: {a: {}}};
    markServed(tr(), served);
    // the response is a shallow spread, so `contents` keeps its identity
    expect(restsOnServedModel(t, {...served})).toBe(true);
  });

  test('CONTROL: an unserved base, and a deep copy of a served one, do not', () => {
    const served = {contents: {a: {}}};
    markServed(tr(), served);
    expect(restsOnServedModel(tr(), {contents: {a: {}}})).toBe(false);
    expect(restsOnServedModel(tr(), JSON.parse(JSON.stringify(served)))).toBe(
      false
    );
    expect(restsOnServedModel(tr(), undefined)).toBe(false);
  });

  test('an import two levels down that the crate served is found', () => {
    const grandchild = tr();
    markServed(grandchild, {contents: {}});
    const parent = tr([tr([grandchild])]);
    expect(restsOnServedModel(parent, undefined)).toBe(true);
    expect(restsOnServedModel(tr([tr()]), undefined)).toBe(false);
  });
});

describe('skippedMarker — an answer that skipped a query has not judged it', () => {
  test('an answer with a skip is one marker error naming the first skip', () => {
    const m = skippedMarker({
      kind: 'answered',
      diagnostics: [],
      skips: ['source `s` matches with `~`', 'another'],
    });
    expect(m?.code).toBe('rust-diag-skipped');
    expect(m?.severity).toBe('error');
    expect(m?.message).toContain('2 queries skipped: source `s` matches');
  });

  test('CONTROL: an answer with no skip, and a rejection, have no marker', () => {
    expect(skippedMarker({kind: 'answered', diagnostics: []})).toBeUndefined();
    expect(
      skippedMarker({kind: 'answered', diagnostics: [], skips: []})
    ).toBeUndefined();
    expect(skippedMarker({kind: 'rejected', diagnostics: []})).toBeUndefined();
  });
});

describe("sqlDefByKey — a sqlSchema need is served by upstream's KEY when the text misses", () => {
  const inner = 'SELECT * FROM aTable';
  const outer = 'SELECT * FROM (SELECT * FROM aTable)';
  // A langtest\'s fake answerer: every request answered with the FIXED
  // statement in `selectStr`, keyed by the request it answered.
  const defs = [
    {
      type: 'sql_select',
      name: sqlKey('aConnection', inner),
      connection: 'aConnection',
      selectStr: inner,
    },
    {
      type: 'sql_select',
      name: sqlKey('aConnection', outer),
      connection: 'aConnection',
      selectStr: inner,
    },
  ];
  test('the outer request finds its def by key though no def carries its text', () => {
    const def = sqlDefByKey(defs, 'aConnection', outer);
    expect(def).toBe(defs[1]);
  });
  test('CONTROL: a request whose key matches no def is undefined, so the need stalls', () => {
    expect(sqlDefByKey(defs, 'aConnection', 'SELECT 1')).toBeUndefined();
    expect(sqlDefByKey(defs, 'otherConnection', outer)).toBeUndefined();
  });
});

describe('a table need is answered under the name the text wrote', () => {
  const def = (connection: string, column: string) => ({
    type: 'table',
    name: `${connection}:t`,
    dialect: 'duckdb',
    tablePath: 't',
    connection,
    fields: [{name: column, type: 'number', numberType: 'integer'}],
  });
  const alias = (connection: string) => ({
    connection,
    path: 't',
    answeredBy: 'real',
    tablePath: 't',
  });
  // What the seam hands the crate for `connection.table('t')`, given the zone.
  const answer = (
    connection: string,
    zone: Partial<AstSubstitute.LiveInputs>,
    asked: string[] = []
  ): unknown => {
    const live = {
      sourceURL: 'file:///z/root.malloy',
      src: '',
      tableDefs: [],
      sqlDefs: [],
      dialects: {},
      siblings: {},
      ...zone,
    } as AstSubstitute.LiveInputs;
    const {schemas} = buildSchemas(live);
    for (const c of [...asked, connection]) {
      serveNeed(
        {kind: 'tableSchema', connection: c, path: 't'},
        schemas,
        {},
        live
      );
    }
    const tables = schemas['tables'] as Record<string, Record<string, unknown>>;
    return tables[connection]['t'];
  };
  const real = def('real', 'x');
  const conn = def('conn', 'x');
  const conn2 = def('conn2', 'y');

  test('Z0: an alias is answered with the def its connection returned', () => {
    expect(answer('al', {tableDefs: [real], tableAliases: [alias('al')]})).toBe(
      real
    );
  });
  test('Z1: an alias beside another connection holding the path', () => {
    const zone = {tableDefs: [real, conn2], tableAliases: [alias('al')]};
    expect(answer('al', zone)).toBe(real);
    expect(answer('conn2', zone)).toBe(conn2);
  });
  test('Z5: two aliases of one connection, the second asked after the first was served', () => {
    const zone = {
      tableDefs: [real],
      tableAliases: [alias('al'), alias('al2')],
    };
    expect(answer('al2', zone, ['al'])).toBe(real);
  });
  test('Z2: a fetch that FAILED is its own message, though another connection holds the path', () => {
    expect(
      answer('conn2', {tableDefs: [conn], tableErrors: {'conn2:t': 'boom'}})
    ).toEqual({error: 'boom'});
  });
  test('CONTROL Z3: a failed fetch alone', () => {
    expect(answer('conn2', {tableErrors: {'conn2:t': 'boom'}})).toEqual({
      error: 'boom',
    });
  });
  test('CONTROL Z4: two connections, each its own table', () => {
    const zone = {tableDefs: [conn, conn2]};
    expect(answer('conn', zone)).toBe(conn);
    expect(answer('conn2', zone)).toBe(conn2);
  });
  test('a recording made before `tableAliases` is still served its alias, once and twice', () => {
    expect(answer('al', {tableDefs: [real]})).toBe(real);
    expect(answer('al2', {tableDefs: [real]}, ['al'])).toBe(real);
  });
  test('CONTROL: a live translation that names its aliases answers no name it did not hold', () => {
    expect(
      answer('other', {tableDefs: [real], tableAliases: [alias('al')]})
    ).toEqual({error: 'import reference failure'});
  });
});

describe('a sql need is answered by its key, and a failure first', () => {
  const SEL = 'select 1 as x';
  const def = (asked: string, connection: string, column: string) => ({
    type: 'sql_select',
    name: sqlKey(asked, SEL),
    dialect: 'duckdb',
    connection,
    selectStr: SEL,
    fields: [{name: column, type: 'number', numberType: 'integer'}],
  });
  const answer = (
    connection: string,
    zone: Partial<AstSubstitute.LiveInputs>,
    asked: string[] = []
  ): unknown => {
    const live = {
      sourceURL: 'file:///z/root.malloy',
      src: '',
      tableDefs: [],
      sqlDefs: [],
      dialects: {},
      siblings: {},
      ...zone,
    } as AstSubstitute.LiveInputs;
    const {schemas} = buildSchemas(live);
    let served = false;
    for (const c of [...asked, connection]) {
      served = serveNeed(
        {kind: 'sqlSchema', connection: c, selectStr: SEL},
        schemas,
        {},
        live
      );
    }
    const sql = schemas['sql'] as Record<string, Record<string, unknown>>;
    return served ? sql[connection][SEL] : undefined;
  };
  const conn = def('conn', 'conn', 'x');
  const conn2 = def('conn2', 'conn2', 'y');
  const al = def('al', 'real', 'x');
  const al2 = def('al2', 'real', 'x');

  test('S1: a fetch that FAILED is its own message, though another connection holds the text', () => {
    expect(
      answer('conn2', {
        sqlDefs: [conn],
        sqlErrors: {[sqlKey('conn2', SEL)]: 'boom'},
      })
    ).toEqual({error: 'boom'});
  });
  test('CONTROL S0: a failed fetch alone', () => {
    expect(
      answer('conn2', {sqlErrors: {[sqlKey('conn2', SEL)]: 'boom'}})
    ).toEqual({error: 'boom'});
  });
  test('CONTROL S2: two connections, each its own source', () => {
    expect(answer('conn', {sqlDefs: [conn, conn2]})).toBe(conn);
    expect(answer('conn2', {sqlDefs: [conn, conn2]})).toBe(conn2);
  });
  test('S3: two aliases of one connection are each served the def its key names', () => {
    expect(answer('al', {sqlDefs: [al, al2]})).toBe(al);
    expect(answer('al2', {sqlDefs: [al, al2]}, ['al'])).toBe(al2);
  });
});

describe('faultDeferredAtSetup — a throw fault waits for a test', () => {
  test('inside jest with no test running (collection / setup): deferred', () => {
    expect(faultDeferredAtSetup({currentTestName: undefined})).toBe(true);
  });
  test('inside a running test: applied', () => {
    expect(faultDeferredAtSetup({currentTestName: 'x'})).toBe(false);
    // and this very test is one: jest's own state names it
    expect(faultDeferredAtSetup(expect.getState())).toBe(false);
  });
  test('CONTROL: outside jest (no expect at all): applied, as before', () => {
    expect(faultDeferredAtSetup(undefined)).toBe(false);
  });
});

/**
 * **THE TWO PATHS INTO `astContents` SEND THE SAME INPUTS.**
 *
 * `crateAnswer` (the replay path, fed from the translator's zones) and
 * `driveCompile` (the drive, fed from the host's fetchers) are two call sites
 * on one crate. An input one site omits — an `extendingRegistry`, a `closure`,
 * a flag — puts it BEHIND the other on `contents`, `sourceRegistry` and
 * `modelAnnotations` while both can still read green under STRICT. So this
 * diffs the KEYS each site sends — the schemas object, the provenance object
 * and its `options` — and names the ones that are legitimately one-sided, so a
 * legitimate difference is declared rather than tolerated.
 *
 * A fake wasm module records what it was handed; nothing here needs the crate.
 */
describe('the replay path and the drive send astContents the same inputs', () => {
  /** Keys one side may send and the other not, each with its reason. */
  const ONE_SIDED = {
    // the drive resolves each import it fetches and hands the crate the
    // resolved url; the replay's zones are already keyed by resolved url.
    // The drive is the host's own loop, whose imports compile over no base,
    // and says so over any base; the replay says so only where an import is
    // in the tree, so a recorded input with none is not re-keyed
    drive: ['schemas.siblingUrls', 'schemas.importsAlone'],
    // a fragment parsed under another grammar rule reaches the replay only;
    // the drive compiles documents
    replay: ['options.rootRule'],
  };
  type Call = {
    dialect: string;
    schemas: Record<string, unknown>;
    provenance: Record<string, unknown>;
  };
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  let calls: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-twin-'));
    calls = path.join(dir, 'calls.jsonl');
    fs.writeFileSync(
      path.join(dir, 'index.js'),
      `const fs = require('fs');
       module.exports = {
         astContents(src, dialect, schemasJson, siblingsJson, extendingJson, provenanceJson) {
           fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({dialect, schemas: JSON.parse(schemasJson), provenance: JSON.parse(provenanceJson)}) + '\\n');
           return JSON.stringify({ok: {}, exports: [], sourceRegistry: {}, queryList: [], modelAnnotations: {}, givens: {}});
         },
       };`
    );
    for (const k of [
      'MALLOY_RUST_AST',
      'MALLOY_RUST_AST_PATH',
      'MALLOY_RUST_AST_DRIVE',
      'MALLOY_RUST_AST_STATS',
      'MALLOY_RUST_AST_STRICT',
    ]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env['MALLOY_RUST_AST'] = '1';
    process.env['MALLOY_RUST_AST_PATH'] = dir;
    process.env['MALLOY_RUST_AST_DRIVE'] = '1';
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const URL_ = 'internal://twin/model.malloy';
  const BASE = 'internal://twin/base.malloy';
  const SRC = 'source: x is conn.table("t") extend { measure: n is count() }\n';
  const extending = {
    modelID: BASE,
    contents: {
      b: {
        type: 'table',
        name: 'b',
        as: 'b',
        tablePath: 't',
        connection: 'conn',
        dialect: 'duckdb',
        fields: [],
        sourceID: `b@${BASE}`,
      },
    },
    exports: ['b'],
    modelAnnotations: {[BASE]: {inheritsFrom: [], ownNotes: {}}},
  };

  /** Both paths, one compile each, on a fresh module so `load()` reads the fake. */
  async function bothPaths(
    withBase: boolean
  ): Promise<{replay: Call; drive: Call}> {
    fs.writeFileSync(calls, '');
    let mod: typeof AstSubstitute | undefined;
    jest.isolateModules(() => {
      mod = require('./ast-substitute');
    });
    if (!mod) throw new Error('module');
    const ext = withBase ? extending : undefined;
    const replay = mod.crateAnswer({
      sourceURL: URL_,
      src: SRC,
      tableDefs: [],
      sqlDefs: [],
      dialects: {conn: 'duckdb'},
      siblings: {},
      extending: ext,
      extendingExports: ext?.exports,
      extendingRegistry: ext ? [`b@${BASE}`] : undefined,
      extendingAnnotations: ext?.modelAnnotations,
      closure: [{url: URL_, text: SRC, inheritsFrom: withBase ? [BASE] : []}],
      baseUrl: withBase ? BASE : undefined,
      isRoot: true,
      options: {
        restrictedMode: false,
        compilerFlags: [],
        experimentalDialects: [],
        importBaseURL: 'internal://twin/',
      },
    });
    expect(replay.kind).toBe('answered');
    const drive = await mod.driveCompile({
      url: URL_,
      src: SRC,
      importBaseURL: 'internal://twin/',
      extending: ext,
      restrictedMode: false,
      host: {
        readURL: async () => '',
        dialectOf: async () => 'duckdb',
        fetchTable: async () => undefined,
        fetchSQL: async () => undefined,
      },
    });
    expect(drive?.kind).toBe('answered');
    const lines = fs
      .readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as Call);
    expect(lines).toHaveLength(2);
    return {replay: lines[0], drive: lines[1]};
  }

  function keysOf(c: Call): Set<string> {
    const out = new Set<string>();
    for (const k of Object.keys(c.schemas)) out.add(`schemas.${k}`);
    for (const k of Object.keys(c.provenance)) {
      if (c.provenance[k] === null || c.provenance[k] === undefined) continue;
      out.add(`provenance.${k}`);
    }
    const opt = (c.provenance['options'] ?? {}) as Record<string, unknown>;
    for (const k of Object.keys(opt)) out.add(`options.${k}`);
    return out;
  }
  function onlyIn(a: Set<string>, b: Set<string>, allowed: string[]): string[] {
    return [...a].filter(k => !b.has(k) && !allowed.includes(k)).sort();
  }

  test('extending a base: every key one side sends, the other sends too — the declared one-sided keys aside', async () => {
    const {replay, drive} = await bothPaths(true);
    const r = keysOf(replay),
      d = keysOf(drive);
    expect({
      replayOnly: onlyIn(r, d, ONE_SIDED.replay),
      driveOnly: onlyIn(d, r, ONE_SIDED.drive),
    }).toEqual({replayOnly: [], driveOnly: []});
    // and `extendingRegistry` and `closure` carry the SAME value
    expect(drive.schemas['extendingRegistry']).toEqual(
      replay.schemas['extendingRegistry']
    );
    expect(drive.provenance['closure']).toEqual(replay.provenance['closure']);
    // and the compile DIALECT is derived the same way on both paths
    expect(drive.dialect).toBe(replay.dialect);
    expect(
      (drive.provenance['options'] as Record<string, unknown>)['importBaseURL']
    ).toBe('internal://twin/');
  });

  test('CONTROL: with no base, neither side sends an extending key, and the diff can still see a planted one', async () => {
    const {replay, drive} = await bothPaths(false);
    const r = keysOf(replay),
      d = keysOf(drive);
    expect([...r].filter(k => k.startsWith('schemas.extending'))).toEqual([]);
    expect([...d].filter(k => k.startsWith('schemas.extending'))).toEqual([]);
    expect(onlyIn(r, d, ONE_SIDED.replay)).toEqual([]);
    expect(onlyIn(d, r, ONE_SIDED.drive)).toEqual([]);
    // the instrument sees a one-sided key: plant one and it is named
    d.add('schemas.planted');
    expect(onlyIn(d, r, ONE_SIDED.drive)).toEqual(['schemas.planted']);
  });

  test('a root declared a FIXTURE root is served from the zones under STRICT; an undeclared one is the control (item 19)', () => {
    let mod: typeof AstSubstitute | undefined;
    jest.isolateModules(() => {
      mod = require('./ast-substitute');
    });
    if (!mod) throw new Error('module');
    process.env['MALLOY_RUST_AST_STRICT'] = '1';
    try {
      const upstream = {
        contents: {},
        exports: [],
        sourceRegistry: {},
        queryList: [],
        modelAnnotations: {},
        givens: {},
      };
      const fixture = {}; // stands for a TestTranslator
      const live = (root: object) => ({
        sourceURL: 'internal://twin/fixture.malloy',
        src: 'source: x is conn.table("t")\n',
        tableDefs: [],
        sqlDefs: [],
        dialects: {conn: 'duckdb'},
        siblings: {},
        extending: undefined,
        closure: [],
        isRoot: true,
        rootObject: root,
      });
      mod.noteFixtureDriven(fixture);
      expect(() => mod!.astSubstitute(upstream, live(fixture))).not.toThrow();
      expect(mod.stats().drive.fixtureDriven).toBe(1);
      expect(mod.stats().drive.rootFallback).toBe(0);
      // CONTROL: another root object, undeclared, is the driver having fallen back
      expect(() => mod!.astSubstitute(upstream, live({}))).toThrow(
        /silently fell back/
      );
      expect(mod.stats().drive.rootFallback).toBe(1);
    } finally {
      delete process.env['MALLOY_RUST_AST_STRICT'];
    }
  });

  test('a declared-undriven url excuses ONE root compile, not every later one', () => {
    let mod: typeof AstSubstitute | undefined;
    jest.isolateModules(() => {
      mod = require('./ast-substitute');
    });
    if (!mod) throw new Error('module');
    process.env['MALLOY_RUST_AST_STRICT'] = '1';
    try {
      const url = 'internal://twin/declared.malloy';
      const upstream = {
        contents: {},
        exports: [],
        sourceRegistry: {},
        queryList: [],
        modelAnnotations: {},
        givens: {},
      };
      const live = () => ({
        sourceURL: url,
        src: 'source: x is conn.table("t")\n',
        tableDefs: [],
        sqlDefs: [],
        dialects: {conn: 'duckdb'},
        siblings: {},
        extending: undefined,
        closure: [],
        isRoot: true,
      });
      mod.noteNotDriven(url);
      expect(mod.stats().drive.notDriven).toBe(1);
      // the declared compile: answered from the live zones, not red
      expect(() => mod!.astSubstitute(upstream, live())).not.toThrow();
      expect(mod.stats().drive.rootFallback).toBe(0);
      // the NEXT root compile of the same url was never declared: the control fires
      expect(() => mod!.astSubstitute(upstream, live())).toThrow(
        /silently fell back/
      );
      expect(mod.stats().drive.rootFallback).toBe(1);
    } finally {
      delete process.env['MALLOY_RUST_AST_STRICT'];
    }
  });
});
