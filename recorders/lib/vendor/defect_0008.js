/*
 * Does a filter clause reproduce the 0008 defect?
 *
 * Shared by `gen_filter_sql_corpus.js` (which marks cases) and
 * `check_filter_sql.js` (which detects the marking becoming false). Two copies
 * of this would be two definitions of the defect, and the checker's whole job
 * is to notice when upstream stops matching the generator.
 *
 * THE DEFINITION, AND THE ONE THAT DOES NOT WORK
 * ----------------------------------------------
 * 0008 is: `and` joins its members with a bare ` AND `, so a member whose own
 * SQL carries an unparenthesized top-level `OR` gets re-rooted, because SQL
 * binds `AND` tighter.
 *
 * Asking only *"does some member have an unwrapped OR?"*, a property of the
 * member alone, is wrong in the one case that matters most: after upstream
 * fixes 0008, the members still have unwrapped ORs, but the parent wraps them.
 * That detector would keep saying "reproduces", so `check_filter_sql.js` would
 * classify a genuine upstream fix as unexplained drift instead of "no longer
 * reproducing", losing the single most useful signal the alarm has.
 *
 * So the question has to be about the **join**, not the member: is a member
 * with an unwrapped `OR` embedded into an `and` parent *without* parentheses?
 */

'use strict';

/** An `OR` outside every parenthesis — the shape `AND` re-roots. */
function hasUnwrappedOr(sql) {
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && sql.slice(i, i + 4) === ' OR ') return true;
  }
  return false;
}

/**
 * @param compile  (clause) => SQL string, already bound to type/column/dialect
 */
function reproduces(clause, compile) {
  if (!clause || typeof clause !== 'object') return false;

  if (Array.isArray(clause.members)) {
    // Only an `and` parent can re-root a member's `OR`. An `or` parent joining
    // an unwrapped `OR` is harmless at that level — `(a OR b) OR c` and
    // `a OR b OR c` agree — though the result propagates upward, which the
    // recursion below picks up if an `and` sits above it.
    if (clause.operator === 'and') {
      let parentSql;
      try {
        parentSql = compile(clause);
      } catch {
        parentSql = null;
      }
      if (parentSql !== null) {
        for (const m of clause.members) {
          let memberSql;
          try {
            memberSql = compile(m);
          } catch {
            continue;
          }
          if (!hasUnwrappedOr(memberSql)) continue;
          // Wrapped by the parent? Then the grouping survived and this join is
          // fine — which is exactly what an upstream fix looks like.
          if (parentSql.includes(`(${memberSql})`)) continue;
          if (parentSql.includes(memberSql)) return true;
        }
      }
    }
    if (clause.members.some(m => reproduces(m, compile))) return true;
  }

  if (clause.expr && reproduces(clause.expr, compile)) return true;
  return false;
}

module.exports = {hasUnwrappedOr, reproduces};
