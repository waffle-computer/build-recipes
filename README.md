# Waffle Build Recipes

Reproducible WebAssembly program build recipes, SPDX license closure, corresponding-source archives, and raw-binary registry publishing (`https://packages.waffleos.dev`) for [Waffle](https://github.com/waffle-computer/kernel).

## What lives here

- Upstream C, C++, Rust and Go WASI program build recipes (`packages/`), built against a pinned `@waffle-os/runtime` release and pinned `wafflify` CLI binary.
- A shared guest-side Rust crate (`packages/program-support`).
- Program staging, artifact admission, SPDX license closure, corresponding-source archiving, and R2 registry publishing (`tools/`, `scripts/`).

## Runtime version

Programs from `programs-v0.0.44` on need `@waffle-os/runtime` 0.0.213 or later, with host interface 11 and Wafflify revision 8. Those runtimes refuse programs from `programs-v0.0.43` and earlier, which were prepared with an older revision.

Programs in `programs-v0.0.43` run on `@waffle-os/runtime` 0.0.209 to 0.0.212.

Programs in `programs-v0.0.41` and `programs-v0.0.42` run on `@waffle-os/runtime` 0.0.203 to 0.0.208. 0.0.201 and 0.0.202 load them, but overwrite 4 bytes of a program's stack when it handles a signal. Programs from earlier releases have the same problem on those two versions.

Programs that draw in a window with [Wink](packages/wink/README.md#swapping-frames) need 0.0.206 or later.

For programs from `programs-v0.0.41` and `programs-v0.0.42`, checking `waffleHostInterface` does not catch a runtime that is too old. It is 8 in 0.0.200 as well, but that version lacks `prlimit`, which the programs import, and `ppoll`, which some of them import. They then fail to load with `unsupported import`.

## Program groups

A release catalog lists two groups of families that belong together. A family can be in both.

The groups are part of `waffle-program-release/7`. Releases up to `programs-v0.0.44` have an older catalog version without `shellFamilies`, and with `findutils`, `grep` and `sed` in `baseFamilies`. The GNU versions of these programs are under the GPL, so they now belong only to the shell group.

- `baseFamilies`: coreutils and ripgrep. All their licenses are permissive, and the release gate checks that.
- `shellFamilies`: a normal Unix shell, with what a person or an ordinary script expects to find. Some of these programs are under the GPL.

| In `shellFamilies` | License of the programs |
| --- | --- |
| `awk` | LicenseRef-Lucent-One-True-Awk AND LicenseRef-Lucent-Plan-9-UTF |
| `bash` | GPL-3.0-or-later AND LGPL-2.1-or-later |
| `coreutils` | BSD-3-Clause AND BSD-4-Clause-UC AND MIT AND X11-distribute-modifications-variant |
| `dash` | BSD-3-Clause AND GPL-2.0-or-later |
| `diffutils` | GPL-2.0-or-later AND GPL-3.0-or-later AND LGPL-2.0-or-later AND LGPL-2.1-or-later AND LGPL-3.0-or-later |
| `findutils` | BSD-3-Clause AND GPL-2.0-or-later AND GPL-3.0-or-later AND LGPL-2.0-or-later AND LGPL-2.1-or-later AND LGPL-3.0-or-later |
| `grep` | BSD-3-Clause AND BSD-3-Clause WITH PCRE2-exception AND GPL-2.0-or-later AND GPL-3.0-or-later AND LGPL-2.0-or-later AND LGPL-2.1-or-later AND LGPL-3.0-or-later |
| `gzip` | GPL-3.0-or-later AND LGPL-2.0-or-later AND LGPL-2.1-or-later AND LGPL-3.0-or-later |
| `less` | BSD-3-Clause AND BSD-4-Clause-UC AND GPL-3.0-or-later AND X11-distribute-modifications-variant |
| `libarchive` | 0BSD AND BSD-2-Clause AND BSD-3-Clause AND CC0-1.0 AND MIT AND Zlib AND bzip2-1.0.6 |
| `patch` | GPL-3.0-or-later AND LGPL-2.0-or-later AND LGPL-2.1-or-later AND LGPL-3.0-or-later |
| `sed` | GPL-2.0-or-later AND GPL-3.0-or-later AND LGPL-2.0-or-later AND LGPL-2.1-or-later AND LGPL-3.0-or-later |
| `tar` | 0BSD AND BSD-2-Clause AND BSD-3-Clause AND CC0-1.0 AND ISC AND Zlib |
| `util-linux` | BSD-4-Clause-UC AND GPL-2.0-or-later AND LGPL-2.1-or-later |

`libarchive` provides `unzip`. `util-linux` provides `column` and `rev`.

`dash` gives the system its `/bin/sh`. Without it `configure`, `system()`, `popen()` and every script that starts with `#!/bin/sh` fail. Bash is the shell for people and for scripts that name it.

Each family declares its groups in `FAMILY_GROUPS` in [`tools/release-schema.ts`](tools/release-schema.ts). The catalog's `licenseGate` adds the licenses of the libraries linked into the programs.

A published release has every family of both groups. A dry run can have only some families, and its catalog still names all members of the groups.

## Source code of the programs

Each family has a source archive, `<family>-source-<SHA-256>.tar.gz`, in the same folder of `packages.waffleos.dev` as its programs. It has the upstream archives, our changes, the recipe and the source of the C library. `SOURCE-SHA256SUMS` lists the archives of a release, and [REBUILDING.md](REBUILDING.md) tells how to build the programs from one.

## Design

- Recipes publish raw `.wasm` (plus `.wasm.gz` / `.wasm.br` companions), declared payload archives (`<family>-<payload>.tgz`, such as `python-stdlib.tgz`), notices, corresponding-source tarballs, and a `waffle-program-release/7` catalog straight to `packages.waffleos.dev`. Every program is packed: the build has already done what a page would do before its first start and first `fork`. Large programs that fork have the copies for it in files of their own (`bash.fork.wasm` and `bash.fork-rest.wasm`), which the catalog lists in the program's `copies`, the usual ones first. Each catalog family lists its payloads (name, filename, mount path, and archive descriptor) and any payloads it `requires` from other families.
- [Fastfetch](packages/fastfetch/README.md) installs at `/usr/bin/fastfetch`. Its `config` payload supplies the bitten pixel waffle and guest information layout under `/etc/xdg/fastfetch`.
- [Binutils](packages/binutils/README.md) installs GNU `strings` at `/usr/bin/strings`. No other program of Binutils is built.
- [file](packages/file/README.md) installs at `/usr/bin/file`. Its `magic` payload carries upstream's complete compiled database under `/usr/share/misc`.
- [findutils](packages/findutils/README.md) is GNU `find` and `xargs`. Both start their commands with `fork`, which the catalog says in each program's `prepared` receipt.
- [GNU grep](packages/grep/README.md) includes PCRE2 for `grep -P`. Its GPL license requires copyleft opt-in.
- [gzip](packages/gzip/README.md) is GNU gzip as one program that is also `gunzip` and `zcat`.
- [less](packages/less/README.md) pages files and Git output using the same terminal definitions as `clear`.
- [Libarchive](packages/libarchive/README.md) provides `unzip` for listing, testing and extracting ZIP and ZIP64 archives.
- [GNU make](packages/make/README.md) runs Makefiles. Install dash for recipes that need `/bin/sh`. It requires copyleft opt-in.
- [GNU patch](packages/patch/README.md) applies unified and Git diffs, including the output of `diff -ruN`.
- [GNU sed](packages/sed/README.md) supports in-place editing with `-i`. It requires copyleft opt-in.
- The optional [btop recipe](packages/btop/README.md) installs `/usr/bin/btop`. Its `home-defaults` archive carries one stock configuration file under `/etc/skel`. The OS decides when to seed a new home.
- [sqlite3](packages/sqlite3/README.md) installs the SQLite command-line shell at `/usr/bin/sqlite3`, with FTS5, R-tree and math functions.
- [tree](packages/tree/README.md) draws a folder as a tree, and also writes JSON, XML and HTML. It requires copyleft opt-in.
- The [util-linux recipe](packages/util-linux/README.md) installs only `/usr/bin/column` and `/usr/bin/rev`.
- [xan](packages/xan/README.md) installs the CSV tool at `/usr/bin/xan`, as one program with threads.
- [yq](packages/yq/README.md) installs at `/usr/bin/yq`. It is the unmodified Go program, and needs a runtime that packs Go programs.
- Releases from `programs-v0.0.41` on carry the copyright and license notices of the code compiled into their programs. Earlier releases lack some of them.
- No npm JavaScript program wrapper packages are published from this repository.
- Kernel primitives belong in [`waffle-computer/kernel`](https://github.com/waffle-computer/kernel) and [`waffle-computer/wasi-libc`](https://github.com/waffle-computer/wasi-libc), never downstream shims here.
