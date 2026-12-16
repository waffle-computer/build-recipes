# `@waffle-os/wink`

Static `wasm32-wasip1` OpenGL / OpenGL ES over WebGPU libraries (`libwink.a` + `libwink_tint.a`) and Wayland verification demos built from pinned upstream `MercuryWorkshop/mesa-wink` and Dawn Tint.

## Layout

- `sources.lock.json`: pinned revisions and patch manifests for `mesa-wink`, Dawn Tint, `SPIRV-Tools`, and `SPIRV-Headers`.
- `patches/tint/`: Dawn Tint WASI build, `texture-formats-tier1` AST reader, and optional SPIR-V validation patches.
- `patches/mesa-wink/`: WASI Meson/OS portability, `WINK_BROWSER` guards + `WaitAnyOnly` readbacks, Waffle surface/swap/resize hooks, a back buffer in the browser's preferred canvas format, and deterministic `GEX_TINT_ID` cache key.
- `include/wink_waffle.h` & `src/wink_waffle.c`: Waffle platform backend over `libwaffle-webgpu.a` (zero JS glue, zero Emscripten/JSPI imports, adapter feature intersection and limit clamping, Wayland + direct-grant surface binding).
- `demos/`:
  - `wink_smoke_waffle.c`: Waffle harness running upstream `mesa-wink/wink/test/wink_smoke.c` verbatim.
  - `wink_gears.c`: animated 3D Mesa gears on GLES 3.0 (`#version 300 es`) inside a Wayland `xdg_toplevel` window with live shrink + regrow resize rebinding.
  - `wink_gl33_scene.c`: OpenGL 3.2 Core (`#version 150 core`) 3D lit scene + offscreen RGBA8 FBO + `GL_R32UI` integer object-ID picking via `glReadPixels` + Wayland presentation.

## Commands

```sh
bun run --cwd packages/wink build:tint
bun run --cwd packages/wink build:wink
bun run --cwd packages/wink build:demos
bun run --cwd packages/wink test:e2e
bun run --cwd packages/wink typecheck
```
