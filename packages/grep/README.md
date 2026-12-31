# Waffle grep

Builds FreeBSD `grep` `2.6.0-FreeBSD` (BSD-2-Clause) as a raw `wasm32-wasip1` program bundle for Waffle runtimes, exposing `grep`, `egrep`, `fgrep` and `rgrep` in `/usr/bin` and `/bin`.

As upstream installs them, the names are links to one program, which looks at the name it is started with: `egrep` is `grep -E`, `fgrep` is `grep -F`. `rgrep` searches folders and follows every link in them, like `grep -R`; `grep -r` follows only links named on the command line. FreeBSD's `zgrep` family is a separate shell script and isn't included.

Build and verify:

```sh
bun scripts/build-family.ts grep
bun run --cwd packages/grep test:native
bun run --cwd packages/grep test:wasi
```

`tests/linux-recording.json` holds what the same source answers on Linux. After a change of `tests/linux-cases.ts`, build the native program with `bun run --cwd packages/grep build:native` and record again with `scripts/record-linux-cases.ts`, giving the SHA-256 of `grep.c` from `sources.lock.json` and that program for all four names.

See [docs/grep.md](docs/grep.md), [sources.lock.json](sources.lock.json), and [build-recipe.json](build-recipe.json).
