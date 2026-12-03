'use strict';
// `// over: <file>` — an `ours` model compiled over a BASE model. The marker is a trailing
// comment line, like every
// other marker, so it moves no `location`. The base is another file of the corpus, named relative
// to the model's own directory, and is a model in its own right; the model is compiled as
// `runtime.loadModel(<base text>).extendModel(<model text>)`, upstream's own API for a text over a
// model.
const fs = require('fs');
const path = require('path');

/** The base file's absolute path, or `null` for a model with no `// over:` marker. */
function overBase(raw, file) {
  const m = raw.match(/^\/\/\s*over:\s*(\S+)\s*$/m);
  return m ? path.resolve(path.dirname(file), m[1]) : null;
}

/** The base's text, verbatim, or `null`. */
function overBaseText(raw, file) {
  const base = overBase(raw, file);
  return base ? fs.readFileSync(base, 'utf8') : null;
}

module.exports = {overBase, overBaseText};
