/*
 * A generator must not record while the Rust is substituted in.
 *
 *     const {assertOracleIsNotSubstituted} = require('./lib/oracle_purity');
 *     assertOracleIsNotSubstituted();
 *
 * # Why this exists, and why it is a refusal rather than a warning
 *
 * **Inputs may be ours; answers never are.** Every corpus in this
 * project is an oracle recorded from upstream's TypeScript, and the whole value
 * of the port grading itself against one depends on the recording having been
 * made with the port switched off. A corpus recorded under `MALLOY_RUST_QUERY=1`
 * is the port grading its own homework, and **nothing about the resulting file
 * says so** — it looks exactly like a clean one.
 *
 * That is the shape this project keeps paying for: not a wrong answer, but a
 * right-looking artefact whose provenance cannot be recovered afterwards.
 *
 * # Why a recorded run has to be usable as a control
 *
 * `runSuite` composes the child environment as `{...process.env, ...extraEnv}`,
 * so an ambient `MALLOY_RUST_*` exported in the operator's shell leaks in, and
 * nothing in the recording says whether one did. A crash in a generator run can
 * be called upstream's rather than ours only if the run provably had no wasm
 * loaded, and this refusal makes every regeneration that proof.
 *
 * # No override flag, deliberately
 *
 * The rule: **a guard's escape hatch must be
 * narrower than the guard.** There is no legitimate reason to record an oracle
 * with the substitution on, so there is no flag — the escape is `env -u`, which
 * is explicit at the call site and leaves the shell it came from alone:
 *
 *     env -u MALLOY_RUST_QUERY -u MALLOY_RUST_CORE -u MALLOY_RUST_GRAPH \
 *       node tools/gen_expr_corpus.js …
 *
 * Checkers are a different matter and are not guarded: `check_dialect_guard.js`
 * sets `MALLOY_RUST_CORE` on purpose, because its subject IS the substitution.
 * Only the generators record.
 */
'use strict';

/**
 * @param {string} [what] what is about to be recorded, for the message
 * @throws if any `MALLOY_RUST_*` is set in this process's environment
 *
 * Matches the whole family by prefix rather than naming the four vars, so a
 * fifth gate added later is covered without anyone remembering to edit this.
 */
function assertOracleIsNotSubstituted(what = 'this corpus') {
  const set = Object.keys(process.env)
    .filter(k => /^MALLOY_RUST_/.test(k) && process.env[k] !== '')
    .sort();
  if (set.length === 0) return;
  throw new Error(
    `refusing to record ${what} while the Rust is substituted in:\n` +
      set.map(k => `  ${k}=${process.env[k]}`).join('\n') +
      '\n\n' +
      'Inputs may be ours; answers never are. A corpus recorded ' +
      'under substitution is the port grading its own homework, and the file it ' +
      'writes looks identical to a clean one — the provenance cannot be ' +
      'recovered afterwards.\n' +
      'There is no override flag. If you meant to record, clear them at the ' +
      'call site:\n' +
      `  env ${set.map(k => `-u ${k}`).join(' ')} node ${process.argv[1] ?? '<generator>'} …\n`
  );
}

module.exports = {assertOracleIsNotSubstituted};
