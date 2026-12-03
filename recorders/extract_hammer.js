#!/usr/bin/env node
/*
 * Extract IR models from publisher's `hammer` scenario suite.
 *
 *   node recorders/extract_hammer.js <malloy-checkout> <publisher-checkout> [--out dir]
 *
 * WHY THIS SOURCE IS DIFFERENT
 * ----------------------------
 * Everything else in `corpus/ir/` comes from Malloy's own language tests —
 * models written to exercise the compiler. Hammer scenarios are **models
 * written to describe a deployment**: persistence, storage modes, real
 * connections, packages. They are the closest thing the corpus has to Malloy as
 * someone actually writes it.
 *
 * HOW IT WORKS
 * ------------
 * A scenario is one markdown file that is both prose and a test. The two parts
 * this tool needs sit next to each other by design:
 *
 *   ## Data orders_pg.orders          <- a GFM table: the schema AND seed rows
 *   | order_id:int | amount:num |
 *
 *   ## Model d0.malloy                <- a ```malloy fence: the model
 *   ```malloy
 *   source: orders is orders_pg.table('public.orders')
 *   ```
 *
 * So the schema a model needs is in the same file as the model, which is what
 * makes these translatable at all. `TestTranslator` only mocks `a`/`b`/`ab`;
 * every hammer model references tables it has never heard of, and the earlier
 * conclusion that they were unusable was drawn before reading the format.
 *
 * Schemas are registered through the translator's own zones — the same
 * mechanism `TestTranslator` uses for its built-in mocks — rather than by
 * rewriting anyone's model to fit the rig. The models go in as written.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const RUN_AS_TOOL = require.main === module;
const malloyRoot = process.argv[2];
const publisherRoot = process.argv[3];
const outIdx = process.argv.indexOf('--out');
const outDir = outIdx > 0 ? process.argv[outIdx + 1] : null;

if (RUN_AS_TOOL && (!malloyRoot || !publisherRoot)) {
  console.error(
    'usage: node recorders/extract_hammer.js <malloy-checkout> <publisher-checkout> [--out dir]'
  );
  process.exit(2);
}

/**
 * The suite's column-type vocabulary, mapped to Malloy's.
 *
 * Unknown spellings become `string` rather than being dropped: a column the
 * model never references costs nothing, and a missing column fails the whole
 * translation. Reported at the end so the guess never hides.
 */
const TYPES = {
  int: {type: 'number', numberType: 'integer'},
  bigint: {type: 'number', numberType: 'integer'},
  num: {type: 'number', numberType: 'float'},
  float: {type: 'number', numberType: 'float'},
  numeric: {type: 'number', numberType: 'float'},
  date: {type: 'date'},
  ts: {type: 'timestamp'},
  timestamp: {type: 'timestamp'},
  text: {type: 'string'},
  str: {type: 'string'},
  string: {type: 'string'},
  varchar: {type: 'string'},
  bool: {type: 'boolean'},
  boolean: {type: 'boolean'},
};

const unknownTypes = new Set();

function columnDef(spec) {
  const [name, kind] = spec.split(':').map(s => s.trim());
  const t = TYPES[(kind ?? '').toLowerCase()];
  if (!t) unknownTypes.add(kind ?? '(none)');
  return {...(t ?? {type: 'string'}), name};
}

/** Pull `## Data <conn>.<table>` sections and their GFM headers. */
function dataSections(md) {
  const out = [];
  const re = /^##\s+Data\s+([A-Za-z0-9_]+)\.([A-Za-z0-9_.]+)\s*$([\s\S]*?)(?=^##\s|\Z)/gm;
  let m;
  while ((m = re.exec(md))) {
    const [, connection, table, body] = m;
    const header = body.split('\n').find(l => l.trim().startsWith('|'));
    if (!header) continue;
    const cols = header
      .split('|')
      .map(s => s.trim())
      .filter(Boolean)
      .map(columnDef);
    if (cols.length) out.push({connection, table, fields: cols});
  }
  return out;
}

/** Column aliases declared by an inline SQL block: `... AS region`. */
function selectAliases(selectStr) {
  const out = [];
  for (const m of selectStr.matchAll(/\bAS\s+([A-Za-z_][A-Za-z0-9_]*)/gi)) {
    out.push({type: 'number', name: m[1]}, {type: 'string', name: m[1]});
  }
  // Both spellings are offered because the alias gives no type. The first
  // definition of a name wins in the field list, so this is a coin toss — see
  // the caveat in the tool's header.
  const seen = new Set();
  return out.filter(f => (seen.has(f.name) ? false : seen.add(f.name)));
}

/** Every ```malloy fence, in order. */
function malloyBlocks(md) {
  const out = [];
  const re = /```malloy\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(md))) out.push(m[1].trim());
  return out;
}

/**
 * Register a schema under every path spelling a model might use.
 *
 * The `## Data` header names `orders_pg.orders` while the model writes
 * `orders_pg.table('public.orders')`. Rather than guess which is canonical,
 * define both, plus the bare name — the zone is keyed by string, so extra keys
 * cost nothing and a missed one costs the whole model.
 */
function defineSchema(t, {connection, table, fields}) {
  const bare = table.includes('.') ? table.split('.').pop() : table;
  const paths = new Set([table, bare, `public.${bare}`, `main.${bare}`]);
  for (const tablePath of paths) {
    t.schemaZone.define(`${connection}:${tablePath}`, {
      type: 'table',
      name: bare,
      dialect: 'duckdb',
      tablePath,
      connection,
      fields,
    });
  }
  t.connectionDialectZone.define(connection, 'duckdb');
}

function harvest(malloyRoot, publisherRoot) {
const {TestTranslator, getSelectOneStruct} = require(
  path.join(malloyRoot, 'packages/malloy/dist/lang/test/test-translator.js')
);

/**
 * Drive the translator's resolution loop until it stops asking for things.
 *
 * `translate()` returns either a model or a request — for table schemas, for a
 * SQL block's shape, for an imported model. Answering one request often
 * reveals the next, so this loops rather than retrying once.
 *
 * Every answer is built from the scenario's OWN markdown. Nothing is invented
 * beyond column types, and the bound is small and stated.
 */
function resolve(t, {sqlFields, imports}) {
  let r = t.translate();
  for (let i = 0; i < 8 && !r.modelDef; i++) {
    if (r.compileSQL) {
      // A `duckdb.sql(...)` source. The rig's helper stubs a single `one`
      // column; these models select real ones, so the stub is widened with
      // every column the scenario declares. Extra columns cost nothing and a
      // missing one fails the whole model.
      const stub = getSelectOneStruct(r.compileSQL);
      for (const def of Object.values(stub)) {
        def.fields = [
          ...def.fields,
          ...sqlFields,
          // An inline `sql("SELECT 'US' AS region, 100 AS amount")` declares
          // its own columns and has no `## Data` section to draw on, so the
          // aliases are read straight out of the SELECT. Types are not
          // inferred — `number` covers the arithmetic these scenarios do, and
          // a wrong type would fail loudly rather than silently.
          ...selectAliases(r.compileSQL.selectStr ?? ''),
        ];
        def.connection = r.compileSQL.connection ?? def.connection;
      }
      t.update({compileSQL: stub});
    } else if (r.urls?.length) {
      // A cross-model scenario importing a sibling. Its source is another
      // fence in the same file.
      const answered = {};
      for (const url of r.urls) {
        const base = url.split('/').pop();
        answered[url] = imports[base] ?? imports[base?.replace(/\.malloy$/, '')] ?? '';
      }
      t.update({urls: answered});
    } else if (r.tables) {
      // Asked for a table the `## Data` sections did not declare. Nothing
      // truthful to answer with, so stop rather than invent a schema.
      break;
    } else {
      break;
    }
    r = t.translate();
  }
  return r;
}
const scenarios = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') walk(p);
    } else if (e.name.endsWith('.md')) {
      scenarios.push(p);
    }
  }
}
walk(path.join(publisherRoot, 'hammer'));

const translated = [];
const failed = [];

for (const file of scenarios.sort()) {
  const md = fs.readFileSync(file, 'utf8');
  const schemas = dataSections(md);
  const blocks = malloyBlocks(md);
  if (!blocks.length) continue;

  // The first fence is the model; later ones are queries against it, which
  // only mean anything with the model in scope.
  const src = blocks[0];
  const rel = path
    .relative(path.join(publisherRoot, 'hammer'), file)
    .replace(/\/scenario\.md$/, '')
    .replace(/\.md$/, '');

  // Every column the scenario declares, for widening a SQL block's stub.
  const sqlFields = schemas.flatMap(s => s.fields);
  // Other fences in the file, keyed by the `## Model <name>` that introduced
  // them, so an import can be answered from the scenario itself.
  const imports = {};
  for (const m of md.matchAll(/^##\s+Model\s+(\S+)\s*$([\s\S]*?)(?=^##\s|\Z)/gm)) {
    const body = /```malloy\n([\s\S]*?)```/.exec(m[2]);
    if (body) imports[m[1]] = body[1].trim();
  }

  const attempt = opts => {
    // Two args, not three — `options` is the second parameter. Passing it
    // third made the internal-model fallback silently do nothing.
    const t = new TestTranslator(src, opts);
    for (const s of schemas) defineSchema(t, s);
    return resolve(t, {sqlFields, imports});
  };

  let r;
  try {
    r = attempt({});
    // A scenario that defines its own `a` or `b` collides with the rig's
    // built-in mocks. Retrying with an empty internal model lets the model
    // stand on its own — the mocks are useful for every other scenario, so
    // this is a fallback rather than the default.
    const clashes = (r.problems ?? [])
      .map(p => /Cannot redefine '([^']+)'/.exec(p.message)?.[1])
      .filter(Boolean);
    if (!r.modelDef && clashes.length) {
      // Remove ONLY the colliding names from the rig's own internal model.
      // An entirely empty model is not equivalent — the translator expects
      // structure in it and throws — and it would also discard the mocks the
      // rest of the scenario still needs.
      const base = new TestTranslator('').internalModel;
      const trimmed = {...base, contents: {...base.contents}};
      for (const name of clashes) delete trimmed.contents[name];
      trimmed.exports = (base.exports ?? []).filter(e => !clashes.includes(e));
      r = attempt({internalModel: trimmed});
    }
  } catch (e) {
    failed.push({name: rel, why: String(e && e.message).slice(0, 120)});
    continue;
  }
  if (!r.modelDef) {
    const why =
      (r.problems ?? []).map(p => p.message).join('; ') ||
      (r.tables ? `unresolved tables: ${JSON.stringify(r.tables).slice(0, 80)}` : 'no modelDef');
    failed.push({name: rel, why: why.slice(0, 120)});
    continue;
  }
  translated.push({name: `hammer/${rel}`, src, modelDef: r.modelDef});
}

return {translated, failed, unknownTypes: [...unknownTypes]};
}

module.exports = {harvest};

if (!RUN_AS_TOOL) return;

const {translated, failed} = harvest(malloyRoot, publisherRoot);

if (outDir) {
  fs.mkdirSync(outDir, {recursive: true});
  for (const {name, src, modelDef} of translated) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    fs.writeFileSync(
      path.join(outDir, `${slug}.json`),
      JSON.stringify({name, src, modelDef}, null, 2) + '\n'
    );
  }
  console.error(`wrote ${translated.length} model(s) to ${outDir}`);
}

console.error(
  `hammer: ${translated.length} of ${translated.length + failed.length} scenario models translated`
);
if (unknownTypes.size) {
  console.error(`  column types guessed as string: ${[...unknownTypes].join(' ')}`);
}
for (const f of failed.slice(0, 12)) {
  console.error(`  FAILED  ${f.name}: ${f.why}`);
}
if (failed.length > 12) console.error(`  … and ${failed.length - 12} more`);
