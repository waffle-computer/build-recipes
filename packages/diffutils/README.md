# Waffle diffutils

Builds GNU `diff` and `cmp` 3.12 as raw `wasm32-wasip1` programs for Waffle runtimes, exposing `/usr/bin/diff`, `/bin/diff`, `/usr/bin/cmp`, and `/bin/cmp`.

The build downloads only the checksum-verified GNU release archive. Patched source trees and compiled Wasm artifacts stay out of Git.

```sh
bun scripts/build-family.ts diffutils
bun run --cwd packages/diffutils test
bun run --cwd packages/diffutils test:wasi
```

See [compatibility](docs/compatibility.md), [provenance](docs/provenance.md), and [the source lock](sources.lock.json).
