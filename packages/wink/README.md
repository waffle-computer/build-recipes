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
- `tests/wink_blender_caps.c`: `wink-blender-caps`, which answers whether Blender 5.2.6's OpenGL backend starts on the current WebGPU device. It repeats GHOST's core 4.6 to 4.3 context requests and the four `GLBackend::platform_init` checks (GL ≥ 4.3, ≥ 12 SSBO bindings, `GL_ARB_shader_draw_parameters`, `GL_ARB_clip_control`). It then prints one `WINK_BLENDER_CAPS` JSON receipt with the adapter, its limits, the GL versions Wink offers, the WebGPU caps that hold GL below 4.3, and each check's result. Exit code 0 means Blender would start; 3 means it would refuse.

## Commands

```sh
bun run --cwd packages/wink build:tint
bun run --cwd packages/wink build:wink
bun run --cwd packages/wink build:demos
bun run --cwd packages/wink test:e2e
bun run --cwd packages/wink typecheck
```

## Adapters

The browser E2E suites in this package, in `packages/sdl3-wink`, `packages/epoxy-wink` and `packages/webgpu-sdk`, run on SwiftShader by default, which is what hosted CI has. There Wink offers GL 3.2 and the Blender probe must report a refusal. `WEBGPU_E2E_ADAPTER=hardware` runs the same suites on the machine's GPU; the probe must then report GL ≥ 4.3 with every Blender check passing. Before any guest runs, each suite waits (bounded) until the page gets an adapter, because Chromium answers the first request with none while a hardware GPU process starts. `WINK_BLENDER_CAPS_RECEIPT=<path>` writes the receipt from the first pass.

```sh
WEBGPU_E2E_ADAPTER=hardware WINK_BLENDER_CAPS_RECEIPT=caps.json bun run --cwd packages/wink test:e2e
```

To use a GPU on another machine, run `bun packages/webgpu-sdk/tests/serve-webgpu-chromium.ts <port> </ws-path>` there with `WEBGPU_E2E_ADAPTER=hardware`. Then forward that port to this machine and forward a fixed test-server port back. Set `WEBGPU_E2E_BROWSER_WS=ws://127.0.0.1:<port></ws-path>` and `WEBGPU_E2E_SERVER_PORT=<server-port>`, and the suites drive that browser while the page still loads from `127.0.0.1`.
