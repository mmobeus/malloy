/*
 * Emit real Malloy IR, and measure which of it actually occurs.
 *
 *   node recorders/extract_ir.js <path-to-malloy-checkout> [--out <dir>]
 *
 * # Reconnaissance, not a port
 *
 * `malloy_types.ts` is 2,421 lines and `Expr` alone has ~44 variants. Writing
 * Rust types for all of it before knowing which parts real models use would be
 * guessing at the scope. So, as with Peggy's error messages: **measure the
 * surface first, then choose a strategy with data.**
 *
 * So this does two things:
 *
 *   1. writes each model's `ModelDef` as JSON, which is the input the serde
 *      round-trip harness will consume;
 *   2. reports a histogram of every discriminant that appears — `type` on the
 *      def unions, `node` on the expression union — so the spec can be scoped
 *      to what is real rather than to what is declared.
 *
 * # No database
 *
 * `TestTranslator` carries mocked schemas (`aTable` has one column of every
 * type; `a`, `b`, `ab` are built from it), so translating needs no connection
 * and no credentials. That is what makes this cheap enough to run in a loop.
 *
 * # Where the sources come from, and the caveat
 *
 * Curated below, written against those mocked schemas and covering the
 * constructs the language documentation leads with. **They are not harvested**,
 * which is the honest limit of this measurement: `src/lang/test/*.spec.ts`
 * holds ~115 more inline models, but most interpolate `${...}` into the source,
 * so extracting them is its own task rather than a regex. Until that is done,
 * treat "variant never seen" as "not seen in *these* models", not as "unused".
 */

const fs = require('fs');
const path = require('path');

const malloyRoot = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : require('./lib/fork').forkPath();
if (!malloyRoot) {
  console.error('usage: node recorders/extract_ir.js <path-to-malloy-checkout> [--out <dir>]');
  process.exit(2);
}
const outIdx = process.argv.indexOf('--out');
const outDir = outIdx === -1 ? null : process.argv[outIdx + 1];

const rigPath = path.join(malloyRoot, 'packages/malloy/dist/lang/test/test-translator.js');
if (!fs.existsSync(rigPath)) {
  console.error(`no built translator test rig at ${rigPath} — run \`npm run dev\` first`);
  process.exit(2);
}
const {TestTranslator} = require(rigPath);

/**
 * Models written against the rig's mocked schemas.
 *
 * `a` and `b` are tables with one column of each type; `ab` joins them. Names
 * follow the rig's convention: `astr` string, `ai` integer, `af` float,
 * `ad` date, `ats` timestamp, `abool` boolean.
 */
const SOURCES = {
  'bare source': 'source: s is a',
  'dimension': 'source: s is a extend { dimension: d is astr }',
  'measure': 'source: s is a extend { measure: c is count() }',
  'measure sum': 'source: s is a extend { measure: total is ai.sum() }',
  'arithmetic': 'source: s is a extend { dimension: d is ai + 1 * 2 }',
  'comparison': 'source: s is a extend { dimension: d is ai > 5 }',
  'logical': 'source: s is a extend { dimension: d is ai > 1 and af < 2 }',
  'case': 'source: s is a extend { dimension: d is pick 1 when ai > 2 else 3 }',
  'string literal': "source: s is a extend { dimension: d is 'x' }",
  'number literal': 'source: s is a extend { dimension: d is 42 }',
  'boolean literal': 'source: s is a extend { dimension: d is true }',
  'null': 'source: s is a extend { dimension: d is null }',
  'date literal': 'source: s is a extend { dimension: d is @2024-01-15 }',
  'timestamp literal': 'source: s is a extend { dimension: d is @2024-01-15 10:30:00 }',
  'now': 'source: s is a extend { dimension: d is now }',
  'time trunc': 'source: s is a extend { dimension: d is ad.month }',
  'time extract': 'source: s is a extend { dimension: d is year(ad) }',
  'time delta': 'source: s is a extend { dimension: d is ad + 3 days }',
  'cast': 'source: s is a extend { dimension: d is ai::string }',
  'regex match': "source: s is a extend { dimension: d is astr ~ r'x' }",
  'filter expression': "source: s is a extend { dimension: d is astr ~ f'x' }",
  'join': 'source: s is a extend { join_one: b2 is b on astr = b2.astr }',
  'join many': 'source: s is a extend { join_many: b2 is b on astr = b2.astr }',
  'query select': 'run: a -> { select: astr }',
  'query group by': 'run: a -> { group_by: astr }',
  'query aggregate': 'run: a -> { group_by: astr; aggregate: c is count() }',
  'query where': 'run: a -> { group_by: astr; where: ai > 1 }',
  'query having': 'run: a -> { group_by: astr; aggregate: c is count(); having: c > 1 }',
  'query order limit': 'run: a -> { group_by: astr; order_by: astr; limit: 10 }',
  'query nest': 'run: a -> { group_by: astr; nest: n is { group_by: ai } }',
  'query index': 'run: a -> { index: * }',
  'multi stage': 'run: a -> { group_by: astr } -> { select: astr }',
  'aggregate filtered': 'source: s is a extend { measure: c is count() { where: ai > 1 } }',
  'ungroup': 'run: a -> { group_by: astr; aggregate: c is all(count()) }',
  'annotation': 'source: s is a extend { # hidden\n  dimension: d is astr }',
  'model annotation': '## experimental\nsource: s is a',
  'view': 'source: s is a extend { view: v is { group_by: astr } }',
  'sql source': "source: s is _db_.sql('SELECT 1 as one')",
  'query source': 'source: s is a -> { group_by: astr }',
  'parameterised': 'source: s(p is 1) is a extend { dimension: d is p }',
  'array literal': 'source: s is a extend { dimension: d is [1, 2, 3] }',
  'record literal': 'source: s is a extend { dimension: d is {x is 1, y is 2} }',

  // Flag-gated constructs. The flag is written into the source because that is
  // how a user enables it; `retryWithFlag` below does the same automatically
  // for harvested spec models, which omit it because their test rig sets it.
  //
  // `givens` and `persistence` came from reading publisher's five .malloy
  // fixtures — the only thing that survey produced, since publisher has no
  // model suite and its fixtures need a real duckdb connection.
  'parameterised source':
    '##! experimental.parameters\nsource: s(p is 1) is a extend { dimension: d is p }',
  'given':
    '##! experimental.givens\ngiven:\n  R :: string\nsource: s is a extend { dimension: d is astr }',
  'given with default':
    "##! experimental.givens\ngiven:\n  R :: string is 'x'\nsource: s is a extend { dimension: d is astr }",
  'aggregate order by':
    '##! experimental.aggregate_order_by\n' +
    'source: s is a extend { measure: m is string_agg(astr) { order_by: ai } }',
};

/** Experimental flags a source can ask for, read out of the failure message. */
const FLAG_RE = /Experimental flag `([a-z_]+)` is not set|Enable experiment `([a-z_]+)`/;

/**
 * Harvest the inline models from Malloy's own `*.spec.ts` files.
 *
 * They are written as tagged templates — ``model`source: s is a` `` — and 198
 * of the 433 interpolate `${...}`, which cannot be recovered without running
 * the test. Those are skipped and counted, never silently dropped.
 *
 * These are the contract in a way `SOURCES` is not: every one is a construct
 * someone cared enough about to write a test for.
 */
function harvestSpecModels(malloyRoot) {
  const dir = path.join(malloyRoot, 'packages/malloy/src/lang/test');
  const out = [];
  let interpolated = 0;
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.spec.ts'))) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    const re = /\b(?:model|markSource)`([\s\S]*?)`/g;
    let m;
    let n = 0;
    while ((m = re.exec(src))) {
      const body = m[1];
      if (body.includes('${')) {
        interpolated++;
        continue;
      }
      // `markSource` marks spans with unbalanced brackets for the test rig.
      const cleaned = body.replace(/[\u{1F600}-\u{1F64F}]/gu, '').trim();
      if (!cleaned) continue;
      out.push({name: `spec/${file.replace('.spec.ts', '')}-${n++}`, src: cleaned});
    }
  }
  return {models: out, interpolated};
}

/** Walk any JSON value, counting `type` and `node` discriminants. */
function tally(value, counts) {
  if (Array.isArray(value)) {
    for (const v of value) tally(v, counts);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const key of ['type', 'node']) {
    const d = value[key];
    if (typeof d === 'string') {
      const bucket = (counts[key] ??= {});
      bucket[d] = (bucket[d] ?? 0) + 1;
    }
  }
  for (const v of Object.values(value)) tally(v, counts);
}

const fromSpecs = process.argv.includes('--from-specs');
const hammerIdx = process.argv.indexOf('--hammer');
const publisherRoot = hammerIdx > 0 ? process.argv[hammerIdx + 1] : null;
const candidates = Object.entries(SOURCES).map(([name, src]) => ({name, src}));
let interpolatedSkipped = 0;
if (fromSpecs) {
  const harvested = harvestSpecModels(malloyRoot);
  candidates.push(...harvested.models);
  interpolatedSkipped = harvested.interpolated;
}

/**
 * Publisher's `hammer` scenarios — models written to describe a *deployment*
 * rather than to exercise the compiler. They arrive pre-translated, because
 * each needs schemas declared in its own markdown file; see extract_hammer.js.
 */
let hammerModels = [];
if (publisherRoot) {
  const {harvest} = require('./extract_hammer.js');
  const h = harvest(malloyRoot, publisherRoot);
  hammerModels = h.translated;
  console.error(
    `hammer: ${h.translated.length} of ${h.translated.length + h.failed.length} ` +
      `scenario models translated`
  );
}

const counts = {};
const translated = [];
const failed = [];
let flagRetries = 0;

/**
 * Translate, and if the only thing stopping it is an unset experimental flag,
 * prepend the flag and try once more.
 *
 * Harvested spec models omit `##!` lines because their test rig sets the flags
 * itself. Without this, every parameter, given and aggregate-order-by model in
 * Malloy's own suite is invisible to us — which is not a language limit, it is
 * an artifact of how we harvest.
 *
 * Deliberately ONE retry, driven by the message: it cannot enable a flag the
 * translator did not ask for, so it cannot quietly widen the corpus past what
 * the source actually needs.
 */
function translateWithFlagRetry(src) {
  const attempt = s => {
    try {
      const r = new TestTranslator(s).translate();
      return {modelDef: r.modelDef, why: (r.problems ?? []).map(p => p.message).join('; ')};
    } catch (e) {
      return {modelDef: undefined, why: String(e && e.message)};
    }
  };
  const first = attempt(src);
  if (first.modelDef) return {...first, src};
  const m = FLAG_RE.exec(first.why ?? '');
  if (!m) return {...first, src};
  const flag = m[1] ?? m[2];
  const flagged = `##! experimental.${flag}\n${src}`;
  const second = attempt(flagged);
  return second.modelDef ? {...second, src: flagged, flag} : {...first, src};
}

for (const {name, src: original} of candidates) {
  const attempt = translateWithFlagRetry(original);
  const modelDef = attempt.modelDef;
  const src = attempt.src;
  if (!modelDef) {
    failed.push({name, why: attempt.why || 'no modelDef'});
    continue;
  }
  if (attempt.flag) flagRetries++;
  tally(modelDef, counts);
  translated.push({name, src, modelDef});
}

/**
 * Keep only the models that add something.
 *
 * With `--from-specs` there are hundreds of candidates and most are variations
 * on constructs already covered — the corpus would grow by megabytes of
 * re-embedded mock schema (78% of the current corpus's struct bytes are already
 * duplicates) and learn nothing.
 *
 * So: greedily keep a model only if it introduces a `type` or `node`
 * discriminant no kept model has. That is exactly the property the corpus
 * exists to test, and it is what makes "never occurs" a claim about the
 * language rather than about how many near-identical models were stored.
 */
function coveringSet(models) {
  const seen = new Set();
  const kept = [];
  const scored = models.map(m => {
    const c = {};
    tally(m.modelDef, c);
    return {...m, discriminants: new Set([
      ...Object.keys(c.type ?? {}).map(d => `type:${d}`),
      ...Object.keys(c.node ?? {}).map(d => `node:${d}`),
    ])};
  });
  // Smallest first, so a discriminant is credited to the simplest model
  // exhibiting it rather than to whichever happened to be scanned first.
  scored.sort((a, b) => JSON.stringify(a.modelDef).length - JSON.stringify(b.modelDef).length);
  for (const m of scored) {
    const novel = [...m.discriminants].filter(d => !seen.has(d));
    if (novel.length === 0) continue;
    novel.forEach(d => seen.add(d));
    kept.push({...m, novel});
  }
  return kept;
}

const allModels = [...translated, ...hammerModels];
const selected = fromSpecs || publisherRoot ? coveringSet(allModels) : allModels;

if (fromSpecs || publisherRoot) {
  console.error(
    `\ncovering set: ${selected.length} of ${allModels.length} translated models ` +
      `carry every discriminant the whole set does`
  );
  for (const m of selected) {
    console.error(`  ${m.name.padEnd(38)} + ${m.novel.join(' ')}`);
  }
}

if (outDir) {
  fs.mkdirSync(outDir, {recursive: true});
  for (const {name, src, modelDef} of selected) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    fs.writeFileSync(
      path.join(outDir, `${slug}.json`),
      JSON.stringify({name, src, modelDef}, null, 2) + '\n'
    );
  }
  console.error(`wrote ${selected.length} model(s) to ${outDir}`);
}

console.error(
  `\ntranslated ${translated.length} of ${candidates.length} candidate models` +
    (failed.length ? `, ${failed.length} failed` : '') +
    (interpolatedSkipped
      ? `; ${interpolatedSkipped} spec template(s) skipped for \${} interpolation`
      : '') +
    (flagRetries ? `; ${flagRetries} needed an experimental flag` : '')
);

// Most failures are NOT coverage holes: Malloy's spec files are full of models
// written to FAIL, and "'ai' is private" or "else type `string` does not match"
// are the assertions of those tests. Reported in full so the distinction stays
// visible rather than being assumed either way.

// Failures are reported, never swallowed: a source that does not translate is
// a construct this measurement does NOT cover, and pretending otherwise would
// overstate the surface.
for (const {name, why} of failed) {
  console.error(`  FAILED  ${name}: ${why.slice(0, 110)}`);
}

for (const key of ['type', 'node']) {
  const bucket = counts[key] ?? {};
  const entries = Object.entries(bucket).sort((a, b) => b[1] - a[1]);
  console.error(`\n${entries.length} distinct \`${key}\` discriminants:`);
  for (const [name, n] of entries) {
    console.error(`  ${String(n).padStart(5)}  ${name}`);
  }
}
