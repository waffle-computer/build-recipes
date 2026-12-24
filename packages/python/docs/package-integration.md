# Install Python on the caller's runtime

Python is distributed as raw release objects in a `waffle-program-release/5` catalog rather than
an npm runtime wrapper package. The catalog declares the standard library as the `python` family's
`stdlib` payload (`python-stdlib.tgz`, mounted at `/`) with its compressed size and SHA-256, tar
size, member count, and total payload size. Consumers fetch `python.wasm` and `python-stdlib.tgz`
from the catalog, verify them against that metadata, and register `/usr/bin/python`
(with aliases `/usr/bin/python3` and `/bin/python3` and argv0
`/cross-build/wasm32-wasip1/python.wasm`) on the page's existing `Runtime` via
`defineProgramPackage` and `installPrograms` from `@waffle-os/runtime/programs`.

The caller supplies its existing `Runtime` and generic preview1 worker. Python creates no runtime,
worker, or process service.

Unmodified CPython links the Waffle libc profile for relative paths and process calls. Ordinary
`env.PWD`, other environment entries, argv, and descriptor bindings pass through unchanged to the
caller's generic preview1 launcher (which sets only the interpreter's required `argv0`).

## Hydrating the standard library lazily

The repository's internal `createPythonPayload` helper (`src/python-payload.ts`) demonstrates the
reference lazy hydration contract against a verified `PythonStdlib` descriptor:

- Construction does not fetch `python.wasm` or `python-stdlib.tgz`.
- The first `source()` invocation fetches both assets concurrently, verifies the compressed
  length and SHA-256 of `python-stdlib.tgz` before decompression, verifies the inflated tar length,
  member count, and total payload size, and populates the guest VFS before returning the Wasm bytes.
- Existing identical regular files are borrowed; different files, directories, or symlinks at
  payload paths fail closed.
- Disposal joins in-flight loads and removes only unchanged files created by the payload, leaving
  borrowed identical files, caller files, and directories intact.

## Stage an accepted producer artifact

The producer's output directory is an intermediate artifact. The staging helper verifies the
externally accepted producer receipt SHA-256, pinned CPython identity and patches, libc profile
admission (`python-cpython-c` / `waffle-process.o`), all 636 selected payload entries (excluding
`Lib/test`, `Lib/idlelib`, `Lib/tkinter`, and `Lib/turtledemo`), interpreter
admission and memory cap, and the receipt's asset hashes before copying anything. The original
`python-build.json` remains byte-identical; consumer qualification records the installed
`@waffle-os/runtime` identity separately. Staging optimizes a private snapshot with pinned
Binaryen and prepares it with the pinned `wafflify` CLI (`emitReferences: false`), emitting raw
`python.wasm`, `python.wasm.gz`, `python.wasm.br`, and `python-program.json` with zero generated
TypeScript modules.

```sh
node scripts/stage-assets.ts --receipt-sha256 HEX /path/to/accepted-artifact
```

The staged outputs in `dist/` (`python.wasm`, `python-program.json`, `python-build.json`,
`python-stdlib.tgz`, `THIRD_PARTY_NOTICES.txt`, plus compressed `.wasm.gz`/`.wasm.br` companions)
are admitted directly by `scripts/build-family.ts python`.
