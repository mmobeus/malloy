/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * Loader for a WASM-backed MOTLY session, from an experimental Rust port.
 *
 * NOT PART OF MALLOY. This file exists only in a personal learning fork
 * (see RUST-PORT-NOTICE.md at the repo root) and should never be used by
 * anyone. With `MALLOY_RUST_CORE` unset — the default, and the only state
 * upstream Malloy is ever in — everything here is inert and the pure
 * TypeScript `@malloydata/motly-ts-parser` runs unchanged.
 *
 * **The Rust being loaded is not this project's.** It is `malloydata/motly`,
 * MIT, compiled unmodified to WASM. MOTLY's own VISION plans a WASM backend
 * "behind the same `motly-ts-interface` types"; this loads exactly that.
 *
 * The same `MALLOY_RUST_CORE` flag drives this and the filter core, so one
 * switch moves the whole annotation-and-filter path onto Rust. The location is
 * separate because the artifact is: filters are our crate, MOTLY is theirs.
 *
 *   MALLOY_RUST_CORE=1 npx jest packages/malloy-tag
 *
 * Override the location with `MALLOY_MOTLY_WASM_PATH` if `alumen` is not a
 * sibling of this repo.
 */

/** The subset of `MOTLYSession` that `parser.ts` uses. */
export interface MotlySessionLike {
  parse(source: string): {parseId: number; errors: unknown[]};
  finish(): {errors: unknown[]; getValue(): unknown};
  dispose(): void;
}

export interface MotlySessionCtor {
  new (options?: {disableReferences?: boolean}): MotlySessionLike;
}

const ENABLE_VAR = 'MALLOY_RUST_CORE';
const PATH_VAR = 'MALLOY_MOTLY_WASM_PATH';

/** In the alumen checkout `MALLOY_RS` names, else in `alumen` checked out beside the `malloy` repo. */
const DEFAULT_RELATIVE_PATH = '../../../../alumen/motly-wasm/session.js';
const IN_ALUMEN = 'motly-wasm/session.js';

let cached: MotlySessionCtor | undefined;
let loadError: Error | undefined;
let attempted = false;

function isEnabled(): boolean {
  const value = process.env[ENABLE_VAR];
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

/**
 * Returns the WASM-backed session constructor, or `undefined` when not enabled.
 *
 * **Throws when it is enabled but cannot be loaded, and keeps throwing** — the
 * same rule as `../../malloy-filter/src/rust-core.ts`, and for the same reason.
 * A silent fall back to the TypeScript parser would let a run report success
 * while proving nothing about the Rust. If you asked for the Rust core, you get
 * the Rust core or an error.
 */
export function motlyWasmSession(): MotlySessionCtor | undefined {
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

  const fail = (message: string): never => {
    loadError = new Error(message);
    throw loadError;
  };

  let loaded: {MOTLYSession?: MotlySessionCtor};
  try {
    // NOTE for anyone editing the glue: under jest this `require` routes
    // through the module registry, which babel-transforms every `.js` outside
    // `node_modules` with `@babel/transform-runtime`. Any construct needing a
    // babel helper becomes `require('@babel/runtime/helpers/…')`, which is
    // unresolvable from a sibling repo. So `session.js` is deliberately written
    // in helper-free CommonJS — no `class`, no `for…of`, no spread — the same
    // constraint wasm-pack's output happens to satisfy, which is why the filter
    // core's loader never hit this. `module.createRequire` does *not* escape
    // it; jest intercepts that too.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    loaded = require(location);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    return fail(
      `${ENABLE_VAR} is set but the MOTLY WASM session could not be loaded from ${location}\n` +
        `  ${detail}\n` +
        'Build it with:  motly-wasm/build.sh <path-to-motly-checkout>\n' +
        `Or set ${PATH_VAR} to the directory holding session.js.`
    );
  }

  if (typeof loaded.MOTLYSession !== 'function') {
    return fail(
      `The MOTLY WASM module at ${location} does not export MOTLYSession(). ` +
        'It may be stale — rebuild it with motly-wasm/build.sh.'
    );
  }

  cached = loaded.MOTLYSession;
  return cached;
}
