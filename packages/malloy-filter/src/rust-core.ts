/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * Loader for an experimental Rust implementation of the filter sub-languages.
 *
 * NOT PART OF MALLOY. This file exists only in a personal learning fork
 * (see RUST-PORT-NOTICE.md at the repo root) and should never be used by
 * anyone. With `MALLOY_RUST_CORE` unset — the default, and the only state
 * upstream Malloy is ever in — everything here is inert and the TypeScript
 * implementations run unchanged.
 *
 * The Rust core lives in a separate repository and is loaded by path, not as a
 * package dependency, specifically so that `package.json` and
 * `package-lock.json` stay untouched in this fork.
 *
 * Enable with:
 *
 *   MALLOY_RUST_CORE=1 npx jest packages/malloy-filter
 *
 * Override the location with `MALLOY_RUST_CORE_PATH` if the Rust repo is not a
 * sibling of this one.
 */

/** The surface the Rust core exposes. JSON strings in, JSON strings out. */
export interface RustFilterCore {
  /** Returns `{"parsed": clause|null, "log": [...]}` as a JSON string. */
  parseBoolean(src: string): string;
  /** Takes a clause (or the literal `null`) as JSON; returns source text. */
  unparseBoolean(clauseJson: string): string;
  parseString(src: string): string;
  unparseString(clauseJson: string): string;
  parseNumber(src: string): string;
  unparseNumber(clauseJson: string): string;
  parseTemporal(src: string): string;
  unparseTemporal(clauseJson: string): string;
}

const ENABLE_VAR = 'MALLOY_RUST_CORE';
const PATH_VAR = 'MALLOY_RUST_CORE_PATH';

/** In the alumen checkout `MALLOY_RS` names, else in `alumen` checked out beside the `malloy` repo. */
const DEFAULT_RELATIVE_PATH = '../../../../alumen/crates/malloy-filter-wasm/pkg';
const IN_ALUMEN = 'crates/malloy-filter-wasm/pkg';

let cached: RustFilterCore | undefined;
let loadError: Error | undefined;
let attempted = false;

function isEnabled(): boolean {
  const value = process.env[ENABLE_VAR];
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

/**
 * Returns the Rust core, or `undefined` when it is not enabled.
 *
 * **Throws when it is enabled but cannot be loaded, and keeps throwing.** That
 * is deliberate and is the most important behavior in this file: a silent fall
 * back to TypeScript would let a run report success while proving nothing about
 * the Rust, which is a worse outcome than a hard failure. If you asked for the
 * Rust core, you get the Rust core or an error.
 *
 * The failure is cached and re-thrown rather than retried. An earlier version
 * cached only success, so after the first caller took the exception every
 * subsequent caller got `undefined` and quietly ran TypeScript instead — a
 * suite would report one failure and a dozen meaningless passes. Caught by a
 * negative-control run, which is the only reason it isn't still here.
 */
export function rustFilterCore(): RustFilterCore | undefined {
  if (!isEnabled()) return undefined;
  if (attempted) {
    if (loadError) throw loadError;
    return cached;
  }
  attempted = true;

  const path = require('path');
  const location =
    process.env[PATH_VAR] ??
    (process.env['MALLOY_RS']
      ? path.join(process.env['MALLOY_RS'], IN_ALUMEN)
      : path.resolve(__dirname, DEFAULT_RELATIVE_PATH));

  /** Record the failure before throwing, so every later call throws it too. */
  const fail = (message: string): never => {
    loadError = new Error(message);
    throw loadError;
  };

  let loaded: Partial<RustFilterCore>;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    loaded = require(location);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return fail(
      `${ENABLE_VAR} is set but the Rust filter core could not be loaded from ${location}\n` +
        `  ${detail}\n` +
        `Build it with:  wasm-pack build crates/malloy-filter-wasm --target nodejs\n` +
        `Or set ${PATH_VAR} to the built package directory.`
    );
  }

  for (const fn of [
    'parseBoolean',
    'unparseBoolean',
    'parseString',
    'unparseString',
    'parseNumber',
    'unparseNumber',
    'parseTemporal',
    'unparseTemporal',
  ] as const) {
    if (typeof loaded[fn] !== 'function') {
      return fail(
        `The Rust filter core at ${location} does not export ${fn}(). ` +
          'It may be stale — rebuild it with wasm-pack.'
      );
    }
  }

  cached = loaded as RustFilterCore;
  return cached;
}
