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

The [source lock](sources.lock.json) pins the release archive. `configure` has no switches for these two programs, so the build asks Make for them by name. Of upstream's shared `libcommon` and `libsmartcols` it compiles only the files that the two use. Messages are in English only, and every optional library is off.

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

- Two error texts read differently: `unrecognized option: nope` has no quotes, and a number out of range is `Result not representable`.
- `rev` stops at a byte that isn't UTF-8, as on Linux, but calls it `Illegal byte sequence`.
- Without a locale both programs read UTF-8. glibc needs `LC_ALL=C.UTF-8` or another UTF-8 locale for that.
- With `LC_ALL=C` every byte is one character. glibc's `rev` refuses bytes above 127 there, and its `column` writes them as `\xff`.
