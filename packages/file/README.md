# file

`file` names the type of each file you give it by looking at its content. This is [upstream's program](https://www.darwinsys.com/file/) without a patch, with its complete database.

Install the program at `/usr/bin/file` and unpack `file-magic.tgz` at `/usr/share/misc`. The archive holds one file, `magic.mgc`. Without it every answer needs `-m` with a database of your own.

```sh
file photo.png notes.txt
file --mime-type -b download
file -z archive.gz
```

## Database

`magic.mgc` has 10.8 MB, which the archive packs into 513 KB. Each start reads it whole into memory. The text form would need more room packed, three times the memory and about six times as long for the first answer, because `file` then compiles it at every start.

The build compiles the database with a `file` of the same source for the build machine. The result has to match the hash in the [source lock](sources.lock.json). The package's test compiles it again in Waffle and compares the entries, where only those that upstream's comparison calls equal may change places.

The entries for OS-9, rzip and librsync, among others, have notices of their own. The build collects them from upstream's `magic` folder into the package's notices.

## Compressed files

`-z` and `-Z` read gzip, zlib and bzip2 without another program. For xz, Zstandard, lzip and the other formats `file` starts the format's own program from `PATH`, as it does on Linux when it is built without those libraries. The answer says so when the program is missing.

## Differences to Linux

- A file of seven or more bytes of `0xff` and nothing else, such as the image of an erased flash chip, is reported as `SIMH tape data`, and so is one that has eleven of them before other data. Upstream's test for these tapes adds the length it reads to a pointer, which wraps around where pointers have 32 bits. `-e simh` leaves the test out and gives the answer of a 64-bit system.
- The C library is musl. It words wrong options and some system errors differently from glibc, and some messages about a broken database end in `(Invalid argument)`. With `-r` in the C locale, the column after a name with characters above ASCII is narrower.

## Build and test

From this directory, with the program SDK, wasi-sdk, CMake, Ninja, Binaryen and a C compiler for the host available, run

```sh
bun run prepare:package
bun run test:source
bun run test:wasi
bun run typecheck
```

`test:wasi` runs upstream's own 83 test files and compares [these commands](tests/linux-cases.ts) with [what the same version answered on Linux](tests/linux-recording.json). To record again after a change, configure the pinned source on Linux with the options in [`scripts/configure.ts`](scripts/configure.ts) and `--enable-zlib --enable-bzlib`, put its `magic.mgc` at `/usr/share/misc` and run this at the repository root.

```sh
bun scripts/record-linux-cases.ts packages/file/tests/linux-cases.ts packages/file/tests/linux-recording.json ARCHIVE_SHA256 file=NATIVE_FILE
```

To refresh the list of compiled files after a source change, run `bun scripts/record-compiled-sources.ts file file:build` there.
