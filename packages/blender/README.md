# @waffle-os/blender

Blender 5.2.6 for Waffle, built for `wasm32-wasip1-threads` with OpenGL on WebGPU.

The recipe needs a runtime with wasi-libc 0.4.29 to link. The pinned runtime has an older one, so
`build` stops at the files that call the functions it lacks.

```sh
bun scripts/cli.ts configure        # source, dependencies, CMake
bun scripts/cli.ts build [target]   # then compile
```

## Inputs

- **Source**: the release tarball pinned in `sources.lock.json`, plus the patches it lists.
- **Libraries**: oneTBB, OpenSubdiv, OpenEXR, OpenImageIO, OpenColorIO and the rest from
  `packages/static-libs`; CPython 3.15 from `packages/python`; libepoxy and Wink (OpenGL on WebGPU)
  from `packages/epoxy-wink` and `packages/wink`; the Wayland client libraries from
  `packages/webgpu-sdk`.
- **Features**: `scripts/options.ts` lists every Blender option that differs from its default.

## Patches

| Directory    | What it changes                                                                                                                                                                                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build/`     | Starts the build's code generators through CMake's cross-compiling emulator; makes `oiiotool` optional; drops unused OpenSubdiv OpenGL headers; adds missing standard includes                                                                                        |
| `wasi/`      | Describes WASI to Blender's Unix platform file; picks the POSIX calls WASI has; sizes stacks and integers that upstream ties to 64-bit pointers; reports driver math errors without floating-point flags; keeps the number of threads within a Waffle process's limit |
| `ghost/`     | Adds a Wink OpenGL context for Wayland windows                                                                                                                                                                                                                        |
| `blendfile/` | Gives pointers in `.blend` files stable IDs in a 32-bit program; keeps `Scene` aligned there; finishes a compressed save when no thread can start                                                                                                                     |
| `python/`    | Lets drivers use an opcode that Python 3.15 added; declares every parameter CPython passes to a callback                                                                                                                                                              |
| `gpu/`       | Fixes a scope check in `shader_tool` that only held with a 64-bit `size_t`                                                                                                                                                                                            |

Blender builds and runs its own code generators (`datatoc`, `shader_tool`, `makesdna`, `makesrna`).
Here they are Wasm programs too, started by the runtime's command runner. Configuring fails if a
build rule would start one directly.
