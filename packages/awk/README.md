# Waffle awk

Builds the pinned One True Awk evaluator as a raw `wasm32-wasip1` program bundle for Waffle runtimes. The bundle exposes `/usr/bin/awk` with `/bin/awk` as an alias.

The build compiles the checksum-verified upstream source unchanged. For `system()`, `command | getline` and output pipes, install a guest shell at `/bin/sh` and the commands your script runs.

```sh
bun scripts/build-family.ts awk
bun run --cwd packages/awk test:wasi
bun run --cwd packages/awk test:oracle
```

After building the dash family, run `bun run --cwd packages/awk test:process` to replay the Linux command and pipe cases. The browser suite also checks an early exit by `head` when coreutils is installed.

See [compatibility and limits](docs/compatibility.md), [source provenance](sources.lock.json), and the [build recipe](build-recipe.json).
