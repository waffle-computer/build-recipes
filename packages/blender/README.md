# @waffle-os/blender

Blender 5.2.6 for Waffle, built for `wasm32-wasip1-threads` with OpenGL on WebGPU.

Run these commands in `packages/blender` after provisioning the pinned SDK and Wafflify CLI.

```sh
bun scripts/cli.ts configure        # source, dependencies, CMake
bun scripts/cli.ts build [target]   # then compile
bun scripts/cli.ts test-data        # fetch upstream's test files (about 800 MB)
bun scripts/cli.ts install          # build, then install to .build/install
```

Run `test-data` before `install`. After configuration, the installer checks that CMake registered all
607 background tests before it starts compiling Blender.

A clean build compiles about 7,000 files. Set `BLENDER_CCACHE` to a `ccache` program and `CCACHE_DIR`
to a directory to keep the objects between builds.

## Inputs

- **Source**: the release tarball pinned in `sources.lock.json`, plus the patches it lists.
- **Libraries**: oneTBB, Manifold, OpenSubdiv, OpenEXR, OpenImageIO, OpenColorIO and the rest from
  `packages/static-libs`; CPython 3.15 from `packages/python`; libepoxy and Wink (OpenGL on WebGPU)
  from `packages/epoxy-wink` and `packages/wink`; the Wayland client libraries from
  `packages/webgpu-sdk`.
- **Features**: `scripts/options.ts` lists every Blender option that differs from its default.

NumPy isn't bundled. The FBX and glTF add-ons need it, so they are left out too, and so is the
add-on for translators, which needs `ctypes`. The Python packages that Blender's own scripts import
are pinned in `sources.lock.json`.

## LibTIFF and Berkeley

Blender includes LibTIFF's LZW codec. This product includes software developed by the University of California, Berkeley.
The [LibTIFF notices](../static-libs/libraries/libtiff/compiled-notices.txt) reproduce the original terms in `libtiff/tif_lzw.c`.

The University [withdrew the numbered advertising clause in 1999](https://www.freebsd.org/copyright/license/).
The letter does not clearly cover the older [BSD-4.3TAHOE wording](https://spdx.org/licenses/BSD-4.3TAHOE.html)
in that file. Whether those terms are compatible with the GPL remains open.

## Memory and threads

The program starts with 1 GiB of memory. The heaviest background session measured ran 20 threads at
once and used 280 MiB, and an earlier 250-step undo run on 320 meshes took 401 MiB. A Waffle process can have 32
threads besides its main one. An image test before the limits reached 25 secondary threads in two
pools. Blender now uses at most eight threads for tasks, including the calling thread. That leaves
25 slots for image decoding, saving, window events, graphics, and other jobs. A smaller `-t` still
takes effect.

The Wasm memory can grow to 3,840 MiB. Blender reserves the initial 1,024 MiB when computing its
image limit. Both the file's uncompressed pixels and Blender's expanded RGBA buffer must fit in the
remaining 2,816 MiB.

## Tests

The background tests run the installed program under Node without a GPU. The install also writes
`.build/install/THIRD_PARTY_NOTICES.txt` from the linked components and Blender's license texts.

The hardware test uses a disposable copy of a Waffle OS checkout. It registers the installed
program's receipt before boot and uses the runtime version in `waffle-sdk.lock.json`. Run it locally
on a machine with a hardware WebGPU adapter.

```sh
WAFFLE_OS=/path/to/os bun run test:desktop
```

The test checks the first frame, Ctrl+Q on a clean scene, and Ctrl+Q after moving the cube and
choosing Don't Save. Each run must exit with code 0 and release its windows and GPU bindings.

| Script          | What it runs                                                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test:limits`   | Thread selection on a 64-CPU host fixture and oversized image rejection                                                                             |
| `test:unit`     | Source, license and build-rule checks that need no build                                                                                            |
| `test:core`     | Upstream's background tests, without the geometry nodes and most file-versioning ones                                                               |
| `test:upstream` | All of upstream's background tests                                                                                                                  |
| `test:corpus`   | Files saved by the official 5.2.6 desktop build open here with the same content, and the reverse; long undo histories; files whose pointers collide |

Run `test-data` before `install`, because upstream registers a test only when it finds its files.
`tests/background/expected-failures.ts` lists each upstream test that fails here, its failing cases
and why. A listed test that passes, or fails in another case, is an error.

[`tests/scenes`](tests/scenes/README.md) renders Blender's EEVEE tests on a hardware GPU and compares
them with the reference images and with desktop Blender.

`BLENDER_TESTS` narrows the background tests to names that match a pattern, `BLENDER_TEST_SHARD=2/4`
takes a quarter of them, and `BLENDER_TEST_SESSIONS` sets how many run at once. Logs are in
`.build/test-logs`.

### Repeat the Workbench modeling test

Use a hardware WebGPU adapter, a full [Waffle OS](https://github.com/waffle-computer/os) clone
containing `5fa7c504`, and the official Blender 5.2.6 executable. Run `bun install --frozen-lockfile`
at the repository root first. From `packages/blender`, point the test at a staged release directory
with `blender.wasm` and `blender-program.json`, and its matching resource archive.

```sh
bunx playwright@1.66.1 install chromium
WAFFLE_OS=/path/to/os BLENDER_DESKTOP=/path/to/blender \
  bun run test:desktop --workbench dist root.tar
```

If you have the matching install instead of `root.tar`, make the archive with
`tar -C .build/install --exclude=usr/bin -cf "$PWD/root.tar" usr`. The test prints both input
hashes. The [hardware receipts](../../qualification/hardware/blender-evidence.md) cover program
`835849a30edc2f0874a79e39f8ecb7cf13a1e2e48df945eaff4b1e94b2453869`.

Expect two passes in Chromium, one for the hardware adapter and one for `workbench-modeling`.
The latter moves, rotates and scales the cube, extrudes a face, undoes and redoes the edit,
then saves, quits and reopens the file. Desktop Blender must print `Desktop model matches`.
The runner keeps the saved file, model, logs and Playwright report in `.build/workbench-*`.

## Patches

| Directory    | What it changes                                                                                                                                                                                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build/`     | Starts the build's code generators through CMake's cross-compiling emulator; makes `oiiotool` optional; drops unused OpenSubdiv OpenGL headers; adds missing standard includes                                                                                        |
| `wasi/`      | Describes WASI to Blender's Unix platform file; picks the POSIX calls WASI has; sizes stacks and integers that upstream ties to 64-bit pointers; reports driver math errors without floating-point flags; keeps the number of threads within a Waffle process's limit |
| `ghost/`     | Adds a Wink OpenGL context for Wayland windows                                                                                                                                                                                                                        |
| `blendfile/` | Gives pointers in `.blend` files stable IDs in a 32-bit program; keeps `Scene` aligned there; finishes a compressed save when no thread can start; reconstructs Blender 4.0 `LightLinking` blocks mislabeled as `LightgroupMembership`                                |
| `python/`    | Lets drivers use an opcode that Python 3.15 added; declares every parameter CPython passes to a callback                                                                                                                                                              |
| `gpu/`       | Fixes a scope check in `shader_tool` that only held with a 64-bit `size_t`                                                                                                                                                                                            |

Blender builds and runs its own code generators (`datatoc`, `shader_tool`, `makesdna`, `makesrna`).
Here they are Wasm programs too, started by the runtime's command runner. Configuring fails if a
build rule would start one directly.
