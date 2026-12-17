# Waffle static-libs

Pinned upstream C and C++ libraries, built as static archives and headers for `wasm32-wasip1-threads` (and `wasm32-wasip1` or the host where a consumer needs them). Program families link these instead of carrying private copies. git-wasi, python and tar all link the zlib here.

| Group       | Libraries                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| compression | zlib 1.4, zstd 1.5.7, brotli 1.0.10, libdeflate 1.18, minizip-ng 4.0.10                                 |
| image       | libpng 1.6.58, libjpeg-turbo 2.1.3, libtiff 4.7.1, Imath 3.2.2, OpenJPH 0.25.2, OpenEXR 3.4.10          |
| text        | FreeType 2.13.3, fmt 12.1.0, robin-map 1.3.0, pugixml 1.10, Expat 2.7.5, yaml-cpp 0.8.0, pystring 1.1.3 |
| compute     | oneTBB 2022.3.0, Eigen 5.0.1-dev (8a1083e9bf41), OpenSubdiv 3.7.0                                       |
| color       | OpenColorIO 2.5.0, OpenImageIO 3.1.13.1                                                                 |

OpenImageIO 3 requires OpenColorIO, so the two share a group. With OpenImageIO in `image`, that job would also build OpenColorIO and the text libraries it links.

## Layout

- `sources.lock.json` pins every upstream: archive URL, size and SHA-256, SPDX identifier, license files, targets, dependencies and patches.
- `libraries/<name>/recipe.ts` is plain data: CMake options, library targets, required outputs and the upstream test programs to keep.
- `libraries/<name>/test.ts` runs those upstream tests (or the upstream CLI round trips) on the real Waffle runtime.
- `libraries/<name>/consumer/` (when the recipe sets `consumer`) is a small CMake project that links the installed package through its exported CMake config, the way a downstream build would. The test harness builds it against the published store entry and runs it on the runtime. It stands in for upstream tests that cannot run here: robin-map is header-only and its tests need Boost.Test, FreeType's tests build only with Meson and download their fonts, Eigen's SVD and symmetric eigensolver tests need 6-12 GB of compiler memory per file, and OpenSubdiv's TBB evaluator has no upstream CPU test.
- `libraries/<name>/fixtures/` holds small test inputs that come from elsewhere. `test.ts` records where each one came from (archive URL, SHA-256, path inside it) and checks its digest. A fixture whose license is not this package's MIT has a [REUSE](https://reuse.software) `.license` file beside it.
- `libraries/<name>/licenses/` holds the tracked license texts, checked against the lock and the extracted archive. A notice that upstream keeps only in a source file's header comment is pinned with that comment's `lines`.
- `scripts/` is the shared driver: sources, toolchain overlay, exact-input store and CLI.

## Building

```sh
bun packages/static-libs/scripts/cli.ts build --group compression
bun scripts/test-static-libs.ts compression
```

The second command runs each library's upstream tests in its own `bun test` process, as CI does, and repeats one that dies in the Bun 1.4.4 allocator crash once (`scripts/run-gate/`). To run some libraries directly, name them: `STATIC_LIBS_ONLY=zlib,zstd bun test packages/static-libs/tests/static-libs-wasi.test.ts`.

Builds use the CMake toolchain from `@waffle-os/runtime`, the pinned wasi-sdk (`WASI_SDK_PATH`) and the Waffle C++ sysroot. `WAFFLE_UPSTREAM_ARCHIVE_DIR` makes source preparation offline.

Each `(target, library)` build lands in `.build/store/<target>/<library>-<key>` (or `WAFFLE_STATIC_LIBS_STORE`). The key hashes the pin, the recipe directory, the driver, the measured toolchain, the store location and the keys of the library's dependencies, so a change rebuilds exactly the affected libraries. Every entry carries a receipt listing each file's size and SHA-256, and every reuse re-hashes the entry against it.

Builds run from a scrubbed environment. CMake, Ninja and (for native builds) the C and C++ compilers are resolved once under the caller's environment, following mise shims through `mise which` to the binaries they select, and are then fingerprinted and invoked by absolute path. The build sees only `HOME`, `TMPDIR`, the resolved `WASI_SDK_PATH`, a `PATH` of the CMake and Ninja directories plus `/usr/local/bin:/usr/bin:/bin`, and fixed `SOURCE_DATE_EPOCH`, `TZ` and `LC_ALL`. Ambient `CC`, `CFLAGS`, `LDFLAGS`, `CMAKE_PREFIX_PATH`, `PKG_CONFIG_PATH` and every `MISE_*` variable never reach CMake, and `WAFFLE_DEV_SYSROOT` is refused. A library's CMake prefix path, find-root path and `PKG_CONFIG_LIBDIR` hold exactly its transitive dependency closure, which is also the set its key covers, so an undeclared sibling in the store is invisible to it.

Consumers call `ensureStaticLibraries(libraries, target)` from `scripts/static-libs.ts` and get include and lib directories plus the wasi-libc emulation archives they must link. A family declares what it links in `FAMILY_STATIC_LIBRARIES` (`tools/static-libraries.ts`). That list drives its corresponding-source archive, its staged cache key, its offline upstream archives, its SPDX closure and its notices.

## Runtime notes

- zstd's dictionary builder calls `clock()`, which Waffle's wasi-libc provides only through `-lwasi-emulated-process-clocks`. Consumers of zstd link it automatically.
- zstd's `fuzzer` skips its unit-test phase and runs only the randomized fuzz phase. Unit test 117 (COVER dictBuilder) fails with "Allocation error" because `pthread_create` returns EAGAIN: the kernel keeps a joined thread's slot until the thread retires, so threads from earlier tests use up the process's slots.
- Test programs and consumer projects link with the runtime's 256 MiB program maximum. A recipe that needs more sets `testMemory`, which the driver checks against the runtime's shared-memory admission rule: a threaded program keeps a maximum above 256 MiB (up to 3.75 GiB) only when its initial memory exceeds the 32 MiB threaded default, and otherwise runs with 32 MiB. Non-threaded programs define an unshared memory and stay at 256 MiB. zstd, OpenEXR, Expat and OpenSubdiv use `LARGE_TEST_MEMORY`: a 2 GiB maximum with 32 MiB plus one page of initial memory.
- CMake's WASI platform claims shared-library support and leaves `CMAKE_EXECUTABLE_SUFFIX` empty. The driver corrects both right after `project()`, so shared-by-default options fall back to static and install rules find the `.wasm` programs.
- Waffle's wasi-libc has no `tmpfile()` yet. libpng's `pngstest` and libtiff's tools (which libtiff installs all-or-nothing) wait on it.
- Waffle's wasi-libc declares the C11 thread functions in `<threads.h>`, but `libc.a` defines none of `call_once`, `mtx_unlock`, `cnd_*`, `thrd_create`, `thrd_exit` or `tss_*`. OpenEXR builds with `OPENEXR_ENABLE_THREADING=OFF` until it does.
- wasm-ld gives a program a 64 KiB C stack unless it links with `-z stack-size`, while upstream tests assume a native multi-MiB stack (libtiff's `rational_precision2double` keeps a 406 KiB frame). Every upstream test program links with `TEST_EXECUTABLE_STACK_BYTES` (1 MiB). The archives carry no stack size; each consuming program sets its own.
- Clang registers the destructor of a lifetime-extended namespace-scope or static temporary with `__cxa_atexit` directly, and on WebAssembly that signature traps at exit. One OpenEXR test file is patched to hold its string by value. yaml-cpp's emitter holds two such temporaries in the library itself, so every program that emitted YAML trapped at exit; it is patched the same way.
- wasi-libc references `main` weakly, so a `main` that lives in a static archive is never linked. fmt's tests keep theirs in a `test-main` library, which is patched to be an object library.
- Waffle's wasi-libc accepts any locale name but carries no locale data, so fmt's tests that expect Spanish or Belarusian weekday and month names are left out. `format_long_double` is left out too: it compares against `snprintf("%Le")`, which wasi-libc implements only in `-lc-printscan-long-double`.
- Expat draws its hash salt from `/dev/urandom` (`EXPAT_DEV_URANDOM`); wasi-libc declares neither `getrandom` nor `arc4random_buf`.
- pystring 1.1.3 ships only a libtool Makefile; a patch adds the CMake build OpenColorIO and Blender use, plus the upstream unit test. pugixml's tests are patched to include `<unistd.h>` on WASI and to stop running themselves on the build machine after linking.
- Upstream test data (`testData` in a recipe) is copied into the guest under `/static-libs/<library>`, which a recipe reads as `context.testDirectory` when a test binary bakes a data path in at configure time. OpenColorIO's tests do, and a patch makes those two paths cache variables.
- musl's `strtof` sets `errno` to `EINVAL` when it converts nothing, and OpenColorIO 2.5's float parser treats any nonzero `errno` as a range error, so text that is not a number, such as `"ab"` or `"e3"`, came back as a range error instead of an invalid argument. It is patched to ignore `EINVAL` there, as upstream already does for its double parser.
- OpenImageIO builds with its plugins embedded, no tools, no Python, no TBB (it uses its own thread pool) and no SIMD. A patch sends WASI down libutil's Linux branches, since Waffle serves the same `/proc` files and wasi-libc has the same locale functions. libutil also calls `popen` and `getrlimit`, which Waffle's wasi-libc does not provide yet.
- OpenImageIO's other patches fix what its own tests caught here: hashes and DPX buffer sizes that assume a 64-bit `size_t`, a `std::string` layout check that uses libc++'s old macro name, an uninitialized lane in the scalar `vfloat3` `abs`, and a static CMake config that never looked up its dependencies. `strutil_test` expects a decimal comma from the French locale only where the C library has locale data.
- libtiff's `TiffConfig.cmake` left a static build's dependencies as a TODO, so `find_package(TIFF CONFIG)` failed on `Deflate::Deflate` and `ZSTD::ZSTD`. A patch has it find each dependency with libtiff's own find modules, which it now installs beside the config.
- FreeType uses the store's zlib and Brotli (its bundled zlib is not compiled), with bzip2, PNG and HarfBuzz off, as Blender configures it. Its test renders one generated font as TrueType, gzip and WOFF2 and requires identical bitmaps.
- oneTBB builds without tbbmalloc, the malloc proxy or hwloc, so it allocates through the C library and loads nothing at run time. Its WASI patches follow upstream's Emscripten support: WASI joins the `__unix__` paths for the allocator and the RML server, dynamic loading and weak symbols are off, and resumable tasks use the thread-based fallback. `__TBB_InitOnce` gets a used instance, because wasm-ld otherwise drops the object whose constructor starts the scheduler.
- oneTBB's bundled doctest turns multithreading off for every `__wasi__` build, which on wasm32-wasip1-threads makes `thread_local` a plain global: concurrent `INFO()` contexts share one vector and corrupt the heap. A patch keeps multithreading on when `_REENTRANT` is defined. Another keeps doctest's exception support when the build has Wasm exception handling.
- oneTBB's 120 upstream doctest programs run on the runtime, each once, except `test_eh_algorithms`, whose cases run one process per case because the program hangs as a whole while each case passes alone. `libraries/onetbb/test.ts` skips 24 cases by name, in four lists that each give their measurements: cases that hold more than the runtime's 32 threads per process (from 38 to about 900, counting finished threads not yet joined); cases that also hang under wasmtime with a stock wasi-sdk build but pass natively; two nested `parallel_pipeline` exception cases that hang only on the Waffle runtime; and three flow-graph cases that pass but create about 10,000 threads each, which takes about 280 s per case because each thread start costs about 26 ms on the runtime.
- Eigen is header-only. Its `lu`, `cholesky`, `qr`, `sparselu` and `geo_quaternion` tests run on the runtime; the consumer covers the SVD and symmetric eigensolver.
- OpenSubdiv builds only the CPU library with the TBB backend (no OpenMP, GPU APIs, Ptex, examples or tutorials). Its exported CMake config does not look up TBB, so a consumer calls `find_package(TBB)` first. One source file is patched to include `<cstdlib>` for `std::abs`. `far_regression` keeps every mesh it builds alive until exit and needs `LARGE_TEST_MEMORY`.
