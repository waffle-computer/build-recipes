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
- `rev` stops at a byte that isn't UTF-8, as on Linux, but calls it `Illegal byte sequence`. It also reports input that ends inside a character, which glibc drops without an error.
- Without a locale both programs read UTF-8. glibc needs `LC_ALL=C.UTF-8` or another UTF-8 locale for that.
- With `LC_ALL=C` every byte is one character. glibc's `rev` refuses bytes above 127 there, and its `column` writes them as `\xff`.

## Colors

`column` colors a terminal only with `--color=always`. By default and with `--color=auto` it prints none, although `--help` says otherwise, because it is built without ncurses and can't ask what the terminal supports.

## Known faults of the release

`rev` 2.42.4 joins a line with the next one when the line and its newline exactly fill its buffer, and reverses both as one. The exit status is 0. The buffer starts at 1,024 characters with musl and doubles, so this happens to lines of 1,023, 2,047, 4,095, 8,191 and so on. With glibc it starts at 8,192, and the first such line has 8,191 characters. Upstream's [repair](https://github.com/util-linux/util-linux/commit/580ded70dd406892d7679f0f57758e82ab82dc7a) is on its development branch, but in no release and not on the stable branch for 2.42.

Outside of tables, `column` 2.42.4 enlarges its list by 1000 entries for every line it reads. A program here has at most 256 MiB of memory: 20,000 lines fit, and with 30,000 it stops with `Out of memory`. 64-bit Linux has no such limit, and the unused part of the list takes only address space there. With several files, a long one after a short one can also write past that list. Upstream has a [fix under review](https://github.com/util-linux/util-linux/pull/4879). Tables (`-t`) and JSON (`-J`) don't use the list. A table of 400,000 lines works.
