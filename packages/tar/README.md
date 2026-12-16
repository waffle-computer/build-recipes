# Waffle tar

Builds upstream `libarchive` 3.8.11 (`bsdtar`), linked with the shared static `zlib` 1.4 from [`packages/static-libs`](../static-libs/README.md), as a raw `wasm32-wasip1` program bundle for Waffle runtimes.

```sh
bun scripts/build-family.ts tar
```

`/usr/bin/tar` and `/bin/tar` share one lazy program. It creates, lists, and extracts plain and gzip tar archives, preserving POSIX modes, timestamps, symlinks, and hard links through Waffle's capability ABI. Unsupported ownership, ACL, xattr, file-flag, special-node, and external-filter operations fail explicitly.

See [compatibility](docs/compatibility.md), [build and verification](docs/build.md), [build recipe](build-recipe.json), and [pinned provenance](sources.lock.json).
