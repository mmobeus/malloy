/*
 * Comparing two sets of graph answers.
 *
 * Shared by gen_answer_corpus.js (which must refuse to overwrite drift) and
 * check_answers.js (which reports it), so the two can never disagree about what
 * "the same" means.
 */
'use strict';

/** Stable stringify, so key order never counts as a difference. */
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') {
    return (
      '{' +
      Object.keys(v)
        .sort()
        .map(k => JSON.stringify(k) + ':' + canon(v[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(v === undefined ? null : v);
}

/**
 * @returns {{drifted: Array, missing: Array, added: Array, matched: number}}
 *   `drifted` — same query IR, different answers. The one that matters.
 *   `missing` — recorded but not produced this run.
 *   `added`   — produced but not recorded.
 *
 * **`phase` is deliberately not compared.** It says where a recording was
 * taken, not what the graph answered, so comparing it would report a harness
 * detail as an implementation change. The regression that would hide behind
 * that is caught by the answers anyway: if the `post` capture point stopped
 * firing, a grouped query would fall back to its `pre` record and its
 * `groupSet`/`depth`/`childGroups` would collapse to zero — which is drift,
 * and loud.
 */
function compare(recorded, produced) {
  const byKey = new Map(produced.map(r => [r.key, r]));
  const drifted = [];
  const missing = [];
  let matched = 0;

  for (const want of recorded) {
    const got = byKey.get(want.key);
    if (!got) {
      missing.push(want);
      continue;
    }
    byKey.delete(want.key);
    if (canon(want.answers) === canon(got.answers)) {
      matched++;
      continue;
    }
    const diffs = [];
    const n = Math.max(want.answers.length, got.answers.length);
    for (let i = 0; i < n; i++) {
      const a = want.answers[i];
      const b = got.answers[i];
      if (canon(a) !== canon(b)) {
        for (const f of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
          if (canon(a && a[f]) !== canon(b && b[f])) {
            diffs.push({
              path: (a && a.path) ?? (b && b.path) ?? `#${i}`,
              field: f,
              recorded: a && a[f],
              produced: b && b[f],
            });
          }
        }
      }
    }
    drifted.push({key: want.key, turtleName: want.turtleName, diffs});
  }
  // NO `rekeyed` BUCKET, DELIBERATELY.
  //
  // Pairing an unmatched record with a produced one whose answers are identical
  // would call that "the same query under a different key". It is not: the key
  // IS a hash of the (normalised) input, so a different key means a different
  // input, full stop. Two genuinely different filters — `airport_count >= $B`
  // and `state in $ALLOWED` — can produce the same field names.
  // ANSWER-EQUALITY IS NOT QUERY-EQUALITY, and pairing on it would invent a
  // category that does not exist.
  return {drifted, missing, added: [...byKey.values()], matched};
}

module.exports = {compare, canon};
