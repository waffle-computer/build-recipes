# Waffle jq

Builds upstream [jqlang/jq](https://github.com/jqlang/jq) 1.8.2 with bundled Oniguruma 6.9.10 as a raw `wasm32-wasip1` program bundle for Waffle runtimes, exposing `/usr/bin/jq` and `/bin/jq`.

The build downloads the pinned, checksum-verified upstream release tarball with zero C source patches and compiles both a matching native `jq-1.8.2` oracle and the WASI binary. Generated sources and Wasm artifacts stay out of Git.

```sh
bun scripts/build-family.ts jq
bun run --cwd packages/jq test:oracle
bun run --cwd packages/jq test
bun run --cwd packages/jq test:upstream
bun run --cwd packages/jq test:wasi
```

See [compatibility and WASI profile](docs/compatibility.md) and [source provenance](sources.lock.json).
