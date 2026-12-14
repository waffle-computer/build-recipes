# Waffle grep

Builds FreeBSD `grep` `2.6.0-FreeBSD` (BSD-2-Clause) as a raw `wasm32-wasip1` program bundle for Waffle runtimes, exposing `/usr/bin/grep` and `/bin/grep`.

Build and verify:

```sh
bun scripts/build-family.ts grep
bun run --cwd packages/grep test:native
bun run --cwd packages/grep test:wasi
```

See [docs/grep.md](docs/grep.md), [sources.lock.json](sources.lock.json), and [build-recipe.json](build-recipe.json).
