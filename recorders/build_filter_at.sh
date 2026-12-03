#!/usr/bin/env bash
#
# Build `packages/malloy-filter` as of an arbitrary commit, standalone.
#
#   recorders/build_filter_at.sh <malloy-checkout> <commit> <out.cjs>
#
# Why this is generic rather than "build the pre-peggy one"
# --------------------------------------------------------
# The first version of this only built the commit before the peggy migration and
# compared it against the CURRENT package. That conflates the migration with
# every commit since — months of unrelated work — so any difference it found was
# unattributable. It reported the string `none` operator as a migration change
# when `git diff` shows the migration never touched `matchOp` at all.
#
# To ask "what did commit X change", both sides must be built AT the boundary:
#
#   recorders/build_filter_at.sh <malloy> 126f9535f^ target/filter-before.cjs
#   recorders/build_filter_at.sh <malloy> 126f9535f  target/filter-after.cjs
#
# It works across the nearley→peggy boundary because it reads the package's own
# `package.json` and `codegen-config.json` at that commit rather than hardcoding
# a toolchain: pre-migration that means nearleyc, post-migration peggy.
#
# It does NOT build the monorepo. esbuild bundles the package directly, so tsc
# and the project references are never involved. ~30s per commit.

set -euo pipefail

MALLOY=${1:?usage: build_filter_at.sh <malloy-checkout> <commit> <out.cjs>}
COMMIT=${2:?usage: build_filter_at.sh <malloy-checkout> <commit> <out.cjs>}
OUT=${3:?usage: build_filter_at.sh <malloy-checkout> <commit> <out.cjs>}

MALLOY=$(cd "$MALLOY" && pwd)
case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac
mkdir -p "$(dirname "$OUT")"

if ! git -C "$MALLOY" cat-file -e "${COMMIT}^{commit}" 2>/dev/null; then
  echo "error: $MALLOY has no commit $COMMIT" >&2
  exit 1
fi
RESOLVED=$(git -C "$MALLOY" rev-parse --short "$COMMIT")

WORK=$(mktemp -d)
cleanup() {
  git -C "$MALLOY" worktree remove --force "$WORK/src" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "== malloy-filter @ ${RESOLVED}"
git -C "$MALLOY" worktree add --detach "$WORK/src" "$COMMIT" >/dev/null 2>&1
cd "$WORK/src/packages/malloy-filter"

# Install exactly what the package declared at that commit, so the nearley era
# gets nearley/moo and the peggy era gets peggy, with no list to keep in step.
DEPS=$(node -e '
  const p = require("./package.json");
  const all = {...(p.dependencies||{}), ...(p.devDependencies||{})};
  console.log(Object.entries(all)
    .filter(([n]) => !n.startsWith("@malloydata/"))
    .map(([n, v]) => `${n}@${v}`).join(" "));
')
echo "== installing: ${DEPS}"
# shellcheck disable=SC2086
npm install --no-save --silent $DEPS >/dev/null

# Run the package's own codegen steps, whatever they are at this commit.
echo "== codegen"
MALLOY_ROOT_MODULES="$MALLOY/node_modules" node -e '
  const fs = require("fs");
  const {execSync} = require("child_process");
  // Later commits drop codegen-config.json for a `codegen` script of the package own.
  if (!fs.existsSync("codegen-config.json")) {
    const p = require("./package.json");
    if (p.scripts && p.scripts.codegen) {
      console.log("   npm run codegen");
      // The script is the monorepo root one and requires its root modules, which a bare
      // worktree lacks; the checkout the worktree was taken from has them.
      execSync("npm run codegen", {stdio: ["ignore", "ignore", "inherit"],
        env: {...process.env, NODE_PATH: process.env.MALLOY_ROOT_MODULES}});
    }
    process.exit(0);
  }
  const cfg = JSON.parse(fs.readFileSync("codegen-config.json", "utf8"));
  const cmds = (cfg.codegen && cfg.codegen.commands) || [];
  for (const c of cmds) {
    console.log("   " + c);
    execSync(c, {stdio: ["ignore", "ignore", "inherit"]});
  }
'

echo "== bundling"
npx --yes esbuild src/index.ts \
  --bundle --platform=node --format=cjs --log-level=warning \
  --outfile="$OUT"

echo "malloy-filter @ ${RESOLVED} -> ${OUT}"
