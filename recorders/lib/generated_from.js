/*
 * **Which upstream commit a corpus was GENERATED FROM** — serialised as
 * `generatedFrom`, which is also this file's name.
 *
 * Shared by every generator, because a claim about *someone else's* commit must
 * have one description: the four filter corpora and the filter-SQL corpus must
 * mean the same thing by "upstream a796971aa".
 *
 * # Not `provenance`
 *
 * Every record carries a **`provenance` FIELD** — `runner:spec#test:<entity>`,
 * which test produced this case. That is a per-RECORD fact; this file is a
 * per-FILE one, so it takes the other word, `generatedFrom`, which is also its
 * serialised name.
 */

"use strict";

const { execFileSync } = require("child_process");
const crypto = require("crypto");
const { check } = require(require("path").join(require("./fork").ROOT, "maintainers", "check_fork_pin"));

/** Run git inside a checkout. */
const gitIn = (root, args, { quiet = false } = {}) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    // Probing for a ref that may not exist is expected, not an error worth
    // printing; without this git's "Not a valid object name" reaches stderr and
    // makes a clean run look broken.
    stdio: ["ignore", "pipe", quiet ? "ignore" : "inherit"],
  }).trim();

/**
 * The **upstream** commit whose behaviour a corpus records.
 *
 * The fork's own HEAD is not it: recording that would name a commit that does
 * not exist upstream, making the corpus look like it came from somewhere it
 * did not. The merge-base against the pristine mirror is the version of
 * upstream our checkout actually agrees with.
 *
 * An abbreviated hash, never `git describe`. `describe` is not a function of
 * the commit — fetching tags can change one commit's description from
 * `a796971aa` to `before-model-reorg-471-ga796971aa`, a corpus diff that means
 * nothing.
 */
function upstreamBase(root) {
  for (const ref of ["upstream/main", "origin/main", "main"]) {
    let commit;
    try {
      commit = gitIn(root, ["merge-base", "HEAD", ref], { quiet: true });
    } catch {
      continue; // ref not present in this checkout
    }
    return {
      ref,
      commit,
      short: gitIn(root, ["rev-parse", "--short=9", commit]),
    };
  }
  throw new Error(
    "cannot determine the upstream merge-base: none of upstream/main, " +
      "origin/main or main resolve in " +
      root,
  );
}

/**
 * What was uncommitted in a checkout, **identified** rather than merely flagged.
 *
 * `dirty: true` alone describes almost nothing, and it is the *normal* case — a
 * recorder is usually being changed in the same session that regenerates the
 * corpus. With only the commit, a corpus can name one commit while its content
 * came from the tree that became that commit's successor, and the question can
 * only be settled by asking a human what had been in their working tree.
 *
 * - **`diffSha`** answers *"was this built by the recorder now committed at
 *   X?"* — hash `git diff X^ X` later and compare.
 * - **`diffPaths`** answers it **by eye**, which is what a reader
 *   actually needs. Porcelain codes are kept, because `M `, `A ` and `??` are
 *   different situations.
 *
 * **`diffSha` covers TRACKED edits only**, because `git diff HEAD` does. An
 * untracked file makes `dirty` true and leaves the diff empty, so the two can
 * disagree by design — `diffPaths` is the field that sees it, which is why it
 * carries codes rather than bare paths.
 */
function workingTree(root) {
  const porcelain = gitIn(root, ["status", "--porcelain"]);
  if (porcelain === "") {
    return { dirty: false, diffSha: null, diffPaths: [] };
  }
  // **Not `gitIn`, because `gitIn` trims and a hash of trimmed bytes is not the
  // hash anyone will compute.** The whole value of `diffSha` is that a later
  // reader can run `git diff X^ X | shasum -a 256` and compare. A trimmed diff
  // hashes differently from the real one, which would make this field worse
  // than a bare boolean, because it looks authoritative and does not reproduce.
  const diff = execFileSync("git", ["-C", root, "diff", "HEAD"], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  return {
    dirty: true,
    diffSha: crypto.createHash("sha256").update(diff).digest("hex"),
    diffPaths: porcelain
      .split("\n")
      .filter(Boolean)
      .map((l) => l.trimEnd())
      .sort(),
  };
}

/**
 * The **publisher** checkout that contributed records, identified by its clone's directory name.
 *
 * Its directory name, not its absolute path: the path would put the maintainer's home directory
 * in every answer corpus. The name tells the probe from the canonical clone, which is all that is
 * needed.
 *
 * Assembled here rather than by each caller, so `gen_expr_corpus.js`,
 * `gen_answer_corpus.js` and `gen_graph_fixtures.js` carry no copies of it, and
 * extending `workingTree` to publisher is a one-line edit.
 *
 * **`clone` is the field that matters.** `dirty` cannot identify this checkout:
 * the probe is *permanently* dirty, because the `file:` resolutions that make it
 * the probe are `M package.json` and `M bun.lock` — so a field that is true in
 * every recording that will ever be made is not a measurement. The pinned clone
 * can be dirty too, at the same commit, and then the entry is byte-identical
 * whichever one recorded.
 *
 * **Which clone was asked matters: the wrong one runs quickly and records
 * nothing.** `suite_floor.js` catches that accident *after* the fact, from a
 * suite that contributed before contributing nothing; the clone's name makes it
 * visible in the artifact instead. Two different guards.
 *
 * `diffPaths` happens to separate the two clones today, since the probe's
 * `file:` edits are exactly what the pinned clone lacks. **That is a side
 * effect and the guarantee is not built on it** — the clone's name is.
 */
function publisherCheckout(dir) {
  return {
    repo: "malloydata/publisher",
    // The clone by its directory's name, which is what tells the probe from the canonical clone;
    // its absolute path would publish where the recording was made (lib/placeholders.js).
    clone: require("path").basename(require("path").resolve(dir)),
    commit: gitIn(dir, ["rev-parse", "HEAD"]),
    short: gitIn(dir, ["rev-parse", "--short=9", "HEAD"]),
    ...workingTree(dir),
  };
}

/**
 * The full `generatedFrom` block.
 *
 * `pin` is the reference the spec repository pins (maintainers/reference/malloy's gitlink), the
 * commit a release's corpora are claimed against. `builtFrom` is the checkout we
 * actually ran, for reproducing the run locally, and carries `dirty` — a corpus
 * generated from an unclean tree says so, because the commit alone would be an
 * incomplete description of what ran. The two are one commit in a clone at the
 * pin; they differ when the checkout is an implementation's layer above it,
 * which `check_fork_pin.js` accepts when the layer changes no recorder. **Any
 * other checkout is refused here**, on that tool's verdict, so a corpus cannot
 * name a reference the pin does not.
 *
 * `publisherDir` is optional, and **absent is the honest shape** for a
 * generator that recorded no publisher suite: a missing key says *"not asked"*,
 * where a `dirty: false` on a checkout nobody read would say something untrue.
 */
function generatedFrom(root, tool, { publisherDir = null, ...extra } = {}) {
  const [refused, why, pin] = check(root);
  if (refused) throw new Error(`refusing to stamp a corpus: ${why}`);
  return {
    repo: "malloydata/malloy",
    // **Two of the hashes below are pins and one is not.** They sit together
    // and look identical, so a report that `builtFrom` had moved could read as
    // a report that a *pin* had. The note says which is which at the point of
    // READING; `upstreamBase`'s docstring is in the wrong file to help.
    note:
      "upstream, pin and publisher are PINS and must not move without " +
      "RELEASING.md. builtFrom is the checkout that ran: the pin, or a layer " +
      "above it that changes no recorder.",
    upstream: upstreamBase(root),
    pin: { commit: pin, short: gitIn(root, ["rev-parse", "--short=9", pin]) },
    builtFrom: {
      commit: gitIn(root, ["rev-parse", "HEAD"]),
      short: gitIn(root, ["rev-parse", "--short=9", "HEAD"]),
      ...workingTree(root),
    },
    tool,
    ...(publisherDir ? { publisher: publisherCheckout(publisherDir) } : {}),
    ...extra,
  };
}

module.exports = { gitIn, upstreamBase, generatedFrom, publisherCheckout };
