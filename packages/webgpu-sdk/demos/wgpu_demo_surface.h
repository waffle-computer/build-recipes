#ifndef WGPU_DEMO_SURFACE_H
#define WGPU_DEMO_SURFACE_H

#include <webgpu/webgpu.h>

/* webgpu.h lists capability formats preferred-first; Undefined when the query fails. */
static inline WGPUTextureFormat wgpu_demo_preferred_format(WGPUSurface surface, WGPUAdapter adapter) {
    WGPUSurfaceCapabilities caps = WGPU_SURFACE_CAPABILITIES_INIT;
    WGPUTextureFormat format = WGPUTextureFormat_Undefined;
    if (wgpuSurfaceGetCapabilities(surface, adapter, &caps) == WGPUStatus_Success && caps.formatCount > 0u) {
        format = caps.formats[0];
    }
    wgpuSurfaceCapabilitiesFreeMembers(caps);
    return format;
}

#endif
