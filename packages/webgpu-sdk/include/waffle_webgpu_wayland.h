#ifndef WAFFLE_WEBGPU_WAYLAND_H
#define WAFFLE_WEBGPU_WAYLAND_H

#include "waffle_webgpu.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Registers libwaffle-webgpu-wayland.a's private-queue waffle_webgpu_v1 bridge
 * with libwaffle-webgpu.a so WGPUSType_SurfaceSourceWaylandSurface works in
 * wgpuInstanceCreateSurface. Safe to call multiple times.
 */
void waffle_wgpu_wayland_init(void);

#ifdef __cplusplus
}
#endif

#endif /* WAFFLE_WEBGPU_WAYLAND_H */
