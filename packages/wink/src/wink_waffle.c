/* SPDX-License-Identifier: MIT */
/*
 * Waffle platform backend for Wink (replaces library_wink.js on wasm32-wasip1).
 * Uses libwaffle-webgpu.a directly with TimedWaitAny blocking waits, adapter
 * feature intersection, adapter-clamped limits, and Wayland/direct surfaces.
 */
#include "wink_waffle.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"

/* Defined by wink.c. */
extern void wink_set_device_lost(void);

enum {
    WINK_WAFFLE_TIMED_WAIT_MAX = 16u,
    WINK_WAFFLE_MAX_LOGGED_ERRORS = 32u,
    WINK_WAFFLE_LIMIT_UNIFORM_BUFFERS_STAGE = 16u,
    WINK_WAFFLE_LIMIT_INTER_STAGE_VARS = 32u,
    WINK_WAFFLE_LIMIT_VERTEX_ATTRIBS = 32u,
    WINK_WAFFLE_LIMIT_STORAGE_BUFFERS_STAGE = 24u,
    WINK_WAFFLE_LIMIT_STORAGE_TEXTURES_STAGE = 8u,
    WINK_WAFFLE_LIMIT_DYNAMIC_UBOS = 32u,
    WINK_WAFFLE_LIMIT_DYNAMIC_SSBOS = 16u,
    WINK_WAFFLE_LIMIT_SAMPLED_TEXTURES_STAGE = 56u,
    WINK_WAFFLE_LIMIT_SAMPLERS_STAGE = 32u,
    WINK_WAFFLE_LIMIT_COLOR_BYTES_SAMPLE = 128u,
    WINK_WAFFLE_LIMIT_COMPUTE_INVOCATIONS = 1024u,
    WINK_WAFFLE_LIMIT_COMPUTE_WG_X = 1024u,
    WINK_WAFFLE_LIMIT_COMPUTE_WG_Y = 1024u,
    WINK_WAFFLE_LIMIT_COMPUTE_WG_Z = 64u,
    WINK_WAFFLE_LIMIT_COMPUTE_WG_STORAGE = 65536u,
    WINK_WAFFLE_LIMIT_TEX_1D = 16384u,
    WINK_WAFFLE_LIMIT_TEX_2D = 16384u,
    WINK_WAFFLE_LIMIT_TEX_3D = 2048u,
    WINK_WAFFLE_LIMIT_TEX_LAYERS = 2048u,
    WINK_WAFFLE_LIMIT_MIN_UBO_ALIGN = 32u,
    WINK_WAFFLE_LIMIT_MIN_SSBO_ALIGN = 32u
};

/* Desired feature list matching upstream library_wink.js:114-124. */
static const WGPUFeatureName k_desired_features[] = {
    WGPUFeatureName_TextureCompressionBC,
    WGPUFeatureName_TextureCompressionBCSliced3D,
    WGPUFeatureName_TextureCompressionETC2,
    WGPUFeatureName_TextureCompressionASTC,
    WGPUFeatureName_TextureCompressionASTCSliced3D,
    WGPUFeatureName_Depth32FloatStencil8,
    WGPUFeatureName_RG11B10UfloatRenderable,
    WGPUFeatureName_DepthClipControl,
    WGPUFeatureName_Float32Filterable,
    WGPUFeatureName_Float32Blendable,
    WGPUFeatureName_ClipDistances,
    WGPUFeatureName_DualSourceBlending,
    WGPUFeatureName_TimestampQuery,
    WGPUFeatureName_IndirectFirstInstance,
    WGPUFeatureName_TextureFormatsTier1,
    WGPUFeatureName_TextureFormatsTier2
};

enum {
    WINK_WAFFLE_DESIRED_FEATURE_COUNT =
        (unsigned)(sizeof(k_desired_features) / sizeof(k_desired_features[0]))
};

typedef struct AdapterReply {
    WGPURequestAdapterStatus status;
    WGPUAdapter adapter;
} AdapterReply;

typedef struct DeviceReply {
    WGPURequestDeviceStatus status;
    WGPUDevice device;
} DeviceReply;

static WGPUInstance g_waffle_instance = NULL;
static WGPUAdapter g_waffle_adapter = NULL;
static uint32_t g_waffle_error_count = 0u;
static bool g_waffle_shutting_down = false;
static bool g_waffle_atexit_registered = false;

static void wink_waffle_atexit(void) {
    g_waffle_shutting_down = true;
    if (g_waffle_instance != NULL) {
        wgpuInstanceProcessEvents(g_waffle_instance);
    }
    if (g_waffle_adapter != NULL) {
        wgpuAdapterRelease(g_waffle_adapter);
        g_waffle_adapter = NULL;
    }
    if (g_waffle_instance != NULL) {
        wgpuInstanceRelease(g_waffle_instance);
        g_waffle_instance = NULL;
    }
}

static const char k_unknown_message[] = "unknown";

static int string_view_len(WGPUStringView message) {
    if (message.data == NULL) return (int)(sizeof(k_unknown_message) - 1u);
    if (message.length == WGPU_STRLEN) {
        size_t len = strlen(message.data);
        return (len > 0u) ? (int)len : (int)(sizeof(k_unknown_message) - 1u);
    }
    if (message.length == 0u) return (int)(sizeof(k_unknown_message) - 1u);
    return (int)message.length;
}

static const char *string_view_text(WGPUStringView message) {
    if (message.data == NULL) return k_unknown_message;
    if (message.length == WGPU_STRLEN) {
        return (message.data[0] != '\0') ? message.data : k_unknown_message;
    }
    return (message.length > 0u) ? message.data : k_unknown_message;
}

static void on_adapter_ready(
    WGPURequestAdapterStatus status,
    WGPUAdapter adapter,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)userdata2;
    AdapterReply *out = (AdapterReply *)userdata1;
    out->status = status;
    out->adapter = adapter;
    if (status != WGPURequestAdapterStatus_Success) {
        fprintf(
            stderr,
            "wink: adapter request failed: %.*s\n",
            string_view_len(message),
            string_view_text(message)
        );
    }
}

static void on_device_ready(
    WGPURequestDeviceStatus status,
    WGPUDevice device,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)userdata2;
    DeviceReply *out = (DeviceReply *)userdata1;
    out->status = status;
    out->device = device;
    if (status != WGPURequestDeviceStatus_Success) {
        fprintf(
            stderr,
            "wink: device request failed: %.*s\n",
            string_view_len(message),
            string_view_text(message)
        );
    }
}

static void on_device_lost(
    WGPUDevice const *device,
    WGPUDeviceLostReason reason,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)device;
    (void)userdata1;
    (void)userdata2;
    if (g_waffle_shutting_down && reason == WGPUDeviceLostReason_Destroyed) return;
    wink_set_device_lost();
    fprintf(
        stderr,
        "wink: WebGPU device lost (reason=%u): %.*s\n",
        (unsigned)reason,
        string_view_len(message),
        string_view_text(message)
    );
}

static void on_uncaptured_error(
    WGPUDevice const *device,
    WGPUErrorType type,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)device;
    (void)userdata1;
    (void)userdata2;
    uint32_t seen = g_waffle_error_count;
    g_waffle_error_count += 1u;
    if (seen >= WINK_WAFFLE_MAX_LOGGED_ERRORS) return;
    fprintf(
        stderr,
        "wink: WebGPU error (type=%u): %.*s\n",
        (unsigned)type,
        string_view_len(message),
        string_view_text(message)
    );
}

static bool ensure_instance(void) {
    if (g_waffle_instance != NULL) return true;
    WGPUInstanceFeatureName feat = WGPUInstanceFeatureName_TimedWaitAny;
    WGPUInstanceLimits limits = WGPU_INSTANCE_LIMITS_INIT;
    limits.timedWaitAnyMaxCount = WINK_WAFFLE_TIMED_WAIT_MAX;
    WGPUInstanceDescriptor desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    desc.requiredFeatureCount = 1u;
    desc.requiredFeatures = &feat;
    desc.requiredLimits = &limits;
    g_waffle_instance = wgpuCreateInstance(&desc);
    if (g_waffle_instance != NULL && !g_waffle_atexit_registered) {
        g_waffle_atexit_registered = true;
        atexit(wink_waffle_atexit);
    }
    return g_waffle_instance != NULL;
}

bool wink_waffle_wait_future(WGPUFuture future) {
    if (g_waffle_instance == NULL || future.id == 0u) return false;
    WGPUFutureWaitInfo wait_info = WGPU_FUTURE_WAIT_INFO_INIT;
    wait_info.future = future;
    WGPUWaitStatus status = wgpuInstanceWaitAny(g_waffle_instance, 1u, &wait_info, UINT64_MAX);
    return status == WGPUWaitStatus_Success && wait_info.completed != 0u;
}

static bool feature_in_list(const WGPUSupportedFeatures *supported, WGPUFeatureName needle) {
    for (size_t i = 0u; i < supported->featureCount; ++i) {
        if (supported->features[i] == needle) return true;
    }
    return false;
}

static size_t intersect_adapter_features(
    WGPUAdapter adapter,
    WGPUFeatureName *out_features,
    size_t max_features
) {
    WGPUSupportedFeatures supported = WGPU_SUPPORTED_FEATURES_INIT;
    wgpuAdapterGetFeatures(adapter, &supported);
    size_t count = 0u;
    for (size_t i = 0u; i < WINK_WAFFLE_DESIRED_FEATURE_COUNT && count < max_features; ++i) {
        WGPUFeatureName feat = k_desired_features[i];
        if (!feature_in_list(&supported, feat)) continue;
        out_features[count++] = feat;
    }
    wgpuSupportedFeaturesFreeMembers(supported);
    return count;
}

static uint32_t clamp_limit_up_u32(uint32_t have, uint32_t want) {
    if (have == WGPU_LIMIT_U32_UNDEFINED) return WGPU_LIMIT_U32_UNDEFINED;
    return (have < want) ? have : want;
}

static uint32_t clamp_limit_down_u32(uint32_t have, uint32_t want) {
    if (have == WGPU_LIMIT_U32_UNDEFINED) return WGPU_LIMIT_U32_UNDEFINED;
    return (have > want) ? have : want;
}

static void build_clamped_limits(WGPUAdapter adapter, WGPULimits *out_limits) {
    *out_limits = (WGPULimits)WGPU_LIMITS_INIT;
    WGPULimits have = WGPU_LIMITS_INIT;
    if (wgpuAdapterGetLimits(adapter, &have) != WGPUStatus_Success) return;

    out_limits->maxUniformBuffersPerShaderStage =
        clamp_limit_up_u32(have.maxUniformBuffersPerShaderStage, WINK_WAFFLE_LIMIT_UNIFORM_BUFFERS_STAGE);
    out_limits->maxInterStageShaderVariables =
        clamp_limit_up_u32(have.maxInterStageShaderVariables, WINK_WAFFLE_LIMIT_INTER_STAGE_VARS);
    out_limits->maxVertexAttributes =
        clamp_limit_up_u32(have.maxVertexAttributes, WINK_WAFFLE_LIMIT_VERTEX_ATTRIBS);
    out_limits->maxStorageBuffersPerShaderStage =
        clamp_limit_up_u32(have.maxStorageBuffersPerShaderStage, WINK_WAFFLE_LIMIT_STORAGE_BUFFERS_STAGE);
    out_limits->maxStorageTexturesPerShaderStage =
        clamp_limit_up_u32(have.maxStorageTexturesPerShaderStage, WINK_WAFFLE_LIMIT_STORAGE_TEXTURES_STAGE);
    out_limits->maxDynamicUniformBuffersPerPipelineLayout =
        clamp_limit_up_u32(have.maxDynamicUniformBuffersPerPipelineLayout, WINK_WAFFLE_LIMIT_DYNAMIC_UBOS);
    out_limits->maxDynamicStorageBuffersPerPipelineLayout =
        clamp_limit_up_u32(have.maxDynamicStorageBuffersPerPipelineLayout, WINK_WAFFLE_LIMIT_DYNAMIC_SSBOS);
    out_limits->maxSampledTexturesPerShaderStage =
        clamp_limit_up_u32(have.maxSampledTexturesPerShaderStage, WINK_WAFFLE_LIMIT_SAMPLED_TEXTURES_STAGE);
    out_limits->maxSamplersPerShaderStage =
        clamp_limit_up_u32(have.maxSamplersPerShaderStage, WINK_WAFFLE_LIMIT_SAMPLERS_STAGE);
    out_limits->maxColorAttachmentBytesPerSample =
        clamp_limit_up_u32(have.maxColorAttachmentBytesPerSample, WINK_WAFFLE_LIMIT_COLOR_BYTES_SAMPLE);
    out_limits->maxComputeInvocationsPerWorkgroup =
        clamp_limit_up_u32(have.maxComputeInvocationsPerWorkgroup, WINK_WAFFLE_LIMIT_COMPUTE_INVOCATIONS);
    out_limits->maxComputeWorkgroupSizeX =
        clamp_limit_up_u32(have.maxComputeWorkgroupSizeX, WINK_WAFFLE_LIMIT_COMPUTE_WG_X);
    out_limits->maxComputeWorkgroupSizeY =
        clamp_limit_up_u32(have.maxComputeWorkgroupSizeY, WINK_WAFFLE_LIMIT_COMPUTE_WG_Y);
    out_limits->maxComputeWorkgroupSizeZ =
        clamp_limit_up_u32(have.maxComputeWorkgroupSizeZ, WINK_WAFFLE_LIMIT_COMPUTE_WG_Z);
    out_limits->maxComputeWorkgroupStorageSize =
        clamp_limit_up_u32(have.maxComputeWorkgroupStorageSize, WINK_WAFFLE_LIMIT_COMPUTE_WG_STORAGE);
    out_limits->maxTextureDimension1D =
        clamp_limit_up_u32(have.maxTextureDimension1D, WINK_WAFFLE_LIMIT_TEX_1D);
    out_limits->maxTextureDimension2D =
        clamp_limit_up_u32(have.maxTextureDimension2D, WINK_WAFFLE_LIMIT_TEX_2D);
    out_limits->maxTextureDimension3D =
        clamp_limit_up_u32(have.maxTextureDimension3D, WINK_WAFFLE_LIMIT_TEX_3D);
    out_limits->maxTextureArrayLayers =
        clamp_limit_up_u32(have.maxTextureArrayLayers, WINK_WAFFLE_LIMIT_TEX_LAYERS);
    out_limits->minUniformBufferOffsetAlignment =
        clamp_limit_down_u32(have.minUniformBufferOffsetAlignment, WINK_WAFFLE_LIMIT_MIN_UBO_ALIGN);
    out_limits->minStorageBufferOffsetAlignment =
        clamp_limit_down_u32(have.minStorageBufferOffsetAlignment, WINK_WAFFLE_LIMIT_MIN_SSBO_ALIGN);
}

void *wink_waffle_acquire_device(void) {
    g_waffle_shutting_down = false;
    if (!ensure_instance()) {
        fprintf(stderr, "wink: wgpuCreateInstance failed\n");
        return NULL;
    }

    WGPURequestAdapterOptions adapter_opts = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    adapter_opts.powerPreference = WGPUPowerPreference_HighPerformance;
    AdapterReply adapter_reply = { WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo adapter_cb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    adapter_cb.mode = WGPUCallbackMode_WaitAnyOnly;
    adapter_cb.callback = on_adapter_ready;
    adapter_cb.userdata1 = &adapter_reply;

    WGPUFuture adapter_future = wgpuInstanceRequestAdapter(g_waffle_instance, &adapter_opts, adapter_cb);
    if (!wink_waffle_wait_future(adapter_future)
        || adapter_reply.status != WGPURequestAdapterStatus_Success
        || adapter_reply.adapter == NULL) {
        if (adapter_reply.adapter != NULL) {
            wgpuAdapterRelease(adapter_reply.adapter);
        }
        return NULL;
    }

    if (g_waffle_adapter != NULL) {
        wgpuAdapterRelease(g_waffle_adapter);
    }
    g_waffle_adapter = adapter_reply.adapter;

    WGPUFeatureName required_features[WINK_WAFFLE_DESIRED_FEATURE_COUNT];
    size_t feature_count = intersect_adapter_features(
        g_waffle_adapter, required_features, WINK_WAFFLE_DESIRED_FEATURE_COUNT
    );
    WGPULimits required_limits;
    build_clamped_limits(g_waffle_adapter, &required_limits);

    WGPUDeviceDescriptor dev_desc = WGPU_DEVICE_DESCRIPTOR_INIT;
    dev_desc.requiredFeatureCount = feature_count;
    dev_desc.requiredFeatures = (feature_count > 0u) ? required_features : NULL;
    dev_desc.requiredLimits = &required_limits;
    dev_desc.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowSpontaneous;
    dev_desc.deviceLostCallbackInfo.callback = on_device_lost;
    dev_desc.uncapturedErrorCallbackInfo.callback = on_uncaptured_error;

    DeviceReply dev_reply = { WGPURequestDeviceStatus_Error, NULL };
    WGPURequestDeviceCallbackInfo dev_cb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dev_cb.mode = WGPUCallbackMode_WaitAnyOnly;
    dev_cb.callback = on_device_ready;
    dev_cb.userdata1 = &dev_reply;

    WGPUFuture dev_future = wgpuAdapterRequestDevice(g_waffle_adapter, &dev_desc, dev_cb);
    if (!wink_waffle_wait_future(dev_future)
        || dev_reply.status != WGPURequestDeviceStatus_Success
        || dev_reply.device == NULL) {
        if (dev_reply.device != NULL) {
            wgpuDeviceRelease(dev_reply.device);
        }
        wgpuAdapterRelease(g_waffle_adapter);
        g_waffle_adapter = NULL;
        return NULL;
    }
    return dev_reply.device;
}

void wink_waffle_begin_shutdown(void) {
    g_waffle_shutting_down = true;
}

void wink_waffle_release_device(void) {
    g_waffle_shutting_down = true;
    if (g_waffle_instance != NULL) {
        wgpuInstanceProcessEvents(g_waffle_instance);
    }
    if (g_waffle_adapter != NULL) {
        wgpuAdapterRelease(g_waffle_adapter);
        g_waffle_adapter = NULL;
    }
    /* Keep the process-wide WGPUInstance alive across wink_shutdown()/wink_init()
     * cycles so primary graphics sessions reuse their single runtime_gpu connection;
     * wink_waffle_atexit() releases g_waffle_instance cleanly on process exit. */
}

void *wink_waffle_create_wayland_surface(void *wl_display, void *wl_surface) {
    if (wl_display == NULL || wl_surface == NULL) return NULL;
    if (!ensure_instance()) return NULL;
    WGPUSurfaceSourceWaylandSurface wl_src = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
    wl_src.display = wl_display;
    wl_src.surface = wl_surface;
    WGPUSurfaceDescriptor desc = WGPU_SURFACE_DESCRIPTOR_INIT;
    desc.nextInChain = &wl_src.chain;
    return wgpuInstanceCreateSurface(g_waffle_instance, &desc);
}

void *wink_waffle_create_direct_surface(uint32_t surface_id) {
    if (!ensure_instance()) return NULL;
    WGPUSurfaceSourceWaffle direct_src;
    direct_src.chain.next = NULL;
    direct_src.chain.sType = (WGPUSType)WAFFLE_GPU_SURFACE_SOURCE_WAFFLE;
    direct_src.surfaceId = surface_id;
    WGPUSurfaceDescriptor desc = WGPU_SURFACE_DESCRIPTOR_INIT;
    desc.nextInChain = &direct_src.chain;
    return wgpuInstanceCreateSurface(g_waffle_instance, &desc);
}

void *wink_waffle_create_surface(const WinkWaffleSurfaceDesc *desc) {
    if (desc != NULL && desc->kind == WINK_WAFFLE_SURFACE_WAYLAND) {
        return wink_waffle_create_wayland_surface(desc->wl_display, desc->wl_surface);
    }
    if (desc != NULL && desc->kind != WINK_WAFFLE_SURFACE_DIRECT) {
        return NULL;
    }
    uint32_t surface_id = (desc != NULL) ? desc->surface_id : 0u;
    return wink_waffle_create_direct_surface(surface_id);
}

void wink_waffle_yield_frames(int frames) {
    (void)frames;
    if (g_waffle_instance != NULL) {
        wgpuInstanceProcessEvents(g_waffle_instance);
    }
}

void *wink_waffle_webgpu_instance(void) {
    return g_waffle_instance;
}

uint32_t wink_waffle_webgpu_error_count(void) {
    return g_waffle_error_count;
}

void wink_waffle_reset_error_count(void) {
    g_waffle_error_count = 0u;
}
