/* SPDX-License-Identifier: MIT */
/*
 * Waffle platform backend for Wink (replaces library_wink.js on wasm32-wasip1).
 * Uses libwaffle-webgpu.a directly with TimedWaitAny blocking waits, adapter
 * feature intersection, adapter-clamped limits, heap-owned wait callback
 * storage, checked surface copy/submit/present, and Wayland/direct surfaces.
 */
#include "wink_waffle.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"

/* Defined by wink.c. */
extern void wink_set_device_lost(void);
extern int wink_device_lost(void);

enum {
    WINK_WAFFLE_TIMED_WAIT_MAX = 16u,
    WINK_WAFFLE_MAX_LOGGED_ERRORS = 32u,
    WINK_WAFFLE_WAIT_INITIAL_REFS = 2u,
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

typedef struct AdapterWait {
    uint32_t refs;
    bool abandoned;
    bool done;
    WGPURequestAdapterStatus status;
    WGPUAdapter adapter;
} AdapterWait;

typedef struct DeviceWait {
    uint32_t refs;
    bool abandoned;
    bool done;
    WGPURequestDeviceStatus status;
    WGPUDevice device;
} DeviceWait;

typedef struct WinkWaffleMapWait {
    uint32_t refs;
    WGPUMapAsyncStatus status;
    bool done;
    char message[128];
} WinkWaffleMapWait;

static WGPUInstance g_waffle_instance = NULL;
static WGPUAdapter g_waffle_adapter = NULL;
static uint32_t g_waffle_error_count = 0u;
static uint32_t g_waffle_live_map_waits = 0u;
static bool g_waffle_shutting_down = false;
static bool g_waffle_unexpected_device_lost = false;
static bool g_waffle_atexit_registered = false;

void wink_waffle_shutdown_instance(void) {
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

static void wink_waffle_atexit(void) {
    wink_waffle_shutdown_instance();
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

static void adapter_wait_release(AdapterWait *wait) {
    if (wait == NULL) return;
    wait->refs -= 1u;
    if (wait->refs == 0u) {
        if (wait->adapter != NULL) {
            wgpuAdapterRelease(wait->adapter);
        }
        free(wait);
    }
}

static void device_wait_release(DeviceWait *wait) {
    if (wait == NULL) return;
    wait->refs -= 1u;
    if (wait->refs == 0u) {
        if (wait->device != NULL) {
            wgpuDeviceRelease(wait->device);
        }
        free(wait);
    }
}

static void map_wait_release(WinkWaffleMapWait *wait) {
    if (wait == NULL) return;
    wait->refs -= 1u;
    if (wait->refs == 0u) {
        if (g_waffle_live_map_waits > 0u) {
            g_waffle_live_map_waits -= 1u;
        }
        free(wait);
    }
}

static void on_adapter_ready(
    WGPURequestAdapterStatus status,
    WGPUAdapter adapter,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)userdata2;
    AdapterWait *wait = (AdapterWait *)userdata1;
    if (wait == NULL) {
        if (adapter != NULL) wgpuAdapterRelease(adapter);
        return;
    }
    if (wait->abandoned) {
        if (adapter != NULL) wgpuAdapterRelease(adapter);
        adapter_wait_release(wait);
        return;
    }
    wait->status = status;
    wait->adapter = adapter;
    wait->done = true;
    if (status != WGPURequestAdapterStatus_Success) {
        fprintf(
            stderr,
            "wink: adapter request failed: %.*s\n",
            string_view_len(message),
            string_view_text(message)
        );
    }
    adapter_wait_release(wait);
}

static void on_device_ready(
    WGPURequestDeviceStatus status,
    WGPUDevice device,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)userdata2;
    DeviceWait *wait = (DeviceWait *)userdata1;
    if (wait == NULL) {
        if (device != NULL) wgpuDeviceRelease(device);
        return;
    }
    if (wait->abandoned) {
        if (device != NULL) wgpuDeviceRelease(device);
        device_wait_release(wait);
        return;
    }
    wait->status = status;
    wait->device = device;
    wait->done = true;
    if (status != WGPURequestDeviceStatus_Success) {
        fprintf(
            stderr,
            "wink: device request failed: %.*s\n",
            string_view_len(message),
            string_view_text(message)
        );
    }
    device_wait_release(wait);
}

static void on_buffer_map_done(
    WGPUMapAsyncStatus status,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)userdata2;
    WinkWaffleMapWait *wait = (WinkWaffleMapWait *)userdata1;
    if (wait == NULL) return;
    wait->status = status;
    if (message.data != NULL && message.length != 0u) {
        size_t len = (message.length == WGPU_STRLEN) ? strlen(message.data) : message.length;
        size_t cap = sizeof(wait->message) - 1u;
        size_t n = (len < cap) ? len : cap;
        memcpy(wait->message, message.data, n);
        wait->message[n] = '\0';
    }
    wait->done = true;
    map_wait_release(wait);
}

void wink_waffle_handle_device_lost(uint32_t reason, const char *message, size_t message_len) {
    if (g_waffle_shutting_down && reason == (uint32_t)WGPUDeviceLostReason_Destroyed) {
        return;
    }
    g_waffle_unexpected_device_lost = true;
    wink_set_device_lost();
    WGPUStringView view = { message, message_len };
    fprintf(
        stderr,
        "wink: WebGPU device lost (reason=%u): %.*s\n",
        (unsigned)reason,
        string_view_len(view),
        string_view_text(view)
    );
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
    wink_waffle_handle_device_lost((uint32_t)reason, message.data, message.length);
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

static bool wink_waffle_wait_future(WGPUFuture future) {
    if (g_waffle_instance == NULL || future.id == 0u) return false;
    WGPUFutureWaitInfo wait_info = WGPU_FUTURE_WAIT_INFO_INIT;
    wait_info.future = future;
    WGPUWaitStatus status = wgpuInstanceWaitAny(g_waffle_instance, 1u, &wait_info, UINT64_MAX);
    return status == WGPUWaitStatus_Success && wait_info.completed != 0u;
}

static void copy_wait_message(const WinkWaffleMapWait *wait, char *out_message, size_t out_cap) {
    if (out_message == NULL || out_cap == 0u) return;
    snprintf(out_message, out_cap, "%s", wait->message);
}

bool wink_waffle_map_buffer_read(
    void *buffer,
    size_t offset,
    size_t size,
    uint32_t *out_status,
    char *out_message,
    size_t out_message_cap
) {
    if (out_status != NULL) *out_status = (uint32_t)WGPUMapAsyncStatus_Error;
    if (out_message != NULL && out_message_cap > 0u) out_message[0] = '\0';
    if (buffer == NULL) return false;

    WinkWaffleMapWait *wait = (WinkWaffleMapWait *)calloc(1u, sizeof(*wait));
    if (wait == NULL) return false;
    wait->refs = WINK_WAFFLE_WAIT_INITIAL_REFS;
    wait->status = WGPUMapAsyncStatus_Error;
    g_waffle_live_map_waits += 1u;

    WGPUBufferMapCallbackInfo cb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = on_buffer_map_done;
    cb.userdata1 = wait;

    WGPUFuture future = wgpuBufferMapAsync(
        (WGPUBuffer)buffer, WGPUMapMode_Read, offset, size, cb
    );
    if (future.id == 0u) {
        bool ok = wait->done;
        if (ok) {
            if (out_status != NULL) *out_status = (uint32_t)wait->status;
            copy_wait_message(wait, out_message, out_message_cap);
        } else {
            map_wait_release(wait);
        }
        map_wait_release(wait);
        return ok;
    }

    bool ok = wink_waffle_wait_future(future) && wait->done;
    if (ok) {
        if (out_status != NULL) *out_status = (uint32_t)wait->status;
        copy_wait_message(wait, out_message, out_message_cap);
    }
    map_wait_release(wait);
    return ok;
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

static WGPUAdapter request_adapter_blocking(void) {
    AdapterWait *wait = (AdapterWait *)calloc(1u, sizeof(*wait));
    if (wait == NULL) return NULL;
    wait->refs = WINK_WAFFLE_WAIT_INITIAL_REFS;
    wait->status = WGPURequestAdapterStatus_Error;

    WGPURequestAdapterOptions adapter_opts = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    adapter_opts.powerPreference = WGPUPowerPreference_HighPerformance;
    WGPURequestAdapterCallbackInfo adapter_cb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    adapter_cb.mode = WGPUCallbackMode_WaitAnyOnly;
    adapter_cb.callback = on_adapter_ready;
    adapter_cb.userdata1 = wait;

    WGPUFuture future = wgpuInstanceRequestAdapter(g_waffle_instance, &adapter_opts, adapter_cb);
    if (future.id == 0u) {
        WGPUAdapter result = (wait->done && wait->status == WGPURequestAdapterStatus_Success)
            ? wait->adapter
            : NULL;
        if (result != NULL) wait->adapter = NULL;
        if (!wait->done) adapter_wait_release(wait);
        adapter_wait_release(wait);
        return result;
    }

    bool ok = wink_waffle_wait_future(future)
        && wait->done
        && wait->status == WGPURequestAdapterStatus_Success
        && wait->adapter != NULL;
    WGPUAdapter result = NULL;
    if (ok) {
        result = wait->adapter;
        wait->adapter = NULL;
    } else {
        wait->abandoned = true;
    }
    adapter_wait_release(wait);
    return result;
}

static WGPUDevice request_device_blocking(WGPUAdapter adapter, const WGPUDeviceDescriptor *desc) {
    DeviceWait *wait = (DeviceWait *)calloc(1u, sizeof(*wait));
    if (wait == NULL) return NULL;
    wait->refs = WINK_WAFFLE_WAIT_INITIAL_REFS;
    wait->status = WGPURequestDeviceStatus_Error;

    WGPURequestDeviceCallbackInfo dev_cb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dev_cb.mode = WGPUCallbackMode_WaitAnyOnly;
    dev_cb.callback = on_device_ready;
    dev_cb.userdata1 = wait;

    WGPUFuture future = wgpuAdapterRequestDevice(adapter, desc, dev_cb);
    if (future.id == 0u) {
        WGPUDevice result = (wait->done && wait->status == WGPURequestDeviceStatus_Success)
            ? wait->device
            : NULL;
        if (result != NULL) wait->device = NULL;
        if (!wait->done) device_wait_release(wait);
        device_wait_release(wait);
        return result;
    }

    bool ok = wink_waffle_wait_future(future)
        && wait->done
        && wait->status == WGPURequestDeviceStatus_Success
        && wait->device != NULL;
    WGPUDevice result = NULL;
    if (ok) {
        result = wait->device;
        wait->device = NULL;
    } else {
        wait->abandoned = true;
    }
    device_wait_release(wait);
    return result;
}

void *wink_waffle_acquire_device(void) {
    g_waffle_shutting_down = false;
    if (!ensure_instance()) {
        fprintf(stderr, "wink: wgpuCreateInstance failed\n");
        return NULL;
    }

    WGPUAdapter adapter = request_adapter_blocking();
    if (adapter == NULL) return NULL;

    if (g_waffle_adapter != NULL) {
        wgpuAdapterRelease(g_waffle_adapter);
    }
    g_waffle_adapter = adapter;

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

    WGPUDevice device = request_device_blocking(g_waffle_adapter, &dev_desc);
    if (device == NULL) {
        wgpuAdapterRelease(g_waffle_adapter);
        g_waffle_adapter = NULL;
        return NULL;
    }
    return device;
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
    if (surface_id == 0u) return NULL;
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
    if (desc == NULL) return NULL;
    if (desc->kind == WINK_WAFFLE_SURFACE_WAYLAND) {
        return wink_waffle_create_wayland_surface(desc->wl_display, desc->wl_surface);
    }
    if (desc->kind != WINK_WAFFLE_SURFACE_DIRECT) {
        return NULL;
    }
    if (desc->surface_id == 0u) return NULL;
    return wink_waffle_create_direct_surface(desc->surface_id);
}

static bool surface_is_healthy(WGPUSurface surface) {
    if (surface == NULL) return false;
    if (wink_device_lost() != 0) return false;
    if (waffle_wgpu_surface_is_present_failed(surface)) return false;
    return waffle_wgpu_surface_wayland_revoke_reason(surface) == WAFFLE_WGPU_WAYLAND_REVOKE_NONE;
}

static bool surface_dims_valid(uint32_t width, uint32_t height) {
    if (width == 0u || height == 0u) return false;
    return width <= WINK_WAFFLE_MAX_SURFACE_DIM && height <= WINK_WAFFLE_MAX_SURFACE_DIM;
}

bool wink_waffle_configure_surface(
    void *device,
    void *surface,
    uint32_t width,
    uint32_t height,
    bool opaque,
    bool *io_configured,
    bool *io_confirmed
) {
    if (io_configured == NULL || io_confirmed == NULL) return false;
    WGPUSurface surf = (WGPUSurface)surface;
    if (device == NULL || !surface_dims_valid(width, height) || !surface_is_healthy(surf)) {
        *io_configured = false;
        *io_confirmed = false;
        return false;
    }
    if (*io_configured) return true;

    WGPUSurfaceConfiguration cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.device = (WGPUDevice)device;
    cfg.format = WGPUTextureFormat_RGBA8Unorm;
    cfg.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopyDst;
    cfg.width = width;
    cfg.height = height;
    cfg.alphaMode = opaque ? WGPUCompositeAlphaMode_Opaque : WGPUCompositeAlphaMode_Premultiplied;
    cfg.presentMode = WGPUPresentMode_Fifo;
    wgpuSurfaceConfigure(surf, &cfg);

    if (!surface_is_healthy(surf)) {
        *io_configured = false;
        *io_confirmed = false;
        return false;
    }
    /* wgpuSurfaceConfigure is asynchronous/void: mark submitted, confirmed only after acquire. */
    *io_configured = true;
    *io_confirmed = false;
    return true;
}

static bool copy_and_submit_surface_frame(
    WGPUDevice device,
    WGPUTexture from,
    WGPUTexture dst_tex,
    uint32_t width,
    uint32_t height
) {
    if (device == NULL || from == NULL || dst_tex == NULL) return false;
    uint32_t dst_w = wgpuTextureGetWidth(dst_tex);
    uint32_t dst_h = wgpuTextureGetHeight(dst_tex);
    uint32_t copy_w = (width < dst_w) ? width : dst_w;
    uint32_t copy_h = (height < dst_h) ? height : dst_h;
    if (copy_w == 0u || copy_h == 0u) return false;

    WGPUQueue queue = wgpuDeviceGetQueue(device);
    if (queue == NULL) return false;

    WGPUCommandEncoder encoder = wgpuDeviceCreateCommandEncoder(device, NULL);
    if (encoder == NULL) {
        wgpuQueueRelease(queue);
        return false;
    }

    WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    src.texture = from;
    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = dst_tex;
    WGPUExtent3D extent = { copy_w, copy_h, 1u };
    wgpuCommandEncoderCopyTextureToTexture(encoder, &src, &dst, &extent);

    WGPUCommandBuffer cmd = wgpuCommandEncoderFinish(encoder, NULL);
    wgpuCommandEncoderRelease(encoder);
    if (cmd == NULL) {
        wgpuQueueRelease(queue);
        return false;
    }

    wgpuQueueSubmit(queue, 1u, &cmd);
    wgpuCommandBufferRelease(cmd);
    wgpuQueueRelease(queue);
    return true;
}

static WinkWaffleSwapResult fail_swap_state(bool *io_configured, bool *io_confirmed) {
    *io_configured = false;
    *io_confirmed = false;
    return wink_device_lost() != 0
        ? WINK_WAFFLE_SWAP_DEVICE_LOST
        : WINK_WAFFLE_SWAP_NO_CANVAS;
}

WinkWaffleSwapResult wink_waffle_swap_surface(
    void *device,
    void *surface,
    void *from_texture,
    uint32_t width,
    uint32_t height,
    bool opaque,
    bool *io_configured,
    bool *io_confirmed
) {
    if (io_configured == NULL || io_confirmed == NULL || surface == NULL || device == NULL) {
        return WINK_WAFFLE_SWAP_NO_CANVAS;
    }
    if (!wink_waffle_configure_surface(
            device, surface, width, height, opaque, io_configured, io_confirmed)) {
        return fail_swap_state(io_configured, io_confirmed);
    }

    WGPUSurface surf = (WGPUSurface)surface;
    WGPUSurfaceTexture current = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(surf, &current);

    if (current.status == WGPUSurfaceGetCurrentTextureStatus_Timeout) {
        if (current.texture != NULL) wgpuTextureRelease(current.texture);
        /* Retain *io_configured = true on Timeout: reconfiguring cancels the pending frame. */
        return WINK_WAFFLE_SWAP_TIMEOUT;
    }

    bool acquired_ok = current.texture != NULL
        && (current.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal
            || current.status == WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal);
    if (!acquired_ok) {
        if (current.texture != NULL) wgpuTextureRelease(current.texture);
        return fail_swap_state(io_configured, io_confirmed);
    }

    *io_confirmed = true;

    if (!copy_and_submit_surface_frame(
            (WGPUDevice)device, (WGPUTexture)from_texture, current.texture, width, height)) {
        wgpuTextureRelease(current.texture);
        wgpuSurfaceUnconfigure(surf);
        return fail_swap_state(io_configured, io_confirmed);
    }

    WGPUStatus present = wgpuSurfacePresent(surf);
    wgpuTextureRelease(current.texture);
    if (present != WGPUStatus_Success) {
        return fail_swap_state(io_configured, io_confirmed);
    }
    return WINK_WAFFLE_SWAP_OK;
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

int wink_waffle_unexpected_device_lost(void) {
    return g_waffle_unexpected_device_lost ? 1 : 0;
}

void wink_waffle_reset_device_lost(void) {
    g_waffle_unexpected_device_lost = false;
}

uint32_t wink_waffle_live_map_waits(void) {
    return g_waffle_live_map_waits;
}
