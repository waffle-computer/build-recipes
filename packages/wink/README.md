# `@waffle-os/wink`

Static `wasm32-wasip1` OpenGL / OpenGL ES over WebGPU libraries (`libwink.a` + `libwink_tint.a`) and Wayland verification demos built from pinned commits of [`waffle-computer/mesa-waffle`](https://github.com/waffle-computer/mesa-waffle) and Dawn Tint.

## Layout

- `sources.lock.json`: pinned revisions, archives and license texts of `mesa-waffle`, Dawn Tint, Abseil, `SPIRV-Tools` and `SPIRV-Headers`, and the list of Tint patches.
- `patches/tint/`: Dawn Tint WASI build, `texture-formats-tier1` AST reader, optional SPIR-V validation, and a reader that renames what WGSL keeps for itself.
- `include/wink_waffle.h` & `src/wink_waffle.c`: Waffle platform backend over `libwaffle-webgpu.a` (zero JS glue, zero Emscripten/JSPI imports, adapter feature intersection and limit clamping, Wayland + direct-grant surface binding).
- `src/wink_wgsl_cache.c`: the persistent WGSL cache file (below).
- `include/wink_mip_centre.h` & `src/wink_mip_centre.c`: measures where the driver blends two mip levels when anisotropic filtering is on (below).
- `demos/`:
  - `wink_smoke_waffle.c`: Runs the Mesa-Wink smoke suite with pixel checks for a depth texture sampled by the vertex shader alone and by both graphics stages, for drawing with more binding layouts than a small cache holds, for persistently mapped buffers that sharing contexts map, unmap, write, draw from and delete, for a fragment shader that only loads one image and only stores another, for thousands of draws that bind the same images, for drawing to a float texture through a 16-bit normalized view, for sampling textures through views whose format swaps a 16-bit normalized format with another of the same size, for reading a texture straight after uploading it and another one, for draws in one batch that store to images of different sizes, and for compute pipelines that a program makes once.
  - `wink_gears.c`: animated 3D Mesa gears on GLES 3.0 (`#version 300 es`) inside a Wayland `xdg_toplevel` window with live shrink + regrow resize rebinding.
  - `wink_gl33_scene.c`: OpenGL 3.2 Core (`#version 150 core`) 3D lit scene + offscreen RGBA8 FBO + `GL_R32UI` integer object-ID picking via `glReadPixels` + Wayland presentation.
- `tests/wink_last_frame_test.c`: swaps a given number of frames and then nothing, for the browser test that looks at what a visible, hidden, closed or lost window shows.
- `tests/wink_blender_caps.c`: `wink-blender-caps`, which answers whether Blender 5.2.6's OpenGL backend starts on the current WebGPU device. It repeats GHOST's core 4.6 to 4.3 context requests and the four `GLBackend::platform_init` checks (GL ≥ 4.3, ≥ 12 SSBO bindings, `GL_ARB_shader_draw_parameters`, `GL_ARB_clip_control`). It then prints one `WINK_BLENDER_CAPS` JSON receipt with the adapter, its limits, the GL versions Wink offers, the WebGPU caps that hold GL below 4.3, and each check's result. Exit code 0 means Blender would start; 3 means it would refuse.

## Changing Mesa

Mesa's source comes from the `waffle` branch of [`waffle-computer/mesa-waffle`](https://github.com/waffle-computer/mesa-waffle), a fork of [`MercuryWorkshop/mesa-wink`](https://github.com/MercuryWorkshop/mesa-wink). Each change is a commit there. They cover the WASI build, Waffle's window surfaces, the WGSL cache and fixes to the WebGPU driver. To see them all, compare the pinned commit with upstream commit `83a665eef4d10496044cdcc35fa69aa0b375e56e`.

To try a commit before it is pushed, have it in a local clone at `/work/projects/mesa-waffle`, change only `mesaWink.revision` in `sources.lock.json`, and build with `WAFFLE_UPSTREAM_ARCHIVE_DIR` unset. The build reads the commit from the clone.

To pin it, push it to the fork and download `https://github.com/waffle-computer/mesa-waffle/archive/<revision>.tar.gz`. Then set `mesaWink.archive` to that URL, `mesaWink.archiveSha256` to the download's SHA-256, and `graphicsArchiveBytes.mesaWink` in `packages/blender/sources.lock.json` to its size in bytes. Offline builds read the archive, and they stop if it is not of the pinned `revision`. They need `git` on `PATH` to read the commit id in it.

## Shared buffers

When two contexts share a buffer, submitting one context leaves the other context's recorded draws in order. Before a synchronized map, Wink submits other contexts' pending writes to that buffer. The mapping then starts with the updated bytes. It can preserve an untouched word and still let the program write its old value back.

[OpenGL 4.6, section 6.3](https://registry.khronos.org/OpenGL/specs/gl/glspec46.core.pdf#page=96) leaves the results undefined when an unsynchronized mapping overlaps pending operations. Wink preserves one ordering rule within a single context. If a draw reads one word, an update changes it, and an unsynchronized map writes a different word, the draw still sees the original value.

## Swapping frames

A swap that returns `WINK_OK` has handed its frame to the window. The frame is shown, or a newer one replaces it before its turn comes. No frame is dropped on its own, so the last one a program draws always stays in the window.

- With a swap interval of 1 or more, a swap first waits until the frames before it were shown. The wait ends after one second, because a hidden page shows nothing. A program in a hidden window therefore runs at about one frame a second and can still handle its Wayland events between swaps. Mesa on native Wayland waits there without a limit.
- With interval 0 or an unpaced surface, a swap does not wait for the window to show the previous frame.
- When the compositor holds four buffers, Wink waits up to one second for a release, then tries to get the next frame even if all four are still busy. If the runtime refuses the frame because 64 earlier frames are unfinished, Wink retries within that same second. If it still cannot get a frame, the swap returns `WINK_ERROR_NO_CANVAS` and leaves earlier frames queued.
- If the Wayland socket is full after a commit, the swap waits up to one second to flush it. A timeout returns `WINK_ERROR_NO_CANVAS`. Wayland still owns the queued commit, so it can reach the window later.
- When the window is gone, the swap returns `WINK_ERROR_NO_CANVAS`.

Windows need `@waffle-os/runtime` 0.0.206 or later, the first version where a new frame can replace one that waits. On an earlier one, every swap fails with `WINK_ERROR_NO_CANVAS`. `waffleHostInterface` is 8 on both sides of that change, so checking it does not help.

## Mip levels with anisotropic filtering

OpenGL blends two mip levels half and half in the middle between them. With an anisotropy limit above 1, some drivers narrow that blend in WebGPU and move it to one side. An NVIDIA RTX card moves it by up to a quarter level.

Wink draws one small target at startup, reads where the middle is for each limit from 2 to 16, and adds the difference to the LOD of samples in every shader stage. Wink never looks at the vendor. If the readings do not agree with each other, or if anything fails, the difference is 0 and the shaders stay as they were.

- Wink submits the draw when it starts and does not wait. The result is read, with one wait, for the first sampler that has an anisotropy limit above 1, linear filters for minification, magnification and mip levels, and no comparison. On an RTX card and an M1 the submit took 0.2 to 3 ms and the read 0.6 to 5 ms with an idle GPU; a busy one finishes its queue first. A program without such a sampler never reads the result. Its first GPU work still queues behind the small draw, and it holds a 408 KiB GPU buffer.
- Samples with explicit gradients are corrected at limits 2 and 3. WGSL can only scale their derivatives, and above 3 that was further from native OpenGL than no correction.
- Shadow samplers and depth textures read as colour are not corrected. A border colour uses a filter in the shader that already blends in the middle. A texture with one level has no blend, so it stays as it is too.
- `GEX_WGPU_MIP_CENTRE=<n>` sets the difference to n/256 of a level instead of measuring it. 0 turns the correction off.

## WGSL cache

Tint's SPIR-V to WGSL translation is most of a shader compile. gex keeps its answers in memory, and every Wink program on Waffle keeps them across runs in `$XDG_CACHE_HOME/wink/wgsl-<build id>-<caps hash>.bin` (`$HOME/.cache` when `XDG_CACHE_HOME` is unset or relative; no cache without `HOME`).

- The build id is a hash of every Tint and Mesa pin and every Tint patch, computed by `scripts/build-wink.ts`. gex embeds the same id in each blob and refuses blobs from any other build.
- The caps hash covers the device's WebGPU limits and the features Wink enabled.
- The file is loaded when Wink acquires its device. When the last GL context is destroyed, it is rewritten only if this process translated something since it was read: a full dump of gex's cache, written to a temp file and renamed over the old one.
- A missing, refused or unreadable file, a symlink, or a file over twice gex's WGSL budget is ignored and replaced on the next write. Two programs writing at once each install a complete file; the last one wins.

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
