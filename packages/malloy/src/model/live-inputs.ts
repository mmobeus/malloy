/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * **Fork-only, the recorders' side.** What a translation was given, in the shape the
 * diagnostics recorder (`diag-recorder.ts`) keys its records on: the translator's own zones,
 * gathered by `liveInputsOf` in `lang/parse-malloy.ts`. An implementation's seam reads the same
 * object; nothing here loads one.
 */

/**
 * Everything the crate needs, taken from the translator's LIVE state.
 *
 * **Plain data, deliberately.** The zones live in `lang/` and this file lives in
 * `model/`; taking `Zone<T>` here would point `model/` at `lang/`. The caller
 * owns the zones and hands over what it already holds.
 */
export interface LiveInputs {
  sourceURL: string;
  src: string | undefined;
  /** Every PRESENT table schema def, values not keys — see the header. */
  tableDefs: unknown[];
  /**
   * **The ERRORED table fetches, `conn:path` -> message.** `TableSource.getSourceDef` logs
   * `failed-to-fetch-table-schema` with the zone entry's message (`table-source.ts:66-71`); the
   * crate needs the same words. Optional, so a recording without it still reads.
   */
  tableErrors?: Record<string, string>;
  /**
   * **The table answers whose def names ANOTHER connection than the text wrote.** The schema
   * zone's key is `conn:path` as the text wrote it, and the def is the
   * connection's own, so a connection reached by an alias answers `al:t` with a def naming
   * `real`. `tableDefs` holds values and no keys; this holds the keys that differ. Present only
   * when one does, as `tableErrors` is, so recorded keys do not move.
   */
  tableAliases?: {
    connection: string;
    path: string;
    answeredBy: string;
    tablePath: string;
  }[];
  /**
   * **The ERRORED sql fetches, `sqlKey` -> message.** `SQLSource` logs `invalid-sql-source`
   * with the zone entry's message (`sql-source.ts`). Present only when a fetch errored, as
   * `tableErrors` is.
   */
  sqlErrors?: Record<string, string>;
  /** Every PRESENT sql schema def, values not keys. */
  sqlDefs: unknown[];
  /** connection -> dialect, from `connectionDialectZone`. */
  dialects: Record<string, string>;
  /** import path -> text, from `importZone`. */
  siblings: Record<string, string>;
  /**
   * **RESOLVED url -> the imported model the host already compiled**, as
   * `{contents, exports}`. `importZone` holds an import's TEXT and a
   * MODEL-CACHE hit never fills it, so without this, on
   * `model_caching.spec.ts:13`'s third compile, the crate would ask for a text
   * upstream never read. Upstream's own
   * import statement reads a MODEL and never a text
   * (`import-statement.ts:107`, `trans.importModelDef`), so this is the same
   * thing it reads, offered through the same needs loop.
   */
  importedModels?: Record<
    string,
    {contents: unknown; exports: unknown; dependencies?: unknown}
  >;
  /** The base model's `contents`, when this compile extends one. */
  extending: unknown;
  /**
   * **The base model's own `exports`.** Rides the reserved-key channel on
   * `schemas_json`, the same one `functions` uses, so no positional parameter
   * is added.
   */
  extendingExports?: unknown;
  /** The base model's `modelAnnotations` map, sent whole. */
  extendingAnnotations?: unknown;
  /** The base model's `givens` map, by id, which a `$NAME` over a base reads. */
  extendingGivens?: unknown;
  /**
   * **The host compiles an imported file over no base**: a `MalloyChildTranslator` translates with no extending model, so an import under a model over
   * a base is a model of its own. Absent, the crate compiles an import over the importer's base,
   * as the langtests' `TestChildTranslator` does. Present only over a base with an import.
   */
  importsAlone?: boolean;
  /**
   * **The base model's registry keys** (`name@url`). Rides the same
   * reserved-key channel; absent, the crate registers every inherited source.
   */
  extendingRegistry?: unknown;
  /**
   * Is this the ROOT translation of its compile, or a child (an import the
   * translator compiles itself)? A child reaching the seam undriven is the
   * translator's second compile of a text the crate already compiled inside
   * the root's drive; a ROOT reaching it undriven is the driver having
   * silently fallen back to the host.
   */
  isRoot?: boolean;
  /** The ROOT translator object, for a declaration keyed by identity (`noteFixtureDriven`). */
  rootObject?: object;
  /**
   * **The compile closure, dependency-first, with texts** — `[{url, text}]`.
   * `modelAnnotations` is recorded one entry per closure member, so without
   * this the crate falls back to a self-entry and every multi-file model keys
   * its annotations differently from upstream.
   */
  closure: {url: string; text: string; inheritsFrom?: string[]}[];
  /** Diagnostic only — why the closure came out the size it did. */
  probe?: unknown;
  /** The extend base's url, when this compile extends one. */
  baseUrl?: string;
  /**
   * **The translator's OPTIONS.** Inputs `problems` depends on that are NOT in
   * the text: `restrictedMode`, every `##!` source in effect (`compilerFlagSrc`
   * — the constructor's included), and `importBaseURL`, which every `import`
   * resolves against. Without them in the diagnostics key and this object, the
   * collision guard could not see them and the crate would never be told.
   */
  options?: {
    restrictedMode: boolean;
    compilerFlags: string[];
    /**
     * **The EXPERIMENTAL dialects the host's registry holds.**
     * `checkExperimentalDialect` gates on `getDialect(name).experimental`, a
     * property of the object `registerDialect` put in the registry; the crate
     * is told a dialect's NAME and its schemas and cannot know it otherwise.
     * A missing INPUT, not a missing check.
     */
    experimentalDialects?: string[];
    importBaseURL?: string;
    /** Present only when the text was NOT parsed as a `malloyDocument`. */
    rootRule?: string;
    /** The translator's `virtualMap`, `{connection: {virtualName: tablePath}}`, when it has one. */
    virtualMap?: Record<string, Record<string, string>>;
  };
  /**
   * **Did upstream itself reject this model?** A crate refusal on a model
   * upstream also rejected is AGREEMENT, not a gap — see `agreed` below.
   */
  upstreamErrored?: boolean;
  /**
   * **Upstream's own error log for this translation** — code, message, url,
   * line — so an AGREEMENT can say what upstream rejected.
   */
  upstreamLog?: {code: string; message: string; url?: string; line?: number}[];
}

/**
 * The roots whose imported files compile over the root's own base — the langtests'
 * `TestTranslator`, whose `TestChildTranslator` translates with `internalModel`. Every other
 * host's child translates over no base.
 */
const importsOverBaseRoots = new WeakSet<object>();
export function noteImportsOverBase(root: object): void {
  importsOverBaseRoots.add(root);
}
export function importsCompileOverBase(root: object): boolean {
  return importsOverBaseRoots.has(root);
}
