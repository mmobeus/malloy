/*
 * Fork-only. Copyright contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {recordTranslation} from './diag-recorder';

// The one key-order-dependent hash in either repo is `hostRecord`'s, over the
// pretranslated model; a recording under `MALLOY_RUST_AST` would feed it the
// crate's key order.
describe('diag-recorder refuses to record under the substitution', () => {
  const saved: Record<string, string | undefined> = {};
  const vars = ['MALLOY_DIAG_CORPUS', 'MALLOY_RUST_AST'];
  beforeEach(() => {
    for (const v of vars) {
      saved[v] = process.env[v];
      delete process.env[v];
    }
  });
  afterEach(() => {
    for (const v of vars) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });
  const call = () =>
    recordTranslation(
      {} as never,
      'internal://test',
      'run: a',
      true,
      true,
      [],
      () => ({}),
      () => ({errors: {}, pretranslated: {}})
    );
  test('both set: it throws, naming both variables', () => {
    process.env['MALLOY_DIAG_CORPUS'] = '/nonexistent';
    process.env['MALLOY_RUST_AST'] = '1';
    expect(call).toThrow(/MALLOY_DIAG_CORPUS and MALLOY_RUST_AST/);
  });
  test('CONTROL: the substitution alone records nothing and throws nothing', () => {
    process.env['MALLOY_RUST_AST'] = '1';
    expect(call).not.toThrow();
  });
});
