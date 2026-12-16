# Waffle static-libs

Pinned upstream C and C++ libraries, built as static archives and headers for `wasm32-wasip1-threads` (and `wasm32-wasip1` or the host where a consumer needs them). Program families link these instead of carrying private copies. git-wasi and tar both link the zlib here.

| Group       | Libraries                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------- |
| compression | zlib 1.4, zstd 1.5.7, brotli 1.0.10, libdeflate 1.18, minizip-ng 4.0.10                        |
| image       | libpng 1.6.58, libjpeg-turbo 2.1.3, libtiff 4.7.1, Imath 3.2.2, OpenJPH 0.25.2, OpenEXR 3.4.10 |

## Layout

- `sources.lock.json` pins every upstream: archive URL, size and SHA-256, SPDX identifier, license files, targets, dependencies and patches.
- `libraries/<name>/recipe.ts` is plain data: CMake options, library targets, required outputs and the upstream test programs to keep.
- `libraries/<name>/test.ts` runs those upstream tests (or the upstream CLI round trips) on the real Waffle runtime.
- `libraries/<name>/licenses/` holds the tracked license texts, checked against the lock and the extracted archive.
- `scripts/` is the shared driver: sources, toolchain overlay, exact-input store and CLI.

## Building

```sh
bun packages/static-libs/scripts/cli.ts build --group compression
STATIC_LIBS_GROUP=compression bun test packages/static-libs/tests/static-libs-wasi.test.ts
```

Builds use the CMake toolchain from `@waffle-os/runtime`, the pinned wasi-sdk (`WASI_SDK_PATH`) and the Waffle C++ sysroot. `WAFFLE_UPSTREAM_ARCHIVE_DIR` makes source preparation offline.

Each `(target, library)` build lands in `.build/store/<target>/<library>-<key>` (or `WAFFLE_STATIC_LIBS_STORE`). The key hashes the pin, the recipe directory, the driver, the measured toolchain, the store location and the keys of the library's dependencies, so a change rebuilds exactly the affected libraries. Every entry carries a receipt listing each file's size and SHA-256, and every reuse re-hashes the entry against it.

Builds run from a scrubbed environment. CMake, Ninja and (for native builds) the C and C++ compilers are resolved once under the caller's environment, following mise shims through `mise which` to the binaries they select, and are then fingerprinted and invoked by absolute path. The build sees only `HOME`, `TMPDIR`, the resolved `WASI_SDK_PATH`, a `PATH` of the CMake and Ninja directories plus `/usr/local/bin:/usr/bin:/bin`, and fixed `SOURCE_DATE_EPOCH`, `TZ` and `LC_ALL`. Ambient `CC`, `CFLAGS`, `LDFLAGS`, `CMAKE_PREFIX_PATH`, `PKG_CONFIG_PATH` and every `MISE_*` variable never reach CMake, and `WAFFLE_DEV_SYSROOT` is refused. A library's CMake prefix path, find-root path and `PKG_CONFIG_LIBDIR` hold exactly its transitive dependency closure, which is also the set its key covers, so an undeclared sibling in the store is invisible to it.

Consumers call `ensureStaticLibraries(libraries, target)` from `scripts/static-libs.ts` and get include and lib directories plus the wasi-libc emulation archives they must link. A family declares what it links in `FAMILY_STATIC_LIBRARIES` (`tools/static-libraries.ts`). That list drives its corresponding-source archive, its staged cache key, its offline upstream archives, its SPDX closure and its notices.

## Runtime notes

- zstd's dictionary builder calls `clock()`, which Waffle's wasi-libc provides only through `-lwasi-emulated-process-clocks`. Consumers of zstd link it automatically.
- zstd's `fuzzer` skips its unit-test phase and runs only the randomized fuzz phase. Unit test 117 (COVER dictBuilder) fails with "Allocation error" because `pthread_create` returns EAGAIN: the kernel keeps a joined thread's slot until the thread retires, so threads from earlier tests use up the process's slots.
- Test programs link with 256 MiB of maximum memory. A recipe that needs more sets `testMemory`; zstd and OpenEXR use `LARGE_TEST_MEMORY` (320 MiB initial, 2 GiB maximum), because raising only the maximum still leaves their tests failing to allocate.
- CMake's WASI platform claims shared-library support and leaves `CMAKE_EXECUTABLE_SUFFIX` empty. The driver corrects both right after `project()`, so shared-by-default options fall back to static and install rules find the `.wasm` programs.
- Waffle's wasi-libc has no `tmpfile()` yet. libpng's `pngstest` and libtiff's tools (which libtiff installs all-or-nothing) wait on it.
- Waffle's wasi-libc declares the C11 thread functions in `<threads.h>`, but `libc.a` defines none of `call_once`, `mtx_unlock`, `cnd_*`, `thrd_create`, `thrd_exit` or `tss_*`. OpenEXR builds with `OPENEXR_ENABLE_THREADING=OFF` until it does.
- wasm-ld gives a program a 64 KiB C stack unless it links with `-z stack-size`, while upstream tests assume a native multi-MiB stack (libtiff's `rational_precision2double` keeps a 406 KiB frame). Every upstream test program links with `TEST_EXECUTABLE_STACK_BYTES` (1 MiB). The archives carry no stack size; each consuming program sets its own.
- Clang registers the destructor of a lifetime-extended namespace-scope temporary with `__cxa_atexit` directly, and on WebAssembly that signature traps at exit. One OpenEXR test file is patched to hold its string by value.
