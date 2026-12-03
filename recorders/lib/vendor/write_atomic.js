/*
 * Write a corpus so that a kill cannot leave a half-written one.
 *
 *     const {writeFileAtomic} = require('./lib/write_atomic');
 *     writeFileAtomic(OUT, JSON.stringify(corpus, null, 2) + '\n');
 *
 * # Why this exists
 *
 * All four generators wrote with a bare `fs.writeFileSync`, and `renameSync`
 * appeared **nowhere** in `tools/`. A `writeFileSync` truncates the target and
 * then fills it, so a process killed in that window leaves a **truncated
 * corpus** — valid path, invalid JSON.
 *
 * That is not hypothetical here. **This project kills runs mid-flight as
 * routine**: killing a run is standard practice for the V8 hang.
 *
 * And the consequence was not merely "rerun the generator", because the guard
 * that would catch what happens next **disabled itself on exactly that input**.
 * `suite_floor.js`'s `assertNoSuiteVanished` returned silently when the previous
 * corpus would not parse, so:
 *
 *     kill mid-write  ->  truncated corpus
 *     next run's guard cannot parse it, returns  ->  no guard
 *     a suite that did not run vanishes  ->  written, unguarded, exit 0
 *
 * which is precisely the failure `suite_floor.js` exists to catch: suites
 * vanish while every check is green. **The guard would be absent in the state
 * most likely to accompany the failure it guards against.**
 *
 * Both halves are fixed together on purpose. Making the guard throw without
 * making the write atomic would convert a silent corruption into a **wedged**
 * generator: the corpus is unparseable, the guard now refuses, and the only way
 * forward is deleting the file by hand. Atomicity is what keeps the corrupt
 * state from existing in the first place; the throw is what stops it being
 * ignored if it somehow does.
 *
 * # Why `rename` and not just `fsync`
 *
 * `rename(2)` within one directory is atomic: a reader sees the old inode or
 * the new one, never a partial. The temp file is created **beside the target**
 * rather than in `os.tmpdir()`, because rename is only atomic within a
 * filesystem and `/tmp` may be a different one.
 *
 * `fsync` before the rename so the bytes are on disk before the name points at
 * them — otherwise a power loss can leave the new name pointing at a file whose
 * contents never landed. Ordinary process death does not need this; it costs a
 * few milliseconds once per corpus, which is nothing against a generator that
 * runs jest first.
 */
'use strict';

const fs = require('fs');
const path = require('path');

/**
 * @param {string} outPath  the corpus to replace
 * @param {string} contents the complete new text
 *
 * The temp name carries the pid so two generators writing different corpora in
 * one directory cannot collide on it. It is removed on any failure, so a throw
 * leaves the ORIGINAL corpus intact and no litter beside it — the point of the
 * exercise is that an interrupted write changes nothing.
 */
function writeFileAtomic(outPath, contents) {
  const dir = path.dirname(outPath);
  const tmp = path.join(dir, `.${path.basename(outPath)}.${process.pid}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, outPath);
  } catch (e) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* the throw below is the one worth reporting */
      }
    }
    fs.rmSync(tmp, {force: true});
    throw e;
  }
}

module.exports = {writeFileAtomic};
