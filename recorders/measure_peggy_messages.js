/*
 * Measure the error-message surface of the three Peggy-based filter languages.
 *
 *   node recorders/measure_peggy_messages.js <path-to-malloy-checkout>
 *
 * # What question this answers
 *
 * The port reproduces diagnostic message text exactly. For boolean that is
 * free. For number, string and temporal the messages come from Peggy's
 * generated `SyntaxError`, so this finds out how hard those are to reproduce
 * *before* writing a parser, rather than committing blind.
 *
 * The number that decides it: how many distinct message shapes are there, and
 * are they a small family of templates over an expectation set, or many
 * one-offs that track grammar internals?
 *
 * # Method
 *
 * Malloy's spec inputs are almost all *valid* — they test successful parses —
 * so they exercise the error surface barely at all. To reach it, each valid
 * input is mutated in ways that are cheap and systematic rather than
 * imaginative:
 *
 *   - every proper prefix (truncation at each position)
 *   - the input with a junk character appended
 *   - the input with a junk character inserted mid-way
 *
 * Truncation is the useful one: a parser's expectation set at the point where
 * input runs out is exactly "everything that could come next", so prefixes
 * enumerate the grammar's expectation sets far more thoroughly than hand-written
 * bad inputs would.
 */

const fs = require('fs');
const path = require('path');
const {corpusPath} = require('./lib/corpus');
const {execFileSync} = require('child_process');

const malloyRoot = process.argv[2] || require('./lib/fork').forkPath();
if (!malloyRoot) {
  console.error('usage: node recorders/measure_peggy_messages.js <path-to-malloy-checkout>');
  process.exit(2);
}

const distPath = path.join(malloyRoot, 'packages/malloy-filter/dist/index.js');
const filters = require(distPath);

const LANGUAGES = {
  number: filters.NumberFilterExpression,
  string: filters.StringFilterExpression,
  temporal: filters.TemporalFilterExpression,
};

const JUNK = ['@', '~~', '(', ')', '"', '\\', '§'];

function probesFor(inputs) {
  const probes = new Set();
  for (const input of inputs) {
    probes.add(input);
    for (let i = 1; i < input.length; i++) probes.add(input.slice(0, i));
    for (const j of JUNK) {
      probes.add(input + j);
      if (input.length > 1) {
        probes.add(input.slice(0, Math.floor(input.length / 2)) + j + input.slice(Math.floor(input.length / 2)));
      }
    }
  }
  return [...probes];
}

/** Replace the parts of a message that vary, to see the underlying template. */
function templateOf(message) {
  return message
    .replace(/but "(?:\\.|[^"])*" found\./, 'but "<char>" found.')
    .replace(/but end of input found\./, 'but end of input found.')
    .replace(/Expected .*? but/s, 'Expected <set> but');
}

const summary = {};

for (const [language, impl] of Object.entries(LANGUAGES)) {
  const inputs = JSON.parse(
    execFileSync('node', [
      path.join(__dirname, 'extract_spec_inputs.js'),
      malloyRoot,
      language,
    ], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']})
  );

  const probes = probesFor(inputs);
  const messages = new Map(); // message -> example input
  let errors = 0;
  let accepted = 0;

  for (const probe of probes) {
    const result = impl.parse(probe);
    if (result.log.length === 0) {
      accepted++;
      continue;
    }
    errors++;
    for (const log of result.log) {
      if (!messages.has(log.message)) messages.set(log.message, probe);
    }
  }

  const templates = new Map();
  for (const [message, example] of messages) {
    const t = templateOf(message);
    if (!templates.has(t)) templates.set(t, {count: 0, example, message});
    templates.get(t).count++;
  }

  summary[language] = {
    specInputs: inputs.length,
    probes: probes.length,
    accepted,
    errors,
    distinctMessages: messages.size,
    distinctTemplates: templates.size,
    templates: [...templates.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([t, v]) => ({template: t, distinctMessages: v.count, example: v.example, sample: v.message})),
  };
}

// ---- report ----

console.log('# Peggy error-message surface\n');
console.log('| language | spec inputs | probes | rejected | distinct messages | distinct templates |');
console.log('|---|---|---|---|---|---|');
for (const [language, s] of Object.entries(summary)) {
  console.log(
    `| ${language} | ${s.specInputs} | ${s.probes} | ${s.errors} | **${s.distinctMessages}** | **${s.distinctTemplates}** |`
  );
}

for (const [language, s] of Object.entries(summary)) {
  console.log(`\n## ${language} — ${s.distinctTemplates} template(s)\n`);
  for (const t of s.templates) {
    console.log(`- \`${t.template}\`  — ${t.distinctMessages} distinct message(s)`);
    console.log(`  - e.g. input ${JSON.stringify(t.example)}`);
    console.log(`  - msg  ${JSON.stringify(t.sample.slice(0, 160))}`);
  }
}

fs.writeFileSync(
  corpusPath('peggy-message-surface.json'),
  JSON.stringify(summary, null, 2) + '\n'
);
console.log('\n(full detail written to reference/corpora/peggy-message-surface.json)');
