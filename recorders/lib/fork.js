/**
 * The two checkouts the recorders read: this one, the fork of malloydata/malloy the cases and
 * corpora are recorded from, and the spec repository they are written into (`ROOT`), MALLOY_SPEC,
 * else the sibling checkout, ../malloy-spec beside this repository.
 *
 *   node recorders/lib/fork.js     # prints the fork's path
 *
 * The spec repository pins this layer as its submodule maintainers/reference/malloy, and its
 * `maintainers/check_fork_pin.js` refuses a fork whose HEAD is neither the pinned commit nor a
 * layer above it that changes no recorder.
 */
const path = require("path");

const FORK = path.resolve(__dirname, "..", "..");
const ROOT = process.env.MALLOY_SPEC ? path.resolve(process.env.MALLOY_SPEC) : path.resolve(FORK, "..", "malloy-spec");

function forkPath() {
  return FORK;
}

module.exports = { ROOT, forkPath };

if (require.main === module) console.log(forkPath());
