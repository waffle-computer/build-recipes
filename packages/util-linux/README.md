# util-linux: column and rev

`column` lays out lists and tables, `rev` reverses the characters of each line. Both come unpatched from the util-linux 2.42.4 release and install at `/usr/bin/column` and `/usr/bin/rev`. The rest of util-linux isn't included.

```sh
column -t -s , -N NAME,CITY people.csv
column -t -N PID,PPID,NAME -r NAME -i PID -p PPID processes
column -J -N id,name people
```

## Build and verify

From this directory, with the repository's program SDK, wasi-sdk, Make and Binaryen available, run

```sh
bun run prepare:package
bun run test:source
bun run test:wasi
bun run typecheck
```

The [source lock](sources.lock.json) pins the release archive. `configure` has no switches for these two programs, so the build asks Make for them by name. That also compiles upstream's shared `libcommon` and `libsmartcols`, of which the linker keeps what the programs use. Messages are in English only, and every optional library is off.

## Comparison with Linux

[linux-cases.ts](tests/linux-cases.ts) has the commands and [linux-recording.json](tests/linux-recording.json) what the same release answers on Linux with glibc. To record again, run at the repository root

```sh
bun run --cwd packages/util-linux build:native
native=packages/util-linux/.build/native
bun scripts/record-linux-cases.ts packages/util-linux/tests/linux-cases.ts \
  packages/util-linux/tests/linux-recording.json \
  "$(jq -r .upstream.archive.sha256 packages/util-linux/sources.lock.json)" \
  column=$native/column rev=$native/rev
```

Differences that come from musl, Waffle's C library:

- An unknown option is reported as `unrecognized option: nope`, without quotes.
- `rev` stops at a byte that isn't UTF-8, as on Linux, but calls it `Illegal byte sequence`.
- With `LC_ALL=C`, `rev` takes every byte as one character. glibc refuses bytes above 127 there too.
