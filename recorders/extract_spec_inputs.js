/*
 * Extract the filter-source inputs from Malloy's own spec files.
 *
 *   node recorders/extract_spec_inputs.js <path-to-malloy-checkout> [boolean|number|string|temporal]
 *
 * Prints a JSON array of input strings.
 *
 * # Why these inputs specifically
 *
 * The corpus needs a seed, and the obvious sources are (a) inputs we invent and
 * (b) inputs Malloy's tests already use. (b) is not a sample — it is the
 * contract. Any input in `fnumber.spec.ts` is one the port has to handle
 * correctly or Malloy's suite goes red, so those are the floor for coverage,
 * not a nice-to-have on top of it.
 *
 * # How
 *
 * The specs are uniform: `expect('<filter source>').isNumberFilter({...})`, plus
 * a few direct `XFilterExpression.parse('...')` calls in the error tests. We
 * match the string literal in the leading position of those calls.
 *
 * This is regex extraction of TypeScript, which is fragile in general. It is
 * acceptable here because the failure mode is loud and checkable: the script
 * reports how many candidate call sites it saw versus how many inputs it
 * extracted, so an unhandled literal form shows up as a gap rather than as
 * silently thinner coverage.
 */

const fs = require('fs');
const path = require('path');

const SPECS = {
  boolean: 'fbool.spec.ts',
  number: 'fnumber.spec.ts',
  string: 'fstring.spec.ts',
  temporal: 'ftemporal.spec.ts',
};

const malloyRoot = process.argv[2];
const language = process.argv[3];

if (!malloyRoot || !language || !SPECS[language]) {
  console.error(
    'usage: node recorders/extract_spec_inputs.js <malloy-checkout> <boolean|number|string|temporal>'
  );
  process.exit(2);
}

const specPath = path.join(malloyRoot, 'packages/malloy-filter/src/test', SPECS[language]);
const src = fs.readFileSync(specPath, 'utf8');

/**
 * Turn a matched TypeScript string literal (including its quotes) into its
 * value. `JSON.parse` handles double-quoted literals directly; single-quoted
 * ones are converted first, taking care not to disturb existing escapes.
 */
function literalValue(literal) {
  const quote = literal[0];
  const body = literal.slice(1, -1);
  if (quote === '"') return JSON.parse(literal);
  // Single-quoted: unescape \' and escape bare " so JSON.parse can take it.
  const asDouble = body.replace(/\\'/g, "'").replace(/(?<!\\)"/g, '\\"');
  return JSON.parse(`"${asDouble}"`);
}

// A single- or double-quoted literal, respecting backslash escapes.
const LITERAL = String.raw`('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")`;

const patterns = [
  new RegExp(String.raw`expect\(\s*${LITERAL}\s*\)`, 'g'),
  new RegExp(String.raw`FilterExpression\.parse\(\s*${LITERAL}\s*\)`, 'g'),
];

const inputs = [];
const seen = new Set();
let matched = 0;

for (const pattern of patterns) {
  for (const m of src.matchAll(pattern)) {
    matched++;
    let value;
    try {
      value = literalValue(m[1]);
    } catch {
      console.error(`  ! could not decode literal: ${m[1]}`);
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);
    inputs.push(value);
  }
}

// Loud coverage accounting: every `expect(` that we did not extract from is a
// call we did not understand. Some are legitimately not filter sources (e.g.
// `expect(res.parsed).toBeNull()`), so this is a number to eyeball, not a gate.
const allExpectCalls = (src.match(/expect\(/g) || []).length;

console.error(
  `${SPECS[language]}: ${inputs.length} distinct inputs ` +
    `from ${matched} literal call sites (${allExpectCalls} total expect() calls)`
);

process.stdout.write(JSON.stringify(inputs, null, 2) + '\n');
