# xan

[xan](https://github.com/medialab/xan) 0.61.0 reads, searches, joins, summarizes and draws CSV files on the command line.

**It can't be built for Waffle yet.** xan depends on `pager`, which needs Rust's Unix functions, and Rust's `wasm32-wasip1` target doesn't have them. xan has no option that leaves `pager` out. The package holds what doesn't depend on that target:

- [the source lock](sources.lock.json), which pins the release on crates.io. It has the tag's sources and lockfile without 60 MB of documentation.
- [the comparison cases](tests/linux-cases.ts) and [what the same version answered on Linux](tests/linux-recording.json)

Once it builds, xan should be one program with threads. In a trial build that form was as large as one without (2.36 MB against 2.39 MB with Brotli), and `-t`, `-p` and `parallel` only work with threads.

Expect these differences from Linux:

- A program gets at most 256 MiB of memory. Sort a large file with `sort -e -m 64`. `sort` and `dedup` without `-e` read the whole file into memory, and so does `view -A`.
- Messages show Waffle's error numbers: `No such file or directory (os error 44)`, on Linux `(os error 2)`.

`bun run test:source` checks the source against its pin and its licenses.

To record the answers again, build xan from the pinned source with `cargo build --release --locked` and run this at the repository root:

```sh
bun scripts/record-linux-cases.ts packages/xan/tests/linux-cases.ts packages/xan/tests/linux-recording.json \
  "$(jq -r .upstream.archive.sha256 packages/xan/sources.lock.json)" xan=PATH/TO/xan
```
