# Waffle sed

Builds `uutils/sed` as a raw `wasm32-wasip1` program bundle for Waffle runtimes, exposing `/usr/bin/sed` and `/bin/sed`.

```sh
bun scripts/build-family.ts sed
bun run --cwd packages/sed test:source
bun run --cwd packages/sed test:wasi
```

See [build recipe](build-recipe.json) and [compatibility docs](docs/candidate.md).
