# This fork is a personal learning experiment — please don't use it

This is a fork of [malloydata/malloy](https://github.com/malloydata/malloy)
used for a personal, spare-time project: reimplementing parts of Malloy in Rust
in order to understand the language deeply, and to test whether a Rust core with
per-language bindings is viable.

**Nothing here is fit for use by anyone.**

- It is **not** a product, a supported implementation, or a release.
- It is **not** a proposal to the Malloy maintainers, and nothing in it has been
  reviewed by them.
- It is **not** intended to diverge from or compete with upstream Malloy. Any
  changes here exist to let an experiment run, not to improve Malloy.
- It carries **no** guarantee of correctness, and by design it will sometimes be
  deliberately wrong while something is being learned.

If you want Malloy, get it from
[malloydata/malloy](https://github.com/malloydata/malloy) or from npm. That is
the real thing; this is not.

## What's actually changed here

The intent is that this fork's diff against upstream never grows beyond thin
shims — a loader and a dispatcher — that let Malloy's own test suite optionally
run against a Rust implementation instead of the TypeScript one. The Rust lives
in a separate repository. If the diff here ever grows past shims, that's a
signal the experiment picked the wrong seam.

By default, nothing is different: with no environment variable set, this fork
behaves as upstream does.

## Affiliation

This is personal work done on personal time. It is not affiliated with,
sponsored by, or performed on behalf of any employer, and it contains no
employer code, data, or infrastructure.

---

Upstream Malloy is MIT licensed, and so is this fork. See [LICENSE](LICENSE).
