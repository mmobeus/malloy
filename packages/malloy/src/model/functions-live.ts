/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * **Fork-only, the recorders' side.** Upstream's assembled function registry per dialect: the
 * standard library expanded by upstream's own expander, the dialect's own functions and
 * overrides applied. The spec repository records it as `functions-live.json`; nothing here loads
 * an implementation.
 */

type Obj = Record<string, unknown>;

/**
 * Every standard-library overload upstream can name, keyed the way the crate
 * looks them up — `name/arity`, plus a bare `name` for the first overload.
 *
 * **`dialect` is NOT narrowed.** The recording carries all eight and the crate
 * emits the overload verbatim into the IR, so narrowing here would produce a
 * node upstream never emits.
 */
const liveCache: Record<string, Obj> = {};
/**
 * The registry's oracle (`reference/tools/gen_functions_live.js`, in the spec repository) dumps
 * this table, and an implementation's seam may send the same one, so there is one description.
 */
export function liveFunctions(dialect: string): Obj {
  if (liveCache[dialect]) return liveCache[dialect];
  const out: Obj = {};
  // **The WHOLE overload, keyed three ways.**
  //
  // `name/arity` for the crate's first lookup; `name` for its fallback,
  // preferring the VARIADIC overload (`concat` declares an `empty` one first,
  // and first-wins would put 0 parameters under `concat`); and `name/arity#2`,
  // `#3`… for further overloads at the SAME arity (`replace(string, string,
  // string)` beside `replace(string, regular expression, string)`), which the
  // crate chooses among by the arguments' literal kinds.
  //
  // **And every key of the overload comes along** — `genericTypes`,
  // `isSymmetric`, `supportsOrderBy`, `supportsLimit` — because a dropped key
  // reads downstream as a difference in the recording, not in this function.
  const isVariadic = (ov: Obj): boolean => {
    const ps = (ov['params'] ?? []) as Obj[];
    return ps.length > 0 && ps[ps.length - 1]['isVariadic'] === true;
  };
  const place = (name: string, entry: Obj, ov: Obj): void => {
    const arity = ((ov['params'] ?? []) as unknown[]).length;
    const key = `${name}/${arity}`;
    if (!(key in out)) {
      out[key] = entry;
    } else {
      let n = 2;
      while (`${key}#${n}` in out) n++;
      out[`${key}#${n}`] = entry;
    }
    if (!(name in out) || isVariadic(ov)) out[name] = entry;
  };
  try {
    const {
      getDialectFunctions,
    } = require('../lang/ast/types/global-name-space');
    for (const [name, def] of getDialectFunctions() as Map<string, Obj>) {
      for (const ov of (def['overloads'] ?? []) as Obj[]) {
        place(name, {...ov}, ov);
      }
    }
    const {getDialect} = require('../dialect/dialect_map');
    const dialectFns = getDialect(dialect).getDialectFunctions() as Record<
      string,
      Obj[]
    >;
    for (const name of Object.keys(dialectFns)) {
      for (const ov of dialectFns[name]) {
        const {
          e,
          needsWindowOrderBy,
          between,
          defaultOrderByArgIndex,
          ...rest
        } = ov as Obj & {
          e?: unknown;
          needsWindowOrderBy?: unknown;
          between?: unknown;
          defaultOrderByArgIndex?: unknown;
        };
        place(
          name,
          {
            ...rest,
            dialect: {
              [dialect]: {
                e,
                needsWindowOrderBy,
                between,
                defaultOrderByArgIndex,
              },
            },
          },
          ov
        );
      }
    }
  } catch {
    // The registry is not reachable from this process: the table is empty, and
    // a caller that needs it says so (the oracle's self-test counts the keys).
  }
  liveCache[dialect] = out;
  return out;
}
