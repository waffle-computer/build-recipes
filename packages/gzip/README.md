# gzip

GNU gzip 1.15 for Waffle, unmodified. One program is installed as `gzip`, `gunzip` and `zcat` in `/usr/bin` and `/bin`.

Upstream installs `gunzip` and `zcat` as shell scripts that start `gzip`. The build sets upstream's `GNU_STANDARD=0`, so the program itself goes by its name. A page then starts one program instead of a shell and a program, and messages begin with the name that was typed.

`zdiff`, `zgrep`, `zless` and the other scripts are not included.

When a later member of an archive has a damaged header, gzip 1.15 keeps only the output before it and still deletes the archive, so use `-k` to keep the archive ([repaired upstream](https://cgit.git.savannah.gnu.org/cgit/gzip.git/commit/?id=56af1fcb2681f267c6b3a5c9cb52278c0ac33655) after 1.15).

## Build and verify

```sh
bun scripts/build-family.ts gzip
```

The [source lock](sources.lock.json) pins the release archive. [linux-cases.ts](tests/linux-cases.ts) lists commands and files, and [linux-recording.json](tests/linux-recording.json) is what the same version with the same option answered on Linux. To record again, build that archive for Linux with `CPPFLAGS=-DGNU_STANDARD=0` and run this from the repository root:

```sh
bun scripts/record-linux-cases.ts packages/gzip/tests/linux-cases.ts packages/gzip/tests/linux-recording.json \
  SOURCE_SHA256 gzip=PATH/gzip gunzip=PATH/gzip zcat=PATH/gzip
```
