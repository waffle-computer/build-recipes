# `@waffle-os/sdl3-wink`

Static `wasm32-wasip1` and `wasm32-wasip1-threads` SDL3 (`libSDL3.a`) using the Wayland video driver paired with the Wink OpenGL / OpenGL ES backend over WebGPU (`libwink.a`), plus a two-window interactive OpenGL 3.2 Core studio demo.

## Layout

- `sources.lock.json`: pinned SDL3 revision, patches, and staged backend files.
- Wayland client libraries (`libwayland-client.a`, `libwayland-cursor.a`, `libxkbcommon.a`) and `wayland-scanner` come from the shared Wayland SDK in `packages/webgpu-sdk` (`scripts/build-wayland-sdk.ts`); SDL3's CMake finds them through that SDK's pkg-config files.
- `patches/sdl3/`:
  - `0001-wasi-platform-and-static-wayland.patch`: WASI CMake target support, static Wayland linking without EGL/libdecor/dlopen, WASI POSIX/memfd/signal guards, and null-`wl_shm` cursor guards.
  - `0002-wayland-wink-opengl-backend.patch`: wires `SDL_waylandwink.{h,c}` into SDL3's Wayland video/window lifecycle.
- `src/SDL_waylandwink.{h,c}`: direct Wink + Waffle Wayland WebGPU surface backend for SDL3 with refcounted opt-in context share groups (`SDL_GL_SHARE_WITH_CURRENT_CONTEXT`) so independent contexts stay isolated while shared objects survive creator window closes within their share group.
- `demos/sdl3_gl_studio.c`: two-window interactive OpenGL 3.2 Core (`#version 150 core`) 3D studio using only public `<SDL3/SDL.h>` + `SDL_GL_*` APIs (orbit camera, `GL_R32UI` click-picking via `glReadPixels`, keyboard shortcuts, live resize + 2× HiDPI, shared GPU resources across sibling windows, and clean multi-window lifecycle).
- `tests/`: real Chromium SwiftShader Playwright E2E suite driving a multi-window Wayland compositor over Waffle local sockets.

## Commands

```sh
bun run --cwd packages/sdl3-wink build:sdl3
bun run --cwd packages/sdl3-wink build:demo
bun run --cwd packages/sdl3-wink test:e2e
bun run --cwd packages/sdl3-wink typecheck
```
