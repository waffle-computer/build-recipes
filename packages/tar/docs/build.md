# Build and verify tar

The producer downloads the pinned `libarchive` 3.8.11 archive through `@waffle-os/runtime/tooling`'s `releaseDownload`, verifies its byte length, SHA-256 digest, license files and `patches/wasi.patch`, and compiles both the matching native `bsdtar` oracle and the `wasm32-wasip1` guest with CMake and Ninja. Both link the native and `wasm32-wasip1` builds of the shared `zlib` 1.4 from `packages/static-libs`, which owns that pin, its license and its exact-input build cache.

The WASI guest links against Waffle's shared `wasi-sdk` 34.0 and patched `wasi-libc` sysroot with `waffle-process.o` (shared Preview 1 cwd routing), and `-Wl,--max-memory=268435456`. File modes, ownership and the umask come from that shared libc, so tar carries no mode adapter of its own. All `libarchive` external dependencies other than the shared `zlib` are disabled, and `statvfs`/`statfs` `ENOSYS` stubs and interactive `termios` passphrase prompts in `wasi-libc` are disabled via CMake cache flags.

Run the full family build, verification, admission, SPDX closure, and bundle emission pipeline:

```sh
bun scripts/build-family.ts tar
```

Or run the individual steps directly:

```sh
node packages/tar/scripts/build-tar.ts --prepare
node packages/tar/scripts/build-tar.ts --native
node packages/tar/scripts/build-tar.ts
node packages/tar/scripts/notices.ts
node packages/tar/scripts/test-native.ts
TAR_CHECK_ARTIFACTS=1 node --test packages/tar/tests/source.test.ts
bun run --cwd packages/tar typecheck
bun run --cwd packages/tar test:wasi
```

`stageProgram` runs pinned Binaryen `wasm-opt` (`waffle-program-size-v2`), checks the patched preopen scanner, libc profile (`profile: "shared"`), and 256 MiB memory cap before and after optimization, strips the `name` section, and writes `dist/tar.wasm`, `dist/tar-program.json`, `dist/tar.wasm.br`, and `dist/tar.wasm.gz`. `scripts/notices.ts` writes `dist/THIRD_PARTY_NOTICES.txt` from the verified `libarchive`, `zlib`, and `wasi-libc` license texts, recording the selected `CC0-1.0` branch for `archive_blake2*`.

Every build step creates a temporary scratch directory under `TAR_SCRATCH_ROOT` and deletes it in a `finally` block.
