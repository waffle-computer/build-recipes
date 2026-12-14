# Waffle awk

Builds the pinned One True Awk evaluator as a raw `wasm32-wasip1` program bundle for Waffle runtimes. The bundle exposes `/usr/bin/awk` with `/bin/awk` as an alias.

The build downloads only the pinned, checksum-verified upstream source and compiles it for `wasm32-wasip1`.

```sh
bun scripts/build-family.ts awk
bun run --cwd packages/awk test:wasi
bun run --cwd packages/awk test:oracle
```

See [compatibility and limits](docs/compatibility.md), [source provenance](sources.lock.json), and the [build recipe](build-recipe.json).
