# `@waffle-os/epoxy-wink`

Static libepoxy 1.5.10 (`libepoxy.a`, `epoxy/gl.h`, `epoxy.pc`) for `wasm32-wasip1-threads`. Every epoxy resolver returns `wink_get_proc_address(name)`, so a program written against libepoxy gets its GL from Wink (`packages/wink`) with no EGL, GLX or dynamic loader. Blender's OpenGL backend is the first consumer.

## How it is built

- `sources.lock.json` pins the upstream `1.5.10` tag commit, its archive sha256 and size, the license texts, and the one patch.
- `patches/libepoxy/0001-wasi-wink-resolvers.patch` adds a `__wasi__` platform to `dispatch_common.{c,h}`: no EGL, GLX or WGL, no `dlopen`, and the seven resolvers (`epoxy_gl_dlsym`, `epoxy_gles{1,2,3}_dlsym`, `epoxy_get_core_proc_address`, `epoxy_get_bootstrap_proc_address`, `epoxy_get_proc_address`) call `wink_get_proc_address`. The generated dispatch tables are upstream's, unchanged.
- `scripts/build-epoxy.ts` runs upstream's `gen_dispatch.py` on `registry/gl.xml` the way its meson build does, compiles `dispatch_common.c` and `gl_generated_dispatch.c` against Wink's `wink.h`, and fails if the archive references `dlopen`, `dlsym`, any `egl*`/`glX*`/`wgl*`/`gl*` symbol, or lacks a reference to `wink_get_proc_address`.
- The output prefix is `.build/epoxy/wasm32-wasip1-threads/` with `lib/libepoxy.a`, `include/epoxy/`, `lib/pkgconfig/epoxy.pc` (`epoxy_has_glx=0`, `epoxy_has_egl=0`) and `share/licenses/epoxy-wink/`, which holds the license texts and `epoxy-wink.spdx.json`. A consumer such as Blender passes the prefix as `EPOXY_ROOT_DIR`.

## Licenses

libepoxy is MIT. Its generated dispatch derives from the Khronos `gl.xml` registry, which is Apache-2.0, so the library is `MIT AND Apache-2.0`. The patch and scripts here are MIT.

## Tests

- `tests/epoxy-wink-unit.test.ts` checks the pins, the SPDX record, the archive hygiene check (including that it rejects loader, EGL, GLX and direct `gl*` references), and that an offline rebuild from only the pinned archive and patch is byte-identical. With an empty archive directory, the offline build fails.
- `tests/epoxy_wink_test.c` runs on Wink in Chromium. It reports `epoxy_gl_version()`, checks `epoxy_has_gl_extension()` against every name the context lists through `glGetStringi`, plus three names that must be absent, draws a triangle into an FBO and checks the pixels with `glReadPixels`, then repeats the version and extension checks in an OpenGL ES context. `tests/browser-e2e.test.ts` runs it three times.

The adapter is chosen and checked by the shared `WEBGPU_E2E_ADAPTER` harness in `packages/webgpu-sdk/tests/chromium-webgpu-adapter.ts`, the same one the Wink, SDL3 and WebGPU SDK suites use. SwiftShader gives Wink OpenGL 3.2 Core, and the test requires exactly that. On a hardware adapter it requires 4.3 or newer and Blender's `GL_ARB_clip_control` and `GL_ARB_shader_draw_parameters`.

## Commands

```sh
bun run --cwd packages/epoxy-wink build
bun run --cwd packages/epoxy-wink test
bun run --cwd packages/epoxy-wink test:e2e
# Hardware adapter (Linux Vulkan or macOS Metal), with JSON receipts:
WEBGPU_E2E_ADAPTER=hardware EPOXY_WINK_RECEIPT_DIR=/path/to/receipts bun run --cwd packages/epoxy-wink test:e2e
# Run on another host from a test program built here (packages/epoxy-wink/.build/tests):
EPOXY_WINK_PREBUILT_DIR=/path/to/tests WEBGPU_E2E_ADAPTER=hardware bun run --cwd packages/epoxy-wink test:e2e
```
