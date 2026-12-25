/* SPDX-License-Identifier: MIT */
#ifndef WINK_WAFFLE_H
#define WINK_WAFFLE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    WINK_WAFFLE_MAX_SURFACE_DIM = 4096u
};

typedef enum WinkWaffleSurfaceKind {
    WINK_WAFFLE_SURFACE_DIRECT = 0u,
    WINK_WAFFLE_SURFACE_WAYLAND = 1u
} WinkWaffleSurfaceKind;

typedef enum WinkWaffleSwapResult {
    /* The window will show the frame, or a newer one in its place. */
    WINK_WAFFLE_SWAP_OK = 0,
    WINK_WAFFLE_SWAP_NO_CANVAS = 1,
    WINK_WAFFLE_SWAP_DEVICE_LOST = 2,
    WINK_WAFFLE_SWAP_NEEDS_REBIND = 3
} WinkWaffleSwapResult;

/* Presentation format negotiated from wgpuSurfaceGetCapabilities: the
 * browser's preferred canvas format, which Wink renders into directly. */
typedef enum WinkWaffleSurfaceFormat {
    WINK_WAFFLE_SURFACE_FORMAT_NONE = 0,
    WINK_WAFFLE_SURFACE_FORMAT_BGRA8 = 1,
    WINK_WAFFLE_SURFACE_FORMAT_RGBA8 = 2
} WinkWaffleSurfaceFormat;

typedef enum WinkWaffleSurfaceHealth {
    WINK_WAFFLE_SURFACE_HEALTHY = 0,
    WINK_WAFFLE_SURFACE_NEEDS_REBIND = 1,
    WINK_WAFFLE_SURFACE_FATAL = 2,
    WINK_WAFFLE_SURFACE_DEVICE_LOST = 3
} WinkWaffleSurfaceHealth;

/* Passed via wink_surface_attribs.native_layer on Waffle (__wasi__).
 * Copied by wink_surface_create so stack-allocated descriptors are safe. */
typedef struct WinkWaffleSurfaceDesc {
    WinkWaffleSurfaceKind kind;
    void *wl_display;
    void *wl_surface;
    uint32_t surface_id;
} WinkWaffleSurfaceDesc;

/* Platform hooks invoked by Mesa/Wink on Waffle (__wasi__). */
void *wink_waffle_acquire_device(void);
void wink_waffle_begin_shutdown(void);
void wink_waffle_release_device(void);
void *wink_waffle_create_surface(const WinkWaffleSurfaceDesc *desc);
void *wink_waffle_create_wayland_surface(void *wl_display, void *wl_surface);
void *wink_waffle_create_direct_surface(uint32_t surface_id);
WinkWaffleSurfaceHealth wink_waffle_surface_health(void *surface);
/* NONE when the surface reports no capabilities or prefers a format Wink
 * cannot render into. */
WinkWaffleSurfaceFormat wink_waffle_surface_format(void *surface);
bool wink_waffle_configure_surface(
    void *device,
    void *surface,
    WinkWaffleSurfaceFormat format,
    uint32_t width,
    uint32_t height,
    bool opaque,
    bool *io_configured,
    bool *io_confirmed
);
/* Waits until the frames swapped so far were shown, for at most a second: a hidden window shows
 * none. Returns at once when the surface is gone, which the next swap reports. */
void wink_waffle_wait_shown(void *surface);
WinkWaffleSwapResult wink_waffle_swap_surface(
    void *device,
    void *surface,
    WinkWaffleSurfaceFormat format,
    void *from_texture,
    uint32_t width,
    uint32_t height,
    bool opaque,
    bool *io_configured,
    bool *io_confirmed
);
/* Waits without a time limit until the callback of this WGPUFuture ran. False when it cannot, as after the
 * instance was dropped. */
bool wink_waffle_wait(uint64_t future_id);
/* Runs the callback of this WGPUFuture if its result is there, and never waits. */
bool wink_waffle_poll(uint64_t future_id);
bool wink_waffle_map_buffer_read(
    void *buffer,
    size_t offset,
    size_t size,
    uint32_t *out_status,
    char *out_message,
    size_t out_message_cap
);
bool wink_waffle_oom_seen(void);
void *wink_waffle_create_buffer_checked(void *device, const void *desc);
void *wink_waffle_create_texture_checked(void *device, const void *desc);
void wink_waffle_yield_frames(int frames);

/* Persistent WGSL cache ($XDG_CACHE_HOME/wink/wgsl-<build id>-<caps hash>.bin).
 * Open loads it when Wink acquires its device and close forgets it when Wink
 * releases the device; persist runs when the last GL context is destroyed and
 * rewrites the file only if this process translated something since the file
 * was last read or written. */
void wink_waffle_wgsl_cache_open(uint64_t caps_hash);
void wink_waffle_wgsl_cache_close(void);
void wink_waffle_wgsl_cache_persist(void);

/* gex's in-memory WGSL cache (gex_wgpu_tint.cpp), linked into libwink.a. */
typedef enum WinkWaffleWgslStat {
    WINK_WAFFLE_WGSL_STAT_HITS = 0,
    WINK_WAFFLE_WGSL_STAT_MISSES = 1,
    WINK_WAFFLE_WGSL_STAT_LOADED = 2,
    WINK_WAFFLE_WGSL_STAT_HELD = 3,
    WINK_WAFFLE_WGSL_STAT_COUNT = 4
} WinkWaffleWgslStat;

/* Entries added, or -1 when gex refuses the blob (other build, bad magic or framing). */
int gex_wgsl_cache_load(const uint8_t *blob, uint32_t len);
uint8_t *gex_wgsl_cache_dump(int only_fresh, uint32_t *len_out);
/* out[WINK_WAFFLE_WGSL_STAT_COUNT], indexed by WinkWaffleWgslStat; counts are per process. */
void gex_wgsl_cache_stats(uint32_t *out);

/* Diagnostic counters and helpers for tests and windowing layers. */
void *wink_waffle_webgpu_instance(void);
uint32_t wink_waffle_webgpu_error_count(void);
void wink_waffle_reset_error_count(void);
int wink_waffle_unexpected_device_lost(void);
void wink_waffle_reset_device_lost(void);
void wink_waffle_handle_device_lost(uint32_t reason, const char *message, size_t message_len);
uint32_t wink_waffle_live_map_waits(void);
void wink_waffle_shutdown_instance(void);

#ifdef __cplusplus
}
#endif

#endif /* WINK_WAFFLE_H */
