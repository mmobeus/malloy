#!/usr/bin/env node
/*
 * Diff the accepted language of the filter parsers across the peggy migration.
 *
 *   reference/tools/build_pre_peggy.sh <malloy-checkout>     # once, ~30s
 *   node recorders/audit_migration.js <malloy-checkout>
 *
 * WHY
 * ---
 * `126f9535f` (#2691) replaced a moo lexer with a lexer-less peggy grammar. Under
 * moo, whitespace was tokenized and then discarded before the parser ran, so it
 * could not be significant anywhere. Peggy has no lexer, so whitespace had to be
 * re-expressed in the grammar — at every position, by hand.
 *
 * Positions where that was done incompletely reject input the old parser
 * accepted. This looks for them on purpose.
 *
 * WHAT IT COMPARES, AND WHAT IT DOES NOT
 * --------------------------------------
 * Compared: accepted-or-rejected, the parsed clause, and the `unparse` text.
 *
 * NOT compared: error messages and offsets. nearley and peggy produce entirely
 * different diagnostics by construction, so comparing them would bury the signal
 * under thousands of expected differences. (Message fidelity between OUR port
 * and current upstream is a separate question, covered by the corpus.)
 *
 * Classes, most serious first:
 *
 *   SEMANTIC    both parse, the CLAUSES differ — same text, different meaning
 *   REGRESSION  old accepted, new rejects       — missed whitespace lands here
 *   UNPARSE     same clause, different canonical text — mostly old unparse bugs
 *               the migration FIXED, so read before calling them regressions
 *   LOOSENED    old rejected, new accepts
 *
 * Counts are reported per *cause*, not per input: counted per input, a handful
 * of causes multiplied by however many variants the generator emits reads as
 * thousands of regressions.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {rsLib, rsTool} = require('./lib/rs');
const {corpusPath} = require('./lib/corpus');
const {Rand, GENERATORS} = rsLib('generate');
const {same} = rsLib('compare');

const LANGS = ['boolean', 'number', 'string', 'temporal'];
const EXPORTS = {
  boolean: 'BooleanFilterExpression',
  number: 'NumberFilterExpression',
  string: 'StringFilterExpression',
  temporal: 'TemporalFilterExpression',
};

function usage(msg) {
  if (msg) console.error(`error: ${msg}\n`);
  console.error(`usage: node recorders/audit_migration.js <malloy-checkout> [options]

  --old <path>        bundle for the OLD side (build_filter_at.sh)
  --new <path>        bundle for the NEW side; defaults to <malloy-checkout>'s dist
  --iterations <n>    generated inputs per language (default 20000)
  --seed <n>          generator seed (default 1)
  --lang <name>       restrict to one language
  --show <n>          distinct examples per finding group (default 10)
`);
  process.exit(msg ? 1 : 0);
}

function parseArgs(argv) {
  const opts = {
    iterations: 20000,
    seed: 1,
    show: 10,
    lang: null,
    old: null,
    new: null,
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') usage();
    else if (a === '--old') opts.old = argv[++i];
    else if (a === '--new') opts.new = argv[++i];
    else if (a === '--iterations') opts.iterations = Number(argv[++i]);
    else if (a === '--seed') opts.seed = Number(argv[++i]);
    else if (a === '--show') opts.show = Number(argv[++i]);
    else if (a === '--lang') opts.lang = argv[++i];
    else if (a.startsWith('--')) usage(`unknown option ${a}`);
    else rest.push(a);
  }
  if (rest.length > 1) usage('at most one <malloy-checkout>');
  opts.malloy = rest[0] || null;
  if (!opts.old || !opts.new) {
    if (!opts.malloy) usage('need --old and --new, or a <malloy-checkout>');
  }
  return opts;
}

/**
 * Load both implementations.
 *
 * The new side is upstream's compiled package, NOT our Rust — this is a question
 * about upstream's own behaviour, and involving the port would only add a way to
 * be wrong. `MALLOY_RUST_CORE` is cleared for exactly that reason: if it were
 * set in the environment, "new" would silently become our port and every result
 * here would be answering a different question.
 */
function load(opts) {
  delete process.env.MALLOY_RUST_CORE;

  const resolve = (given, label) => {
    const p =
      given || path.join(opts.malloy, 'packages/malloy-filter/dist/index.js');
    if (!fs.existsSync(p)) {
      console.error(`error: no ${label} build at ${p}`);
      console.error('       recorders/build_filter_at.sh <malloy> <commit> <out.cjs>');
      process.exit(1);
    }
    return path.resolve(p);
  };

  const oldPath = resolve(opts.old, 'old');
  const newPath = resolve(opts.new, 'new');
  if (oldPath === newPath) {
    console.error('error: --old and --new resolve to the same build');
    process.exit(1);
  }
  return {old: require(oldPath), now: require(newPath), oldPath, newPath};
}

/** Run one input through one implementation. */
function run(impl, lang, input) {
  const L = impl[EXPORTS[lang]];
  let r;
  try {
    r = L.parse(input);
  } catch (e) {
    return {status: 'threw', detail: String(e && e.message).slice(0, 60)};
  }
  if (!r || r.log.length > 0 || !r.parsed) return {status: 'rejected'};
  let unparse;
  try {
    unparse = L.unparse(r.parsed);
  } catch (e) {
    return {status: 'unparse-threw', detail: String(e && e.message).slice(0, 60)};
  }
  return {status: 'accepted', parsed: r.parsed, unparse};
}

/**
 * Classify a difference.
 *
 * SEMANTIC compares the **parsed clause** via `same()`, not the unparse text.
 * The first draft compared unparse and reported a set of old `unparse` bugs —
 * a dropped `not`, a literal `undefined` — as meaning changes, when the parse
 * was identical and the migration had simply fixed them. It also called
 * `canonical(a, b)`, which takes one argument, so the check silently never
 * fired. Both were caught by inspecting the parsed clauses by hand.
 */
function classify(a, b) {
  if (a.status === 'accepted' && b.status === 'accepted') {
    if (!same(a.parsed, b.parsed)) return 'SEMANTIC';
    return a.unparse === b.unparse ? null : 'UNPARSE';
  }
  if (a.status === 'accepted' && b.status !== 'accepted') return 'REGRESSION';
  if (a.status !== 'accepted' && b.status === 'accepted') return 'LOOSENED';
  return null; // both rejected — messages differ by construction, not compared
}

/**
 * Collapse a family of inputs to one signature, so the report counts causes
 * rather than variants. Whitespace, letter case and digit runs are the three
 * axes the generators vary most, and none of them changes *why* a finding
 * exists.
 */
function signature(input) {
  return input
    .toLowerCase()
    .replace(/[0-9]+/g, '9')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** Why does the new parser reject something the old one accepted? */
function reason(lang, input, origin, now) {
  const trimmed = input.replace(/^[ \t]+|[ \t]+$/g, '');
  if (trimmed !== input && run(now, lang, trimmed).status === 'accepted') {
    return 'surrounding whitespace [0003]';
  }
  if (
    origin !== undefined &&
    origin !== input &&
    run(now, lang, origin).status === 'accepted'
  ) {
    return 'whitespace now required between tokens [0007]';
  }
  return 'OTHER — not explained by whitespace';
}

/**
 * Whitespace variants of an input.
 *
 * This is the mutation that targets the hypothesis. The generators in
 * `lib/generate.js` were built to emit input that is *valid under the current
 * grammar*, so they insert required whitespace and would never produce the fused
 * forms that reveal the regression. Stripping it is what does.
 */
function* whitespaceVariants(s) {
  yield s;
  yield s.replace(/[ \t]+/g, ''); // fully fused
  yield ` ${s} `; // padded on both sides
  yield `\t${s}`;
  yield `${s} `;
  // Fuse one run at a time, so a finding names a single position.
  for (const m of [...s.matchAll(/[ \t]+/g)]) {
    yield s.slice(0, m.index) + s.slice(m.index + m[0].length);
  }
}

const BLURB = {
  SEMANTIC:
    'Both parse; the CLAUSES differ. Same filter text, different meaning.\n' +
    '   This is the class that can silently change a user\'s results.',
  REGRESSION: 'The old parser accepted these; the current one rejects them.',
  UNPARSE:
    'Same clause, different canonical text. Largely old `unparse` bugs that\n' +
    '   the migration FIXED — check before calling any of these a regression.',
  LOOSENED: 'The old parser rejected these; the current one accepts them.',
};

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.lang && !LANGS.includes(opts.lang)) usage(`unknown language ${opts.lang}`);
  const {old, now, oldPath, newPath} = load(opts);
  const langs = opts.lang ? [opts.lang] : LANGS;

  console.log(`old: ${path.relative(process.cwd(), oldPath)}`);
  console.log(`new: ${path.relative(process.cwd(), newPath)}`);
  console.log(`${opts.iterations} generated inputs per language, seed ${opts.seed}\n`);

  const findings = new Map(); // "lang|class|why" -> [{input, a, b}]
  const counts = {checked: 0, byClass: {}};
  const seen = new Set();

  const check = (lang, input, origin) => {
    const key = `${lang} ${input}`;
    if (seen.has(key)) return;
    seen.add(key);
    counts.checked++;
    const a = run(old, lang, input);
    const b = run(now, lang, input);
    const cls = classify(a, b);
    if (!cls) return;
    counts.byClass[cls] = (counts.byClass[cls] || 0) + 1;
    const why = cls === 'REGRESSION' ? reason(lang, input, origin, now) : '';
    const k = `${lang}|${cls}|${why}`;
    if (!findings.has(k)) findings.set(k, []);
    findings.get(k).push({input, a, b});
  };

  // --- source 1: the conformance corpus (real recorded inputs) -------------
  for (const lang of langs) {
    const file = corpusPath(`${lang}.json`);
    if (!fs.existsSync(file)) continue;
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cases = doc.cases || (doc.groups || []).flatMap(g => g.cases || []);
    for (const c of cases) {
      if (typeof c.input !== 'string') continue;
      for (const v of whitespaceVariants(c.input)) check(lang, v, c.input);
    }
  }
  console.log(`corpus + whitespace variants: ${counts.checked} inputs`);

  // --- source 2: grammar-directed generation ------------------------------
  for (const lang of langs) {
    const gen = GENERATORS[lang];
    if (!gen) continue;
    const rand = new Rand(opts.seed);
    for (let i = 0; i < opts.iterations; i++) {
      const src = gen(rand);
      for (const v of whitespaceVariants(src)) check(lang, v, src);
    }
  }
  console.log(`+ generated and their variants:  ${counts.checked} inputs total\n`);

  // --- report -------------------------------------------------------------
  if (findings.size === 0) {
    console.log('no differences in the accepted language.');
    return 0;
  }

  const distinct = {};
  for (const cls of ['SEMANTIC', 'REGRESSION', 'UNPARSE', 'LOOSENED']) {
    const keys = [...findings.keys()].filter(k => k.split('|')[1] === cls).sort();
    if (!keys.length) continue;
    console.log(`== ${cls}  (${counts.byClass[cls]} inputs)`);
    console.log(`   ${BLURB[cls]}\n`);

    for (const k of keys) {
      const [lang, , why] = k.split('|');
      const families = new Map();
      for (const f of findings.get(k)) {
        const sig = signature(f.input);
        const prev = families.get(sig);
        if (!prev) families.set(sig, {f, n: 1});
        else {
          prev.n++;
          if (f.input.length < prev.f.input.length) prev.f = f;
        }
      }
      distinct[cls] = (distinct[cls] || 0) + families.size;
      console.log(
        `   ${why ? `${lang} — ${why}` : lang}: ` +
          `${families.size} distinct (${findings.get(k).length} inputs)`
      );
      const rows = [...families.values()].sort(
        (x, y) =>
          x.f.input.length - y.f.input.length || (x.f.input < y.f.input ? -1 : 1)
      );
      for (const {f, n} of rows.slice(0, opts.show)) {
        const show = v =>
          v.status === 'accepted' ? JSON.stringify(v.unparse) : v.status;
        console.log(
          `     ${JSON.stringify(f.input).padEnd(26)} ` +
            `old=${show(f.a).padEnd(22)} new=${show(f.b)}${n > 1 ? `  (x${n})` : ''}`
        );
      }
      if (rows.length > opts.show) {
        console.log(`     … and ${rows.length - opts.show} more distinct`);
      }
    }
    console.log('');
  }

  console.log(
    'distinct causes: ' +
      Object.keys(distinct)
        .map(c => `${c} ${distinct[c]}`)
        .join(', ')
  );

  // A SEMANTIC finding means an input silently changed meaning across the
  // migration. Fail the run so it cannot be skimmed past.
  return counts.byClass.SEMANTIC ? 1 : 0;
}

process.exit(main());
