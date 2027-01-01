# Building the programs again

Every family of programs in a Waffle release has a source archive, `<family>-source-<SHA-256>.tar.gz`, beside its programs on `packages.waffleos.dev`. `SOURCE-SHA256SUMS` in the same folder lists them all. An archive has these parts. What it leaves out is under [Downloads](#downloads) and [Code that the tools add](#code-that-the-tools-add).

- `packages/<family>/`: the build recipe with its patches, licenses and `sources.lock.json`, which names every upstream source and says what was changed.
- `upstream/`: the unmodified upstream archives. The file name is the SHA-256 in `sources.lock.json`. Every copyleft program has its source here.
- `crates/`, only for xan: the published archives of its crates, as a registry for Cargo.
- `deps/`: the source of the C library linked into every program except yq, and our tools that build, prepare and pack them.
- `tools/` and `scripts/`: the parts that all recipes share.
- `CORRESPONDING-SOURCE-MANIFEST.json`: the commit of this repository and the SHA-256 of every released file.

`LICENSE` covers the recipes. The programs keep their own licenses.

## Tools

On Linux x86-64, install a C compiler, `make`, `bison`, `cmake`, `ninja`, Python 3 and the tools below. GNU tar uses `xz` to extract `.tar.xz` sources, including GNU grep, Git and Python. For `grep -P`, the grep recipe also needs `bzip2` to extract `pcre2-10.50.tar.bz2`.

| Tool                                                                                                                       | Version | SHA-256                                                            |
| -------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------ |
| [Bun](https://bun.sh)                                                                                                      | 1.4.4   |                                                                    |
| [Node.js](https://nodejs.org)                                                                                              | 26.14.0 |                                                                    |
| [wasi-sdk](https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-35/wasi-sdk-35.0-x86_64-linux.tar.gz)        | 35.0    | `92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72` |
| [Binaryen](https://github.com/WebAssembly/binaryen/releases/download/version_133/binaryen-version_133-x86_64-linux.tar.gz) | 133     | `2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489` |

Rust families other than xan use the toolchain in `rust-toolchain.toml`. xan needs [rustup](https://rustup.rs) and `nightly-2026-09-15`, the compiler of the Rust SDK in `deps/runtime-<version>.tgz`.

yq is in Go and needs neither wasi-sdk nor a C compiler, but Git and `unzip`. Go itself is in its archive.

## Our tools

A build uses one package from npm, `@waffle-os/runtime`, which needs no other package. It and our other tool are in `deps/`, so nothing has to come from npm. Their exact versions, sizes and SHA-256 are in `waffle-sdk.lock.json`, next to this file.

| In `deps/`                             | What it does                                                    | Version in the lock                             | Source                                                                                                                             |
| -------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `runtime-<version>.tgz`                | Its `tooling/` runs the compiler, the optimizer and the packing | `runtime.version`                               | In the package as TypeScript, and in [waffle-computer/kernel](https://github.com/waffle-computer/kernel) at `runtime.kernelCommit` |
| `wafflify-<target>.tar.gz`             | Prepares a compiled program for signals and `fork`              | `wafflify.tag`                                  | `crates/wafflify` in the same repository at the same commit                                                                        |
| `waffle-wasi-libc-source-<tag>.tar.gz` | The C library                                                   | `tag` in the runtime's `scripts/wasi-libc.json` | This is the source                                                                                                                 |

## Downloads

A build still gets these over the network, except that of yq, which needs none of them. Each part of a program is pinned by a SHA-256 or a Git commit:

- The C library, already compiled, from the release of [waffle-computer/wasi-libc](https://github.com/waffle-computer/wasi-libc) with that tag.
- The upstream source of `awk` and `ripgrep`. Their notices name the address.
- The crates in `Cargo.lock`, for families in Rust other than xan. Most are from [crates.io](https://crates.io). Coreutils also takes a Git checkout of [uutils](https://github.com/uutils/coreutils).
- For Blender, Meson with its Python packages and upstream's test files. They are tools for the build and the tests, and no part of the program. Meson's version isn't pinned.

## Code that the tools add

The compilers and our tools put some code of their own into a program. Its source isn't in the archive:

| Code                                                  | In                                     | Source                                                                                                                                      |
| ----------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| compiler-rt, the arithmetic helpers of the C compiler | all programs except yq                 | [llvm/llvm-project](https://github.com/llvm/llvm-project) at `llvmRevision` in the runtime's `scripts/wasi-libc.json`                       |
| libc++, libc++abi and libunwind                       | programs in C++                        | The same commit. `scripts/build-waffle-cxx-sysroot.sh` in the source of the C library builds them                                           |
| The Rust standard library                             | programs in Rust other than xan        | [rust-lang/rust](https://github.com/rust-lang/rust), the tag in `rust-toolchain.toml`                                                       |
| Code for signals and `fork`, which Wafflify generates | programs that `fork` or handle signals | [waffle-computer/kernel](https://github.com/waffle-computer/kernel), `crates/wafflify` at `runtime.kernelCommit` in `waffle-sdk.lock.json`. |

## Steps

In the folder of the unpacked archive, here for Bash:

```sh
export WASI_SDK_PATH=/path/to/wasi-sdk-35.0-x86_64-linux
export WASM_OPT=/path/to/binaryen-version_133/bin/wasm-opt
export WAFFLE_UPSTREAM_ARCHIVE_DIR=$PWD/upstream
export LC_ALL=C.UTF-8
tools=.waffle-cache/sdk/archives
mkdir -p $tools node_modules/@waffle-os/runtime
sum() { sha256sum "$1" | cut -d " " -f 1; }
runtime=$(basename deps/runtime-*.tgz .tgz)
wafflify=$(basename deps/wafflify-*.tar.gz)
cp deps/$runtime.tgz $tools/$runtime-$(sum deps/$runtime.tgz).tgz
cp deps/$wafflify $tools/$(sum deps/$wafflify)-$wafflify
tar -xzf deps/$runtime.tgz -C node_modules/@waffle-os/runtime --strip-components=1
cd packages/bash
bun run prepare:package
sha256sum dist/*.wasm
```

The sums are those in the manifest, except that [xan](#xan)'s can differ. Python has no `prepare:package`. Use `prepare:source`, `build` and `notices` there.

To change a program, change its recipe.

### xan

The Rust SDK compiles xan together with Rust's standard library. The sources of both are in the archive: the crates in `crates/`, the library as `upstream/dee5c574fab79b4b45aa24f7260613977d820e62013a7923647c066c10bdaec5.archive`, and the SDK's changes to them in `deps/runtime-<version>.tgz`. The compiler comes with the same library, and the build reads it from there.

Do the steps above up to the line with `tar`. The next steps download the compiler and the compiled C library. After those the build takes nothing from the network, and Cargo gets a home that knows only the crates of the archive:

```sh
rustup toolchain install nightly-2026-09-15 --profile minimal --component rust-src,clippy
sdk=node_modules/@waffle-os/runtime
bun $sdk/tooling/program/wasi-libc-install.ts --target wasm32-wasip1-threads $sdk sysroots/wasm32-wasip1-threads
export WAFFLE_DEV_SYSROOT=$PWD/sysroots
mkdir cargo-home
printf '[source.crates-io]\nreplace-with = "archive"\n[source.archive]\nlocal-registry = "crates"\n' > cargo-home/config.toml
export CARGO_HOME=$PWD/cargo-home
cd packages/xan
bun run build --offline
sha256sum dist/*.wasm
```

On another computer this sum can differ from the one in the manifest. The Rust SDK names a folder after the toolchain's path and the output of `cargo +nightly-2026-09-15 -Vv`, which includes the operating system. Cargo identifies crates by that folder, so the compiler orders and inlines a few functions differently. Where the path and the output are the same, the file is too.

### yq

The steps above build yq too, with `cd packages/yq` in place of the line for Bash. Nothing comes from the network, because the archive has every part:

| Part                                                            | Where                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Go for Linux on x86-64, with the source of its standard library | `upstream/`, under `go.archiveSha256` in `packages/yq/sources.lock.json`  |
| yq                                                              | `upstream/`, under `upstream.archive.sha256` in the same file             |
| Its Go modules                                                  | `upstream/`, each under its `archiveSha256` in `modules` of the same file |
| Waffle's changes to Go's standard library                       | `tooling/program/go-sdk/library.patch` in `deps/runtime-<version>.tgz`    |

The build unpacks all of it into `packages/yq/.sources/`. It gives Go the modules as a folder laid out like Go's module proxy, and `go.sum` is checked as usual. Go takes the changed files while it compiles, with its `-overlay` option.

### Blender

Blender's build also needs [uv](https://docs.astral.sh/uv/), `pkg-config` and the headers of Expat. Do the steps above up to the line with `tar`. Then, still in the folder of the archive:

```sh
env -u WAFFLE_UPSTREAM_ARCHIVE_DIR bun packages/wink/scripts/build-wink.ts --provision-meson-venv
cd packages/blender
bun scripts/cli.ts test-data
bun scripts/cli.ts install
bun scripts/cli.ts stage
```

## Your own C library

Unpack `deps/waffle-wasi-libc-source-<tag>.tar.gz`, change it, and build it in its folder with `WASI_SDK_PATH` set as above. `targets` in `CORRESPONDING-SOURCE-MANIFEST.json` says for which targets the family needs it:

```sh
target=wasm32-wasip1
bash scripts/build-waffle-sysroot.sh --target $target --sysroot /path/to/sysroots/$target
```

Git, Python, tar, file, unzip, btop and Blender need the files of libc++ in the same folder. They are in the release of the C library with the same tag. `cxxSysroots` in the runtime's `scripts/wasi-libc.json` has the SHA-256:

```sh
tar -xzf waffle-cxx-sysroot-<tag>-$target.tar.gz -C /path/to/sysroots/$target --strip-components=1
```

Then set `WAFFLE_DEV_SYSROOT=/path/to/sysroots` and do the steps above in a fresh copy of the archive, because a build can reuse what an earlier C library made. We have built dash, tar, Python and Git this way.
