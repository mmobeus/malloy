/**
 * The code these recorders share with alumen, vendored under vendor/ from its tools/lib: `rsLib(name)`
 * requires one of those modules.
 */
const path = require('path');

const rsLib = (name) => require(path.join(__dirname, 'vendor', name));

module.exports = {rsLib};
