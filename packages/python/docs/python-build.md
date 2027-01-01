# Build the Python assets

Run `node scripts/build-python.ts` (or `bun scripts/build-family.ts python` with
`WAFFLE_UPSTREAM_ARCHIVE_DIR` populated via
`bun scripts/download-upstream-archives.ts python --out-dir <dir>`) on Linux with Node 26+, Python
3.13+, a native C compiler, make, CMake, Ninja, and wasi-sdk 35.0 on `PATH`. Set `WASI_SDK_PATH` to the SDK
directory and `WASM_OPT` to the pinned Binaryen `wasm-opt` executable. The build limits CPython's
official `Platforms/WASI` helper to two make jobs via `-X cpu_count=2` and links the pinned
Waffle `wasi-libc` sysroot.

`--host-runner` starts `scripts/python-host.ts` under Node. It mounts the CPython
checkout read-only at `/checkout` and runs the linked interpreter on Waffle. This lets the
upstream `pythoninfo-host` stage collect `os.getloadavg()` through `runtime_fs.sysinfo`.
The standalone Node WASI runner lacks system load data. Qualification checks that CPython
raises `OSError` there and returns three finite, nonnegative loads on Waffle.

The source is upstream CPython 3.15.2, commit
`5e58eaad7c58df58dfa8ea549c87996e01dd1077`. The official source archive SHA-256 is
`8b5536d280142ecf6cdfe15d12a21ba1c65e300bbf7b28a8d0cdb849575797de`. The final link selects the
patched sysroot through supported compiler flags, links Waffle's `waffle-process.o` profile before
CPython's emulated getpid archive, links Waffle's `waffle-sockets.o` and
`waffle-locks.o` (so `sqlite3` takes real file locks) and the zlib, bzip2 and SQLite that
`packages/static-libs` builds, and sets an exact 256 MiB memory maximum. `configure` receives
`--enable-ipv6` and `--disable-test-modules` (omitting CPython's internal C test extension modules
`_testbuffer`, `_testcapi`, `_testclinic`, `_testclinic_limited`, `_testinternalcapi`,
`_testlimitedcapi`, `_xxtestfuzz`, and `xxsubtype`, while leaving `configure`'s WASI default
`ENSUREPIP=no` untouched). CPython's `Platforms/WASI/config.site-wasm32-wasi` answers "no" for calls
that the stock WASI C library lacks. `scripts/config.site-waffle` is read after it and drops the
answers that are wrong for Waffle's C library, so `configure` looks for `AF_UNIX`, `os.pipe`,
`os.chmod`, `os.mkfifo`, `os.eventfd` and the others itself. A host that does not implement one of
these calls returns an error. The standalone Node WASI runner does so for `chmod`: `os.chmod` and
`shutil.copymode` raise `OSError` there, and `shutil.copy` raises after it has copied the bytes. Before,
CPython skipped the call and reported success. The verifier checks the retained imports,
including `runtime_proc.process_id`, `runtime_fs.getcwd`, `runtime_fs.fd_lock`,
`runtime_fs.sysinfo`, `runtime_net.socket`, and `runtime_net.sendto`.

The interpreter build applies the patches under `appliedPatches` in
`third-party/cpython/provenance.json`, and `python-build.json` records them.
`patches/cpython-wasi-subprocess.patch` builds `subprocess` on `posix_spawn`. CPython refuses it on
every WASI build, and its own way needs `fork()`. That exists in Waffle's C library, but the transform
behind it makes the interpreter 27% bigger after gzip and ordinary Python code 6 to 17% slower. The
patch gives the one function that forks, `do_fork_exec`, a second version. The threaded build below
does not apply it, so `subprocess` still refuses in a program that embeds Python.

SQLite is built without write-ahead logging. `sqlite3` cannot open a database that another SQLite
left in WAL mode, and fails with "file is not a database" although the file is healthy. Convert it
with the [SQLite shell](../../sqlite3/README.md#opening-a-database-in-wal-mode) first.

`LIKE` and `GLOB` patterns can be 2,048 bytes long, against 50,000 in SQLite's default build. A longer
one raises `sqlite3.OperationalError` ("LIKE or GLOB pattern too complex"). SQLite recurses once per
wildcard, and about 5,000 of them exhaust the stack in Chromium, which ends Python.

The payload contains 631 selected upstream `Lib` files (2,643 pristine `Lib` files minus 2,012
files under the excluded `Lib/test`, `Lib/idlelib`, `Lib/tkinter`, and `Lib/turtledemo` subtrees)
and four generated files, totaling 635 entries. Those four, in `lib-dynload`, are
`_missing_stdlib_info.py`, the sysconfig module and JSON file, and `build-details.json`.
CPython records its configure and compiler command lines in the two sysconfig files. The build
replaces its own folders there with names such as `<cpython>`, `<sysroot>` and `<wasi-sdk>`, and
rejects an archive that still names a folder of the build machine.
`Lib/unittest`, `Lib/zoneinfo`, and `Lib/ensurepip` (including its bundled `pip` wheel) remain in
the selected inventory; CPython's source tree stays intact during
`pythoninfo-host`, and pruning is driven at staging and notice generation time from one canonical
exclusion list (`PRUNED_STDLIB_SUBTREES` in `src/stdlib-tar.ts`). Both payload production and
receipt verification validate the complete sorted 631-file `Lib` path set against its pinned
SHA-256 (`STDLIB_SELECTED_PATHS_SHA256` / `third-party/cpython/selected-stdlib.json`). The build
excludes generated `__pycache__` directories because their contents depend on which modules the
build and guest interpreters imported.

The producer writes `python.wasm`, `python-stdlib.tgz`, `python.NOTICES.txt`, and
`python-licenses.json` into the producer output directory, records their four SHA-256 digests and
a path-independent toolchain identity in `python-build.json`, and qualifies the raw module against
the installed `@waffle-os/runtime` package (`waffle-sdk.lock.json`) and the standalone Node WASI
command runner.

Staging (`scripts/stage-assets.ts` or `node scripts/build-python.ts --stage`) validates the
producer receipt, CPython identity, libc profile, stdlib tar metrics, and raw interpreter, then
optimizes with pinned Binaryen and prepares with the pinned `wafflify` CLI
(`emitReferences: false`). It emits raw release objects in `dist/` (`python.wasm`,
`python.wasm.gz`, `python.wasm.br`, `python-program.json`, `python-build.json`,
`python-stdlib.tgz`, and combined `THIRD_PARTY_NOTICES.txt`) with no generated TypeScript
wrappers.

`bun run test:node` qualifies the staged raw objects under Node against the installed
`@waffle-os/runtime` package. `bun run test:network` runs the socket and DNS cases under Bun using
self-contained host UDP fixtures.
`bun scripts/qualify-browser.ts --engine <chromium|firefox|webkit> --bundles-dir <dir> --families python`
qualifies the admitted family bundle across Chromium, Firefox, and WebKit (once per `--engine`)
with lazy stdlib hydration, disposal cleanup, and in-page DNS and UDP egress fixtures.

To requalify an existing producer artifact against the currently locked `@waffle-os/runtime`, run
`node scripts/build-python.ts --qualify /absolute/artifact --output /absolute/evidence.json`. This
writes separate execution evidence while preserving the original `python-build.json` and assets.

## Threaded libpython for embedding

`bun run build:libpython` (`scripts/libpython.ts`) builds the same pinned CPython 3.15.2 a second
time for `wasm32-wasip1-threads`, with CPython's own `--enable-wasm-pthreads` and the normal GIL. It
is a build input for programs that embed Python, such as Blender. It is not a release object.

- It runs in its own workspace: CPython's native build Python, then `Platforms/WASI configure-host`
  with `--enable-wasm-pthreads`, `--enable-ipv6`, and `--disable-test-modules`, then `make all` in
  `cross-build/wasm32-wasip1`. `make-host` is not used because its last step runs
  `python.sh --version` through a host runner, and the pinned runtime's command runner cannot run
  imported-memory guests yet.
- It applies the patches listed under `threadedHostPatches` in
  `third-party/cpython/provenance.json`. Upstream's WASI threads branch selects the retired
  `wasm32-wasi-threads` triple and a 10 MiB memory maximum below the 40 MiB initial memory, so it
  cannot link. `patches/cpython-expat-namespace.patch` completes CPython's renaming of its bundled
  expat, so a program can link its own expat too.
- Like the interpreter, it links the zlib, bzip2 and SQLite that `packages/static-libs` builds. An
  embedder links `waffle-locks.o` as well, or SQLite cannot open a database file.
- Objects are `-O2 -g0` without LTO, like the other static libraries embedders link.
- The output is an installed prefix in `.build/libpython/wasm32-wasip1-threads/<key>/prefix`:
  `include/python3.15/` (with `pyconfig.h`), `lib/libpython3.15.a`, the HACL*, expat, zlib,
  bzip2 and SQLite archives its built-in modules need, and this build's generated sysconfig modules in
  `lib/python3.15/`.
  The pure-Python standard library is the family's `python-stdlib.tgz` payload; it is not
  repackaged.
- `libpython-build.json` beside the prefix records the key, source, patches, static library
  versions (`staticLibraries`), toolchain, link order (`libraries`), CPython's own threaded link
  flags (`ldflags`) and the SHA-256 of every installed file. `ldflags` carries CPython's initial
  memory; an embedder that needs more passes its own `-Wl,--initial-memory=` after them.
- The key is a hash of `measureLibpythonKeyInputs()`: the build plan `compile` itself runs (the
  resolved compiler and link flags, maximum memory, configure arguments and build directories), the
  source pin and patches, the sysroot identity, the zlib, bzip2 and SQLite store paths (each
  names that library's own key), the WASI SDK, Node and host tool fingerprints, the build
  environment, and the tracked driver, pin and `tools/` files. `ensureLibpython()` reuses a
  matching entry after re-hashing it; `readLibpython()` only reads one.
  `tests/libpython-key.test.ts` changes each input and checks that the key changes.

`bun run test:embedding` links `tests/embedding/smoke.c` against the prefix and runs it on the real
runtime through `createRuntime`, with the staged `python-stdlib.tgz` hydrated at `/`. The program
starts the interpreter, imports standard-library modules (including the HACL* and expat ones),
joins two Python `threading` threads that meet at a barrier, compiles the driver expression
`x if y else ''` (which uses `LOAD_COMMON_CONSTANT` on 3.15), and takes the GIL from two C pthreads
through `PyGILState_Ensure`. The test checks that four threads ran and exited.
