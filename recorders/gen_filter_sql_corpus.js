#!/usr/bin/env node
/*
 * Record what upstream compiles each filter clause into.
 *
 *   node recorders/gen_filter_sql_corpus.js <path-to-malloy-checkout> [--accept-drift]
 *
 * WHAT THIS IS FOR
 * ----------------
 * The target is `filter_compilers.ts` — filter clause to SQL fragment. This records upstream's output for every clause we have, so the
 * Rust port has red-green from the same data that proves TypeScript parity, and
 * so `cargo test` means something with no TypeScript checkout present.
 *
 * It is a **supplement to the acceptance gate, not a substitute**. The gate
 * (`check_gate.js`) runs Malloy's own suite and asserts *results*; this asserts
 * *text*. Where the two disagree, the gate wins and this corpus is what
 * changes.
 *
 * WHY TEXT, AND WHY THAT MATTERS MORE THAN IT LOOKS
 * ------------------------------------------------
 * Malloy content-hashes generated SQL: `mkBuildID(connectionDigest, sql)` keys
 * `BuildManifest.entries`, which name persisted tables. Different SQL means a
 * missed lookup, so a `persist`ed source silently stops using its
 * materialization (or errors, under a strict manifest). Byte-identical output
 * is therefore a *product* property, not just a convenient assertion — which is
 * why the port reproduces upstream's defects here rather than fixing them.
 *
 * THE CLAUSES COME FROM TWO PLACES, AND THE SECOND IS THE POINT
 * ------------------------------------------------------------
 * Most cases are replayed from the four filter corpora — those already carry
 * every parse shape upstream's grammar produces.
 *
 * But **almost none of those cases mix `and` with `or`**, and upstream's own
 * `db_filter_expressions.spec.ts` has none at all. That shared blind spot is
 * where defect 0008 lives. A corpus built by replaying alone would inherit it,
 * so the mixed shapes are *added* here, with safe controls beside the unsafe
 * ones so an over-parenthesizing fix is as visible as an under-parenthesizing
 * one.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {rsLib} = require('./lib/rs');
const {corpusPath} = require('./lib/corpus');

const {generatedFrom} = require('./lib/generated_from');

const {forkPath} = require('./lib/fork');
const malloyRoot = process.argv.slice(2).find(a => !a.startsWith('--')) || forkPath();
const acceptDrift = process.argv.includes('--accept-drift');
if (!malloyRoot) {
  console.error(
    'usage: node recorders/gen_filter_sql_corpus.js <path-to-malloy-checkout> ' +
      '[--dialect=duckdb] [--accept-drift]'
  );
  process.exit(2);
}

const dist = path.join(malloyRoot, 'packages/malloy/dist');
const filterDist = path.join(malloyRoot, 'packages/malloy-filter/dist');

const F = require(path.join(filterDist, 'index.js'));
const {FilterCompilers} = require(path.join(dist, 'model/filter_compilers.js'));
const {getDialect} = require(path.join(dist, 'dialect/dialect_map.js'));

/**
 * One recording per dialect.
 *
 * `verbatim` is N promises rather than one — "byte-identical to what" only has
 * an answer relative to a dialect — so each claimed dialect gets its own corpus
 * file with its own drift alarm.
 *
 * duckdb is the default because it is embedded, which is what made the
 * acceptance gate affordable in the first place.
 */
const DIALECT = (process.argv.find(a => a.startsWith('--dialect=')) || '=duckdb').split('=')[1];
const d = getDialect(DIALECT);

/**
 * The `QueryInfo.queryTimezone` settings each temporal case is recorded under.
 *
 * **Temporal only.** The other three languages never read `QueryInfo`, so
 * recording them three times would triple the corpus to prove nothing.
 *
 * **Two zones rather than one, and the second is a control.** The generated SQL
 * embeds the zone as a *string* and lets the database do the conversion — it
 * never computes an offset — so one zone verifies the shape and a second exists
 * to catch a port that hard-codes it. `Asia/Kolkata` is the better second
 * precisely because it is a half-hour zone: anyone who "helpfully" computed an
 * offset instead of passing the name through fails there and nowhere else.
 */
const TIMEZONES = [undefined, 'America/Los_Angeles', 'Asia/Kolkata'];

/**
 * The column expression every case is compiled against, **quoted the way this
 * dialect quotes**.
 *
 * It was the constant `'"x"'` for as long as every claimed dialect used double
 * quotes, and mysql is what exposed that as an assumption rather than a choice.
 * Upstream's boolean compiler decides between two semantically equal forms by
 * regex-matching the column SQL against a pattern built from **the dialect's
 * own quote character**:
 *
 * ```text
 * column "x"   ->  COALESCE("x", false)              <- mysql, wrongly
 * column `x`   ->  (`x`) IS NOT NULL AND (`x`)       <- mysql, as a user sees it
 * ```
 *
 * So a double-quoted column recorded 21 mysql cases under an input no mysql
 * user could produce. The corpus is a recording of what upstream does; feeding
 * it a column upstream would never emit makes it a recording of something else.
 */
const COLUMN = d.sqlQuoteIdentifier('x');

/**
 * Which Malloy column types each filter language is applied to.
 *
 * Temporal gets two: the type parameter is load-bearing there — 168 of 175
 * temporal clauses compile differently for `date` than for `timestamp`.
 * `timestamptz` is declared upstream and has no corpus case, so it is left out
 * rather than recorded from a declaration.
 */
const LANGUAGES = {
  boolean: {parser: F.BooleanFilterExpression, types: ['boolean']},
  number: {parser: F.NumberFilterExpression, types: ['number']},
  string: {parser: F.StringFilterExpression, types: ['string']},
  temporal: {parser: F.TemporalFilterExpression, types: ['date', 'timestamp']},
};

/**
 * The shapes neither corpus covers.
 *
 * `safe: true` marks a control — a case of the same shape that must NOT change
 * if defect 0008 is fixed. Without controls, a fix that wraps everything
 * indiscriminately looks identical to a fix that wraps the right things.
 */
const ADDED = {
  number: [
    {input: '20 or >1 and <10', why: 'or under and — defect 0008'},
    {input: 'not [1 to 10] and 5', why: 'negated range under and — defect 0008'},
    {input: '[1 to 10] or 20 and 30', why: 'range and or under and'},
    {input: '5 and 6 or 7', why: 'and first: no or to leak', safe: true},
    {input: '(20 or >1) and <10', why: 'user-parenthesized', safe: true},
    {input: 'not 5 and 6', why: 'negated equality is already wrapped', safe: true},
    // `invert_compare` maps `>` to `<=`, and no filter corpus holds an input
    // matching `not\s*>(?!=)`, so a mutant inverting a negated `>` to `<`
    // instead of `<=` would survive without this case. `not >= 42` is witnessed
    // and exercises a different arm of the same `match`.
    //
    // **This input can exist** — a negated strict inequality is ordinary filter
    // syntax — so it is written rather than labelled `EQUIVALENT:`, the
    // distinction between an input a user can write and one only the parser's
    // recovery produces.
    {input: 'not > 42', why: 'negated strict > — the invert_compare arm nothing witnessed'},
    {input: 'not (> 1 and < 10)', why: 'negated strict bounds, both arms at once'},
  ],
  string: [
    {input: 'A|B;C', why: 'or under and — defect 0008'},
    {input: 'foo%|bar%;-baz', why: 'LIKE alternation under and — defect 0008'},
    {input: '-A;C', why: 'negated equality is already wrapped', safe: true},
    {input: 'foo%;-bar', why: 'negated LIKE is already wrapped', safe: true},
    // `^` is the escape character duckdb and postgres use, so a LIKE pattern
    // containing one literally must double it AND set the `ESCAPE '^'` clause
    // even where nothing else needed escaping. Neither the recorded patterns nor
    // upstream's filter spec files contain a `^`, so nothing else witnesses it.
    //
    // **This input can exist**: `^` is an ordinary character in a string
    // filter, which is why it is written rather than labelled `EQUIVALENT:`.
    {input: 'a^b%', why: 'literal ^ inside a LIKE pattern'},
    {input: '^%', why: 'a LIKE pattern that is only the escape character'},
  ],
  // `2024 or 2025 and 2026` is deliberately absent: the temporal corpus already
  // holds it, and replaying it here would record the same clause twice under two
  // ids. It is the only mixed-and/or case any existing corpus has.
  temporal: [
    {input: 'not 2009-01-01 and before 2005-01-01', why: 'negated date under and — defect 0008'},
    {
      input: '2009-01-01 or 2002-02-03 and before 2005-01-01',
      why: 'or under and — defect 0008',
    },
    {input: '2001-02-03 and before 2005-01-01', why: 'plain date is AND-shaped', safe: true},
    {input: 'not before 2005-01-01 and 2001-02-03', why: 'negated before is simple', safe: true},
  ],
  // boolean has no `and`/`or` in its grammar at all, so it cannot exhibit this.
  // Stated rather than left as an empty entry someone later reads as an
  // oversight: `booleanCompile` has no members case.
  boolean: [],
};

/**
 * A stable id for an added case, derived from its input.
 *
 * **Never from its position in the list.** With an array index, deleting one
 * entry silently re-points `mixed-temporal-2` at a different filter — which the
 * drift guard then reports as upstream changing its output.
 * A corpus id is a promise that the same id means the same case forever; an
 * index breaks that promise every time someone edits the list above, and turns
 * the drift alarm into a liar.
 */
function addedId(language, input) {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  const digest = crypto.createHash('sha256').update(input).digest('hex').slice(0, 6);
  return `mixed-${language}-${slug}-${digest}`;
}

// ---------------------------------------------------------------------------
// Defect 0008, computed rather than hand-listed
// ---------------------------------------------------------------------------

/**
 * **Computed from the defect's definition**, exactly as the filter corpora
 * compute their defect marking — a hand-maintained list of case ids goes stale
 * silently, and stops marking the moment upstream changes anything.
 *
 * The definition lives in `lib/defect_0008.js`, shared with the checker: two
 * copies would be two definitions, and the checker exists to notice when this
 * one stops holding.
 */
const {reproduces} = rsLib('defect_0008');
// Defects 0009 and 0010: upstream emits a temporal literal no database will
// accept. See `lib/unexecutable_literal.js`.
const {unexecutableLiteral} = rsLib('unexecutable_literal');
const {writeFileAtomic} = rsLib('write_atomic');
const {assertOracleIsNotSubstituted} = rsLib('oracle_purity');
assertOracleIsNotSubstituted();
/** The dialect defects 0009 and 0010 are *detected* against. See `record()`. */
const DETECT = getDialect('duckdb');

const reproduces0008 = (clause, type) =>
  reproduces(clause, c => FilterCompilers.compile(type, c, COLUMN, d, {}));

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

const cases = [];
const failures = [];
let replayed = 0;
let added = 0;

function record({id, group, language, input, clause, origin, why, safe}) {
  const {types} = LANGUAGES[language];
  // Only temporal varies by timezone; everything else is recorded once.
  const zones = language === 'temporal' ? TIMEZONES : [undefined];
  for (const type of types) {
    for (const tz of zones) {
    const qi = tz ? {queryTimezone: tz} : {};
    let sql;
    try {
      sql = FilterCompilers.compile(type, clause, COLUMN, d, qi);
    } catch (e) {
      failures.push(`${language} ${JSON.stringify(input)} as ${type}: ${e.message}`);
      continue;
    }
    const entry = {
      id: `${id}-${type}${tz ? '-' + tz.replace(/[^A-Za-z0-9]+/g, '_') : ''}`,
      group,
      language,
      input,
      malloyType: type,
      ...(tz ? {queryTimezone: tz} : {}),
      sql,
    };
    if (origin === 'added') {
      entry.origin = 'added';
      entry.why = why;
    }
    // Defects are marked from their DEFINITIONS, never from a list of ids, so
    // that widening the corpus marks new cases automatically and a fix upstream
    // un-marks them. `check_row_equality.js` then asserts the marking is exact
    // in both directions.
    const defects = [];
    if (reproduces0008(clause, type)) defects.push('0008');
    // **Detected against a FIXED dialect, not this one.** 0009 and 0010 live in
    // `expandLiteral`, which runs before any dialect member is consulted, so
    // whether a clause carries them is dialect-independent — but how the defect
    // *looks* in SQL is not. duckdb spells the bad literal plainly as
    // `TIMESTAMP '…'`; mysql with a query timezone buries the same literal
    // inside `CONVERT_TZ('…', …)`, where a textual scan misses it and most of
    // the marking silently drops.
    //
    // Marking the defect where it *is* rather than where it happens to be
    // legible keeps one definition across dialects. What each database then
    // does with the bad SQL is measured by the oracle, not predicted here —
    // and they do not agree.
    const broken = unexecutableLiteral(FilterCompilers.compile(type, clause, '"x"', DETECT, qi));
    if (broken) defects.push(broken.defect);
    if (defects.length) entry.reproduces = defects;
    else if (safe) entry.control = 'must not change when 0008 is fixed';
    cases.push(entry);
    }
  }
}

// 1. Replay every clause the filter corpora already hold.
for (const language of Object.keys(LANGUAGES)) {
  const corpus = JSON.parse(
    fs.readFileSync(corpusPath(`${language}.json`), 'utf8')
  );
  for (const c of corpus.cases) {
    const clause = c.expect && c.expect.parsed;
    // A case whose input does not parse has no clause to compile. It is still a
    // real corpus case — it pins an error message — but it is this corpus's
    // input that is absent, not its expectation.
    if (!clause) continue;
    replayed++;
    record({
      id: `replay-${language}-${c.id}`,
      group: c.group,
      language,
      input: c.input,
      clause,
      origin: 'replayed',
    });
  }
}

// 2. Add the shapes neither corpus covers.
for (const [language, list] of Object.entries(ADDED)) {
  for (const spec of list) {
    const r = LANGUAGES[language].parser.parse(spec.input);
    if (!r.parsed) {
      failures.push(
        `ADDED case does not parse: ${language} ${JSON.stringify(spec.input)} — ` +
          (r.log || []).map(l => l.message).join('; ')
      );
      continue;
    }
    added++;
    record({
      id: addedId(language, spec.input),
      group: 'mixed and/or (added)',
      language,
      input: spec.input,
      clause: r.parsed,
      origin: 'added',
      why: spec.why,
      safe: spec.safe,
    });
  }
}

if (failures.length) {
  console.error(`${failures.length} case(s) failed to build:`);
  for (const f of failures.slice(0, 10)) console.error(`  ${f}`);
  process.exit(1);
}

const corpus = {
  description:
    'What upstream compiles each filter clause into, for one dialect. ' +
    'Supplement to the acceptance gate, which asserts results rather than text.',
  dialect: DIALECT,
  column: COLUMN,
  timezones: TIMEZONES.map(t => t ?? null),
  generatedFrom: generatedFrom(malloyRoot, 'recorders/gen_filter_sql_corpus.js', {dialect: DIALECT}),
  defectReports: {
    '0008':
      'and/or join members without parentheses; SQL binds AND tighter, so a ' +
      'member carrying an unwrapped top-level OR is re-rooted and the filter ' +
      'matches the wrong rows; the recorded rows keep it.',
    '0009':
      "expandLiteral's Luxon branch renders a failed parse as the literal " +
      'string "Invalid DateTime", which reaches SQL as a timestamp. duckdb ' +
      'rejects the query. Reproduced in verbatim and faithful; corrected ' +
      'raises the diagnostic the report asks for instead.',
    '0010':
      "expandLiteral's pass-through branch emits a seconds-granularity " +
      'literal untouched, so an ISO 8601 comma decimal mark — which the ' +
      'grammar accepts on purpose — reaches SQL as-is and no database will ' +
      'run it. Reproduced in verbatim and faithful; corrected normalises it.',
  },
  cases,
};

// ---------------------------------------------------------------------------
// Drift guard — the same rule gen_corpus.js enforces
// ---------------------------------------------------------------------------

// duckdb keeps the unsuffixed name: it is the corpus every existing journal
// entry, task and test refers to, and renaming it would break more than it
// would tidy.
const outPath = corpusPath(
  DIALECT === 'duckdb' ? 'filter-sql.json' : `filter-sql-${DIALECT}.json`
);
if (fs.existsSync(outPath) && !acceptDrift) {
  const old = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  const oldById = new Map(old.cases.map(c => [c.id, c]));
  const drifted = cases.filter(c => oldById.has(c.id) && oldById.get(c.id).sql !== c.sql);
  if (drifted.length) {
    console.error(
      `refusing to overwrite: ${drifted.length} case(s) compile differently than recorded.`
    );
    console.error(
      'The corpus is a RECORDING of upstream. Overwriting destroys the evidence that it moved.'
    );
    for (const c of drifted.slice(0, 5)) {
      console.error(`\n  ${c.id}  ${JSON.stringify(c.input)}`);
      console.error(`    was: ${oldById.get(c.id).sql}`);
      console.error(`    now: ${c.sql}`);
    }
    console.error('\nIf upstream really changed, re-run with --accept-drift.');
    process.exit(1);
  }
}

writeFileAtomic(outPath, JSON.stringify(corpus, null, 2) + '\n');

const marked = cases.filter(c => c.reproduces).length;
const controls = cases.filter(c => c.control).length;
console.error(`filter-sql corpus: ${cases.length} case(s) -> ${path.relative(process.cwd(), outPath)}`);
console.error(`  ${replayed} clause(s) replayed from the filter corpora, ${added} added`);
console.error(`  dialect ${DIALECT}, upstream ${corpus.generatedFrom.upstream.short}`);
const byDefect = {};
for (const c of cases.filter(c => c.reproduces)) {
  for (const d of c.reproduces) byDefect[d] = (byDefect[d] || 0) + 1;
}
console.error(
  `  ${marked} case(s) reproduce a recorded defect (` +
    Object.entries(byDefect)
      .sort()
      .map(([d, n]) => `${d}: ${n}`)
      .join(', ') +
    `), ${controls} control(s) beside them`
);
const tzCases = cases.filter(c => c.queryTimezone).length;
console.error(`  ${tzCases} case(s) carry a queryTimezone (${TIMEZONES.filter(Boolean).join(', ')})`);
