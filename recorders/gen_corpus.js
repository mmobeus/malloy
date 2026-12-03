/*
 * Generate a filter-language conformance corpus from the reference
 * (TypeScript) implementation.
 *
 *   node recorders/gen_corpus.js <path-to-malloy-checkout> [boolean|string]
 *
 * Requires the malloy workspace to have been built (`npm run dev`).
 *
 * # What this produces, and why it isn't a differential
 *
 * A differential compares two *live* implementations: it only answers "do these
 * agree right now", and needs both present to answer anything. A corpus records
 * the expected behavior as data, so:
 *
 *   - `cargo test` checks the Rust with no TypeScript in sight;
 *   - `check_corpus.js` checks the TypeScript, which turns the corpus into a
 *     drift alarm against upstream;
 *   - the recorded expectations are reviewable in a diff.
 *
 * # Where inputs come from
 *
 * Three sources, in descending order of authority:
 *
 *   1. **Malloy's own spec files.** Not a sample — the contract. Any input in
 *      `fstring.spec.ts` is one the port must handle or Malloy's suite goes red.
 *      Extracted by `extract_spec_inputs.js`.
 *   2. **Curated groups**, named for what they probe. Every control character
 *      and invisible codepoint is written as an explicit escape here, because
 *      this file is the source of truth and the generated JSON is unreadable.
 *   3. **Prefix truncations** of the above, for the Peggy languages. Where input
 *      runs out, a parser's expectation set is exactly "what could come next",
 *      so prefixes enumerate error paths far better than invented bad inputs.
 *
 * # Defect marking
 *
 * Cases whose recorded expectation is behavior we believe is a *bug* carry a
 * `defects` array. That marking is what lets `check_corpus.js` distinguish
 * "upstream changed unexpectedly" from "upstream fixed the thing we filed".
 *
 * Marking is computed from each defect's own definition rather than hand-listed,
 * so it cannot drift out of sync with the case list.
 */

const fs = require('fs');
const path = require('path');
const {rsLib} = require('./lib/rs');
const {corpusPath} = require('./lib/corpus');
const {execFileSync} = require('child_process');

const {forkPath} = require('./lib/fork');
const LANGS = ['boolean', 'number', 'string', 'temporal'];
const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
// The checkout is optional: a first argument that is a language means the resolver's fork.
const malloyRoot = positional[0] && !LANGS.includes(positional[0]) ? positional.shift() : forkPath();
const language = positional[0] || 'boolean';

if (!malloyRoot) {
  console.error('usage: node recorders/gen_corpus.js <path-to-malloy-checkout> [boolean|string]');
  process.exit(2);
}

if (process.env['MALLOY_RUST_CORE']) {
  console.error('MALLOY_RUST_CORE is set. The corpus must be generated from the');
  console.error('TypeScript reference, not from the port it is meant to check.');
  process.exit(2);
}

const distPath = path.join(malloyRoot, 'packages/malloy-filter/dist/index.js');
if (!fs.existsSync(distPath)) {
  console.error(`no built malloy-filter at ${distPath} — run \`npm run dev\` there first`);
  process.exit(2);
}
const filters = require(distPath);

// Provenance lives in tools/checks/lib/generated_from.js so this generator and the
// filter-SQL one cannot drift about what "upstream a796971aa" means.
const {gitIn, generatedFrom} = require('./lib/generated_from');
const gitAt = (args, opts) => gitIn(malloyRoot, args, opts);

const specInputs = lang =>
  JSON.parse(
    execFileSync('node', [path.join(__dirname, 'extract_spec_inputs.js'), malloyRoot, lang], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  );

const {anyStringHasLoneSurrogate} = rsLib('compare');
const {writeFileAtomic} = rsLib('write_atomic');
const {assertOracleIsNotSubstituted} = rsLib('oracle_purity');
assertOracleIsNotSubstituted();

/** Every proper prefix — the productive mutation for reaching error paths. */
const truncations = inputs => {
  const out = new Set();
  for (const input of inputs) {
    for (let i = 1; i < input.length; i++) out.add(input.slice(0, i));
  }
  return [...out];
};

// ---------------------------------------------------------------------------
// boolean
// ---------------------------------------------------------------------------

const booleanGroups = () => ({
  'the six operators': ['true', '=true', 'false', '=false', 'null', 'none'],
  'each operator negated': [
    'not true', 'not =true', 'not false', 'not =false', 'not null', 'not none',
  ],
  'case insensitivity, including the not keyword': [
    'TRUE', 'True', 'tRuE', '=TRUE', '=False', 'NULL', 'NONE',
    'NOT TRUE', 'Not Null', 'NOT NONE', 'nOt =TrUe',
  ],
  'surrounding whitespace is trimmed': [
    '  true  ', '\ttrue\t', ' not true ', '\n\ntrue\n\n', ' true ',
  ],
  'whitespace between not and the operator': [
    'not true', 'not  true', 'not   true',
    'not\ttrue', 'not\ntrue', 'not\rtrue', 'nottrue', 'not\ftrue',
    'not true', 'not　true',
    'not\t\ttrue', 'not \ttrue', 'not\t true', 'not\n\ntrue', 'not\r\rtrue',
    'nottrue', 'not=true', 'not  =true',
  ],
  'blank input is a silent success': [
    '', ' ', '   ', '\t', '\n', '\r', '', '\f', '\t\n', ' \t ',
    ' ', '　', '﻿',
  ],
  'near misses': [
    'tru', 'not', 'not ', ' not ', 'notnull', 'not not true', 'not not not true',
    'true false', '=true=true', 'not =  true', '= true', '==true', 'true=',
    'yes', '1', '0', 'TRU', 'NOT TRU', 'n0t true',
    'nul', 'nulll', 'non', 'nonee', 'fals', 'falsee', '=null', '=none',
  ],
  'error offsets': [
    'tru', '  tru', '    tru', 'tru  ', '  tru  ', '  not tru', '\ttru',
    ' tru', '﻿tru', '﻿true',
  ],
  "other filter languages' syntax, which boolean does not accept": [
    'true;', 'true,false', '(true)', 'true and false', 'true or false',
    '-true', '%true%',
  ],
  'multi-byte and astral characters': [
    'é', '  é', '\u{1f980}', '  \u{1f980}', 'not \u{1f980}',
    '\u{1f980}tru', 'étru', '  \u{1f980}tru',
  ],
  'trailing and interior padding': ['  =false  ', ' not  null '],
});

/** 0001 — the diagnostic points past the end of the input. */
const boolDefect0001 = (input, result) => {
  const log = result.log[0];
  return !!log && log.endIndex > input.length - 1;
};

/** 0002 — rejected only because whitespace normalization is incomplete. */
const boolDefect0002 = (input, result) => {
  if (result.parsed !== null) return false;
  const collapsed = input.toLowerCase().trim().replace(/\s+/g, ' ');
  return filters.BooleanFilterExpression.parse(collapsed).parsed !== null;
};

// ---------------------------------------------------------------------------
// string
// ---------------------------------------------------------------------------

const stringGroups = () => {
  const spec = specInputs('string');
  const curated = {
    'from malloy spec files (the contract)': spec,

    'LIKE detection — where % and _ make a pattern': [
      '%', '_', '%%', 'x%', '%x', '%x%', 'a%z', 'a_%', '_x', 'x_',
      '\\%%', '%\\\\', '%\\_', '%\\_X\\_%', 'a%b%c', '%%%',
    ],

    'the len>1 guard and trailing space': [
      'a%', 'a% ', 'a%  ', '%a ', '% ', ' % ', '%\t',
    ],

    'keywords, which only apply when there is no LIKE character': [
      'null', 'NULL', ' null ', 'empty', 'EMPTY', 'none', 'NONE',
      '\\null', '\\empty', '\\none', 'nullx', 'null%', '%null', 'null_',
    ],

    'conjunctions, merging and flattening': [
      'a,b', 'a,b,c', 'a|b', 'a;b', 'a|b|c', 'a;b;c',
      'a%,b%', '%a,%b', 'a,%b', 'a,b|c', 'a|b,c', 'a,b;c',
      '-a,-b', '-a,b',
    ],

    'grouping and negation': [
      '(a)', '(a,b)', '-(a,b)', '((a))', '-(-a)', '-a', '- a', ' -a', '(-a)',
    ],

    'whitespace inside and around match strings': [
      ' A', 'A ', '  a  b  ', 'a\tb', ' a , b ', 'a ,b',
    ],

    'escapes': [
      'a\\,b', 'a\\;b', 'a\\|b', 'a\\(b', 'a\\)b', 'a\\\\b', '\\%', '\\_',
      'a\\ b', '\\-a', 'a\\', '\\',
    ],

    'syntax errors': [
      '(a', 'a)', '((a)', '(', ')', 'a,', ',a', 'a|', '|a', 'a;', ';a', '()',
    ],

    'multi-byte and astral characters': [
      'é', '%é%', '\u{1f980}', '%\u{1f980}%', '\u{1f980}%', '%\u{1f980}',
      '\u{1f980},\u{1f980}',
    ],

    'blank input is a silent success': ['', ' ', '   ', '\t', '\n', ' \t '],

    // Found by the round-trip property test in the Rust crate, not by hand —
    // `escape()` escapes U+0020 but no other whitespace, so these values render
    // to canonical text that no longer denotes them. This is defect 0005. The
    // `\ ` cases are controls: space *is* escaped, so they survive.
    'escaped whitespace in values (bug 0005)': [
      '\\\t', '\\\n', '\\', '\\\f', '\\ ', '\\ ', '\\　',
      '\\\tempty', '\\\tnull', '\\\tnone', '\\\t%', '%\\\t', 'a\\\t,b',
      'a\\\t;b', 'a\\\t|b', 'a\\\nb', 'a\\\tb',
      '\\ ', '\\ empty', 'a\\ ,b',
    ],
  };

  // Truncation as a standing generator, not a one-off measurement.
  curated['prefix truncations (error-path coverage)'] = truncations([
    ...spec.slice(0, 40),
    '(a,b)',
    '%\\_X\\_%',
  ]);

  return curated;
};

/**
 * 0005 — `unparse` emits a whitespace character that `escape` did not escape,
 * and the canonical text consequently parses to something else.
 *
 * Computed from the defect's definition, like every other marker here: the
 * canonical text is re-parsed and compared. Nothing is hand-listed, so a case
 * stops being marked the moment upstream stops exhibiting it.
 */
const stringDefect0005 = (input, result) => {
  if (result.parsed === null) return false;
  const text = filters.StringFilterExpression.unparse(result.parsed);
  if (!hasUnescapedNonSpaceWhitespace(text)) return false;
  const again = filters.StringFilterExpression.parse(text);
  return JSON.stringify(again.parsed) !== JSON.stringify(result.parsed);
};

/**
 * Whether `text` contains a character matched by JavaScript's `\s`, other than
 * U+0020, that is not escaped by a preceding backslash.
 *
 * This is the shape `escape` fails to produce: its character class contains a
 * literal space but no other whitespace, while the grammar's whitespace rule is
 * `[ \t]` and its value rules trim.
 */
const hasUnescapedNonSpaceWhitespace = text => {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++; // whatever follows is escaped, whitespace or not
    } else if (text[i] !== ' ' && /\s/.test(text[i])) {
      return true;
    }
  }
  return false;
};

// ---------------------------------------------------------------------------
// number
// ---------------------------------------------------------------------------

const numberGroups = () => {
  const spec = specInputs('number');
  const curated = {
    'from malloy spec files (the contract)': spec,

    'comparisons': [
      '5', '=5', '!=5', '<5', '>5', '<=5', '>=5',
      '5,6', '=5,6', '!=5,6', '<5,6', '<=5,6',
    ],

    'number literals — values are strings, never normalized': [
      '-5', '5.5', '.5', '5.', '1e3', '1E-3', '-1.5e+2', '000', '0.0',
      '1.2.3', '--5', '-', '.', '1e', '5e', '1_000', '0', '-0',
    ],

    'not flips = and != rather than setting a flag': [
      'not 5', 'not =5', 'not !=5', 'not <5', 'not >=5', 'not null', 'not none',
      'not (5)', 'not 5,6', 'not not 5', 'not [1 to 10]', 'NOT 5', 'not',
    ],

    'ranges': [
      '[1 to 10]', '(1 to 10)', '[1 to 10)', '(1 to 10]', '[1 To 10]',
      '1 to 10', '[1 to]', '[to 10]', '[1 10]', '[1 to 10',
    ],

    'chains — only = merges, and only under or': [
      '5 or 6', '1 or 2 or 3', '!=5 or !=6', '<5 or <6',
      '5 and 6', '5 and 6 and 7', '5 or 6 and 7', '5 and 6 or 7',
      '<5 or >10', 'not 1 or not 2', '5 OR 6', '5 AND 6',
      '[1 to 10] or 5', '5 or [1 to 10]', '[1 to 10] and [20 to 30]',
    ],

    'grouping': ['(5)', '((5))', '(5 or 6)', 'not (5 or 6)', '(5', '5)', '()'],

    'keyword boundary — !idChar changes the failure position': [
      'null', 'NULL', 'none', 'NoNe', 'nullx', 'null1', 'null_',
      'nonex', 'notx', 'andx', 'orx', 'AND', 'or 5', 'and 5',
    ],

    // A *literal* abutting a keyword. Every case above puts a letter or a space next to the keyword,
    // so none of them exercised the rule that actually governs fusion —
    // `idChar` is `[a-zA-Z]` only, so digits and punctuation do not separate.
    // `1or1` therefore parses as `1 or 1`, and this grammar has no
    // required-whitespace rule at all. Unlike temporal, that is NOT a
    // regression: it is how the pre-peggy lexer behaved too.
    'literals abut keywords — no whitespace is ever required': [
      '1or1', '1and2', '1or1or1', 'not5', '[1to5]', '(1)or(2)', '1or(2)',
      '-1or-2', '>1and<5', '!=1or!=2',
      // The other side of the same rule: a keyword followed by a LETTER is
      // blocked by !idChar, so these must stay errors.
      '1ornot2', 'nullornull', '1toz',
    ],

    'surrounding whitespace is rejected (bug 0003)': [
      ' 5', '5 ', ' 5 ', '\t5', '5\t', ' null ', '  [1 to 10]  ',
    ],

    'blank input is a silent success': ['', ' ', '   ', '\t', '\n', ' \t '],

    'multi-byte and astral characters': ['é', '5é', '\u{1f980}', '5\u{1f980}'],
  };

  curated['prefix truncations (error-path coverage)'] = truncations([
    ...spec.slice(0, 40),
    '[1 to 10]',
    '5 or 6 and 7',
    'not !=5',
  ]);

  return curated;
};

/** 0003 — rejected only because of surrounding whitespace. */
const numDefect0003 = (input, result) => {
  if (result.parsed !== null) return false;
  const trimmed = input.trim();
  if (trimmed === input || trimmed === '') return false;
  return filters.NumberFilterExpression.parse(trimmed).parsed !== null;
};

// ---------------------------------------------------------------------------
// temporal
// ---------------------------------------------------------------------------

const temporalGroups = () => {
  const spec = specInputs('temporal');
  const curated = {
    'from malloy spec files (the contract)': spec,

    'named moments': ['now', 'today', 'yesterday', 'tomorrow', 'NOW', 'Today'],

    'this / last / next + unit': [
      'this week', 'last month', 'next year', 'this quarter', 'this second',
      'last minute', 'next hour', 'this day', 'THIS WEEK',
    ],

    'weekdays default to which:last': [
      'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
      'sunday', 'next friday', 'last sunday', 'MONDAY', 'mondayx',
    ],

    'durations, and the optional plural': [
      '3 days', '1 day', '7 day', '2 weeks', '1 week', '5 seconds', '1 second',
      '12 months', '4 quarters', '2 years', '0 days', '10 minutes', '1 hour',
      '5 fortnights', '3 dayx', 'days', '3',
    ],

    'duration-based moments': [
      '3 days ago', '1 week from now', '2 hours ago', '1 day ago',
      '3 days from now', '1 second ago',
    ],

    'bare duration is in_last, bare moment is in': [
      '3 days', '2024', 'now', 'last 3 days', 'next 2 weeks', 'last 1 month',
    ],

    'time literals — 8 forms, longest first': [
      '2024', '2024-03', '2024-03-15', '2024-03-15 10', '2024-03-15 10:30',
      '2024-03-15 10:30:45', '2024-03-15T10:30:45', '2024-03-15T10:30:45.123',
      '2024-03-15 10:30:45,5', '2024-Q1', '2024-Q4', '2024-q2',
      '2024-03-15-wk', '2024-03-15-WK', '2024-13', '2024-Q5', '2024-Q0',
      '202', '20244', '2024-3', '2024-03-15 1',
    ],

    'before / starting / after / through': [
      'before now', 'starting now', 'after 2024', 'through 2024',
      'before 2024-03', 'after 3 days ago', 'starting monday',
    ],

    'not toggles rather than sets': [
      'not before now', 'not starting now', 'not after 2024', 'not through 2024',
      'not null', 'not none', 'not 3 days', 'not now', 'not (2024)',
      'not last 3 days', 'not 2024 to 2025',
    ],

    'to and for': [
      '2024 to 2025', 'now to tomorrow', '2024 for 3 days', 'now for 1 week',
      '3 days ago to now', 'monday to friday', '2024 to', 'to 2025',
      '2024 for', 'now for',
    ],

    'conjunctions never merge here': [
      '2024 or 2025', '2024 and 2025', '2024 or 2025 or 2026',
      '2024 and 2025 and 2026', '2024 or 2025 and 2026', 'now or 3 days',
      '(2024)', 'not (2024)', '((2024))', '(2024 or 2025) and now',
    ],

    'required vs optional whitespace': [
      'not now', 'not  now', 'not\tnow', 'not(2024)', 'not (2024)',
      'before  now', 'beforenow', '3  days', '3days', 'last  3 days',
    ],

    // Defect 0007. Temporal uses `__` (REQUIRED whitespace) at eight keyword
    // positions and `_` (optional) at the ninth, so a year abutting `or`
    // parses while the same year abutting `to` does not. Every one of these
    // parsed before the peggy migration.
    //
    // The `or` case is the control: if a fix makes the eight consistent by
    // TIGHTENING, `2021or2022` becomes an error too and this group says so.
    'literals abut keywords — eight require whitespace, one does not (bug 0007)': [
      '2021or2022', '2021and2022', '2021ornow', '2021or 2022', '2021 or2022',
      '2021to2022', '2021for3days', 'last3weeks', 'next3days', '3days ago',
      '2021-01or2021-02', 'not2024',
    ],

    'surrounding whitespace is rejected (bug 0003)': [
      ' 2024', '2024 ', ' 2024 ', '\t2024', ' now ', '  3 days  ',
    ],

    'keyword boundary': [
      'null', 'none', 'nullx', 'nonex', 'nowx', 'todayx', 'lastx', 'nextx',
      'last', 'next', 'before', 'after', 'through', 'starting', 'for', 'ago',
    ],

    'blank input is a silent success': ['', ' ', '   ', '\t', '\n', ' \t '],

    'multi-byte characters': ['é', '2024é', 'nowé'],
  };

  curated['prefix truncations (error-path coverage)'] = truncations([
    ...spec.slice(0, 45),
    '2024-03-15 10:30:45',
    'not starting now',
    '2024 for 3 days',
    '1 week from now',
  ]);

  return curated;
};

/** 0003 — rejected only because of surrounding whitespace. */
const temporalDefect0003 = (input, result) => {
  if (result.parsed !== null) return false;
  const trimmed = input.trim();
  if (trimmed === input || trimmed === '') return false;
  return filters.TemporalFilterExpression.parse(trimmed).parsed !== null;
};
/**
 * 0007 — rejected only because a keyword abuts a literal.
 *
 * Computed, not listed: an input is marked when it fails, and inserting a
 * single space at some position makes it parse. That is exactly the shape the
 * peggy migration introduced by using `__` (required whitespace) at eight
 * keyword positions where the pre-migration lexer required none.
 *
 * Deliberately excludes anything 0003 already explains, so the two markings
 * stay disjoint and a fix to one does not look like a fix to both.
 */
const temporalDefect0007 = (input, result) => {
  if (result.parsed !== null) return false;
  if (input.trim() !== input) return false; // 0003's territory
  const parses = s => filters.TemporalFilterExpression.parse(s).parsed !== null;

  // One space somewhere. Catches `beforenow`, `not2024`, `2021ornow`.
  for (let i = 1; i < input.length; i++) {
    if (parses(`${input.slice(0, i)} ${input.slice(i)}`)) return true;
  }

  // A space at every letter/digit transition. Needed because `m __ TO __ m2`
  // requires whitespace on BOTH sides, so no single insertion rescues
  // `2021to2022` — the first version of this predicate missed exactly the four
  // cases the report is built on, which is what a defect definition is
  // supposed to make impossible.
  const atBoundaries = input.replace(/(?<=[0-9])(?=[a-zA-Z])|(?<=[a-zA-Z])(?=[0-9])/g, ' ');
  return atBoundaries !== input && parses(atBoundaries);
};

// ---------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------

const LANGUAGES = {
  boolean: {
    impl: () => filters.BooleanFilterExpression,
    groups: booleanGroups,
    defects: {'0001': boolDefect0001, '0002': boolDefect0002},
    description:
      'Conformance corpus for the Malloy boolean filter language. Expectations are ' +
      'recorded from the TypeScript reference implementation. Cases carrying a ' +
      '`defects` array record behavior believed to be a bug; see the bug reports.',
    defectReports: {
      '0001': 'Error endIndex points past the end of the input on leading whitespace',
      '0002': 'Rejects `not` + a single tab; accepts `not` + two tabs',
    },
  },
  number: {
    impl: () => filters.NumberFilterExpression,
    groups: numberGroups,
    defects: {'0003': numDefect0003},
    description:
      'Conformance corpus for the Malloy number filter language. Expectations ' +
      'are recorded from the TypeScript reference implementation.',
    defectReports: {
      '0003': 'Rejects surrounding whitespace, unlike the boolean and string languages',
    },
  },
  temporal: {
    impl: () => filters.TemporalFilterExpression,
    groups: temporalGroups,
    defects: {'0003': temporalDefect0003, '0007': temporalDefect0007},
    description:
      'Conformance corpus for the Malloy temporal filter language. Expectations ' +
      'are recorded from the TypeScript reference implementation.',
    defectReports: {
      '0003': 'Rejects surrounding whitespace, unlike the boolean and string languages',
      '0007':
        'Requires whitespace between a keyword and a literal at eight of nine ' +
        'grammar positions; a regression from the nearley/moo -> peggy migration',
    },
  },
  string: {
    impl: () => filters.StringFilterExpression,
    groups: stringGroups,
    defects: {'0005': stringDefect0005},
    description:
      'Conformance corpus for the Malloy string filter language. Expectations are ' +
      'recorded from the TypeScript reference implementation. Inputs come from ' +
      "Malloy's own spec files, curated probe groups, and prefix truncations.",
    defectReports: {
      '0005':
        'unparse emits whitespace that escape() left unescaped, so canonical ' +
        'text no longer denotes the same value',
    },
  },
};

const config = LANGUAGES[language];
if (!config) {
  console.error(`unknown language ${language}; known: ${Object.keys(LANGUAGES).join(', ')}`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

const impl = config.impl();
const slug = name =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

const cases = [];
const seen = new Set();

let excludedSurrogates = 0;

for (const [group, inputs] of Object.entries(config.groups())) {
  let ordinal = 0;
  for (const input of inputs) {
    if (seen.has(input)) continue; // groups may legitimately overlap
    seen.add(input);


    const result = impl.parse(input);
    const record = {
      id: `${slug(group)}-${ordinal++}`,
      group,
      input,
      expect: {
        parsed: result.parsed ?? null,
        log: result.log,
        unparse: impl.unparse(result.parsed),
      },
    };

    // Walk the raw values. Checking JSON.stringify(record) does NOT work:
    // stringify escapes a lone surrogate as the six ASCII characters \ud83e,
    // so the serialized form contains no surrogate at all.
    if (anyStringHasLoneSurrogate(record)) {
      excludedSurrogates++;
      continue;
    }

    const defects = Object.entries(config.defects)
      .filter(([, hits]) => hits(input, result))
      .map(([id]) => id);
    if (defects.length) record.defects = defects;

    cases.push(record);
  }
}

const corpus = {
  language,
  description: config.description,
  generatedFrom: generatedFrom(malloyRoot, 'recorders/gen_corpus.js'),
  defectReports: config.defectReports,
  cases,
};

const out = corpusPath(`${language}.json`);

/**
 * Refuse to silently absorb upstream drift.
 *
 * The corpus is a *recording* of upstream behavior, and `check_corpus.js`
 * comparing live upstream against it is the only thing that tells us upstream
 * changed. Overwriting it destroys that evidence: the expectations become the
 * new reality, `cargo test` goes green, and the change nobody noticed leaves no
 * trace in any test result.
 *
 * That failure is invisible by construction, so it is guarded rather than
 * documented. The comparison is free — the fresh results are already computed
 * above, so checking them against the existing file is just a diff.
 *
 * `--accept-drift` is the deliberate override, and it means: I have read what
 * changed and I am choosing to record it as the new expectation.
 */
if (fs.existsSync(out) && !process.argv.includes('--accept-drift')) {
  const {same} = rsLib('compare');
  const previous = JSON.parse(fs.readFileSync(out, 'utf8'));
  const before = new Map(previous.cases.map(c => [c.input, c]));

  const drifted = [];
  const stoppedReproducing = [];
  for (const record of cases) {
    const old = before.get(record.input);
    if (!old || same(old.expect, record.expect)) continue;
    (old.defects?.length ? stoppedReproducing : drifted).push({old, now: record});
  }

  if (drifted.length || stoppedReproducing.length) {
    console.error(`refusing to overwrite ${path.relative(process.cwd(), out)}.`);
    console.error('');
    console.error(
      `Upstream no longer behaves as this corpus records: ` +
        `${drifted.length} case(s) drifted, ` +
        `${stoppedReproducing.length} known-defect case(s) stopped reproducing.`
    );
    console.error('');
    console.error('Regenerating now would record the new behavior as the expectation and');
    console.error('erase the evidence that anything changed. Understand the change first:');
    console.error('');
    console.error(`  node <malloy-rs>/tools/check_corpus.js <malloy> ${language}`);
    console.error('');
    if (stoppedReproducing.length) {
      console.error('A known-defect case that stopped reproducing usually means upstream FIXED');
      console.error('something we filed. Stop reproducing it in the port and close the report.');
      console.error('');
    }
    for (const {old, now} of [...stoppedReproducing, ...drifted].slice(0, 5)) {
      const mark = old.defects?.length ? `  [defect ${old.defects.join(', ')}]` : '';
      console.error(`  ${old.id}${mark}  input ${JSON.stringify(old.input)}`);
      console.error(`    recorded ${JSON.stringify(old.expect)}`);
      console.error(`    now      ${JSON.stringify(now.expect)}`);
    }
    const total = drifted.length + stoppedReproducing.length;
    if (total > 5) console.error(`  ... and ${total - 5} more`);
    console.error('');
    console.error('When you have read the change and want to record it:');
    console.error(`  node recorders/gen_corpus.js <malloy> ${language} --accept-drift`);
    process.exit(1);
  }
}

writeFileAtomic(out, JSON.stringify(corpus, null, 2) + '\n');

const accepted = cases.filter(c => c.expect.parsed !== null).length;
const rejected = cases.filter(c => c.expect.log.length > 0).length;
const blank = cases.length - accepted - rejected;
const withDefects = cases.filter(c => c.defects);

console.error(`wrote ${cases.length} ${language} cases to ${path.relative(process.cwd(), out)}`);
console.error(
  `  upstream:  malloy @ ${corpus.generatedFrom.upstream.short} ` +
    `(merge-base with ${corpus.generatedFrom.upstream.ref})`
);
console.error(`  built from: ${corpus.generatedFrom.builtFrom.short}`);
if (corpus.generatedFrom.builtFrom.dirty) {
  console.error('  WARNING: generated from a dirty working tree; provenance is approximate');
}
console.error(`  ${accepted} accepted, ${rejected} rejected, ${blank} blank`);
if (excludedSurrogates) {
  console.error(
    `  ${excludedSurrogates} input(s) excluded: unpaired surrogate, which cannot ` +
      'cross a UTF-8 boundary (see specs/*.md)'
  );
}
if (withDefects.length) {
  console.error(`  ${withDefects.length} case(s) record known-defect behavior:`);
  for (const id of Object.keys(config.defects)) {
    console.error(`    defect ${id}: ${cases.filter(c => c.defects?.includes(id)).length}`);
  }
}
