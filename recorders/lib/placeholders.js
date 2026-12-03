/**
 * Every checkout's root in a recorded value written as a fixed placeholder, never a home path.
 *
 *   const {placeholders} = require('./placeholders');
 *   placeholders(record)              // the record, every string with each root replaced
 *   node recorders/lib/placeholders.js --self-test
 *
 * A recording carries paths it did not choose: upstream builds a given's id from the URL of the
 * model that declares it, publisher's suite reads tables by absolute path, and a record's
 * provenance names the file a test read. Each is rewritten here, the same way in every field, so
 * equal values stay equal:
 *
 *   the publisher checkout (MALLOY_PUBLISHER_DIR)   /publisher
 *   this spec checkout                               /malloy-spec
 *   the fork (lib/fork.js)                           /malloy
 *
 * so `file:///<home>/…/malloy-spec/models/x.malloy` reads `file:///malloy-spec/models/x.malloy`, the
 * shape of the cases' own `file:///malloy-spec/models/` base. A string still naming the home
 * directory after that is refused, with the path to it: the recording would publish where it was
 * made.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {ROOT, forkPath} = require('./fork');

/** `[root, placeholder]`, longest root first; each root in its written and its real form. */
function roots() {
  const out = [];
  const add = (dir, placeholder) => {
    if (!dir) return;
    for (const form of new Set([path.resolve(dir), fs.existsSync(dir) ? fs.realpathSync(dir) : null])) {
      if (form) out.push([form, placeholder]);
    }
  };
  add(process.env.MALLOY_PUBLISHER_DIR, '/publisher');
  add(ROOT, '/malloy-spec');
  add(forkPath(), '/malloy');
  return out.sort((a, b) => b[0].length - a[0].length);
}

/** `v` with every string's roots replaced; refuses a string that still names the home directory. */
function placeholders(v, where = '', table = roots(), home = os.homedir()) {
  if (typeof v === 'string') {
    let s = v;
    for (const [root, placeholder] of table) s = s.split(root).join(placeholder);
    if (home && s.includes(home)) {
      throw new Error(`a recorded value names the home directory at ${where || '(top)'}: ${s.slice(0, 160)}`);
    }
    return s;
  }
  if (Array.isArray(v)) return v.map((x, i) => placeholders(x, `${where}[${i}]`, table, home));
  if (v && typeof v === 'object') {
    // Object.fromEntries defines each key as an own property: an assignment would make a
    // recorded `__proto__` key the object's prototype and drop it (a langtest's input has one).
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [placeholders(k, where, table, home), placeholders(x, `${where}/${k}`, table, home)]));
  }
  return v;
}

module.exports = {placeholders, roots};

if (require.main === module && process.argv.includes('--self-test')) {
  const home = '/home/someone';
  const table = [
    [`${home}/dev/scratch/publisher-probe`, '/publisher'],
    [`${home}/src/malloy-spec`, '/malloy-spec'],
    [`${home}/src/malloy`, '/malloy'],
  ];
  const record = {
    provenance: `jest:?#:table:'${home}/dev/scratch/publisher-probe/packages/server/t.csv'`,
    id: `given/6:REGION,121:file://${home}/src/malloy-spec/models/any/g.malloy`,
    [`${home}/src/malloy/packages/x.ts`]: 1,
  };
  const out = placeholders(record, '', table, home);
  let ok = true;
  const say = (good, what) => { ok = ok && good; console.log(`  ${good ? 'ok  ' : 'FAIL'}  ${what}`); };
  say(out.provenance === "jest:?#:table:'/publisher/packages/server/t.csv'", 'a publisher path is /publisher/…');
  say(out.id === 'given/6:REGION,121:file:///malloy-spec/models/any/g.malloy', "a model URL reads as the cases' own base");
  say(Object.keys(out).includes('/malloy/packages/x.ts'), 'a key is rewritten as a value is');
  say(placeholders(record, '', table, home).id === out.id, 'the same value rewrites the same way twice');
  const proto = placeholders(JSON.parse('{"dialects": {"__proto__": "duckdb_experimental"}}'), '', table, home);
  say(JSON.stringify(proto) === '{"dialects":{"__proto__":"duckdb_experimental"}}', 'CONTROL: a recorded __proto__ key is kept as a key');
  let refused = false;
  try {
    placeholders({p: `${home}/elsewhere/file`}, '', table, home);
  } catch (e) {
    refused = /names the home directory at \/p/.test(e.message);
  }
  say(refused, 'CONTROL: a home path under no known root is refused, with where it was');
  console.log(ok ? 'self-test passed' : 'SELF-TEST FAILED');
  process.exit(ok ? 0 : 1);
}
