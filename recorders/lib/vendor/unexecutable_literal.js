/*
 * Does this SQL carry a temporal literal no database will accept?
 *
 * Both known shapes come out of `expandLiteral` in `filter_compilers.ts`, and
 * both have the same user-visible failure: a filter that PARSES cleanly turns
 * into SQL the database rejects, with nothing in the error pointing back at the
 * filter. They are separate defects because they are separate branches of that
 * function and need separate fixes.
 *
 *   0009  The Luxon branch. `DateTime.fromFormat` fails, and an invalid Luxon
 *         `DateTime` renders as the literal STRING "Invalid DateTime", which is
 *         passed through as a timestamp.
 *
 *   0010  The pass-through branch. A seconds-granularity literal is emitted
 *         untouched, so an ISO 8601 comma decimal mark — `10:30:45,5`, which
 *         the filter grammar accepts — reaches SQL as-is.
 *
 * WHY THIS IS A DEFINITION AND NOT A LIST OF IDS
 * ---------------------------------------------
 * The execution oracle cannot adjudicate a case whose SQL will not run, so it
 * has to know which those are. A hand-written skip list would grow silently:
 * add a corpus case with a third broken shape and it would be quietly excluded
 * as "expected". Deriving the marking from the defect instead lets the oracle
 * assert BOTH directions — every unexecutable case is a marked one, and every
 * marked one really does fail to execute. A new shape then shows up as an
 * unexplained failure, which is what it is.
 *
 * This is the same rule the 0008 marking follows; see `defect_0008.js`.
 */

'use strict';

/** What Luxon's `toFormat()` returns for an invalid `DateTime`. */
const LUXON_INVALID = 'Invalid DateTime';

/**
 * What a database will parse as a timestamp.
 *
 * A claim about the *database*, not about a dialect's SQL generation — and
 * verified as one, in both directions, for every dialect the oracle runs
 * against. duckdb and postgres agree on all 24 cases; a dialect that did not
 * would show up as OVER-MARKED or UNEXPLAINED rather than being absorbed.
 *
 * The trailing `.` with no digits after it is deliberate. `2001-02-03 04:05:06.`
 * is the same pass-through artifact as the comma — upstream emits it for
 * `2001-02-03 04:05:06.` — but duckdb *accepts* it, so eighteen cases carrying
 * it are perfectly adjudicable. A first draft of this pattern required digits
 * after the dot and over-marked those eighteen, which would have silently
 * dropped them from the oracle as "expected to fail". The two-way check in
 * `check_row_equality.js` is what caught it, and is what keeps this pattern a
 * claim about duckdb rather than a guess.
 */
const SQL_TIMESTAMP = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d*)?$/;

/**
 * Each `TIMESTAMP '…'` / `TIMESTAMPTZ '…'` literal in `sql`, with the timezone
 * name (which upstream appends inside the quotes) split back off.
 */
function timestampLiterals(sql) {
  const out = [];
  for (const m of sql.matchAll(/TIMESTAMP(TZ)? '((?:[^']|'')*)'/g)) {
    const body = m[2].replace(/''/g, "'");
    // A TIMESTAMPTZ literal is "<civil> <zone>"; the zone has no spaces.
    const civil = m[1] ? body.replace(/ [A-Za-z_]+\/[A-Za-z_+-]+$/, '') : body;
    out.push(civil);
  }
  return out;
}

/**
 * @returns {null | {defect: string, shape: string, literal: string}}
 */
function unexecutableLiteral(sql) {
  for (const literal of timestampLiterals(sql)) {
    if (literal.includes(LUXON_INVALID)) {
      return {defect: '0009', shape: 'luxon invalid marker', literal};
    }
    if (!SQL_TIMESTAMP.test(literal)) {
      return {defect: '0010', shape: 'literal passed through unnormalized', literal};
    }
  }
  return null;
}

module.exports = {LUXON_INVALID, SQL_TIMESTAMP, timestampLiterals, unexecutableLiteral};
