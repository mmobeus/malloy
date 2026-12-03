/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * NOT PART OF MALLOY. Fork-only, like the module it tests.
 *
 * `canonVolatile` decides **what two records are the same query**, which makes
 * it the most consequential twenty lines in the recorder: too little and one
 * query lands under two keys (churn, and a corpus slice that never reproduces);
 * too much and two queries collapse into one (silent under-reporting).
 *
 * So every pattern gets **both** assertions: the volatile pair must merge, and
 * a near-miss that differs for a real reason must not. A new pattern should be
 * added here before it is fixed.
 */

import {canonVolatile, canonIds} from './answer-recorder';

const same = (a: unknown, b: unknown) =>
  JSON.stringify(canonVolatile(a)) === JSON.stringify(canonVolatile(b));

describe('canonVolatile', () => {
  describe('collapses per-run identity', () => {
    /**
     * **The fixture is a full UUID, as production emits.** A hand-shortened
     * id would pass even if `canonPerRunPaths` collapsed the whole URL to a
     * constant without looking at it — and that collapse spells one id two
     * ways, because object *keys* only ever see `canonIds`.
     *
     * Real `internal://loadModel/…` ids are full UUIDs; every one that appears
     * as a **key** in `query-sql.json` comes out `<uuid-N>`, so `canonIds`
     * matches them. A claim about real IR is a claim about the corpus you have.
     */
    test('internal:// model URLs inside a GivenID', () => {
      expect(
        same(
          {id: 'given/1:B,57:internal://loadModel/60993adc-1f2e-4a5b-8c7d-9e0f1a2b3c4d'},
          {id: 'given/1:B,57:internal://loadModel/aa1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d'}
        )
      ).toBe(true);
    });

    test("publisher's epoch-stamped test-data directory", () => {
      expect(
        same(
          {tablePath: '/p/publisher_data/concurrent-package-test-env-1785799382721/faa/x'},
          {tablePath: '/p/publisher_data/concurrent-package-test-env-1785799502826/faa/x'}
        )
      ).toBe(true);
    });

    test("publisher's mktemp compile directory", () => {
      expect(
        same(
          {id: 'given/4:ROLE,101:file:///var/T/publisher-compile-nSRUTc/env/pkg/model.malloy'},
          {id: 'given/4:ROLE,101:file:///var/T/publisher-compile-p7fzJc/env/pkg/model.malloy'}
        )
      ).toBe(true);
    });
  });

  describe('and keeps real differences, which is the half that is easy to lose', () => {
    test('two models under two temp roots stay distinct', () => {
      expect(
        same(
          {name: 'customers@file:///var/T/publisher-qbound-GGgSXd/index.malloy'},
          {name: 'customer-orders@file:///var/T/publisher-qbound-DoBuhD/index.malloy'}
        )
      ).toBe(false);
    });

    test('two tables under one test-data directory stay distinct', () => {
      expect(
        same(
          {tablePath: '/p/publisher_data/concurrent-package-test-env-1/faa/A'},
          {tablePath: '/p/publisher_data/concurrent-package-test-env-1/faa/B'}
        )
      ).toBe(false);
    });

    test('a plain differing string is untouched', () => {
      expect(same({name: 'orders'}, {name: 'order_items'})).toBe(false);
    });

    /**
     * **The half the old rule failed and nothing tested.** Collapsing every
     * `internal://` URL to one constant meant two *different* models, in the
     * same record, became the same string — which is precisely the failure this
     * file's header calls out: *"too much and two queries collapse into one"*.
     *
     * `canonIds` numbers them instead, so they stay distinct and stay stable.
     */
    test('two DIFFERENT models in one record stay distinct', () => {
      const canon = canonVolatile({
        a: 'internal://loadModel/60993adc-1f2e-4a5b-8c7d-9e0f1a2b3c4d',
        b: 'internal://loadModel/aa1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d',
      }) as {a: string; b: string};
      expect(canon.a).not.toEqual(canon.b);
      expect(canon.a).toEqual('internal://loadModel/<uuid-0>');
      expect(canon.b).toEqual('internal://loadModel/<uuid-1>');
    });
  });

  /**
   * **The key path and the value path agree, as an assertion rather than a
   * corpus check.**
   *
   * `query-recorder.ts` canonicalises values with `canonVolatile` and object
   * KEYS with `canonIds` alone, because `canonVolatile` does not walk keys. So
   * the one thing that must be true of any per-run rule is that the two agree
   * on a string that appears as both — `model.givens` is keyed by a `GivenID`
   * that expressions reference by value.
   *
   * If they disagree — the value becoming `internal://<run>` while the key
   * becomes `internal://loadModel/<uuid-0>` — a case is left with a given it
   * cannot resolve. **Invisible to the run-to-run guards**, because the corpus
   * is wrong identically on every run.
   */
  describe('agrees with the key path', () => {
    const ids = new Map<string, number>();
    const raw = 'given/1:B,57:internal://loadModel/60993adc-1f2e-4a5b-8c7d-9e0f1a2b3c4d';

    test('a value and a key of the same id canonicalise the same', () => {
      const asValue = canonVolatile(raw, ids);
      const asKey = canonIds(raw, ids);
      expect(asValue).toEqual(asKey);
    });

    test('and the shared spelling keeps the model identifiable', () => {
      expect(canonIds(raw, new Map())).toEqual(
        'given/1:B,57:internal://loadModel/<uuid-0>'
      );
    });
  });
});
