#!/usr/bin/env node
/*
 * **What moved in the corpora, and WHY** — the post-sync sweep.
 *
 *   node recorders/resync_sweep.js --before <git-ref> [--before-rs <git-ref>] [--corpus <file>] [--verbose]
 *   node recorders/resync_sweep.js --self-test
 *
 * # The problem this exists for
 *
 * A corpus key is derived from upstream's spec path, test name and Malloy
 * source text. That is the point of the design and it is also a
 * coupling: **a resync moves keys for four different reasons and the drift
 * guard reports one number for all of them** — `N not produced, M new`.
 *
 *     a test was RENAMED            key retires, key appears   nothing changed
 *     a spec file MOVED             key retires, key appears   nothing changed
 *     the Malloy TEXT was edited    key retires, key appears   genuinely different
 *     a test was ADDED / REMOVED    key appears / retires      A COVERAGE CHANGE
 *
 * **Only the fourth is a fact about coverage**, and `spec` and `test` are in the
 * key to make it visible: the claim is that EVERY upstream test is run and
 * covered. A sweep that cannot separate it from a rename gives that claim back.
 *
 * # The discriminator, and the shape it comes in
 *
 * `provenance` is `runner:spec#test:<entity>` — **a GROUPING, not an identity**.
 * Three corpora carry it as a FIELD; `query-sql.json` carries it as the KEY
 * ITSELF, because its key already is `runner:spec#test:<hash>`. So this tool
 * reads provenance one way for three
 * corpora and another for the fourth, and says which.
 *
 * # WHAT THIS TOOL CANNOT DO, stated before its output is read
 *
 * **Pairing inside a provenance group is ambiguous whenever the group holds
 * more than one retired or more than one new key.** In `expr-walk.json` most
 * records share a group, and a group can hold hundreds. Those
 * are reported as `UNPAIRABLE`, never guessed at. A sweep that paired them by
 * position would be inventing a tie-breaker the corpus does not have.
 *
 * **And two keys in `query-sql.json` are POSITIONAL** — `makeBuildId different
 * sourceID` and `diamond dependency pattern` carry `~1` and would SWAP if their
 * calls were reordered inside `persist.spec.ts`. Both present before and after,
 * nothing added, nothing removed, and the SQL travels with the key. This tool
 * prints them as unverifiable rather than implying a clean sweep covers them.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const {corpusPath, FIXTURES, POPULATION, RS_CHECKOUT} = require("./lib/corpus");
const { execFileSync } = require("child_process");

// The corpora's history is the spec repository's (`--before` names a commit there), but for the
// fixtures, which alumen keeps under fixtures/reference/ (`--before-rs` names a commit there).
const HARNESS = require("./lib/fork").ROOT;

/** The corpora this sweep knows, and how each one carries its provenance. */
const CORPORA = [
  { file: "corpus/answers.json", provenance: "field" },
  { file: "corpus/graph-fixtures.json", provenance: "field" },
  { file: "corpus/expr-walk.json", provenance: "field" },
  { file: "corpus/query-sql.json", provenance: "key" },
  { file: "corpus/query-sql-postgres.json", provenance: "key" },
  { file: "corpus/query-sql-mysql.json", provenance: "key" },
  { file: "corpus/query-sql-render.json", provenance: "key" },
  // The diagnostics corpus carries `provenance` (runner:spec#test, no entity) and `key` (a
  // digest of the source and what it was compiled with) as two fields.
  { file: "corpus/diagnostics.json", provenance: "field+key" },
];
// Not here, by design: the filter corpora (boolean, number, string, temporal, filter-sql*),
// name-collation, table-paths, functions-live, peggy-message-surface and corpus/ir/* are keyed by
// nothing of upstream's tests; `git diff` after regeneration is their sweep.

/** The two ordinal-bearing keys, named so a clean sweep does not overclaim. */
const POSITIONAL = /~\d+$/;

/** Records out of a corpus file's several shapes. */
function records(json) {
  if (Array.isArray(json)) return json;
  return (
    json.records ||
    json.cases ||
    Object.values(json).find((v) => Array.isArray(v)) ||
    []
  );
}

/**
 * `runner:spec#test` — the provenance WITHOUT its entity half.
 *
 * For a key-carrying corpus the entity half is a hash of the source text, so
 * leaving it in would make every text edit look like a different test. The
 * sweep's question is *"is this the same TEST"*, and the answer lives in the
 * first two components.
 */
function provenanceOf(rec, how) {
  if (how === "field+key") {
    const where = String(rec.provenance || "");
    if (!where) return null;
    return { where, entity: rec.key ? String(rec.key) : null };
  }
  const raw =
    how === "key" ? String(rec.key || "") : String(rec.provenance || "");
  if (!raw) return null;
  // **BOTH HALVES, separately — the whole sweep turns on this.**
  //
  // `runner:spec#test:<entity>`. `where` is *which test this is*; `entity` is
  // *what its source text hashed to*. The four classes are exactly the
  // four ways those two can move:
  //
  //     entity same, where MOVED     a RENAME or a file MOVE   not coverage
  //     where same, entity MOVED     a SOURCE EDIT             re-examine the SQL
  //     both same                    a RE-KEY                  canonicaliser
  //     unpaired on either side      ADDED / REMOVED           <- COVERAGE
  //
  // Returning only `where` and dropping `entity` would collapse the first class
  // into add+remove — reporting every upstream RENAME as a coverage change,
  // which is the exact confusion this sweep exists to end.
  //
  // Anchor on `#`, not on the last colon: it is the one separator no component
  // can contain. A cut at `lastIndexOf(':')` over the whole string eats the
  // `runner:` prefix when the entity half is empty (`run_ours:…#:<hash>`).
  const hash = raw.indexOf("#");
  if (hash === -1) return { where: raw, entity: null };
  const head = raw.slice(0, hash); // runner:spec
  const tail = raw.slice(hash + 1); // test:<entity>, and `test` MAY hold a colon
  const cut = tail.lastIndexOf(":");
  if (cut === -1) return { where: `${head}#${tail}`, entity: null };
  return {
    where: `${head}#${tail.slice(0, cut)}`,
    entity: tail.slice(cut + 1),
  };
}

/** Where git tracks a corpus: its repository, its path there, and whether it is compressed. A
 * compressed corpus's working path is a decompressed copy under target/, which git never held. */
function trackedAt(file) {
  const base = file.replace(/^corpus\//, "");
  if (FIXTURES.has(base)) return { repo: RS_CHECKOUT, rel: `fixtures/reference/${base}.zst`, zst: true };
  if (POPULATION.has(base)) return { repo: HARNESS, rel: `corpus/suites/population/${base}.zst`, zst: true };
  return { repo: HARNESS, rel: path.relative(HARNESS, corpusPath(file)), zst: false };
}

/** Whether `bytes` are a git LFS pointer rather than the file it points at. */
function lfsPointer(bytes) {
  return /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/.test(
    bytes.subarray(0, 64).toString("utf8"),
  );
}

/**
 * A corpus at a git ref of the repository that tracks it, or null if it did not exist there.
 *
 * Only a path `git show` cannot find is absent. A file found and not read (an LFS pointer
 * nothing smudged, a stream zstd refuses, JSON that does not parse) throws, because reported
 * as absent it would read as a whole corpus that is new.
 */
function atRef(ref, file) {
  const { repo, rel, zst } = trackedAt(file);
  let raw;
  try {
    raw = execFileSync("git", ["-C", repo, "show", `${ref}:${rel}`], {
      maxBuffer: 1 << 30,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
  // The spec tracks `*.zst` through LFS, so `git show` gives the pointer.
  const stored = lfsPointer(raw)
    ? execFileSync("git", ["-C", repo, "lfs", "smudge"], { input: raw, maxBuffer: 1 << 30 })
    : raw;
  const text = zst
    ? execFileSync("zstd", ["-d", "-q", "-c"], { input: stored, maxBuffer: 1 << 30 })
    : stored;
  return JSON.parse(text.toString("utf8"));
}

/**
 * Partition the drift between two record sets.
 *
 * **Provenance is compared, never keyed on.** A group with one retired and one
 * new key pairs; anything else is reported unpaired, with its size, because the
 * corpus cannot say which retired key became which new one.
 */
function sweep(before, after, how) {
  const bKeys = new Map(before.map((r) => [String(r.key), r]));
  const aKeys = new Map(after.map((r) => [String(r.key), r]));

  const retired = [...bKeys.keys()].filter((k) => !aKeys.has(k));
  const fresh = [...aKeys.keys()].filter((k) => !bKeys.has(k));
  const held = [...bKeys.keys()].filter((k) => aKeys.has(k));

  const out = {
    held: held.length,
    rekey: [], // where AND entity both unchanged — a canonicaliser. not coverage
    renamed: [], // entity unchanged, where moved — a rename or a file move
    edited: [], // where unchanged, entity moved — the SOURCE TEXT changed
    removed: [], // nothing on the other side claims it — COVERAGE
    added: [], // nothing on this side claimed it — COVERAGE
    unpairable: [], // more than one candidate; the corpus cannot say which
    positional: held.filter((k) => POSITIONAL.test(k)),
  };

  const index = (keys, src) => {
    const byWhere = new Map();
    const byEntity = new Map();
    for (const k of keys) {
      const p = provenanceOf(src.get(k), how);
      const push = (m, v) => {
        if (v === null || v === undefined) return;
        if (!m.has(v)) m.set(v, []);
        m.get(v).push({ key: k, p });
      };
      push(byWhere, p.where);
      push(byEntity, p.entity);
    }
    return { byWhere, byEntity };
  };
  const B = index(retired, bKeys);
  const A = index(fresh, aKeys);
  const claimed = new Set();

  for (const k of retired) {
    const p = provenanceOf(bKeys.get(k), how);
    // **Both halves match** — the key moved and upstream did not. A
    // canonicaliser or an IR-shape change; the only class that is purely ours.
    const both = (A.byWhere.get(p.where) || []).filter(
      (c) => c.p.entity === p.entity && !claimed.has(c.key),
    );
    if (both.length === 1) {
      claimed.add(both[0].key);
      out.rekey.push({ where: p.where, from: k, to: both[0].key });
      continue;
    }
    if (both.length > 1) {
      out.unpairable.push({
        where: p.where,
        entity: p.entity,
        candidates: both.length,
        why: "identical provenance",
      });
      continue;
    }
    // **Entity survives, `where` moved** — a rename or a file move. The case is
    // the same case: its source text hashed to the same thing.
    const sameEntity = (A.byEntity.get(p.entity) || []).filter(
      (c) => !claimed.has(c.key),
    );
    if (p.entity && sameEntity.length === 1) {
      claimed.add(sameEntity[0].key);
      out.renamed.push({
        from: p.where,
        to: sameEntity[0].p.where,
        entity: p.entity,
      });
      continue;
    }
    if (p.entity && sameEntity.length > 1) {
      out.unpairable.push({
        where: p.where,
        entity: p.entity,
        candidates: sameEntity.length,
        why: "entity shared by several tests",
      });
      continue;
    }
    // **`where` survives, entity moved** — the Malloy source text was edited.
    // The recorded SQL for this case should be re-examined.
    const sameWhere = (A.byWhere.get(p.where) || []).filter(
      (c) => !claimed.has(c.key),
    );
    if (sameWhere.length === 1) {
      claimed.add(sameWhere[0].key);
      out.edited.push({
        where: p.where,
        from: p.entity,
        to: sameWhere[0].p.entity,
      });
      continue;
    }
    if (sameWhere.length > 1) {
      out.unpairable.push({
        where: p.where,
        entity: p.entity,
        candidates: sameWhere.length,
        why: "several edits under one test",
      });
      continue;
    }
    out.removed.push({ where: p.where, entity: p.entity, key: k });
  }
  // **A fresh key is ADDED only if NOTHING on the before side claimed either
  // half.** Without this, an unresolvable group leaks: both its retired keys go
  // to `unpairable`, both its fresh keys go unclaimed, and they are then
  // reported as new coverage — which is precisely the confusion this sweep
  // exists to end, arriving through the back door. The self-test asserts that
  // ambiguity lands in NO other bucket, not merely that it lands in its own.
  const bWhere = new Set(before.map((r) => provenanceOf(r, how).where));
  const bEntity = new Set(
    before.map((r) => provenanceOf(r, how).entity).filter(Boolean),
  );
  for (const k of fresh) {
    if (claimed.has(k)) continue;
    const p = provenanceOf(aKeys.get(k), how);
    if (bWhere.has(p.where) || (p.entity && bEntity.has(p.entity))) {
      out.unpairable.push({
        where: p.where,
        entity: p.entity,
        candidates: 0,
        why: "unclaimed on the new side",
      });
      continue;
    }
    out.added.push({ where: p.where, entity: p.entity, key: k });
  }
  return out;
}

function report(file, how, before, after, verbose) {
  const b = records(before);
  const a = records(after);
  const r = sweep(b, a, how);
  const carrier = how === "key" ? "the KEY itself" : "a `provenance` field";
  console.log(
    `\n${file}   ${b.length} -> ${a.length} record(s)   provenance from ${carrier}`,
  );
  console.log(
    `  keys held                                 ${String(r.held).padStart(6)}`,
  );
  console.log(
    `  RE-KEY    both halves survive             ${String(r.rekey.length).padStart(6)}   ours: a canonicaliser`,
  );
  console.log(
    `  RENAMED   entity survives, test moved   ${String(r.renamed.length).padStart(6)}   upstream renamed or moved it — NOT coverage`,
  );
  console.log(
    `  EDITED    test survives, entity moved  ${String(r.edited.length).padStart(6)}   the SOURCE TEXT changed — re-examine the SQL`,
  );
  console.log(
    `  REMOVED   nothing claims it               ${String(r.removed.length).padStart(6)}   <- COVERAGE`,
  );
  console.log(
    `  ADDED     it claims nothing               ${String(r.added.length).padStart(6)}   <- COVERAGE`,
  );
  console.log(
    `  UNPAIRABLE record(s), >1 candidate      ${String(r.unpairable.length).padStart(6)}   the corpus cannot say which became which`,
  );
  if (r.positional.length) {
    console.log(
      `  positional keys carried through           ${String(r.positional.length).padStart(6)}   ` +
        `UNVERIFIABLE: these would SWAP undetectably if their calls were reordered`,
    );
  }
  const show = (label, rows, fmt) => {
    if (!rows.length) return;
    console.log(`    ${label}:`);
    for (const x of rows.slice(0, verbose ? 1e9 : 8))
      console.log(`      ${fmt(x)}`);
    if (!verbose && rows.length > 8)
      console.log(`      … ${rows.length - 8} more (--verbose)`);
  };
  show("ADDED", r.added, (x) => `${x.where}`);
  show("REMOVED", r.removed, (x) => `${x.where}`);
  show("RENAMED", r.renamed, (x) => `${x.from}\n            -> ${x.to}`);
  show("EDITED", r.edited, (x) => `${x.where}   ${x.from} -> ${x.to}`);
  show(
    "UNPAIRABLE",
    r.unpairable,
    (x) => `${x.where}   ${x.candidates} candidate(s) — ${x.why}`,
  );
  return r;
}

/**
 * **The self-test runs the sweep on hand-built sets whose answer is known**, in
 * both directions — a clean run must be able to report non-zero in every
 * bucket, or a zero here means nothing: a zero is only evidence if a non-zero
 * was representable.
 */
function selfTest() {
  // **Fixtures carry a realistic entity half.** With a bare `jest:a.spec.ts#one`
  // every record would parse to `jest`, and assertions would pass for the wrong
  // reason. A fixture shaped unlike the data is a test of the fixture.
  // **Entities DIFFER per test, as they really do** — the entity half is a hash
  // of the source text, so two different tests almost never share one. One
  // entity for every record would make an added test look like it shared an
  // entity with an existing one and land in `unpairable`. The ambiguity cases
  // below therefore pass their shared entity EXPLICITLY, so the sharing is a
  // property of that fixture rather than of all of them.
  const fauxEntity = (s) => {
    let h = 0;
    for (let i = 0; i < s.length; i++)
      h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16).padStart(12, "0").slice(0, 12);
  };
  const rec = (key, provenance, entity) => ({
    key,
    provenance: `${provenance}:${entity || fauxEntity(provenance)}`,
  });
  const cases = [];
  const check = (name, got, want) => {
    const ok = got === want;
    cases.push(ok);
    console.log(
      `  ${ok ? "ok  " : "FAIL"} ${name}  (got ${got}, want ${want})`,
    );
  };

  // **The four classes, each separated from the others.**
  // Every assertion below also checks the classes it must NOT land in — a
  // partition that only ever confirms its own bucket cannot show a leak.

  // 1. RE-KEY — both halves survive, only the key moved (a canonicaliser).
  let r = sweep(
    [rec("k1", "jest:a.spec.ts#one")],
    [rec("k2", "jest:a.spec.ts#one")],
    "field",
  );
  check("RE-KEY detected", r.rekey.length, 1);
  check("RE-KEY is not coverage", r.added.length + r.removed.length, 0);
  check("RE-KEY is not a rename", r.renamed.length, 0);

  // 2. RENAME / MOVE — the entity survives, `where` moved. NOT coverage, and
  //    the class most easily misreported as add+remove.
  r = sweep(
    [{ key: "k1", provenance: "jest:a.spec.ts#old name:d0d0d0d0d0d0" }],
    [{ key: "k2", provenance: "jest:a.spec.ts#new name:d0d0d0d0d0d0" }],
    "field",
  );
  check("RENAME detected", r.renamed.length, 1);
  check("RENAME IS NOT COVERAGE", r.added.length + r.removed.length, 0);
  r = sweep(
    [{ key: "k1", provenance: "jest:old/path.spec.ts#one:d0d0d0d0d0d0" }],
    [{ key: "k2", provenance: "jest:new/path.spec.ts#one:d0d0d0d0d0d0" }],
    "field",
  );
  check("FILE MOVE detected as a rename", r.renamed.length, 1);
  check("FILE MOVE is not coverage", r.added.length + r.removed.length, 0);

  // 3. SOURCE EDIT — `where` survives, the entity hash moved.
  r = sweep(
    [{ key: "k1", provenance: "jest:a.spec.ts#one:aaaaaaaaaaaa" }],
    [{ key: "k2", provenance: "jest:a.spec.ts#one:bbbbbbbbbbbb" }],
    "field",
  );
  check("SOURCE EDIT detected", r.edited.length, 1);
  check("SOURCE EDIT is not coverage", r.added.length + r.removed.length, 0);
  check("SOURCE EDIT is not a re-key", r.rekey.length, 0);

  // 4. COVERAGE — added and removed, the only two that are facts about it.
  r = sweep(
    [rec("k1", "jest:a.spec.ts#one")],
    [rec("k1", "jest:a.spec.ts#one"), rec("k2", "jest:a.spec.ts#two")],
    "field",
  );
  check("ADDED detected", r.added.length, 1);
  check("ADDED holds the untouched key", r.held, 1);
  r = sweep(
    [rec("k1", "jest:a.spec.ts#one"), rec("k2", "jest:a.spec.ts#two")],
    [rec("k1", "jest:a.spec.ts#one")],
    "field",
  );
  check("REMOVED detected", r.removed.length, 1);
  check("REMOVED is not a rename", r.renamed.length, 0);

  // Ambiguity is REFUSED, never guessed. **Counted per retired RECORD**, not
  // per group: the useful number is how many records the corpus cannot place.
  r = sweep(
    [
      rec("k1", "jest:a.spec.ts#one", "eeeeeeeeeeee"),
      rec("k2", "jest:a.spec.ts#one", "eeeeeeeeeeee"),
    ],
    [
      rec("k3", "jest:a.spec.ts#one", "eeeeeeeeeeee"),
      rec("k4", "jest:a.spec.ts#one", "eeeeeeeeeeee"),
    ],
    "field",
  );
  // Four RECORDS cannot be placed — two retired and two fresh. Counting the
  // group once would understate what a reader has to go and look at.
  check("ambiguity refused, not guessed", r.unpairable.length, 4);
  check("ambiguity is not reported as a re-key", r.rekey.length, 0);
  check(
    "ambiguity is not reported as coverage",
    r.added.length + r.removed.length,
    0,
  );

  // An LFS pointer is told from the bytes it points at, so the before-read smudges it.
  const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:fe50\nsize 36396\n";
  check("an LFS pointer is read as one", lfsPointer(Buffer.from(pointer)), true);
  check("a JSON corpus is not an LFS pointer", lfsPointer(Buffer.from('{"cases": []}')), false);
  check(
    "a zstd stream is not an LFS pointer",
    lfsPointer(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00])),
    false,
  );

  // A still corpus moves nothing.
  r = sweep(
    [rec("k1", "jest:a.spec.ts#one")],
    [rec("k1", "jest:a.spec.ts#one")],
    "field",
  );
  check(
    "a still corpus moves nothing",
    r.rekey.length +
      r.added.length +
      r.removed.length +
      r.renamed.length +
      r.edited.length,
    0,
  );
  check("a still corpus holds its key", r.held, 1);

  // The key-carrying shape — `query-sql.json`, where the KEY is the provenance.
  r = sweep(
    [{ key: "jest:a.spec.ts#one:aaaa" }],
    [{ key: "jest:a.spec.ts#one:bbbb" }],
    "key",
  );
  check("key-carried: a text edit is an EDIT", r.edited.length, 1);
  r = sweep(
    [{ key: "jest:a.spec.ts#one:aaaa" }],
    [{ key: "jest:a.spec.ts#two:aaaa" }],
    "key",
  );
  check("key-carried: a renamed test is a RENAME", r.renamed.length, 1);
  check(
    "key-carried: a rename is NOT coverage",
    r.added.length + r.removed.length,
    0,
  );
  r = sweep(
    [{ key: "run_ours:x.malloy#:aaaa" }],
    [{ key: "run_ours:x.malloy#:bbbb" }],
    "key",
  );
  check("key-carried: an empty test half still parses", r.edited.length, 1);

  // **A compressed corpus is read where git tracks it.** Its working path is a copy under
  // target/, which no ref holds, so reading that path at a ref finds nothing and the whole
  // corpus reads as new: the sweep's answer for the population from its compression on.
  let t = trackedAt("corpus/query-sql.json");
  check("tracked: the population at its .zst in the spec repository",
    `${t.repo === HARNESS} ${t.rel} ${t.zst}`, "true corpus/suites/population/query-sql.json.zst true");
  t = trackedAt("corpus/expr-walk.json");
  check("tracked: a fixture at its .zst in alumen",
    `${t.repo === RS_CHECKOUT} ${t.rel} ${t.zst}`, "true fixtures/reference/expr-walk.json.zst true");
  t = trackedAt("corpus/diagnostics.json");
  check("tracked: a plain corpus at its own path", `${t.rel} ${t.zst}`, "reference/corpora/diagnostics.json false");

  const failed = cases.filter((x) => !x).length;
  console.log(`\n  ${cases.length} assertion(s), ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

function main(argv) {
  if (argv.includes("--self-test")) return selfTest();
  const bi = argv.indexOf("--before");
  if (bi === -1) {
    console.error(
      "usage: node recorders/resync_sweep.js --before <git-ref> [--before-rs <git-ref>] [--corpus <file>] [--verbose]",
    );
    console.error("       node recorders/resync_sweep.js --self-test");
    return 2;
  }
  const ref = argv[bi + 1];
  const rsRef = argv.includes("--before-rs") ? argv[argv.indexOf("--before-rs") + 1] : null;
  const only = argv.includes("--corpus")
    ? argv[argv.indexOf("--corpus") + 1]
    : null;
  const verbose = argv.includes("--verbose");
  const wanted = only ? CORPORA.filter((c) => c.file === only) : CORPORA;
  if (!wanted.length) {
    console.error(`no such corpus: ${only}`);
    return 2;
  }

  console.log(`resync sweep: working tree against ${ref}${rsRef ? ` (the fixtures against alumen's ${rsRef})` : ""}`);
  let coverage = 0;
  let unpairable = 0;
  for (const c of wanted) {
    const fixture = FIXTURES.has(c.file.replace(/^corpus\//, ""));
    if (fixture && !rsRef) {
      console.log(`\n${c.file}   NOT SWEPT: alumen keeps it; --before-rs <ref> names the commit there`);
      continue;
    }
    const at = fixture ? rsRef : ref;
    const before = atRef(at, c.file);
    if (!before) {
      console.log(
        `\n${c.file}   absent at ${at} — the whole file is new, not a drift`,
      );
      continue;
    }
    const after = JSON.parse(fs.readFileSync(corpusPath(c.file), "utf8"));
    const r = report(c.file, c.provenance, before, after, verbose);
    coverage += r.added.length + r.removed.length;
    unpairable += r.unpairable.length;
  }
  console.log(
    `\n================================================================\n` +
      `  ${coverage} coverage change(s) across ${wanted.length} corpus/corpora, ` +
      `${unpairable} group(s) the corpus cannot resolve`,
  );
  // **Exit 0 is not "nothing changed".** A coverage change is the thing this
  // tool exists to SHOW, not to fail on; a resync is expected to have them.
  // Read the buckets, not the exit.
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { sweep, provenanceOf, records };
