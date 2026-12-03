#!/usr/bin/env node
/*
 * How many recorded cases may fail to reproduce before a regeneration refuses.
 *
 *   node tools/checks/lib/missing_ceiling.js --self-test
 *
 * WHY THIS EXISTS
 * ---------------
 * A drift check has two counters and they are different failures. A record that
 * CHANGED means upstream compiles it differently. A record that VANISHED means
 * it was not produced at all -- the key moved, or the recording hook never
 * fired. A caller that reads only the first can print `no drift` while
 * dropping hundreds of records.
 *
 * A caller that computes `missing`, prints it, and refuses on `drifted` alone
 * can report a regeneration of `query-sql.json` as
 *
 *     0 shared, 1043 not produced, 1043 new
 *
 * and write, exit 0. Every key in the corpus replaced may be legitimate -- a
 * recorder edit rekeys it -- but it must be a decision.
 *
 * WHY A CEILING AND NOT ZERO
 * --------------------------
 * A handful is expected: the suite does not compile an identical set of
 * queries every run (around 4 of 959). A large number means the hook stopped
 * firing, which is a different problem. **A reason and no number do not add up
 * to a bound**, so this is the number.
 *
 * And zero would be worse than nothing. While a unit is climbing, ordinary
 * churn is expected; a guard that fires on every run is a guard that gets
 * `--accept-drift` by reflex, and then guards nothing.
 *
 * 1% never fires on the usual 0.4% and always fires on a rekey.
 */
'use strict';

/** Fraction of the prior corpus that may vanish without an argument. */
const MISSING_RATE = 0.01;

/** How many keys of each kind to print when the ceiling is breached. */
const SAMPLE = 5;

/**
 * @param {number} priorCount how many cases the recorded corpus held
 * @returns {number} the largest `missing` that still writes. At least 1, so a
 *   small corpus does not get a ceiling of zero by rounding.
 */
function missingCeiling(priorCount) {
  return Math.max(1, Math.floor(priorCount * MISSING_RATE));
}

/**
 * The message a caller prints before exiting. **Names both readings**, because
 * the counter cannot tell them apart and the operator can.
 */
function missingMessage(missing, priorCount, samples) {
  let body =
    `\n${missing} of ${priorCount} recorded case(s) WERE NOT PRODUCED, ceiling ` +
    `${missingCeiling(priorCount)}. Either the key changed -- a recorder edit ` +
    'rekeys the whole corpus, which is legitimate and must be said out loud -- ' +
    'or the recording hook stopped firing and the suite contributed nothing. ' +
    'Decide which, then re-run with --accept-drift.\n';

  // **The keys, because the counts cannot tell the two readings apart and the
  // keys can.** A rekey pairs off: as many gone as arrived, and the arrivals
  // are the same queries under new ids. A dead hook does not: records vanish
  // and nothing replaces them.
  //
  // A run that reports `0 changed, 345 not produced, 355 new` once and never
  // again leaves its counts in a log, but the keys do not survive the run, so
  // they are printed here or not at all.
  //
  // The `drifted` branch in every caller prints `drifted.slice(0, 5)`. **The
  // quieter, more serious failure names its keys too.**
  if (samples && (samples.gone || samples.added)) {
    const gone = (samples.gone || []).slice(0, SAMPLE);
    const added = (samples.added || []).slice(0, SAMPLE);
    body += `\n  NOT PRODUCED (${(samples.gone || []).length}), first ${gone.length}:\n`;
    body += gone.map(k => `    ${k}\n`).join('');
    body += `  NEW (${(samples.added || []).length}), first ${added.length}:\n`;
    body += added.map(k => `    ${k}\n`).join('');
    body +=
      '\n  If these pair off one-for-one, the key moved and the population is ' +
      'the same.\n  If the NEW list is empty, the records vanished and nothing ' +
      'replaced them.\n';
    // **By SUITE, because the count alone cannot tell a dead dependency from
    // flake.** `10 not produced` can be exactly streaming.spec.ts's postgres
    // tests (7) plus multi_connection.spec.ts (3): a dead service wearing a
    // flake's number.
    const bySuite = new Map();
    for (const k of samples.gone || []) {
      const s = suiteOf(k);
      bySuite.set(s, (bySuite.get(s) || 0) + 1);
    }
    if (bySuite.size) {
      body += `\n  the ${(samples.gone || []).length} NOT PRODUCED sit in ${bySuite.size} suite(s):\n`;
      body += [...bySuite]
        .sort((a, b) => b[1] - a[1])
        .slice(0, SAMPLE)
        .map(([s, n]) => `    ${n}  ${s}\n`)
        .join('');
      body +=
        '  Few suites holding many is ONE DEAD DEPENDENCY; many suites ' +
        'holding few is flake.\n';
    }
  }
  return body;
}

/**
 * The suite a corpus key was recorded from. Jest keys carry their spec path
 * (`jest:<spec>#<test>:<hash>`); anything else is grouped under one honest
 * bucket rather than a guessed prefix.
 */
function suiteOf(key) {
  if (typeof key === 'string' && key.startsWith('jest:')) {
    return key.slice(5).split('#')[0];
  }
  return '(not a jest key)';
}

// ---------------------------------------------------------------------------
// The control
// ---------------------------------------------------------------------------
//
// **Watched failing for the right reason, not just watched passing.** A
// ratchet only ever seen green can be reading the wrong variable, so each
// boundary is checked from both sides.

function selfTest() {
  const checks = [];
  const ok = (name, cond) => checks.push([name, cond]);

  // The normal case: a handful missing.
  ok('4 of 959 writes', 4 <= missingCeiling(959));
  // The case this exists for: a full rekey of query-sql.json.
  ok('1043 of 1043 refuses', 1043 > missingCeiling(1043));
  // The boundary, both sides. 1% of 1000 is 10.
  ok('10 of 1000 writes', 10 <= missingCeiling(1000));
  ok('11 of 1000 refuses', 11 > missingCeiling(1000));
  // A corpus too small to have a 1% -- the ceiling must not round to zero, or
  // the guard fires on the first legitimate churn and gets disabled.
  ok('ceiling of a 20-case corpus is 1, not 0', missingCeiling(20) === 1);
  ok('1 of 20 writes', 1 <= missingCeiling(20));
  ok('2 of 20 refuses', 2 > missingCeiling(20));
  // The message names both readings, because the number cannot choose.
  const msg = missingMessage(1043, 1043);
  ok('message names the rekey reading', msg.includes('recorder edit'));
  ok('message names the dead-hook reading', msg.includes('stopped firing'));
  ok('message names the escape', msg.includes('--accept-drift'));
  // **The keys, watched both ways.** Without samples the message must carry no
  // key section, or a caller that passes none prints an empty one.
  ok('message with no samples prints no key section', !msg.includes('NOT PRODUCED ('));
  const sampled = missingMessage(2, 100, {gone: ['aaa', 'bbb'], added: ['ccc']});
  ok('sampled message names the gone keys', sampled.includes('aaa') && sampled.includes('bbb'));
  ok('sampled message names the new keys', sampled.includes('ccc'));
  ok('sampled message gives both totals', sampled.includes('NOT PRODUCED (2)') && sampled.includes('NEW (1)'));
  ok('sampled message says how to read a pairing', sampled.includes('pair off'));
  // A rekey of 1,000 must not print 1,000 lines into a terminal.
  const many = missingMessage(1000, 1000, {
    gone: Array.from({length: 1000}, (_, i) => `g${i}`),
    added: Array.from({length: 1000}, (_, i) => `n${i}`),
  });
  ok('sample is capped', (many.match(/\n    g/g) || []).length === SAMPLE);
  // **The suite grouping, both readings.** The dead-dependency shape:
  // ten gone, two suites — a dead dependency. The flake shape: three gone,
  // three suites. The count is 10-vs-3 but the SUITE count is what decides.
  const dead = missingMessage(10, 100, {
    gone: [
      ...Array.from({length: 7}, (_, i) => `jest:test/streaming.spec.ts#t${i}:h`),
      ...Array.from({length: 3}, (_, i) => `jest:test/multi_connection.spec.ts#t${i}:h`),
    ],
    added: [],
  });
  ok('the incident shape groups to 2 suites', dead.includes('sit in 2 suite(s)'));
  ok('and the biggest suite leads with its count', dead.includes('7  test/streaming.spec.ts'));
  ok('and the message says how to read few-vs-many', dead.includes('ONE DEAD DEPENDENCY'));
  const flake = missingMessage(3, 300, {
    gone: ['jest:a.spec.ts#x:h', 'jest:b.spec.ts#y:h', 'jest:c.spec.ts#z:h'],
    added: [],
  });
  ok('the flake shape groups to 3 suites', flake.includes('sit in 3 suite(s)'));
  ok('a non-jest key gets the honest bucket, not a guessed prefix',
     missingMessage(1, 50, {gone: ['0a89:f727'], added: []}).includes('(not a jest key)'));

  let bad = 0;
  for (const [name, pass] of checks) {
    if (!pass) bad++;
    process.stdout.write(`${pass ? 'ok  ' : 'FAIL'}  ${name}\n`);
  }
  process.stdout.write(`\n${checks.length - bad} of ${checks.length} passed\n`);
  process.exit(bad ? 1 : 0);
}

if (require.main === module && process.argv.includes('--self-test')) selfTest();

module.exports = {MISSING_RATE, SAMPLE, missingCeiling, missingMessage};
