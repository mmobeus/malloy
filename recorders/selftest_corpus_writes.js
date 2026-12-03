#!/usr/bin/env node
/*
 * The corpus write path, watched failing on both sides.
 *
 *     node recorders/selftest_corpus_writes.js
 *
 * # Why this exists rather than a green run
 *
 * **A guard whose first run is green teaches you nothing about which side it
 * trusts.** A guard that silently disables itself on an unreadable corpus stays
 * green until someone hands it one.
 *
 * So every case here names the side it is testing, and the two that matter are
 * the ones easiest to pass wrongly:
 *
 *   E  a truncated corpus must THROW.   If it returned, the run that produced
 *      the truncation is the same run that would then write a shrunken corpus
 *      unguarded.
 *   G  a failed write must leave the ORIGINAL intact. A bare `writeFileSync`
 *      truncates first and fills second, so an interrupted write would destroy
 *      the previous corpus; `write_atomic.js` must not.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {rsLib} = require('./lib/rs');
const {assertNoSuiteVanished, dropSuitesFrom} = require('./lib/suite_floor');
const {writeFileAtomic} = rsLib('write_atomic');

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    process.stdout.write(`  ok    ${name}\n`);
    passed++;
  } catch (e) {
    process.stdout.write(`  FAIL  ${name} — ${e.message.split('\n')[0]}\n`);
    failures.push(name);
  }
}

/** Asserts the call throws, and that the message is the RIGHT one. */
function throws(fn, re) {
  let caught;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  if (!caught) throw new Error('expected a throw, got none');
  if (re && !re.test(caught.message)) {
    throw new Error(`threw, but not for the reason under test: ${caught.message}`);
  }
}

function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'malloy-selftest-writes-'));
  const out = path.join(dir, 'corpus.json');
  const prev = {counts: {bySuite: {malloy: 100, publisher: 228}}};

  try {
    process.stdout.write('assertNoSuiteVanished\n');

    check('A  absent file returns — the first write is the one case it cannot check', () => {
      assertNoSuiteVanished(out, {malloy: 100}, new Set());
    });

    fs.writeFileSync(out, JSON.stringify(prev));

    check('B  an unauthorised vanish THROWS', () => {
      throws(
        () => assertNoSuiteVanished(out, {malloy: 100}, new Set()),
        /refusing to overwrite/
      );
    });

    check('C  --drop-suite authorises it by name, and only by name', () => {
      assertNoSuiteVanished(
        out,
        {malloy: 100},
        dropSuitesFrom(['--drop-suite', 'publisher'])
      );
    });

    check('D  --drop-suite for a DIFFERENT suite does not authorise this one', () => {
      throws(
        () => assertNoSuiteVanished(out, {malloy: 100}, dropSuitesFrom(['--drop-suite', 'malloy'])),
        /refusing to overwrite/
      );
    });

    check('E  a TRUNCATED corpus throws rather than returning', () => {
      fs.writeFileSync(out, JSON.stringify(prev).slice(0, 40));
      throws(
        () => assertNoSuiteVanished(out, {malloy: 100}, new Set()),
        /do not parse/
      );
    });

    process.stdout.write('writeFileAtomic\n');

    check('F  writes the bytes', () => {
      writeFileAtomic(out, 'hello\n');
      if (fs.readFileSync(out, 'utf8') !== 'hello\n') throw new Error('wrong content');
    });

    check('G  a FAILED write leaves the original intact and no litter beside it', () => {
      throws(() => writeFileAtomic(path.join(dir, 'nosuchdir', 'x.json'), 'x'));
      if (fs.readFileSync(out, 'utf8') !== 'hello\n') throw new Error('original damaged');
      const litter = fs.readdirSync(dir).filter(f => f.includes('.tmp'));
      if (litter.length) throw new Error(`temp files left behind: ${litter.join(', ')}`);
    });
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }

  if (failures.length) {
    process.stderr.write(`\n${failures.length} failed: ${failures.join(', ')}\n`);
    return 1;
  }
  process.stdout.write(`\n${passed} checks pass\n`);
  return 0;
}

process.exit(main());
