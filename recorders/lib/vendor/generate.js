/*
 * Structure-aware input generation for the four filter sub-languages.
 *
 * # Why generate from the grammar rather than randomly
 *
 * Random bytes are nearly worthless here: almost every one is "syntax error at
 * offset 0", which the corpus already covers exhaustively. The interesting
 * behavior lives in *valid* inputs and in the narrow band just outside them —
 * where a parse tree is actually built, where values are merged and flattened,
 * where `not` toggles rather than sets. Generating from each grammar's own
 * productions spends the budget there.
 *
 * Each generator below is written from the reference grammar it names, so it
 * produces inputs that are valid *by construction*. The fuzzer then also
 * mutates and truncates them, which is what reaches the error paths.
 *
 * # Seeded, not random
 *
 * Every generator is driven by a seeded PRNG. A finding is reproducible from
 * its seed alone, which is what makes a fuzz report actionable rather than a
 * story about something that happened once.
 */

// ---------------------------------------------------------------------------
// randomness
// ---------------------------------------------------------------------------

/** mulberry32 — small, fast, and good enough for choosing grammar branches. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Rand {
  constructor(seed) {
    this.next = mulberry32(seed);
  }
  int(n) {
    return Math.floor(this.next() * n);
  }
  pick(items) {
    return items[this.int(items.length)];
  }
  chance(p) {
    return this.next() < p;
  }
  /** Between `min` and `max` inclusive, joined. */
  repeat(min, max, fn) {
    const n = min + this.int(max - min + 1);
    return Array.from({length: n}, (_, i) => fn(i));
  }
  /** Pick from `[weight, value]` pairs. Weights need not sum to anything. */
  weighted(pairs) {
    const total = pairs.reduce((sum, [w]) => sum + w, 0);
    let roll = this.next() * total;
    for (const [w, value] of pairs) {
      roll -= w;
      if (roll < 0) return value;
    }
    return pairs[pairs.length - 1][1];
  }
}

/** Randomly re-case a keyword. Every language's keywords are case-insensitive. */
const recase = (r, word) =>
  r.chance(0.75)
    ? word
    : [...word].map(c => (r.chance(0.5) ? c.toUpperCase() : c.toLowerCase())).join('');

/** `_` in three of the four grammars: `[ \t]*`. */
const optWs = r => r.weighted([[6, ''], [3, ' '], [1, '\t'], [1, '  ']]);

/** `__` in the temporal grammar: `[ \t]+`. */
const reqWs = r => r.weighted([[6, ' '], [2, '  '], [1, '\t'], [1, ' \t']]);

/**
 * Concatenate with whitespace, upgrading "none" to one space when the boundary
 * would fuse two words.
 *
 * Every keyword in these grammars is `"word"i !idChar` with `idChar = [a-zA-Z]`,
 * so a keyword immediately followed by a letter does not match *at all*:
 * `notnull` is not `not` + `null`, and `monthsor` is not `months` + `or`. The
 * whitespace between them is optional only when the adjacent character is not a
 * letter. Getting this wrong is what made the first draft of this generator emit
 * 54% syntax errors while believing it emitted valid input.
 */
const join = (left, ws, right) =>
  left + (ws === '' && /[a-zA-Z]$/.test(left) && /^[a-zA-Z]/.test(right) ? ' ' : ws) + right;

// ---------------------------------------------------------------------------
// boolean — no grammar file; specified in specs/boolean-filter.md
// ---------------------------------------------------------------------------

const BOOLEAN_OPERATORS = ['true', '=true', 'false', '=false', 'null', 'none'];

/**
 * `[pad] [not SEP] OPERATOR [pad]`.
 *
 * SEP is one space, or a run of two-or-more whitespace. A *single* non-space
 * whitespace character is deliberately excluded: it is rejected, and that is
 * an upstream bug rather than a property of the language.
 */
function generateBoolean(r) {
  const pad = () =>
    r.weighted([[8, ''], [2, ' '], [1, '  '], [1, '\t'], [1, '\n'], [1, ' ']]);
  const sep = () => r.weighted([[6, ' '], [1, '  '], [1, '\t\t'], [1, ' \t'], [1, '\t '], [1, '\n\n']]);
  const not = r.chance(0.35) ? recase(r, 'not') + sep() : '';
  return pad() + not + recase(r, r.pick(BOOLEAN_OPERATORS)) + pad();
}

// ---------------------------------------------------------------------------
// number — from grammars/fexpr_number.peggy
// ---------------------------------------------------------------------------

/** `N = "-"? ([0-9]+ "."? [0-9]* / [0-9]* "." [0-9]+) ([Ee] [+-]? [0-9]+)?` */
function numberLiteral(r) {
  const digits = (min, max) => r.repeat(min, max, () => r.pick('0123456789'.split(''))).join('');
  const sign = r.chance(0.2) ? '-' : '';
  const mantissa = r.chance(0.85)
    ? digits(1, 3) + (r.chance(0.3) ? '.' : '') + (r.chance(0.3) ? digits(1, 2) : '')
    : digits(0, 2) + '.' + digits(1, 2);
  const exponent = r.chance(0.15)
    ? r.pick(['e', 'E']) + r.pick(['', '+', '-']) + digits(1, 2)
    : '';
  return sign + mantissa + exponent;
}

/** A comma-separated value list: `N (_ "," _ N)*`. */
const numberList = r =>
  [numberLiteral(r), ...r.repeat(0, 2, () => optWs(r) + ',' + optWs(r) + numberLiteral(r))].join('');

function numberClause(r, depth) {
  return r.weighted([
    [3, () => recase(r, 'null')],
    [3, () => recase(r, 'none')],
    [depth > 0 ? 3 : 0, () => '(' + optWs(r) + numberFilter(r, depth - 1) + optWs(r) + ')'],
    [
      4,
      () =>
        r.pick(['[', '(']) +
        optWs(r) +
        join(numberLiteral(r), optWs(r), recase(r, 'to')) +
        optWs(r) +
        numberLiteral(r) +
        optWs(r) +
        r.pick([']', ')']),
    ],
    [4, () => '!=' + optWs(r) + numberList(r)],
    [4, () => '=' + optWs(r) + numberList(r)],
    [4, () => r.pick(['<=', '>=', '<', '>']) + optWs(r) + numberLiteral(r)],
    [8, () => numberList(r)],
  ])();
}

/**
 * `numberUnary = NOT _ clause / clause`.
 *
 * `NOT` is `"not"i !idChar`, and `_` is optional — so `not5` is valid, and the
 * generator emits it sometimes. That is exactly the kind of input a hand-written
 * case list never contains.
 */
function numberUnary(r, depth) {
  const clause = numberClause(r, depth);
  return r.chance(0.25) ? join(recase(r, 'not'), optWs(r), clause) : clause;
}

function numberFilter(r, depth = 2) {
  const head = numberUnary(r, depth);
  return r
    .repeat(0, depth > 0 ? 2 : 0, () => [recase(r, r.pick(['and', 'or'])), numberUnary(r, depth - 1)])
    .reduce(
      (left, [conj, right]) => join(join(left, optWs(r), conj), optWs(r), right),
      head
    );
}

// ---------------------------------------------------------------------------
// string — from grammars/fexpr_string.peggy
// ---------------------------------------------------------------------------

/**
 * Characters a match string may carry literally: `[^\n,;()|]`.
 *
 * Weighted toward the ones that *mean* something — `%` and `_` drive LIKE
 * detection, `\` drives escaping, whitespace drives trimming — rather than
 * uniformly over the alphabet.
 */
const STRING_PLAIN = ['a', 'b', 'x', 'Z', '1', '9', '%', '_', '-', ' ', '\t', 'é', '\u{1f980}'];

/** Characters worth escaping, i.e. the ones that are otherwise significant. */
const STRING_ESCAPABLE = [',', ';', '(', ')', '|', '%', '_', '\\', '-', ' ', '\t', 'a', '\n'];

/** `matchStr = ("\\" . / [^\n,;()|])+` — at least one atom. */
function matchStr(r) {
  const atom = () =>
    r.weighted([
      [7, () => r.pick(STRING_PLAIN)],
      [2, () => '\\' + r.pick(STRING_ESCAPABLE)],
      [1, () => recase(r, r.pick(['null', 'empty', 'none']))],
    ])();
  const text = r.repeat(1, 5, atom).join('');

  // `_` is greedy and PEG does not backtrack into it, so a match string made
  // only of spaces and tabs is unreachable here: the whitespace rule eats it and
  // `matchStr`'s one-or-more finds nothing left. Guarantee one character it
  // cannot eat.
  return /[^ \t]/.test(text) ? text : text + r.pick(['a', '%', '1']);
}

function stringClause(r, depth) {
  if (depth > 0 && r.chance(0.2)) {
    return '(' + optWs(r) + stringFilter(r, depth - 1) + optWs(r) + ')';
  }
  return matchStr(r);
}

function stringUnary(r, depth) {
  const minus = r.chance(0.2) ? '-' + optWs(r) : '';
  return minus + stringClause(r, depth);
}

function stringFilter(r, depth = 2) {
  const head = stringUnary(r, depth);
  const tail = r.repeat(0, depth > 0 ? 2 : 0, () =>
    optWs(r) + r.pick([',', ';', '|']) + optWs(r) + stringUnary(r, depth - 1)
  );
  return optWs(r) + head + tail.join('');
}

// ---------------------------------------------------------------------------
// temporal — from grammars/ftemporal.peggy
// ---------------------------------------------------------------------------

const UNITS = ['second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year'];
const WEEKDAYS = [
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
];

/** `unit = (...)"s"i? !idChar` — the plural is optional. */
const unit = r => recase(r, r.pick(UNITS)) + (r.chance(0.4) ? recase(r, 's') : '');

/** `duration = integer __ unit` */
const duration = r => r.repeat(1, 2, () => r.pick('0123456789'.split('')).toString()).join('') + reqWs(r) + unit(r);

const pad2 = (r, max) => String(1 + r.int(max)).padStart(2, '0');

/** The eight `timeLiteral` forms, longest first in the grammar. */
function timeLiteral(r) {
  const year = String(2000 + r.int(50));
  const month = pad2(r, 12);
  const day = pad2(r, 28);
  const hh = String(r.int(24)).padStart(2, '0');
  const mm = String(r.int(60)).padStart(2, '0');
  const ss = String(r.int(60)).padStart(2, '0');
  const sep = r.pick([' ', 'T', 't']); // the grammar's [ Tt] — note a space is legal
  return r.pick([
    () => `${year}-${month}-${day}${sep}${hh}:${mm}:${ss}` +
      (r.chance(0.3) ? r.pick(['.', ',']) + String(r.int(1000)) : ''),
    () => `${year}-${month}-${day}-${r.pick(['WK', 'wk', 'Wk'])}`,
    () => `${year}-${r.pick(['Q', 'q'])}${1 + r.int(4)}`,
    () => `${year}-${month}-${day}${sep}${hh}:${mm}`,
    () => `${year}-${month}-${day}${sep}${hh}`,
    () => `${year}-${month}-${day}`,
    () => `${year}-${month}`,
    () => year,
  ])();
}

function moment(r) {
  return r.weighted([
    [4, () => recase(r, r.pick(['now', 'today', 'yesterday', 'tomorrow']))],
    [3, () => duration(r) + reqWs(r) + recase(r, 'ago')],
    [2, () => duration(r) + reqWs(r) + recase(r, 'from') + reqWs(r) + recase(r, 'now')],
    [2, () => recase(r, 'next') + reqWs(r) + recase(r, r.pick(WEEKDAYS))],
    [2, () => recase(r, 'last') + reqWs(r) + recase(r, r.pick(WEEKDAYS))],
    [3, () => recase(r, r.pick(['this', 'next', 'last'])) + reqWs(r) + unit(r)],
    [2, () => recase(r, r.pick(WEEKDAYS))],
    [5, () => timeLiteral(r)],
  ])();
}

function temporalClause(r, depth) {
  return r.weighted([
    [2, () => recase(r, 'null')],
    [2, () => recase(r, 'none')],
    [depth > 0 ? 2 : 0, () => '(' + optWs(r) + temporalFilter(r, depth - 1) + optWs(r) + ')'],
    [3, () => recase(r, r.pick(['before', 'starting', 'after', 'through'])) + reqWs(r) + moment(r)],
    [3, () => recase(r, r.pick(['last', 'next'])) + reqWs(r) + duration(r)],
    [3, () => moment(r) + reqWs(r) + recase(r, 'to') + reqWs(r) + moment(r)],
    [3, () => moment(r) + reqWs(r) + recase(r, 'for') + reqWs(r) + duration(r)],
    [6, () => moment(r)],
    [4, () => duration(r)],
  ])();
}

/** `temporalUnary = NOT __ clause / clause` — required whitespace after `not`. */
function temporalUnary(r, depth) {
  const not = r.chance(0.25) ? recase(r, 'not') + reqWs(r) : '';
  return not + temporalClause(r, depth);
}

function temporalFilter(r, depth = 2) {
  const head = temporalUnary(r, depth);
  return r
    .repeat(0, depth > 0 ? 2 : 0, () => [recase(r, r.pick(['and', 'or'])), temporalUnary(r, depth - 1)])
    .reduce(
      (left, [conj, right]) => join(join(left, optWs(r), conj), optWs(r), right),
      head
    );
}

// ---------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------

const GENERATORS = {
  boolean: generateBoolean,
  number: r => numberFilter(r),
  string: r => stringFilter(r),
  temporal: r => temporalFilter(r),
};

module.exports = {Rand, GENERATORS};
