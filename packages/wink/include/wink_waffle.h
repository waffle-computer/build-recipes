/* SPDX-License-Identifier: MIT */
#ifndef WINK_WAFFLE_H
#define WINK_WAFFLE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum WinkWaffleSurfaceKind {
    WINK_WAFFLE_SURFACE_DIRECT = 0u,
    WINK_WAFFLE_SURFACE_WAYLAND = 1u
} WinkWaffleSurfaceKind;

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
void wink_waffle_yield_frames(int frames);

/* Diagnostic counters and helpers for tests and windowing layers. */
void *wink_waffle_webgpu_instance(void);
uint32_t wink_waffle_webgpu_error_count(void);
void wink_waffle_reset_error_count(void);

#ifdef __cplusplus
}
#endif

#endif /* WINK_WAFFLE_H */
