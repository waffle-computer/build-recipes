# xan

[xan](https://github.com/medialab/xan) 0.61.0 reads, searches, joins, summarizes and draws CSV files on the command line. It installs at `/usr/bin/xan`, and its source is unchanged.

```sh
xan stats table.csv | xan view
xan groupby city 'sum(price) as total' sales.csv.gz | xan sort -N -s total -R
xan plot day price sales.csv
```

## Differences from Linux

Use `xan dedup -s name people.csv` to keep the first row for each name if the keys fit in memory. If the input is already sorted by name, `xan dedup -S -s name people.csv` compares adjacent rows without an index.

The on-disk index in `dedup -e` needs Waffle 0.0.215 or later. Avoid it for tens of thousands of distinct keys. In Bun, with a different 33-byte key on each row, the median of three runs rose from 0.37 s for 10,000 rows to 7.5 s for 60,000 and 85 s for 150,000 (5.4 MB). At 150,000 rows, plain `dedup` took 0.27 s and `dedup -S` on sorted input took 0.14 s.

- **Memory:** a program gets at most 256 MiB. `sort` without `-e` and `view -A` read the whole file into memory. By default, `dedup` stores only distinct keys. `dedup -l` also keeps the last row for each key. Sort a large file with `sort -e -m 64`, because `-e` alone uses up to 512 MiB. It keeps a copy of the file in `/tmp` until it has written the result, so there must be room for both. Files in memory have 512 MiB together, unless the page sets another limit. A file of 159 MB fits, one of 326 MB doesn't.
- **Threads:** `-p`, and `parallel` without `-t`, use one for each processor that the browser shows, 16 at most. With `-t` a command gets up to 128.
- **Error numbers** are Waffle's: `No such file or directory (os error 44)`, on Linux `(os error 2)`.

`view -p` shows the table in `less`, which has to be installed.

On a computer that was busy with other work, `count -p` with 16 threads took about a third of the time on a file of 106 MB. `groupby`, `stats` and `search` took longer with threads, so leave `-p` and `-t` out there. As on Linux, threads can change the order of groups and the last digits of a sum.

## License

xan's own code is under the MIT license or the Unlicense, at your choice. It links the crate [`namedlock`](https://crates.io/crates/namedlock), which is under the GPL, version 2 or later, and crates under the Apache License 2.0 alone, which fits only version 3. The program as a whole is therefore under the GPL, version 3 or later. Its source archive has the published archive of every crate in `crates/`, and the sources of Rust's standard library in `upstream/`. [REBUILDING.md](../../REBUILDING.md#xan) says how to build it from those.

## Build

```sh
bun run prepare:package
bun run test:source
bun run test:wasi
```

The Rust SDK of `@waffle-os/runtime` compiles it for `wasm32-unknown-waffle-threads`. It also compiles the standard library and links its own version of the crate `libc`. [Our `Cargo.lock`](Cargo.lock) is upstream's with the crate versions that the SDK supports.

xan picks the command to run in one function, and compilers inline all commands into it. The browsers' optimizing compilers refuse a function of that size, so two settings keep the commands apart: LLVM's cost of a call in [`build-xan.ts`](scripts/build-xan.ts), and `oneCallerInlineMaxNodes` in [`linked-artifacts.ts`](../../tools/linked-artifacts.ts).

## Comparison with Linux

[The cases](tests/linux-cases.ts) run in the tests and have to give [what the same version answered on Linux](tests/linux-recording.json). They come from a Linux build of the same source, with the same lockfile and compiler. To record them again after `bun run build`, run this at the repository root:

```sh
(
  cd packages/xan/.sources/*/
  cargo +nightly-2026-09-15 build --release --locked --config "$(bun .waffle-rust-sdk/*/tools/rust-sdk/ports.ts)"
)
bun scripts/record-linux-cases.ts packages/xan/tests/linux-cases.ts packages/xan/tests/linux-recording.json \
  "$(jq -r .upstream.archive.sha256 packages/xan/sources.lock.json)" xan="$(echo packages/xan/.sources/*/target/release/xan)"
```
