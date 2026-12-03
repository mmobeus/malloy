/*
 * Structural comparison and boundary-safety checks, shared by the corpus tools
 * and the differential fuzzer.
 *
 * These were duplicated across gen_corpus.js and check_corpus.js before the
 * fuzzer needed a third copy. One copy, because a comparison rule that drifts
 * between the tool that *records* behavior and the tool that *checks* it would
 * be invisible and would invalidate both.
 */

/**
 * Key order is not contract; compare structurally.
 *
 * Malloy's own matcher uses jest's `this.equals`, which ignores key order. Key
 * *presence* is contract, though — an emitted `not: false` that should have been
 * omitted must still compare unequal — so this normalizes order without
 * dropping anything.
 */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/**
 * Whether `s` contains an unpaired surrogate.
 *
 * JavaScript strings are sequences of UTF-16 code units and may hold a lone
 * surrogate; Rust `String`s are UTF-8 and cannot. Such a value therefore cannot
 * cross the binding boundary unchanged — wasm-bindgen substitutes U+FFFD — so it
 * can never be part of a contract both implementations are held to.
 *
 * For the corpus this excludes cases at generation time. For the fuzzer it is
 * the one *mandatory* filter: an input like this diverges every single time, for
 * a reason that is about UTF-16 and not about either implementation.
 */
const hasLoneSurrogate = s => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
};

/** Recursively test every string value in a structure. */
const anyStringHasLoneSurrogate = value => {
  if (typeof value === 'string') return hasLoneSurrogate(value);
  if (Array.isArray(value)) return value.some(anyStringHasLoneSurrogate);
  if (value && typeof value === 'object') {
    return Object.values(value).some(anyStringHasLoneSurrogate);
  }
  return false;
};

module.exports = {canonical, same, hasLoneSurrogate, anyStringHasLoneSurrogate};
