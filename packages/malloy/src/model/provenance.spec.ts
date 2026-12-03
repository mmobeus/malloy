/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * SPDX-License-Identifier: MIT
 */

/**
 * **The guard for the provenance invariant.**
 *
 * NOT PART OF MALLOY. Fork-only, like the module it tests. Runs in the
 * `fork-only` jest project, NOT in `malloy-core`, so it is not counted among
 * Malloy's own tests.
 *
 * Every recorder must spell provenance the same way, because a resync sweep
 * (`tools/resync_sweep.js`) compares provenance across corpora.
 * `provenance.ts` is the single spelling; these tests pin its behaviour, so a
 * divergence is a red test.
 */

import {
  entityTextId,
  provenanceFor,
  provenanceRunner,
  provenanceSpec,
  provenanceTest,
} from './provenance';

describe('entityTextId', () => {
  test('a sql source is named by a hash of its TEXT', () => {
    const id = entityTextId({selectStr: 'SELECT 1 as v'});
    expect(id).toMatch(/^sql:[0-9a-f]{10}$/);
    // Same text, same id — it is a function of the source and nothing else.
    expect(entityTextId({selectStr: 'SELECT 1 as v'})).toBe(id);
    expect(entityTextId({selectStr: 'SELECT 2 as v'})).not.toBe(id);
  });

  test('a table source is named by its path, unhashed', () => {
    expect(entityTextId({tablePath: 'malloytest.flights'})).toBe('table:malloytest.flights');
  });

  test('a query source FOLLOWS structRef — the branch the two copies disagreed on', () => {
    // This is the exact shape that produced `qsrc(table:aTable)` in one recorder
    // and `struct:query_source:QuerySource-<uuid-0>` in the other.
    const def = {
      type: 'query_source',
      name: 'QuerySource-<uuid-0>',
      query: {structRef: {tablePath: 'aTable'}},
    };
    expect(entityTextId(def)).toBe('qsrc(table:aTable)');
  });

  test('a structural name says so rather than pretending to be source text', () => {
    expect(entityTextId({type: 'struct_def', name: '__stage0'})).toBe('struct:struct_def:__stage0');
    // A query source whose inner is ALSO structural does not become `qsrc(...)`:
    // wrapping a structural name adds no information.
    expect(entityTextId({type: 'query_source', name: 'q', query: {structRef: {type: 't', name: 'n'}}})).toBe(
      'struct:query_source:q'
    );
  });

  test('recursion is BOUNDED — a cyclic IR must not spin', () => {
    const cyclic: {type: string; name: string; query: {structRef: unknown}} = {
      type: 'query_source',
      name: 'loop',
      query: {structRef: null},
    };
    cyclic.query.structRef = cyclic;
    expect(() => entityTextId(cyclic)).not.toThrow();
    expect(entityTextId(cyclic)).toBe('struct:query_source:loop');
  });

  test('a null or undefined def is named, not thrown on', () => {
    expect(entityTextId(null)).toBe('struct:?:?');
    expect(entityTextId(undefined)).toBe('struct:?:?');
  });
});

describe('the globals half', () => {
  const saved = process.env['MALLOY_CORPUS_SOURCE'];
  afterEach(() => {
    if (saved === undefined) delete process.env['MALLOY_CORPUS_SOURCE'];
    else process.env['MALLOY_CORPUS_SOURCE'] = saved;
  });

  test('MALLOY_CORPUS_SOURCE wins over the jest path, and names the runner', () => {
    process.env['MALLOY_CORPUS_SOURCE'] = 'corpus/nested/any/x.malloy';
    expect(provenanceSpec()).toBe('corpus/nested/any/x.malloy');
    expect(provenanceRunner()).toBe('run_ours');
  });

  test('under jest the spec is RELATIVE to cwd, never an absolute home path', () => {
    delete process.env['MALLOY_CORPUS_SOURCE'];
    const spec = provenanceSpec();
    expect(spec).toBeDefined();
    expect(spec!.startsWith('/')).toBe(false);
    expect(spec).toContain('provenance.spec.ts');
    expect(provenanceRunner()).toBe('jest');
  });

  test('the test name is the running test', () => {
    expect(provenanceTest()).toContain('the test name is the running test');
  });
});

describe('provenanceFor', () => {
  test('assembles runner:spec#test:entity', () => {
    const p = provenanceFor({selectStr: 'SELECT 1'})!;
    expect(p).toBeDefined();
    // **Asserted by SHAPE, not by a literal.** Jest's `currentTestName` is the
    // describe block plus the test name, so pinning the whole string here
    // couples the assertion to how this file is nested — which is exactly the
    // brittleness that makes a guard get deleted rather than fixed.
    expect(p.startsWith('jest:')).toBe(true);
    expect(p).toContain('provenance.spec.ts#');
    expect(p.endsWith(':sql:' + entityTextId({selectStr: 'SELECT 1'}).slice(4))).toBe(true);
  });

  test('under run_ours the runner and spec come from the ENV, not from jest', () => {
    process.env['MALLOY_CORPUS_SOURCE'] = 'corpus/nested/any/x.malloy';
    try {
      const p = provenanceFor({tablePath: 't'})!;
      expect(p.startsWith('run_ours:corpus/nested/any/x.malloy#')).toBe(true);
      expect(p.endsWith(':table:t')).toBe(true);
    } finally {
      delete process.env['MALLOY_CORPUS_SOURCE'];
    }
  });

  // **This test's own name carries a `#` and a `:` on purpose.** An earlier
  // version asserted `#` appeared exactly once and failed on itself — jest puts
  // the test name into `currentTestName`, so the name IS the input. The right
  // property is not uniqueness; it is that the FIRST `#` is the separator,
  // because `spec` is a path and a path does not contain one.
  test('the parse survives a test name holding a # and a : like this one', () => {
    const p = provenanceFor({selectStr: 'SELECT 1'})!;
    // `tools/resync_sweep.js` splits exactly this way.
    const cut = p.indexOf('#');
    const where = p.slice(0, cut);
    const tail = p.slice(cut + 1);
    expect(where.startsWith('jest:')).toBe(true);
    expect(where).toContain('provenance.spec.ts');
    expect(where).not.toContain('#');
    // The entity half is what follows the LAST colon of the tail, so a test
    // name full of colons cannot eat it.
    expect(tail.slice(tail.lastIndexOf(':') + 1)).toMatch(/^[0-9a-f]{10}$/);
    expect(tail).toContain('#');
  });
});
