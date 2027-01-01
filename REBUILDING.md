# Building the programs again

Every family of programs in a Waffle release has a source archive, `<family>-source-<SHA-256>.tar.gz`, beside its programs on `packages.waffleos.dev`. `SOURCE-SHA256SUMS` in the same folder lists them all. An archive has everything that went into the programs, except the general tools listed below:

- `packages/<family>/`: the build recipe with its patches, licenses and `sources.lock.json`, which names every upstream source and says what was changed.
- `upstream/`: the unmodified upstream archives. The file name is the SHA-256 in `sources.lock.json`.
- `deps/`: the source of the C library linked into every program, and the Waffle SDK that builds and packs them.
- `tools/` and `scripts/`: the parts that all recipes share.
- `CORRESPONDING-SOURCE-MANIFEST.json`: the commit of this repository and the SHA-256 of every released file.

`LICENSE` covers the recipes. The programs keep their own licenses.

## Tools

On Linux x86-64, with a C compiler, `make`, `bison`, `cmake`, `ninja` and Python 3:

| Tool                                                                                                                       | Version | SHA-256                                                            |
| -------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------ |
| [Bun](https://bun.sh)                                                                                                      | 1.4.4   |                                                                    |
| [Node.js](https://nodejs.org)                                                                                              | 26.14.0 |                                                                    |
| [wasi-sdk](https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-35/wasi-sdk-35.0-x86_64-linux.tar.gz)        | 35.0    | `92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72` |
| [Binaryen](https://github.com/WebAssembly/binaryen/releases/download/version_133/binaryen-version_133-x86_64-linux.tar.gz) | 133     | `2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489` |

Families in Rust also need the toolchain that `rust-toolchain.toml` names.

## Steps

In the folder of the unpacked archive, here for Bash:

```sh
export WASI_SDK_PATH=/path/to/wasi-sdk-35.0-x86_64-linux
export WASM_OPT=/path/to/binaryen-version_133/bin/wasm-opt
export WAFFLE_UPSTREAM_ARCHIVE_DIR=$PWD/upstream
export LC_ALL=C.UTF-8
bun install --frozen-lockfile --ignore-scripts
cd packages/bash
bun run prepare:package
sha256sum dist/*.wasm
```

The sums are those in the manifest, except for programs that contain the path of the folder they were built in, such as `diff`. Python has no `prepare:package`; use `prepare:source`, `build` and `notices` there. Blender's steps are in `packages/blender/README.md`.

`bun install` downloads the build tools of the recipes from npm at the versions in `bun.lock`. The Waffle SDK comes from there too, or from `deps/` if npm no longer has it.

To change a program, change its recipe. To change the C library, build the source in `deps/`, put the sysroot in a folder named after its target, such as `sysroots/wasm32-wasip1/`, and set `WAFFLE_DEV_SYSROOT=/path/to/sysroots`.
