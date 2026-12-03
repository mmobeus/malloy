/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * NOT PART OF MALLOY. Fork-only, like the hook it tests.
 *
 * **An IMPORTED module never becomes a `Model`.** `queryRecorder.noteModel`'s
 * two upstream hooks are the `Model` constructor and the stateless API's
 * `result.final`; `Model` is a RUNTIME object, and a module reached by `import`
 * is compiled by the TRANSLATOR without ever becoming one. So neither hook
 * sees the terminal `ModelDef` for an imported url, and the corpus would
 * record only a PREFIX of that model's declarations — invisible to `exact`,
 * which walks the RECORD's keys.
 *
 * `compile.ts` therefore calls `noteModel` inside the loop that caches each
 * newly translated dependency. **This file asserts that call**, so deleting
 * the line goes red:
 *
 * ```text
 *   noteModel fires once for the IMPORTING url
 *   ...and once per dependency, with the imported file's own contents
 * ```
 *
 * **Every assertion here has its near-miss beside it**, the way
 * `answer-recorder.spec.ts` pairs them: the hook must fire for the imported
 * url, AND a model with no imports must not manufacture a dependency call.
 * Without the second, `toHaveBeenCalled()` is satisfied by any compile at all.
 */

import {TestTranslator} from '../../lang/test/test-translator';
import * as queryRecorder from '../../model/query-recorder';
import {Malloy} from './compile';
import {hasPersistWalk} from '../../model/persist_utils';

const BASE = 'internal://test/langtests/base.malloy';

/** A translator whose import has already been resolved — the `parse` door into
 *  `Malloy.compile`, so no connection, urlReader or database is needed. */
function translatedWithImport(): TestTranslator {
  const t = new TestTranslator(`
    import "base.malloy"
    source: user_src is base_src extend { dimension: two is 1 + 1 }
  `);
  t.update({
    urls: {
      [BASE]: `
        source: base_src is _db_.table('aTable')
        source: base_other is _db_.table('malloytest.carriers')
      `,
    },
  });
  const result = t.translate();
  if (!result.modelDef) {
    throw new Error(`base fixture did not translate: ${t.prettyErrors()}`);
  }
  return t;
}

function translatedWithoutImport(): TestTranslator {
  const t = new TestTranslator("source: solo is _db_.table('aTable')");
  const result = t.translate();
  if (!result.modelDef) {
    throw new Error(`solo fixture did not translate: ${t.prettyErrors()}`);
  }
  return t;
}

async function compileWith(t: TestTranslator) {
  return Malloy.compile({
    // `_invalidationKey` is supplied so nothing reaches for a urlReader.
    parse: {_translator: t, _invalidationKey: {type: 'timestamp', value: 0}},
  } as unknown as Parameters<typeof Malloy.compile>[0]);
}

describe('the terminal-model hook', () => {
  let spy: jest.SpyInstance;

  beforeEach(() => {
    spy = jest.spyOn(queryRecorder, 'noteModel').mockImplementation(() => {});
  });

  afterEach(() => {
    spy.mockRestore();
  });

  /**
   * **The premise the hook rests on, which `terminalOr`'s docstring denies.**
   * That docstring reads *"a `modelID` is not unique per translation — an
   * `import` builds a `Model` for the imported file too"*. The first half is
   * true and the second is false on this path; this test is the second half.
   *
   * It is asserted at the TRANSLATOR rather than through the recorder because
   * that is where the claim lives: the imported module's terminal `ModelDef` is
   * reachable, under its own url, with its own declarations.
   */
  test('the imported module is a newly translated dependency, with its OWN contents', () => {
    const t = translatedWithImport();
    const deps = t.newlyTranslatedDependencies();
    expect(deps.map(d => d.url)).toEqual([BASE]);
    const keys = Object.keys(deps[0].modelDef.contents);
    expect(keys).toEqual(expect.arrayContaining(['base_src', 'base_other']));
    // **THE DISCRIMINATOR IS THE ABSENCE, and containment alone is not one.**
    // An `import` flows the imported sources INTO the importing model, so
    // `base_src` is in both and a witness drawn from it cannot tell *the
    // imported file's model* from *the importing one*. A witness must come
    // from a population where the rival hypotheses DISAGREE.
    // `user_src` is declared only by the importing file.
    expect(keys).not.toContain('user_src');
    expect(Object.keys(t.translate().modelDef!.contents)).toContain('user_src');
  });

  /** The near-miss: no import, no dependency. Without this the test above is
   *  satisfied by a translator that reports every model as a dependency. */
  test('  a model with no import has NO dependency  <- the control', () => {
    expect(translatedWithoutImport().newlyTranslatedDependencies()).toEqual([]);
  });

  /**
   * **The hook itself.** This is the assertion that goes red if
   * `queryRecorder.noteModel(m.modelDef)` is deleted from `compile.ts`'s
   * dependency loop.
   */
  test('compile calls noteModel for the IMPORTED url, not only the importing one', async () => {
    await compileWith(translatedWithImport());
    const noted = spy.mock.calls.map(c => (c[0] as {modelID?: string})?.modelID);
    expect(noted).toContain(BASE);
  });

  /**
   * **And with the imported file's COMPLETE declarations**, which is the whole
   * point — a stash keyed to a url that holds a PREFIX is the defect, not a
   * fix for it.
   */
  test('  ...and the noted ModelDef carries every source the imported file declares', async () => {
    await compileWith(translatedWithImport());
    const forBase = spy.mock.calls
      .map(c => c[0] as {modelID?: string; contents?: Record<string, unknown>})
      .find(m => m?.modelID === BASE);
    expect(forBase).toBeDefined();
    const keys = Object.keys(forBase!.contents!);
    expect(keys).toEqual(expect.arrayContaining(['base_src', 'base_other']));
    // The same discriminator as above: what is noted for the BASE url is the
    // imported file's model, not the importing one wearing its url.
    expect(keys).not.toContain('user_src');
  });

  /**
   * The near-miss for the hook. **A compile with no import must produce no
   * dependency call at all** — otherwise `toContain(BASE)` above is passing on
   * a loop that fires for everything, and a deletion would still be invisible.
   */
  test('  a compile with no import notes no dependency  <- the control', async () => {
    await compileWith(translatedWithoutImport());
    const noted = spy.mock.calls.map(c => (c[0] as {modelID?: string})?.modelID);
    expect(noted).not.toContain(BASE);
  });
});

/**
 * **`persistWalk` on a REPLAYED record.**
 *
 * `isPersistent` writes `persist` into a registry entry as a lazy cache, and
 * the flag saying a walk happened is a fact about the host's call sequence that
 * the model text cannot yield. A `WeakSet` of walked ModelDefs would **lose
 * every `rewritten` record**: a replay writes the TERMINAL model, which is not
 * the object `getBuildPlan()` walked.
 *
 * **The COPY case is the control**, and it is the one an object-identity
 * implementation cannot pass — `parse-malloy.ts` shallow-copies a ModelDef
 * for every newly translated dependency, and `import-statement.ts` shares
 * registry VALUE objects between the importing and imported models.
 */
describe('hasPersistWalk', () => {
  const walked = () => ({
    sourceRegistry: {
      'a@u': {entry: {type: 'source_registry_reference', name: 'a'}, persist: false},
      'b@u': {entry: {type: 'source_registry_reference', name: 'b'}},
    },
  });
  const unwalked = () => ({
    sourceRegistry: {
      'a@u': {entry: {type: 'source_registry_reference', name: 'a'}},
    },
  });

  test('a registry a walk reached reports true', () => {
    expect(hasPersistWalk(walked())).toBe(true);
  });

  test('  a registry with no persist key reports false  <- the control', () => {
    expect(hasPersistWalk(unwalked())).toBe(false);
  });

  test('  `persist: false` counts — the VALUE is not the question', () => {
    // A walked registry entry can hold `persist: false`. An implementation
    // testing truthiness rather than definedness reads it as unwalked.
    const only = {sourceRegistry: {'a@u': {entry: {}, persist: false}}};
    expect(hasPersistWalk(only)).toBe(true);
  });

  /**
   * **THE CONTROL THAT DECIDES THE IMPLEMENTATION.** A `WeakSet` keyed on the
   * ModelDef passes every test above and fails this one: the copy is what the
   * recorder ends up holding.
   */
  test('  a SHALLOW COPY of a walked model still reports true  <- the control the WeakSet failed', () => {
    const original = walked();
    const copy = {...original, references: [], imports: []};
    expect(hasPersistWalk(copy)).toBe(true);
  });

  test('  a model with no registry at all is false, not a throw', () => {
    expect(hasPersistWalk({})).toBe(false);
    expect(hasPersistWalk(undefined)).toBe(false);
    expect(hasPersistWalk(null)).toBe(false);
  });
});
