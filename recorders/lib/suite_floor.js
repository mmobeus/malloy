/*
 * The guard that says a suite actually ran.
 *
 * # Why this exists
 *
 * `captureAll` runs each suite as a child process and **swallows a non-zero
 * exit** — *"(publisher's suite exited non-zero — recording anyway)"* — which is
 * right, because upstream's suites have failing tests we do not own and a
 * recording is still worth taking. It is only right if something downstream
 * notices when a suite contributed *nothing*.
 *
 * Without it, `bun run test` failing in **0.5s** in a publisher checkout with
 * no `node_modules` lets every generator write a corpus with publisher's
 * records simply gone, with every check green. A drift comparison that refuses
 * on `drifted` alone refuses a record that *changed* and not one that
 * *vanished*.
 *
 * # What it asserts
 *
 * **A suite that contributed to the corpus on disk must contribute again.** Not
 * a count comparison — counts legitimately fall, as when a re-key merges
 * duplicates. What cannot
 * happen silently is a suite going to **zero** when the file being overwritten
 * says it had records.
 *
 * That is the narrowest invariant that catches "the suite did not run", and it
 * is the failure mode this project can least afford: **a corpus that shrinks is
 * indistinguishable from a corpus that got easier**, and every downstream floor
 * is expressed as a count.
 */
'use strict';

const fs = require('fs');

/**
 * # Why `--accept-drift` does not satisfy this
 *
 * `check_answers.js` exits 1 when records were not produced and advises
 * *"regenerate with --accept-drift"*, and the commonest cause of records not
 * being produced is **a suite that did not run**. If `--accept-drift` also
 * downgraded this throw to a warning, following that advice would disarm the
 * guard.
 *
 * One flag would mean two things: *expected values legitimately changed* and
 * *a whole population legitimately vanished*. Those are different
 * authorisations with different flags. `--drop-suite <name>` names the
 * population you mean, so authorising the loss of publisher cannot be a
 * side effect of accepting drift in malloy.
 *
 * @param {string} outPath   the corpus file about to be overwritten
 * @param {Record<string, number>} bySuite  the new per-suite counts
 * @param {Set<string>} dropSuites  suites authorised to vanish, from
 *   `--drop-suite`. A gone suite outside this set throws.
 * @throws if a suite that had records now has none and was not named
 */
function assertNoSuiteVanished(outPath, bySuite, dropSuites) {
  if (!fs.existsSync(outPath)) return; // first write, nothing to compare
  let prev;
  try {
    prev = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  } catch (e) {
    // **"I cannot verify" must not resolve to "proceed".**
    //
    // *An unreadable file is not evidence of anything* is true about **drift** —
    // you cannot compare values you cannot parse — and it is the wrong
    // conclusion for **this** guard, whose question is *"did a whole population
    // vanish?"*. Returning here would make **any parse failure** an escape,
    // which is unbounded: the same shape as `--accept-drift` excusing a loss
    // nobody argued about.
    //
    // Runs are killed mid-flight as routine, and a truncated corpus is
    // **exactly** the state most likely to accompany the failure this guards
    // against. `write_atomic.js` keeps the writes from leaving one; this keeps
    // a corpus that is truncated anyway from silencing the guard.
    throw new Error(
      `refusing to overwrite ${outPath}: its current contents do not parse, so ` +
        'whether a suite vanished cannot be determined.\n' +
        `  ${e.message}\n` +
        'A truncated corpus is what a killed generator used to leave behind. ' +
        'Inspect it, and delete it deliberately if you really mean to regenerate ' +
        'from nothing — a missing file is the one case this guard cannot check ' +
        'and does not try to.\n'
    );
  }
  const was = (prev && prev.counts && prev.counts.bySuite) || {};
  const gone = Object.keys(was).filter(s => was[s] > 0 && !(bySuite[s] > 0));
  if (gone.length === 0) return;

  const allowed = dropSuites instanceof Set ? dropSuites : new Set();
  const unauthorised = gone.filter(s => !allowed.has(s));
  const detail = gone.map(s => `  ${s}: ${was[s]} record(s) -> 0`).join('\n');
  const message =
    `refusing to overwrite ${outPath}:\n${detail}\n` +
    'A suite that contributed before contributed nothing this run, which almost ' +
    'always means it did not run — check the capture log for "exited non-zero", ' +
    'and that the suite\'s dependencies are installed.\n' +
    '**--accept-drift does NOT authorise this** — that flag is about values that ' +
    'changed, not populations that vanished, and conflating the two let the ' +
    'documented remedy for a missing suite delete it.\n' +
    `If you mean it, name it: --drop-suite ${gone.join(' --drop-suite ')}\n`;
  if (unauthorised.length) throw new Error(message);
  process.stderr.write(
    `WARNING (--drop-suite ${gone.join(' ')}): ${detail}\n` +
      'authorised by name, so proceeding.\n'
  );
}

/**
 * `--drop-suite <name>`, repeatable. Returns a Set, empty when absent — so a
 * caller that forgets to pass it gets the strict behaviour rather than the
 * permissive one.
 */
function dropSuitesFrom(argv) {
  const out = new Set();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--drop-suite' && argv[i + 1]) out.add(argv[i + 1]);
  }
  return out;
}

module.exports = {assertNoSuiteVanished, dropSuitesFrom};
