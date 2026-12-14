# Build the Python assets

Run `node scripts/build-python.ts` (or `bun scripts/build-family.ts python` with
`WAFFLE_UPSTREAM_ARCHIVE_DIR` populated via
`bun scripts/download-upstream-archives.ts python --out-dir <dir>`) with Node 26+, Python
3.13+, a native C compiler, make, and wasi-sdk 34.0 on `PATH`. Set `WASI_SDK_PATH` to the SDK
directory and `WASM_OPT` to the pinned Binaryen `wasm-opt` executable. The build limits CPython's
official helper to two make jobs via `-X cpu_count=2`, uses CPython's `Platforms/WASI` stages
(passing the WASI command runner from `@waffle-os/runtime/tooling` via `--host-runner` under the
provisioned Node executable), and links the pinned Waffle patched `wasi-libc` sysroot.

The source is unmodified upstream CPython 3.15.2, commit
`5e58eaad7c58df58dfa8ea549c87996e01dd1077`. The official source archive SHA-256 is
`8b5536d280142ecf6cdfe15d12a21ba1c65e300bbf7b28a8d0cdb849575797de`. The final link selects the
patched sysroot through supported compiler flags, links Waffle's `waffle-process.o` profile before
CPython's emulated getpid archive, links Waffle's `waffle-sockets.o`, and sets an exact 256 MiB
memory maximum. `configure` receives `--enable-ipv6`. The verifier checks the retained imports,
including `runtime_proc.process_id`, `runtime_fs.cwd_route`, `runtime_net.socket`, and
`runtime_net.sendto`.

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
