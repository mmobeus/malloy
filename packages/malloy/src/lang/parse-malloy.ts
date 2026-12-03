/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  DocumentLocation,
  DocumentPosition,
  DocumentReference,
  ImportLocation,
  ModelDef,
  SourceDef,
  SQLSourceDef,
  DependencyTree,
  DocumentRange,
  VirtualMap,
} from '../model/malloy_types';
import {isSourceDef, mkSafeRecord} from '../model/malloy_types';
import {dependencyURLs, mkModelDef, mkModelID} from '../model/utils';
// fork-only, see model/source-texts.ts
import {noteSources, noteSchemas, noteExtendBase} from '../model/source-texts';
// fork-only, see model/ast-substitute.ts
import {
  astSubstitute,
  DIAG_VAR,
  markServed,
  noteDiag,
  restsOnServedModel,
  skippedMarker,
} from '../model/ast-substitute';
import type {CrateProblems} from '../model/ast-substitute';
import type {LiveInputs} from '../model/live-inputs';
import {importsCompileOverBase} from '../model/live-inputs';
// fork-only, see model/diag-recorder.ts
import {recordTranslation} from '../model/diag-recorder';
import {getModelAnnotations} from '../model/annotation_utils';
import * as ast from './ast';
import {MalloyToAST} from './malloy-to-ast';
import type {
  LogMessage,
  LogMessageOptions,
  MessageCode,
  MessageParameterType,
} from './parse-log';
import {BaseMessageLogger, makeLogMessage} from './parse-log';
import type {FindReferencesData} from './parse-tree-walkers/find-external-references';
import {findReferences} from './parse-tree-walkers/find-external-references';
import {getDialect, getDialects} from '../dialect';
import type {ZoneData} from './zone';
import {Zone} from './zone';
import {walkForDocumentSymbols} from './parse-tree-walkers/document-symbol-walker';
import type {DocumentCompletion} from './parse-tree-walkers/document-completion-walker';
import {walkForDocumentCompletions} from './parse-tree-walkers/document-completion-walker';
import type {DocumentHelpContext} from './parse-tree-walkers/document-help-context-walker';
import {walkForDocumentHelpContext} from './parse-tree-walkers/document-help-context-walker';
import {ReferenceList} from './reference-list';
import type {
  ResponseBase,
  ASTResponse,
  CompletionsResponse,
  DataRequestResponse,
  ProblemResponse,
  FatalResponse,
  FinalResponse,
  HelpContextResponse,
  MetadataResponse,
  ModelDataRequest,
  NeedURLData,
  TranslateResponse,
  TablePathResponse,
} from './translate-response';
import {isNeedResponse} from './translate-response';
import {
  getSourceInfo,
  locationContainsPosition,
  rangeFromContext,
} from './utils';
import type {Tag} from '@malloydata/malloy-tag';
import {parseAnnotation} from '@malloydata/malloy-tag';
import type {MalloyParseInfo} from './malloy-parse-info';
import {walkForTablePath} from './parse-tree-walkers/find-table-path-walker';
import type {EventStream} from '../runtime_types';
import {Annotations} from '../api/foundation/annotation';
import {runMalloyParser} from './run-malloy-parser';
import type {ParserRuleContext} from 'antlr4ts';
import {Timer} from '../timing';

export type StepResponses =
  | DataRequestResponse
  | ASTResponse
  | TranslateResponse
  | ParseResponse
  | MetadataResponse
  | PretranslatedResponse;

/**
 * A Translation is a series of translation steps. Each step can depend
 * on other steps, in which case the preceeding steps will be passed
 * to the constructor. The translator methods will then ask the final
 * step for the answer, and it will call up the chain asking all the
 * steps that it depends on for their answers.
 *
 * Any step can return a result which will be ...
 *   "I had errors, go no further"
 *   "I hit a spot where I need more data before I can continue"
 *   "I am done, here is the result of this step"
 */
interface TranslationStep {
  step(that: MalloyTranslation): StepResponses;
}

interface ParseData
  extends ResponseBase, ProblemResponse, NeedURLData, FinalResponse {
  parse: MalloyParseInfo;
}

export type ParseResponse = Partial<ParseData>;

interface PretranslatedData {
  translation: ModelDef;
}

export type PretranslatedResponse = PretranslatedData | null;

/**
 * What the host supplied for an imported URL: its text, or a model it
 * translated earlier.
 */
export type ImportedCode = ImportedText | ImportedModel;

interface ImportedText {
  kind: 'text';
  text: string;
}

interface ImportedModel {
  kind: 'model';
  modelDef: ModelDef;
}

/**
 * ParseStep -- Parse the source URL
 */
interface SourceInfo {
  lines: string[];
  at: {begin: number; end: number}[];
  length: number;
}
class ParseStep implements TranslationStep {
  response?: ParseResponse;
  sourceInfo?: SourceInfo;

  step(that: MalloyTranslation): ParseResponse {
    const stepTimer = new Timer('parse_step');
    if (this.response) {
      return this.response;
    }

    if (!that.urlIsFullPath) {
      return that.fatalResponse();
    }

    const srcEnt = that.root.importZone.getEntry(that.sourceURL);
    if (srcEnt.status !== 'present') {
      if (srcEnt.status === 'error') {
        const at = srcEnt.firstReference || that.defaultLocation();
        that.root.logError(
          'import-error',
          {
            message: srcEnt.message,
            url: that.sourceURL,
          },
          {at}
        );
        this.response = that.fatalResponse();
        return this.response;
      }
      return {urls: [that.sourceURL]};
    }
    if (srcEnt.value.kind === 'model') {
      throw new Error(
        `INTERNAL COMPILER ERROR: asked to parse '${that.sourceURL}', which was supplied already translated; this is likely a compiler bug`
      );
    }
    const parseModelTimer = new Timer('parse_malloy');
    const text = srcEnt.value.text;
    const source = text === '' ? '\n' : text;
    this.sourceInfo = getSourceInfo(source);

    let parse: MalloyParseInfo | undefined;
    try {
      parse = this.runParser(source, this.sourceInfo, that);
    } catch (parseException) {
      that.root.logError('parse-exception', {message: parseException.message});
      parse = undefined;
    }

    stepTimer.contribute([parseModelTimer.stop()]);

    if (that.root.logger.hasErrors()) {
      this.response = {
        parse,
        ...that.fatalResponse(),
      };
    } else {
      this.response = {parse};
    }
    return {...this.response, timingInfo: stepTimer.stop()};
  }

  private runParser(
    source: string,
    sourceInfo: SourceInfo,
    that: MalloyTranslation
  ): MalloyParseInfo {
    const parse = runMalloyParser(
      source,
      that.sourceURL,
      sourceInfo,
      that.root.logger,
      that.grammarRule
    );

    return {
      ...parse,
      importBaseURL: that.importBaseURL || that.sourceURL,
    };
  }
}

/**
 * Parse one URL's text and register what it refers to: the URLs it imports,
 * the connections and tables it names. The root runs this for every URL in
 * the translation; see `MalloyTranslator.resolveImports`.
 */
class ImportsAndTablesStep implements TranslationStep {
  parseReferences: FindReferencesData | undefined = undefined;
  constructor(readonly parseStep: ParseStep) {}

  step(that: MalloyTranslation): DataRequestResponse | ParseResponse {
    const parseReq = this.parseStep.step(that);
    if (parseReq.parse === undefined) {
      return parseReq;
    }

    // Every reference this step would register — connection dialects,
    // imports, table schemas — is for a construct that's forbidden in
    // restricted code.
    if (that.root.restrictedMode) {
      return {timingInfo: parseReq.timingInfo};
    }

    if (!this.parseReferences) {
      this.parseReferences = findReferences(
        that,
        parseReq.parse.tokenStream,
        parseReq.parse.root
      );

      // Register connection dialects and imports immediately. Table
      // references are deferred until dialects are resolved, because
      // validating a table path requires knowing its dialect's grammar.

      for (const [connName, need] of this.parseReferences.connectionDialects) {
        that.root.connectionDialectZone.reference(connName, {
          url: that.sourceURL,
          range: need.firstReference,
        });
      }

      for (const [relativeRef, firstRef] of this.parseReferences.urls) {
        try {
          const ref = decodeURI(
            new URL(
              relativeRef,
              that.importBaseURL || that.sourceURL
            ).toString()
          );
          that.root.addURLTranslator(ref);
          that.imports.push({
            importURL: ref,
            location: {url: that.sourceURL, range: firstRef},
          });
          that.root.importZone.reference(ref, {
            url: that.sourceURL,
            range: firstRef,
          });
        } catch (err) {
          // This import spec is so bad the URL library threw up, this
          // may be impossible, because it will append any garbage
          // to the known good rootURL assuming it is relative
          that.root.logError(
            'invalid-import-url',
            `Malformed URL '${relativeRef}'"`,
            {at: {url: that.sourceURL, range: firstRef}}
          );
        }
      }
    }

    if (that.root.logger.hasErrors()) {
      // Since we knew we parsed without errors, this would only be from
      // having a malformed URL on an import reference.
      return {timingInfo: parseReq.timingInfo};
    }

    let allMissing: DataRequestResponse = {};

    // A path can only be canonicalized once its dialect is known; references
    // whose dialect isn't resolved yet are skipped and re-scanned next round.
    // Invalid paths are dropped here and re-reported by the AST step.
    // tableRequests feeds the missing-table loop below.
    const tableRequests: Record<
      string,
      {connectionName: string; tablePath: string}
    > = {};
    for (const info of this.parseReferences.tables.values()) {
      const dialectName = that.root.connectionDialectZone.get(
        info.connectionName
      );
      if (dialectName === undefined) continue;
      const result = getDialect(dialectName).sqlValidateTableName(
        info.tablePath
      );
      if (!result.ok) continue;
      const key = `${info.connectionName}:${result.canonical}`;
      tableRequests[key] = {
        connectionName: info.connectionName,
        tablePath: result.canonical,
      };
      that.root.schemaZone.reference(key, {
        url: that.sourceURL,
        range: info.firstReference,
      });
    }

    const missingTables = that.root.schemaZone.getUndefined();
    if (missingTables) {
      const tables = {};
      for (const key of missingTables) {
        const request = tableRequests[key];
        if (request === undefined) continue;
        tables[key] = request;
      }
      if (Object.keys(tables).length > 0) {
        allMissing = {tables};
      }
    }

    const missingDialects = that.root.connectionDialectZone.getUndefined();
    if (missingDialects) {
      // Keyed by connection name, user text: a plain `{}` would turn a
      // connection named `__proto__` into a prototype and drop the request.
      const connectionDialects = mkSafeRecord<{connectionName: string}>();
      for (const connName of missingDialects) {
        connectionDialects[connName] = {connectionName: connName};
      }
      allMissing = {...allMissing, connectionDialects};
    }

    const missingImports = that.root.importZone.getUndefined() ?? [];
    if (missingImports.length > 0) {
      allMissing = {
        ...allMissing,
        urls: missingImports,
      };
    }

    if (isNeedResponse(allMissing)) {
      return {...allMissing, timingInfo: parseReq.timingInfo};
    }

    return {timingInfo: parseReq.timingInfo};
  }
}

class ASTStep implements TranslationStep {
  response?: ASTResponse;
  private walked = false;
  constructor(readonly importStep: ImportsAndTablesStep) {}

  /**
   * A file acknowledges an experimental dialect with
   * `##! experimental.dialect.NAME` wherever it names a connection on that
   * dialect. Every connection name in this file is already resolved to a
   * dialect by the time the AST exists, and the file's compiler flags are
   * known only now, so this is the first moment the check can run. The
   * other place a file takes on a dialect is `import`, checked by
   * `ImportStatement`.
   */
  private checkExperimentalDialects(that: MalloyTranslation): void {
    const connections = this.importStep.parseReferences?.connectionDialects;
    if (!connections) {
      return;
    }
    for (const [connName, need] of connections) {
      const dialect = that.root.connectionDialectZone.get(connName);
      if (dialect !== undefined) {
        that.checkExperimentalDialect(dialect, {
          url: that.sourceURL,
          range: need.firstReference,
        });
      }
    }
  }

  step(that: MalloyTranslation): ASTResponse {
    const stepTimer = new Timer('ast_step');
    if (this.response) {
      return this.response;
    }

    const mustResolve = that.root.resolveImports();
    stepTimer.incorporate(mustResolve?.timingInfo);
    if (isNeedResponse(mustResolve)) {
      return mustResolve;
    }
    const parseResponse = that.parseStep.response;
    // Errors in this URL or anything it imports will show up here ..
    if (that.root.logger.hasErrors()) {
      this.response = that.fatalResponse();
      return this.response;
    }

    const parse = parseResponse?.parse;
    if (!parse) {
      throw new Error(
        'TRANSLATOR INTERNAL ERROR: Translator parse response had no errors, but also no parser'
      );
    }
    stepTimer.incorporate(parseResponse.timingInfo);
    const secondPass = new MalloyToAST(
      parse,
      that.root.logger,
      that.compilerFlagSrc,
      that.root.restrictedMode
    );
    const {ast: newAST, compilerFlagSrc, timingInfo} = secondPass.run();
    stepTimer.contribute([timingInfo]);
    that.compilerFlagSrc = compilerFlagSrc;
    this.checkExperimentalDialects(that);

    if (newAST.elementType === 'unimplemented') {
      newAST.logError(
        'untranslated-parse-node',
        'INTERNAL COMPILER ERROR: Untranslated parse node'
      );
    }

    if (!this.walked) {
      // The DocumentStatement.needs method has largely replaced the need to walk
      // the AST once it has been translated, this one check remains, though
      // it should probably never be hit
      for (const walkedTo of newAST.walk()) {
        if (walkedTo instanceof ast.Unimplemented) {
          walkedTo.logError(
            'untranslated-parse-node',
            'INTERNAL COMPILER ERROR: Untranslated parse node'
          );
        }
      }
      this.walked = true;
    }

    if (that.root.logger.hasErrors()) {
      this.response = that.fatalResponse();
      return this.response;
    }

    for (const imported of that.importedTranslators()) {
      if (that.root.pretranslatedModel(imported.sourceURL)) {
        continue;
      }
      const importNeeds = imported.astStep.step(imported);
      if (isNeedResponse(importNeeds)) {
        return importNeeds;
      }
    }

    newAST.setTranslator(that);
    this.response = {
      ...that.problemResponse(), // these problems will by definition all be warnings
      ast: newAST,
      final: true,
    };
    return {...this.response, timingInfo: stepTimer.stop()};
  }
}

class MetadataStep implements TranslationStep {
  response?: MetadataResponse;
  constructor(readonly parseStep: ParseStep) {}

  step(that: MalloyTranslation): MetadataResponse {
    if (!this.response) {
      const tryParse = this.parseStep.step(that);
      if (!tryParse.parse) {
        return tryParse;
      } else {
        // Wrap the parse tree walker in a try block -- if the parse is bad, this walk
        // could result in unexpected errors due to the parse tree not looking as expected.
        // We still want to attempt to walk the tree, to preserve document symbols even
        // when there's a bad parse, but we also want to be safe about it.
        let symbols;
        try {
          symbols = walkForDocumentSymbols(
            that,
            tryParse.parse.tokenStream,
            tryParse.parse.root
          );
        } catch {
          // Do nothing, symbols already `undefined`
        }
        this.response = {
          symbols,
          final: true,
        };
      }
    }
    return this.response;
  }
}

class CompletionsStep implements TranslationStep {
  constructor(readonly parseStep: ParseStep) {}

  step(
    that: MalloyTranslation,
    position?: {line: number; character: number}
  ): CompletionsResponse {
    const tryParse = this.parseStep.step(that);
    if (!tryParse.parse) {
      return tryParse;
    } else {
      let completions: DocumentCompletion[] = [];
      if (position !== undefined) {
        try {
          completions = walkForDocumentCompletions(
            tryParse.parse.tokenStream,
            tryParse.parse.root,
            position
          );
        } catch {
          /* Do nothing */
        }
      }
      return {
        ...tryParse,
        completions,
      };
    }
  }
}

class HelpContextStep implements TranslationStep {
  constructor(readonly parseStep: ParseStep) {}

  step(
    that: MalloyTranslation,
    position?: {line: number; character: number}
  ): HelpContextResponse {
    const tryParse = this.parseStep.step(that);
    if (!tryParse.parse) {
      return tryParse;
    } else {
      let helpContext: DocumentHelpContext | undefined;
      if (position !== undefined) {
        try {
          helpContext = walkForDocumentHelpContext(
            tryParse.parse.root,
            position
          );
        } catch {
          /* Do nothing */
        }
      }
      return {
        ...tryParse,
        helpContext,
      };
    }
  }
}

class TablePathInfoStep implements TranslationStep {
  response?: TablePathResponse;
  constructor(readonly parseStep: ParseStep) {}

  step(that: MalloyTranslation): TablePathResponse {
    if (!this.response) {
      const tryParse = this.parseStep.step(that);
      if (!tryParse.parse) {
        return tryParse;
      } else {
        const tablePath = walkForTablePath(
          that,
          tryParse.parse.tokenStream,
          tryParse.parse
        );
        this.response = {
          pathInfo: tablePath,
        };
      }
    }
    return this.response;
  }
}

class TranslateStep implements TranslationStep {
  response?: TranslateResponse;
  importedAnnotations = false;
  constructor(readonly astStep: ASTStep) {}

  step(that: MalloyTranslation, extendingModel?: ModelDef): TranslateResponse {
    const stepTimer = new Timer('translate_step');
    if (this.response) {
      return this.response;
    }

    const pretranslate = that.root.pretranslatedModel(that.sourceURL);
    if (pretranslate !== undefined) {
      that.modelDef = pretranslate;
      return {
        modelDef: pretranslate,
        final: true,
        fromSources: that.getDependencies(),
        modelWasModified: false,
      };
    }

    // Layer the extending model's compiler flags on top of whatever was
    // there already. In production the array starts empty so push vs.
    // overwrite produce the same result; the push lets constructor-time
    // seeding (e.g. TestTranslator's compilerFlags option) survive.
    if (extendingModel && !this.importedAnnotations) {
      const parseCompilerFlagsTimer = new Timer('parse_compiler_flags');
      // `##!` is a pragma: it governs the file it sits in and does not cross
      // `import`. An extension is a continuation of the base's text, so the
      // base's flags are in force here.
      that.compilerFlagSrc.push(
        ...new Annotations(getModelAnnotations(extendingModel)).texts('!')
      );

      stepTimer.contribute([parseCompilerFlagsTimer.stop()]);
      this.importedAnnotations = true;
    }

    const astResponse = this.astStep.step(that);
    stepTimer.incorporate(astResponse.timingInfo);
    if (isNeedResponse(astResponse)) {
      return astResponse;
    }
    if (!astResponse.ast) {
      this.response = astResponse;
      return this.response;
    }

    if (that.grammarRule === 'malloyDocument') {
      if (astResponse.ast instanceof ast.Document) {
        const doc = astResponse.ast;
        // **fork-only.** The one place that knows this compile has an extend
        // base and which model it is: by the time `closureOf()` runs it has a
        // FLAT dependency order, and position cannot tell `import₀` from an
        // ordinary first import. Recorded as an EDGE, because a url can be an
        // extend base in one compile and an import in the next -- see
        // `noteExtendBase`. Inert unless a corpus is recording.
        noteExtendBase(that.sourceURL, extendingModel?.modelID);
        doc.initModelDef(extendingModel);
        const translateModelTimer = new Timer('compile_malloy');
        const docCompile = doc.compile();
        const translateTiming = translateModelTimer.stop();
        stepTimer.contribute([translateTiming]);
        if (docCompile.needs) {
          return {
            ...docCompile.needs,
            timingInfo: stepTimer.stop(),
          };
        } else {
          that.modelDef = docCompile.modelDef;
          that.modelWasModified = docCompile.modelWasModified;
          // **fork-only — the `source -> IR` substitution seam.**
          // Here rather than anywhere else because this is the branch on which
          // the need loop is OVER: `doc.compile()` returned a `modelDef` rather
          // than `needs`, so every schema, dialect and import this model asked
          // for is already resolved and sitting in the four zones below. The
          // shim answers the crate from THOSE and never performs I/O.
          //
          // Inert unless `MALLOY_RUST_AST` is set; returns upstream's own
          // object unchanged on every path but a clean serve.
          const live = liveInputsOf(that, extendingModel);
          let crateProblems: CrateProblems | undefined;
          // **`dependencies` is filled HERE, before the seam runs**, from the
          // same call the RESPONSE below makes. Left to the response, the seam
          // would see `mkModelDef`'s empty default and a tree it served would
          // be overwritten. Filled here, the crate's tree is compared with
          // upstream's real one and a served tree survives.
          that.modelDef = {
            ...that.modelDef,
            dependencies: that.getDependencyTree(),
          };
          const upstreamModelDef = that.modelDef;
          that.modelDef = astSubstitute(
            that.modelDef as unknown as Record<string, unknown>,
            live,
            p => {
              crateProblems = p;
            }
          ) as unknown as typeof that.modelDef;
          if (that.modelDef !== upstreamModelDef) {
            markServed(that, that.modelDef);
          }
          // **`MALLOY_RUST_AST_DIAG` — the crate's diagnostics ARE the
          // problems.** Agreement counts only when the crate's diagnostic is
          // substituted and the test still passes. A rejection replaces the
          // log; an ANSWER over a model upstream rejected empties it, because
          // the crate said nothing and is judged on that; a decline keeps
          // upstream's log. Fork-only and off by default.
          if (process.env[DIAG_VAR] && crateProblems) {
            const logger = that.root.logger;
            // **AN IMPORTED FILE'S ARM JUDGES ITS OWN ENTRIES.** The logger is
            // the root's, so an error the importer logged above the import is
            // in it while the imported file compiles. Resetting the whole log
            // would erase the importer's own errors, and the check at the end
            // of this step would then answer the imported model where the
            // language answers none. A child keeps every entry at a url outside
            // its own files, ahead of its own.
            const own = new Set(that.getDependencies());
            const foreign =
              that === that.root
                ? []
                : logger
                    .getLog()
                    .filter(m => m.at?.url !== undefined && !own.has(m.at.url));
            const ownErrors = logger
              .getLog()
              .some(m => m.severity !== 'warn' && !foreign.includes(m));
            const reset = () => {
              logger.reset();
              for (const m of foreign) logger.log(m);
            };
            if (crateProblems.kind === 'rejected') {
              reset();
              for (const d of crateProblems.diagnostics) {
                logger.log(d as LogMessage);
              }
              noteDiag('served', live);
            } else if (ownErrors) {
              reset();
              if (restsOnServedModel(that, extendingModel)) {
                // **TAINTED, not silenced.** Upstream's rejection may be about
                // the crate's OWN earlier answer — the extend base or an import
                // it served — so it can be credited to neither side. Emptying
                // it would pass tests STRICT fails; keeping it would credit the
                // crate with upstream's detection. One marker error fails both
                // kinds of test.
                logger.log({
                  code: 'rust-diag-tainted',
                  severity: 'error',
                  message:
                    'MALLOY_RUST_AST_DIAG: upstream rejected a model built on a crate-served model, and the crate answered',
                } as unknown as LogMessage);
                noteDiag('tainted', live);
              } else {
                // **SKIPPED, not silenced**: an answer that skipped a query
                // did not judge it.
                const marker = skippedMarker(crateProblems);
                if (marker) {
                  logger.log(marker as unknown as LogMessage);
                  noteDiag('skipped', live);
                } else {
                  noteDiag('silenced', live);
                }
              }
            } else {
              // **AN ANSWER'S WARNINGS ARE THE CRATE'S.** The reference
              // compiled and so did the crate, so the only diagnostics in play
              // are warnings, and the rule above holds one severity down:
              // agreement counts only when the crate's diagnostic is the one in
              // the log. Keeping the reference's warnings would let a test pass
              // under DIAG on a warning the crate never sent. The list may be
              // EMPTY, and an empty list empties the log — that is the crate
              // being judged on its silence, as the branch above judges it.
              reset();
              for (const d of crateProblems.diagnostics) {
                logger.log(d as LogMessage);
              }
              noteDiag('warned', live);
            }
          }
        }
      } else {
        that.root.logError(
          'parsed-non-malloy-document',
          {url: that.sourceURL},
          {at: that.defaultLocation()}
        );
      }
    }

    if (that.root.logger.hasErrors()) {
      this.response = {
        fromSources: that.getDependencies(),
        ...that.fatalResponse(),
      };
    } else {
      this.response = {
        modelDef: {
          ...that.modelDef,
          // the seam's, when it served one; upstream's own otherwise (the
          // object above already carries it — see the seam call site)
          dependencies: that.modelDef.dependencies ?? that.getDependencyTree(),
          references: that.references.toArray(),
          imports: [...that.imports],
        },
        fromSources: that.getDependencies(),
        modelWasModified: that.modelWasModified,
        ...that.problemResponse(),
        final: true,
      };
    }
    return {...this.response, timingInfo: stepTimer.stop()};
  }
}

/**
 * **The shim's inputs for one translation — fork-only.** What
 * `astSubstitute` is handed at the end of the need loop, built from the
 * translator's own zones and never by I/O. One function because TWO callers
 * need the same object: the substitution site, and the diagnostics recorder
 * (`model/diag-recorder.ts`), which records it for every FINAL translation —
 * including the rejected ones the substitution site never reaches — so a
 * replay can call the crate exactly as the shim would.
 */
/** fork-only: `{tableErrors}` when the schema zone holds an errored fetch, else `{}`. */
function tableErrorsOf(z: Zone<unknown>): {
  tableErrors?: Record<string, string>;
} {
  const out: Record<string, string> = {};
  for (const [k, e] of z.zone.entries()) {
    if (e.status === 'error') out[k] = e.message;
  }
  return Object.keys(out).length > 0 ? {tableErrors: out} : {};
}

/**
 * fork-only: `{tableAliases}` when a present table's def names another connection than its
 * zone key does, else `{}`.
 */
function tableAliasesOf(z: Zone<unknown>): Pick<LiveInputs, 'tableAliases'> {
  const out: NonNullable<LiveInputs['tableAliases']> = [];
  for (const [k, e] of z.zone.entries()) {
    if (e.status !== 'present') continue;
    const def = e.value as {connection?: unknown; tablePath?: unknown};
    if (typeof def.connection !== 'string') continue;
    if (typeof def.tablePath !== 'string') continue;
    // The key is `constructTableKey`'s, `connection:path`.
    const tail = `:${def.tablePath}`;
    const cut = k.endsWith(tail) ? k.length - tail.length : k.indexOf(':');
    if (cut < 0) continue;
    const connection = k.slice(0, cut);
    if (connection === def.connection) continue;
    out.push({
      connection,
      path: k.slice(cut + 1),
      answeredBy: def.connection,
      tablePath: def.tablePath,
    });
  }
  return out.length > 0 ? {tableAliases: out} : {};
}

/** fork-only: `{sqlErrors}` when the sql zone holds an errored fetch, else `{}`. */
function sqlErrorsOf(z: Zone<unknown>): {sqlErrors?: Record<string, string>} {
  const out: Record<string, string> = {};
  for (const [k, e] of z.zone.entries()) {
    if (e.status === 'error') out[k] = e.message;
  }
  return Object.keys(out).length > 0 ? {sqlErrors: out} : {};
}

/** `virtualMap` as JSON carries it: `{connection: {virtualName: tablePath}}`. */
function virtualMapObject(
  map: VirtualMap
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = mkSafeRecord();
  for (const [conn, inner] of map) {
    out[conn] = Object.fromEntries(inner);
  }
  return out;
}

// fork-only: `getDependencyTree()`, ending at a url already on the path. A
// document whose parse failed can hold an import of its own url, and the
// translator's walk recurses on it without end; it never walks it, as the
// error ends the translation first, but the recorders read every translation.
// The url that closes the loop is a leaf.
function dependencyTreeOf(
  t: MalloyTranslation,
  onPath: ReadonlySet<string> = new Set()
): DependencyTree {
  const pretranslated = t.root.pretranslatedModel(t.sourceURL);
  if (pretranslated !== undefined) {
    return pretranslated.dependencies;
  }
  const path = new Set(onPath).add(t.sourceURL);
  const tree: DependencyTree = {};
  for (const imported of t.importedTranslators()) {
    tree[imported.sourceURL] = path.has(imported.sourceURL)
      ? {}
      : dependencyTreeOf(imported, path);
  }
  return tree;
}

// fork-only: the text the host supplied for a url; none for a model it
// translated earlier, which the import zone holds beside the texts.
function importedText(code: ImportedCode | undefined): string | undefined {
  return code?.kind === 'text' ? code.text : undefined;
}

function liveInputsOf(
  that: MalloyTranslation,
  extendingModel: ModelDef | undefined
): LiveInputs {
  const present = <T>(z: Zone<T>): T[] => {
    const out: T[] = [];
    for (const e of z.zone.values()) {
      if (e.status === 'present') out.push(e.value);
    }
    return out;
  };
  const siblings: Record<string, string> = {};
  for (const [k, e] of that.root.importZone.zone.entries()) {
    const text = e.status === 'present' ? importedText(e.value) : undefined;
    if (text !== undefined) siblings[k] = text;
  }
  // Keyed by connection name, user text: a plain `{}` would turn a connection
  // named `__proto__` into a prototype and drop it from the inputs.
  const dialects: Record<string, string> = mkSafeRecord<string>();
  for (const [k, e] of that.root.connectionDialectZone.zone.entries()) {
    if (e.status === 'present') dialects[k] = e.value;
  }
  // **The compile closure, DEPENDENCY-FIRST, with texts** — what
  // `modelAnnotations` is recorded per member of. The translator
  // already owns this: `getDependencyTree()` is the same structure it
  // uses forty lines below to fill `modelDef.dependencies` (read here through
  // `dependencyTreeOf`, which ends a loop), and
  // `importZone` holds each member's text. A post-order walk puts a
  // dependency before whatever imports it; this model goes LAST.
  // **Each member carries its own `inheritsFrom`.**
  // Upstream's `documentInheritsFrom` is the extend base first
  // (`initModelDef`), then each `import` in order; an imported file is
  // compiled against the same base, so its entry inherits the base and
  // its own imports. The base itself is NOT a member: its annotations
  // are contributed as a MAP (`contributeModelAnnotations`), which
  // rides `extendingAnnotations` — the base's text is not recoverable
  // when base and model share a url, which the langtest harness does
  // on core models.
  const baseUrl = extendingModel?.modelID;
  const closure: {
    url: string;
    text: string;
    inheritsFrom?: string[];
  }[] = [];
  const seenDep = new Set<string>();
  const walkDeps = (tree: Record<string, unknown>): void => {
    for (const [url, kids] of Object.entries(tree ?? {})) {
      if (seenDep.has(url)) continue;
      seenDep.add(url);
      const kidTree = (kids ?? {}) as Record<string, unknown>;
      walkDeps(kidTree);
      const text = importedText(that.root.importZone.get(url));
      if (typeof text === 'string') {
        const edges = [
          ...(typeof baseUrl === 'string' && baseUrl !== url ? [baseUrl] : []),
          ...Object.keys(kidTree),
        ];
        closure.push({url, text, inheritsFrom: edges});
      }
    }
  };
  const depTree = dependencyTreeOf(that) as unknown as Record<string, unknown>;
  walkDeps(depTree);
  const ownText = importedText(that.root.importZone.get(that.sourceURL));
  if (typeof ownText === 'string') {
    closure.push({
      url: that.sourceURL,
      text: ownText,
      inheritsFrom: [
        ...(typeof baseUrl === 'string' ? [baseUrl] : []),
        ...Object.keys(depTree ?? {}),
      ],
    });
  }
  // **THE IMPORTS THE TRANSLATOR HAS ALREADY COMPILED, AS MODELS.**
  // `importZone` holds an import's TEXT, or in its place the model a
  // MODEL-CACHE hit supplied without the file ever being read, so on
  // `model_caching.spec.ts:13`'s third compile `siblings` and the `closure`
  // above are empty for `b.malloy` and the crate would ask for a text nobody has.
  //
  // Upstream's import statement never reads a text: `import-statement.ts:107`
  // is `trans.importModelDef(this.fullURL)` and it uses `contents` and
  // `exports`. This offers the seam the same two keys, under the RESOLVED url —
  // the shim resolves an asked path onto it with the same three steps it uses
  // for a sibling text.
  const importedModels: Record<
    string,
    {contents: unknown; exports: unknown; dependencies?: unknown}
  > = {};
  const walkModels = (tree: Record<string, unknown>): void => {
    for (const [url, kids] of Object.entries(tree ?? {})) {
      if (importedModels[url] !== undefined) continue;
      const md = that.importModelDef(url);
      if (md)
        importedModels[url] = {
          contents: md.contents,
          exports: md.exports,
          dependencies: md.dependencies,
        };
      walkModels((kids ?? {}) as Record<string, unknown>);
    }
  };
  walkModels(depTree);

  const live: LiveInputs = {
    sourceURL: that.sourceURL,
    src: importedText(that.root.importZone.get(that.sourceURL)),
    isRoot: that.root === that,
    importedModels,
    tableDefs: present(that.root.schemaZone),
    // fork-only: the errored fetches and their messages.
    // **Present ONLY when a fetch errored** — the diagnostics recorder keys a case on these
    // inputs, and an always-present `{}` would re-key every recorded langtest case.
    ...tableErrorsOf(that.root.schemaZone),
    ...tableAliasesOf(that.root.schemaZone),
    sqlDefs: present(that.root.sqlQueryZone),
    // fork-only: the errored sql fetches, present only when one errored.
    ...sqlErrorsOf(that.root.sqlQueryZone),
    dialects,
    siblings,
    extending: extendingModel?.contents,
    // **The base's OWN exports.** `initModelDef` marks an
    // inherited entry exported iff the base exported it, so without
    // this list the crate cannot tell the two apart and keeps every
    // inherited name. It matters on `malloy-core`, whose langtest
    // prelude exports none of its entries, and not on duckdb, whose
    // base exports them.
    extendingExports: extendingModel?.exports,
    extendingAnnotations: extendingModel?.modelAnnotations,
    // The base's givens map: `initModelDef` seeds the document's givens
    // from it, and a `$G` read over a base finds its given there.
    extendingGivens: extendingModel?.givens,
    // **An imported file compiles over no base**: a
    // `MalloyImportTranslator` translates with no extending model. The langtests'
    // root compiles its children over its own base and marks itself; for it, and
    // with no base or no import, the key is absent and the inputs unchanged.
    ...(extendingModel !== undefined &&
    Object.keys(depTree ?? {}).length > 0 &&
    !importsCompileOverBase(that.root)
      ? {importsAlone: true}
      : {}),
    // **The base's sources that carry a `sourceID`.**
    // `initModelDef` seeds the base through `setEntry`, which
    // registers a source iff `entry.sourceID`; the crate emits no
    // `sourceID`, so it is told them. NOT the base's registry
    // keys: a harness-built base can list `root` in its registry
    // while `root`'s entry carries no id, and upstream registers
    // by the entry.
    // **The IDS, not the names:** an inherited
    // source keeps the base's `name@url`, and the crate keys its
    // registry entry by exactly that — a name alone would key
    // `flights@<this model's url>` against upstream's
    // `flights@file://test.malloy`.
    extendingRegistry: extendingModel?.contents
      ? Object.entries(extendingModel.contents)
          .filter(([, e]) => isSourceDef(e) && 'sourceID' in e && e.sourceID)
          .map(([, e]) => (e as {sourceID: string}).sourceID)
      : undefined,
    closure,
    // **The translator's OPTIONS.** Not in
    // the text: the constructor's `restrictedMode`, every `##!` source in
    // effect for this translation (`compilerFlagSrc`, which TestTranslator's
    // `compilerFlags` option seeds), and the base every `import` resolves
    // against.
    options: {
      restrictedMode: that.root.restrictedMode,
      compilerFlags: [...that.compilerFlagSrc],
      // **Which registered dialects are EXPERIMENTAL.** The gate
      // upstream applies is `getDialect(n).isExperimental()`, a property of the
      // HOST's registry (a test harness accepts the dialect under test), so no
      // amount of text tells the crate. `getDialects()` is the registry's own
      // enumeration.
      experimentalDialects: getDialects()
        .filter(d => d.isExperimental())
        .map(d => d.name),
      ...(that.importBaseURL ? {importBaseURL: that.importBaseURL} : {}),
      // **The virtual map the translator compiles under**: a query written into a SQL string
      // over a virtual source takes its table from it, so the schema request's text depends on
      // it; the Map-of-Maps as `{connection: {name: tablePath}}`.
      ...(that.root.virtualMap
        ? {virtualMap: virtualMapObject(that.root.virtualMap)}
        : {}),
      // **The grammar rule the text was parsed as**, when it is not a
      // document — `BetaExpression` parses fragments under `debugExpr`, and
      // `null` is a syntax error as a document and fine as an expression.
      ...(that.grammarRule !== 'malloyDocument'
        ? {rootRule: that.grammarRule}
        : {}),
    },
    // **The base's URL, even when its TEXT is not here.** The shim
    // keeps every text this seam has been handed and recovers the
    // base from that — see `textByUrl`. `mkModelID(url)` returns the
    // url itself, so this is the base's real url.
    baseUrl: typeof baseUrl === 'string' ? baseUrl : undefined,
    // **DID UPSTREAM ITSELF REJECT THIS MODEL?**
    //
    // `malloy-core` is a TRANSLATOR suite and much of it asserts that
    // bad input produces the right ERROR. When the crate refuses such
    // a model it is AGREEING with upstream, and STRICT must not throw
    // on it — that would score agreement as failure.
    //
    // A model reaches this branch having produced a `modelDef`, and
    // `hasErrors()` can STILL be true: the check forty lines below
    // turns exactly that into a fatal response. So this is read here
    // rather than inferred from the branch.
    upstreamErrored: that.root.logger.hasErrors(),
    // **The errors themselves, not only the bit.** An
    // agreement is a refusal on a model upstream ALSO rejected, and
    // `hasErrors()` on the root logger alone cannot show WHAT
    // upstream rejected.
    upstreamLog: that.root.logger
      .getLog()
      .filter(m => m.severity === 'error')
      .map(m => ({
        code: m.code,
        message: m.message,
        url: m.at?.url,
        line: m.at?.range?.start?.line,
      })),
    probe: {
      baseUrl: typeof baseUrl === 'string' ? baseUrl : null,
      baseTextFound:
        typeof baseUrl === 'string' &&
        importedText(that.root.importZone.get(baseUrl)) !== undefined,
      closureLen: closure.length,
    },
  };
  // **The root translator, NON-ENUMERABLE.** The seam reads it to tell a
  // declared fixture/caller root; the diag-recorder serialises this whole
  // object with JSON.stringify, and an enumerable translator on it would
  // throw `Converting circular structure to JSON` on every model, so
  // nothing would be written.
  Object.defineProperty(live, 'rootObject', {
    value: that.root,
    enumerable: false,
  });
  return live;
}

/**
 * **What the HOST told this translator beyond the shim's inputs — fork-only,
 * for the diagnostics recorder.** A fetch that FAILED is an error entry in a
 * zone, and `import-error`'s message is built from it; a pretranslated model
 * stands in for an import's text. Both change `problems`, and neither is in
 * `LiveInputs`: one text, `import "child"`, can fail in one test and be
 * pretranslated in another.
 */
function hostInputsOf(that: MalloyTranslator): {
  errors: Record<string, Record<string, string>>;
  pretranslated: Record<string, unknown>;
} {
  const errorsOf = <T>(z: Zone<T>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, e] of z.zone.entries()) {
      if (e.status === 'error') out[k] = e.message;
    }
    return out;
  };
  return {
    errors: {
      urls: errorsOf(that.importZone),
      tables: errorsOf(that.schemaZone),
      compileSQL: errorsOf(that.sqlQueryZone),
      connectionDialects: errorsOf(that.connectionDialectZone),
    },
    pretranslated: Object.fromEntries(
      [...that.importZone.zone.entries()].flatMap(([url, e]) =>
        e.status === 'present' && e.value.kind === 'model'
          ? [[url, e.value.modelDef]]
          : []
      )
    ),
  };
}

export abstract class MalloyTranslation {
  abstract root: MalloyTranslator;
  sqlSources: SQLSourceDef[] = [];
  modelDef: ModelDef;
  modelWasModified = false;
  imports: ImportLocation[] = [];
  compilerFlagSrc: string[] = [];

  getCompilerFlags(): Tag {
    return parseAnnotation(this.compilerFlagSrc).tag;
  }

  readonly parseStep: ParseStep;
  readonly importsAndTablesStep: ImportsAndTablesStep;
  readonly astStep: ASTStep;
  readonly metadataStep: MetadataStep;
  readonly completionsStep: CompletionsStep;
  readonly helpContextStep: HelpContextStep;
  readonly tablePathInfoStep: TablePathInfoStep;
  readonly translateStep: TranslateStep;

  readonly references: ReferenceList;

  constructor(
    readonly sourceURL: string,
    readonly importBaseURL: string | null = null,
    public grammarRule = 'malloyDocument'
  ) {
    this.modelDef = mkModelDef(sourceURL, mkModelID(sourceURL));
    /**
     * This is sort of the makefile for the translation, all the steps
     * and the dependencies of the steps are declared here. Then when
     * a translator method is called which needs the result of a step,
     * it asks the step what it needs to complete, and all the right
     * things will happen automatically.
     */
    this.parseStep = new ParseStep();
    this.metadataStep = new MetadataStep(this.parseStep);
    this.completionsStep = new CompletionsStep(this.parseStep);
    this.helpContextStep = new HelpContextStep(this.parseStep);
    this.importsAndTablesStep = new ImportsAndTablesStep(this.parseStep);
    this.astStep = new ASTStep(this.importsAndTablesStep);
    this.tablePathInfoStep = new TablePathInfoStep(this.parseStep);
    this.translateStep = new TranslateStep(this.astStep);
    this.references = new ReferenceList(sourceURL);
  }

  _urlIsFullPath: boolean | undefined = undefined;
  get urlIsFullPath(): boolean {
    if (this._urlIsFullPath === undefined) {
      try {
        const _checkFull = new URL(this.sourceURL);
        this._urlIsFullPath = true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : '';
        this._urlIsFullPath = false;
        this.root.logError(
          'failed-to-compute-absolute-import-url',
          `Could not compute full path URL: ${msg}`
        );
      }
    }
    return this._urlIsFullPath;
  }

  /**
   * The translators for the URLs this one imports. A URL has one translator
   * per translation, held on the root and shared by every importer.
   */
  importedTranslators(): MalloyTranslation[] {
    const translators: MalloyTranslation[] = [];
    for (const url of new Set(this.imports.map(i => i.importURL))) {
      const translator = this.root.urlTranslators.get(url);
      if (translator) {
        translators.push(translator);
      }
    }
    return translators;
  }

  getDependencies(): string[] {
    const dependencies = this.getDependencyTree();
    return [this.sourceURL, ...dependencyURLs(dependencies)];
  }

  getDependencyTree(): DependencyTree {
    const pretranslated = this.root.pretranslatedModel(this.sourceURL);
    if (pretranslated !== undefined) {
      return pretranslated.dependencies;
    }
    const dependencies: DependencyTree = {};
    for (const imported of this.importedTranslators()) {
      dependencies[imported.sourceURL] = imported.getDependencyTree();
    }
    return dependencies;
  }

  addReference(reference: DocumentReference): void {
    this.references.add(reference);
  }

  referenceAt(position: DocumentPosition): DocumentReference | undefined {
    return this.references.find(position);
  }

  /**
   * This returns a *final* response containing all problems, for when there are
   * errors and the translation needs to stop and report errors. When doing so,
   * it also reports warnings.
   */
  fatalResponse(): FatalResponse {
    return {
      final: true,
      ...this.problemResponse(),
    };
  }

  /**
   * The problem log can grow as progressively deeper questions are asked.
   * When returning "problems so far", make a snapshot.
   */
  problemResponse(): ProblemResponse {
    return {problems: this.problems()};
  }

  problems(): LogMessage[] {
    return [...this.root.logger.getLog()];
  }

  getLineMap(url: string): string[] | undefined {
    if (url === this.sourceURL) {
      return this.parseStep.sourceInfo?.lines;
    }
    return this.root.urlTranslators.get(url)?.parseStep.sourceInfo?.lines;
  }

  codeAtLocation(location: DocumentLocation) {
    const lines = this.getLineMap(location.url) || [];
    if (location.range.start.line === location.range.end.line) {
      return lines[location.range.start.line].slice(
        location.range.start.character,
        location.range.end.character
      );
    }
    let result = '';
    result += lines[location.range.start.line].slice(
      location.range.start.character
    );
    for (
      let lineNumber = location.range.start.line + 1;
      lineNumber < location.range.end.line;
      lineNumber++
    ) {
      result += lines[lineNumber];
    }
    result += lines[location.range.end.line].slice(
      0,
      location.range.end.character
    );
    return result;
  }

  prettyErrors(): string {
    let lovely = '';
    let inFile = '';
    for (const entry of this.root.logger.getLog()) {
      let cooked = entry.message;
      let errorURL = this.sourceURL;
      if (entry.at) {
        errorURL = entry.at.url;
        const lineNo = entry.at.range.start.line;
        const charFrom = entry.at.range.start.character;
        const lines = this.getLineMap(entry.at.url);
        if (lines) {
          const errorLine = lines[lineNo];
          cooked = `line ${lineNo + 1}: ${entry.message}\n  | ${errorLine}`;
          if (charFrom > 0) {
            cooked = cooked + `\n  | ${' '.repeat(charFrom)}^`;
          }
        } else {
          cooked = `line ${lineNo + 1}: char ${charFrom}: ${entry.message}`;
        }
      }
      if (inFile !== errorURL) {
        cooked = `FILE: ${errorURL}\n` + cooked;
        inFile = errorURL;
      }
      if (lovely !== '') {
        lovely = `${lovely}\n${cooked}`;
      } else {
        lovely = cooked;
      }
    }
    return lovely;
  }

  importNeeds(importURL: string): ModelDataRequest {
    const url = decodeURI(new URL(importURL, this.sourceURL).toString());
    const ret = this.root.urlTranslators.get(url)?.translate();
    if (ret?.compileSQL) {
      return {
        compileSQL: ret.compileSQL,
      };
    }
  }

  importModelDef(importURL: string): ModelDef | undefined {
    const url = decodeURI(new URL(importURL, this.sourceURL).toString());
    const imported = this.root.urlTranslators.get(url);
    if (imported) {
      const result = imported.translate();
      return result.modelDef;
    }
    return undefined;
  }

  private finalAnswer?: TranslateResponse;
  translate(extendingModel?: ModelDef): TranslateResponse {
    if (this.finalAnswer) {
      return this.finalAnswer;
    }
    const attempt = this.translateStep.step(this, extendingModel);
    if (attempt.final) {
      this.finalAnswer = attempt;
    }
    return attempt;
  }

  importAt(position: DocumentPosition): ImportLocation | undefined {
    // Here we assume that imports DO NOT overlap. And then we do a linear
    // search to find the one we're looking for.
    for (let index = 0; index < this.imports.length; index++) {
      const imp = this.imports[index];
      if (locationContainsPosition(imp.location, position)) {
        return imp;
      }
    }
    return undefined;
  }

  metadata(): MetadataResponse {
    return this.metadataStep.step(this);
  }

  tablePathInfo(): TablePathResponse {
    return this.tablePathInfoStep.step(this);
  }

  completions(position: {
    line: number;
    character: number;
  }): CompletionsResponse {
    return this.completionsStep.step(this, position);
  }

  helpContext(position: {
    line: number;
    character: number;
  }): HelpContextResponse {
    return this.helpContextStep.step(this, position);
  }

  defaultLocation(): DocumentLocation {
    return {
      url: this.sourceURL,
      range: {
        start: {line: 0, character: 0},
        end: {line: 0, character: 0},
      },
    };
  }

  rangeFromContext(pcx: ParserRuleContext): DocumentRange {
    return rangeFromContext(this.parseStep.sourceInfo, pcx);
  }

  /*
   Experimental dialect support, not confident this is how this should work.

   To prevent cascading errors, each translator will only warn once about use of an experimental dialect.

   To enable tests to run without having to enabled experimental dialects, there is a hook here for
   the owner of a Translator object to decide if we check the experimental flag.

   Not sure where the logic for this needs to go, this is just my first guess
   */

  private dialectAlreadyChecked: Record<string, boolean> = {};
  firstReferenceToDialect(dialect: string): boolean {
    if (this.dialectAlreadyChecked[dialect]) {
      return false;
    }
    this.dialectAlreadyChecked[dialect] = true;
    return true;
  }

  experimentalDialectEnabled(dialect: string): boolean {
    const experimental = this.getCompilerFlags().tag('experimental');
    return (
      experimental !== undefined &&
      (experimental.bare() || experimental.has('dialect', dialect))
    );
  }

  /**
   * Log, once per dialect per file, that this file uses an experimental
   * dialect without acknowledging it.
   */
  checkExperimentalDialect(dialect: string, at: DocumentLocation): void {
    if (
      this.firstReferenceToDialect(dialect) &&
      getDialect(dialect).isExperimental() &&
      !this.experimentalDialectEnabled(dialect)
    ) {
      this.root.logError('experimental-dialect-not-enabled', {dialect}, {at});
    }
  }
}

export class MalloyImportTranslator extends MalloyTranslation {
  constructor(
    url: string,
    readonly root: MalloyTranslator
  ) {
    super(url);
  }
}

/**
 * The main interface to Malloy translation. It has a call pattern
 * similar to a server. Once a translator is instantiated
 * you can request translations repeatedly. Responses to that request
 * will either be "NeedResponse" or "TranslateResponse" objects. The
 * correct pattern is to call "translation" in a loop, calling
 * "update" in response to each "NeedResponse" until a "TranslateResponse"
 * is returned. If you get a response with "final:true", there is
 * no need to call again, the translation is finished or error'd.
 */
export class MalloyTranslator extends MalloyTranslation {
  schemaZone = new Zone<SourceDef>();
  importZone = new Zone<ImportedCode>();
  /** One translator per URL for the whole translation, this one's included. */
  urlTranslators = new Map<string, MalloyTranslation>();
  private importsResolved = false;
  sqlQueryZone = new Zone<SQLSourceDef>();
  connectionDialectZone = new Zone<string>();
  logger: BaseMessageLogger;
  readonly root: MalloyTranslator;
  constructor(
    rootURL: string,
    importURL: string | null = null,
    preload: ParseUpdate | null = null,
    private readonly eventStream: EventStream | null = null,
    readonly restrictedMode: boolean = false,
    public virtualMap?: VirtualMap
  ) {
    super(rootURL, importURL);
    this.root = this;
    this.urlTranslators.set(rootURL, this);
    this.logger = new BaseMessageLogger(eventStream);
    // Fork-only: see `BaseMessageLogger.deferEvents`.
    if (process.env[DIAG_VAR]) this.logger.deferEvents();
    if (preload) {
      this.update(preload);
    }
  }

  update(dd: ParseUpdate): void {
    // **Fork-only, and this is the ONE funnel.** The constructor pushes the
    // root model's `{urls: {[url]: source}}` preload through here, and
    // `api/foundation/compile.ts` pushes every resolved IMPORT through here
    // too — so one call sees both, where hooking the constructor would see
    // only the first. No-op unless a corpus is being recorded.
    noteSources(dd.urls);
    // **The same funnel, for the ANSWERS.** `dd.tables` and `dd.compileSQL`
    // carry every schema the compiler is told, whoever produced it — a
    // connection's `fetchSchemaForTables` / `fetchSchemaForSQLStruct` via
    // `api/foundation/compile.ts`, or a spec's hand-written `compiler_needs`
    // with no connection at all. See `noteSchemas`.
    noteSchemas(dd.tables, dd.compileSQL);
    this.schemaZone.updateFrom(dd.tables, dd.errors?.tables);
    const imported: ZoneData<ImportedCode> = {};
    for (const [url, text] of Object.entries(dd.urls ?? {})) {
      imported[url] = {kind: 'text', text};
    }
    for (const [url, modelDef] of Object.entries(dd.translations ?? {})) {
      imported[url] = {kind: 'model', modelDef};
    }
    this.importZone.updateFrom(imported, dd.errors?.urls);
    this.sqlQueryZone.updateFrom(dd.compileSQL, dd.errors?.compileSQL);
    this.connectionDialectZone.updateFrom(
      dd.connectionDialects,
      dd.errors?.connectionDialects
    );
  }

  addURLTranslator(url: string): void {
    if (!this.urlTranslators.has(url)) {
      this.urlTranslators.set(url, this.newURLTranslator(url));
    }
  }

  protected newURLTranslator(url: string): MalloyTranslation {
    return new MalloyImportTranslator(url, this);
  }

  pretranslatedModel(url: string): ModelDef | undefined {
    const imported = this.importZone.get(url);
    return imported?.kind === 'model' ? imported.modelDef : undefined;
  }

  /**
   * Every imported URL this translation translated, as opposed to received already
   * translated, with the model to cache for it.
   */
  newlyTranslatedDependencies(): {url: string; modelDef: ModelDef}[] {
    const newModels: {url: string; modelDef: ModelDef}[] = [];
    for (const [url, translator] of this.urlTranslators) {
      if (translator === this || this.pretranslatedModel(url) !== undefined) {
        continue;
      }
      const result = translator.translate();
      if (result.modelDef) {
        newModels.push({
          url,
          modelDef: {
            ...result.modelDef,
            references: translator.references.toArray(),
            imports: [...translator.imports],
          },
        });
      }
    }
    return newModels;
  }

  /**
   * Parse this URL and every URL it imports, directly or not, asking the
   * host for whatever they need. URLs join `urlTranslators` as their
   * importers are parsed, and the loop reaches them in turn. Once nothing is
   * missing, the import graph is complete and is checked for loops.
   */
  resolveImports(): DataRequestResponse | ParseResponse {
    if (this.importsResolved) {
      return {};
    }
    const own = this.importsAndTablesStep.step(this);
    if (isNeedResponse(own) || this.logger.hasErrors()) {
      return own;
    }
    for (const translator of this.urlTranslators.values()) {
      if (
        translator === this ||
        this.pretranslatedModel(translator.sourceURL)
      ) {
        continue;
      }
      // After an error, keep parsing whatever has arrived, so every URL's
      // errors are reported, but ask the host for nothing more.
      const needs = translator.importsAndTablesStep.step(translator);
      if (isNeedResponse(needs) && !this.logger.hasErrors()) {
        return needs;
      }
    }
    if (this.logger.hasErrors()) {
      return own;
    }
    this.logCircularImport();
    this.importsResolved = true;
    return own;
  }

  private logCircularImport(): void {
    const done = new Set<MalloyTranslation>();
    const chain: MalloyTranslation[] = [];
    const visit = (translator: MalloyTranslation): boolean => {
      if (done.has(translator)) {
        return false;
      }
      const loopStart = chain.indexOf(translator);
      if (loopStart >= 0) {
        const importer = chain[chain.length - 1];
        const at = importer.imports.find(
          i => i.importURL === translator.sourceURL
        )?.location;
        this.logError(
          'circular-import',
          {loop: [...chain.slice(loopStart), translator].map(t => t.sourceURL)},
          {at}
        );
        return true;
      }
      chain.push(translator);
      for (const imported of translator.importedTranslators()) {
        if (visit(imported)) {
          return true;
        }
      }
      chain.pop();
      done.add(translator);
      return false;
    };
    visit(this);
  }

  private lockZonesIfRestricted(): void {
    if (!this.restrictedMode) return;
    this.schemaZone.lock();
    this.importZone.lock();
    this.sqlQueryZone.lock();
    this.connectionDialectZone.lock();
  }

  translate(extendingModel?: ModelDef): TranslateResponse {
    this.lockZonesIfRestricted();
    const response = super.translate(extendingModel);
    // Fork-only: under `MALLOY_RUST_AST_DIAG` the events wait for the final,
    // substituted log (`BaseMessageLogger.deferEvents`).
    if (response.final === true) this.logger.flushEvents();
    // **Fork-only: the one place every final `problems` list exists** —
    // a rejected model never reaches `compileQuery`, where the query recorder
    // sits. No-op unless a diagnostics corpus is being recorded.
    recordTranslation(
      this,
      this.sourceURL,
      importedText(this.importZone.get(this.sourceURL)),
      response.final === true,
      'modelDef' in response && response.modelDef !== undefined,
      this.problems(),
      () => liveInputsOf(this, extendingModel),
      () => hostInputsOf(this)
    );
    return response;
  }

  logError<T extends MessageCode>(
    code: T,
    parameters: MessageParameterType<T>,
    options?: Omit<LogMessageOptions, 'severity'>
  ): T {
    this.logger.log(
      makeLogMessage(code, parameters, {severity: 'error', ...options})
    );
    return code;
  }
}

interface ErrorData {
  tables: Record<string, string>;
  urls: Record<string, string>;
  compileSQL: Record<string, string>;
  translations: Record<string, string>;
  connectionDialects: Record<string, string>;
}

export interface URLData {
  urls: ZoneData<string>;
}
export interface ModelData {
  translations: ZoneData<ModelDef>;
}
export interface SchemaData {
  tables: ZoneData<SourceDef>;
}
export interface SQLSources {
  compileSQL: ZoneData<SQLSourceDef>;
}
export interface ConnectionDialects {
  connectionDialects: ZoneData<string>;
}
export interface UpdateData
  extends URLData, SchemaData, SQLSources, ModelData, ConnectionDialects {
  errors: Partial<ErrorData>;
}
export type ParseUpdate = Partial<UpdateData>;
