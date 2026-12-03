#!/bin/sh
# Regenerate the query corpora: upstream's suites on each dialect, and its render projects.
#
#     recorders/gen_query_corpora_all.sh <path-to-malloy> [--accept-drift]
#
# The `ours` models are not here: the conformance harness records and judges them.
#
# Runs gen_query_corpus.js once per dialect, in a fixed order, stopping at the
# first failure. Each run's exit code is scored on its own — no pipeline, no
# filter, so no other command's status can stand in for it.
#
# The postgres and mysql halves need live databases; the env below gives each
# connection setting a local default. The databases are assumed VERIFIED
# (schema + exact row counts) — this script does not re-check them, it names them.
set -eu

MALLOY_DIR="${1:?usage: gen_query_corpora_all.sh <path-to-malloy> [--accept-drift]}"
shift
cd "$(dirname "$0")"

export PGHOST="${PGHOST:-localhost}" PGPORT="${PGPORT:-5432}"
export PGUSER="${PGUSER:-root}" PGPASSWORD="${PGPASSWORD:-postgres}"
export MYSQL_USER="${MYSQL_USER:-root}" MYSQL_HOST="${MYSQL_HOST:-localhost}"
export MYSQL_PORT="${MYSQL_PORT:-3306}" MYSQL_PASSWORD="${MYSQL_PASSWORD:-}"
export MYSQL_DATABASE="${MYSQL_DATABASE:-malloytest}"

# `render` is not a dialect: the render projects, recorded apart.
for d in duckdb postgres mysql render; do
    echo "=== gen_query_corpus --dialect $d ==="
    node gen_query_corpus.js "$MALLOY_DIR" --dialect "$d" "$@"
    echo "=== $d: exit 0 ==="
done
echo "all four corpora regenerated"
