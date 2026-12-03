/**
 * The spec repository's checkout: `MALLOY_SPEC`, else the sibling checkout beside this repository
 * (`../fork.js`'s ROOT).
 *
 *   const {specCheckout} = require('./lib/spec_checkout');
 */
'use strict';

function specCheckout() {
  return require('../fork').ROOT;
}

module.exports = {specCheckout};

if (require.main === module) console.log(specCheckout());
