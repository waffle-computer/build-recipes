# `@waffle-os/webgpu-sdk`

C11 `webgpu.h` guest client (`libwaffle-webgpu.a`) and optional private-queue Wayland `waffle_webgpu_v1` surface bridge (`libwaffle-webgpu-wayland.a`) targeting `wasm32-wasip1` and `wasm32-wasip1-threads`.

## Architecture

- **`libwaffle-webgpu.a`** (`src/`):
  - `connection.c`: lazy `runtime_gpu.open`, single connection-ordered publication buffer (1 MiB auto-flush, chunked `> 8 MiB` `writeBuffer`, tiled `> 8 MiB` `writeTexture`), 16,384-slot generational handle table with root `(1, 1)` exempt from wire `0x1000 release`.
  - `futures.c`: decoupled 64-slot wire in-flight token table vs. growable 64-bit `WGPUFuture` table, `WaitAnyOnly` / `AllowProcessEvents` / `AllowSpontaneous`, `TimedWaitAny` + `timedWaitAnyMaxCount` enforcement (`timeoutNS > 0`), repeating `uncaptured-error` (suppressed after device loss), device-generation-scoped `device-lost`, and global settlement on connection close.
  - `payload_queue.c` & `buffer.c`: single connection-wide payload-producer FIFO queue (`<= 1` wire payload op in flight across `buffer.map_async` `<= 512 KiB` slices, `shader_module.get_compilation_info`, and metadata queries), null-payload fast release, full-sized discard drain on late cancellations, logical `PENDING -> MAPPED -> UNMAPPED` lifetime across 8-byte-aligned slices, internal refcount protection on non-final `Release`, `mappedAtCreation` + `0x1003` unmap writes, and `> 512 KiB` `MAP_WRITE` rejection.
  - `encoder.c`: encoder-local command recording with strong dependency & pass-wrapper retention until `Finish` publishes `0x1001` / `0x1002`, post-publish `0x1000` release, and local handle reclamation for dropped unfinished encoders.
  - `surface.c`: direct-grant `WGPUSurfaceSourceWaffle` (`sType = 4096`) and optional Wayland bridge hook (`WGPUSurfaceSourceWaylandSurface`), immediate release of unusable handles on non-success acquire, non-blocking per-surface `Timeout` backpressure for FIFO (`awaiting_credit` cleared on `frame-credit`), mailbox presentation, where a new frame replaces the one that waits, and acquire holds back a program whose compositor has four of its buffers, or whose surface refuses frames because too many are unfinished, for up to a second before it answers `Timeout`, `waffle_wgpu_surface_wait_shown` to pace a program by the frames shown, and frame-texture retention across `wgpuSurfacePresent`.
  - `objects_instance.c` & `objects_resources.c`: `webgpu.h` instance, adapter, device, queue, pipeline, texture, sampler, bind-group, query-set, and shader-module APIs.
- **`libwaffle-webgpu-wayland.a`** (`src/wayland/wayland_surface.c`):
  - Private `wl_event_queue` bridge generated from pinned `waffle-webgpu-v1.xml` (`sources.lock.json`) and packaged `@waffle-os/runtime` Wayland SDK inputs.
  - Headless/direct-grant binaries linking only `libwaffle-webgpu.a` never pull in `libwayland-client.a`.
- **Wayland SDK** (`scripts/build-wayland-sdk.ts`): the one copy of the Wayland client stack every Waffle Wayland program links (SDL3 today, Blender's GHOST next).
  - Pins come from the packaged `@waffle-os/runtime` `tooling/program/wayland-sdk/sources.json`: `wayland`, `wayland-protocols`, and `libxkbcommon`.
  - Builds a native `wayland-scanner`, the core, `xdg-shell`, and `waffle_webgpu_v1` client protocols, and per-target `libwayland-client.a`, `libwayland-cursor.a`, `libxkbcommon.a`, and `libffi.a`.
  - Writes `wayland-client.pc`, `wayland-cursor.pc`, and `xkbcommon.pc` under `.build/wayland-sdk/<target>/pkgconfig` for CMake and Meson consumers.
  - Each target's archives are reused while an exact-input key (upstream pins, packaged runtime inputs, sysroot, flags, and this script) is unchanged. `WAFFLE_UPSTREAM_ARCHIVE_DIR` switches to strict offline mode, which fails before any download or compile when a pinned archive is missing or corrupt.

## Callback and connection lifetime

`WaitAnyOnly` delivers completed work in `wgpuInstanceWaitAny`. `AllowProcessEvents` also permits delivery in `wgpuInstanceProcessEvents`. Only `AllowSpontaneous` permits delivery on the dispatcher thread during normal operation.

When you drop the last instance reference, `wgpuInstanceRelease` cancels all future callbacks the SDK has yet to claim for delivery. The releasing thread calls them with `CallbackCancelled` before returning, even when they span multiple batches. A child handle can outlive the instance. Synchronous operations on it still work, and new asynchronous requests receive cancellation on the calling thread.

The last handle release discards unclaimed errors for lost devices, flushes pending commands and closes the runtime connection before returning. You can open another connection immediately. In a threaded guest, the releasing thread also joins the dispatcher unless the dispatcher is delivering callbacks.

A spontaneous callback already in progress might need a lock held by the releasing thread. In that case the dispatcher finishes its batch and exits on its own. This also lets a callback release the last handle without joining itself. Keep userdata for spontaneous callbacks alive until they finish, even if the last release has returned.

## Commands

```sh
bun run --cwd packages/webgpu-sdk build
bun run --cwd packages/webgpu-sdk build:wayland-sdk
bun run --cwd packages/webgpu-sdk test
bun run --cwd packages/webgpu-sdk test:e2e
bun run --cwd packages/webgpu-sdk typecheck
```
