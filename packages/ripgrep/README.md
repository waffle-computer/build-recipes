# Waffle ripgrep

Builds pinned upstream `BurntSushi/ripgrep` as two separate raw WASI programs:

- `rg` (`wasm32-wasip1`, `/usr/bin/rg`, alias `/bin/rg`)
- `rg-threads` (`wasm32-wasip1-threads`, `/usr/bin/rg-threads`, no alias)

```sh
bun scripts/build-family.ts ripgrep
bun run --cwd packages/ripgrep test:source
bun run --cwd packages/ripgrep test:wasi
```

See [build recipe](build-recipe.json) and [compatibility docs](docs/candidate.md).
