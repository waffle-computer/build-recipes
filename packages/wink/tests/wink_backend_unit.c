/* SPDX-License-Identifier: MIT */
/*
 * Host unit test harness compiled directly with packages/wink/src/wink_waffle.c
 * against controllable mock WebGPU / Waffle WebGPU entry points.
 * Verifies P1 #1 (heap-owned WaitAnyOnly callbacks + live-future cancel),
 * P1 #2 (checked copy/submit/present + unconfigure on null queue/encoder/cmd + Timeout),
 * P1 #4 (latched unexpected device loss across shutdown & reinit),
 * and Review Note #1 (direct surface ID == 0 rejection, 4096 bounds, submitted vs confirmed).
 */
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#if defined(_REENTRANT)
#include <pthread.h>
#include <sched.h>
static pthread_mutex_t g_mock_mutex = PTHREAD_MUTEX_INITIALIZER;
static inline void mock_lock(void) { pthread_mutex_lock(&g_mock_mutex); }
static inline void mock_unlock(void) { pthread_mutex_unlock(&g_mock_mutex); }
#else
static inline void mock_lock(void) {}
static inline void mock_unlock(void) {}
#endif

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"
#include "wink_waffle.h"

struct WGPUInstanceImpl { int refs; };
struct WGPUAdapterImpl { int refs; };
struct WGPUDeviceImpl { int tag; };
struct WGPUQueueImpl { int tag; };
struct WGPUBufferImpl { int tag; };
struct WGPUTextureImpl { uint32_t width; uint32_t height; };
struct WGPUSurfaceImpl { int tag; };
struct WGPUCommandEncoderImpl { int tag; };
struct WGPUCommandBufferImpl { int tag; };

enum {
    TEST_MAX_ERROR_SCOPES = 8u,
    TEST_MAX_PENDING_SCOPES = 32u,
    TEST_EXPECTED_SCOPE_DEPTH = 2u,
    TEST_CLEAN_BUF_SIZE = 8u << 20,
    TEST_VAL_FAIL_SIZE = 12u << 20,
    TEST_OOM_FAIL_SIZE = 16u << 20
};

typedef enum PendingFutureKind {
    PENDING_NONE = 0,
    PENDING_ADAPTER = 1,
    PENDING_DEVICE = 2,
    PENDING_MAP = 3
} PendingFutureKind;

typedef struct MockState {
    uint64_t next_future_id;
    PendingFutureKind pending_kind;
    uint64_t pending_future_id;
    WGPURequestAdapterCallback pending_adapter_cb;
    WGPURequestDeviceCallback pending_device_cb;
    WGPUBufferMapCallback pending_map_cb;
    void *pending_userdata1;
    void *pending_userdata2;

    bool fail_wait_any;
    bool return_zero_map_future;
    bool fail_get_queue;
    bool fail_create_encoder;
    bool fail_encoder_finish;
    bool fail_surface_present;
    bool surface_present_failed;
    WaffleWgpuWaylandRevokeReason surface_revoke_reason;
    WGPUSurfaceGetCurrentTextureStatus next_acquire_status;
    uint64_t last_wait_shown_ns;
    int wait_shown_calls;
    WaffleWgpuWaylandRevokeReason acquire_sets_revoke_reason;
    bool acquire_sets_device_lost;
    bool present_sets_present_failed;
    WaffleWgpuWaylandRevokeReason present_sets_revoke_reason;
    bool present_sets_device_lost;

    WGPUUncapturedErrorCallback registered_error_cb;
    int out_of_memory_notes;
    WGPUDeviceLostCallback registered_device_lost_cb;
    void *registered_device_lost_ud1;
    void *registered_device_lost_ud2;
    WGPUDeviceLostReason loss_on_instance_drop;

    int wink_lost_flag;
    int create_surface_calls;
    uint32_t last_direct_surface_id;
    int configure_calls;
    WGPUTextureFormat last_configure_format;
    WGPUPresentMode last_present_mode;
    WGPUStatus caps_status;
    WGPUTextureFormat caps_formats[3];
    size_t caps_format_count;
    int caps_calls;
    int caps_frees;
    int unconfigure_calls;
    int copy_calls;
    int submit_calls;
    int present_calls;
    int map_callbacks_dispatched;
    WGPUMapAsyncStatus last_map_status;

    WGPULimits adapter_limits;
    WGPULimits requested;
    WGPUStatus adapter_limits_status;
    WGPUStatus device_limits_status;
    uint32_t device_max_texture_2d;
    int wgsl_cache_open_calls;
    int wgsl_cache_close_calls;
    uint64_t wgsl_cache_caps_hash;

    int live_instances;
    int live_adapters;
    int live_devices;
    int live_queues;
    int live_encoders;
    int live_cmds;
    int live_textures;
    int live_surfaces;
    int live_buffers;

    /* Error scope mock stack and pending pop callbacks. */
    WGPUErrorFilter scope_filters[TEST_MAX_ERROR_SCOPES];
    WGPUErrorType scope_errors[TEST_MAX_ERROR_SCOPES];
    unsigned scope_depth;
    unsigned max_scope_depth;
    struct {
        uint64_t fid;
        WGPUPopErrorScopeCallback cb;
        void *ud1;
        void *ud2;
        WGPUErrorFilter filter;
        WGPUErrorType err;
        bool active;
    } pending_scopes[TEST_MAX_PENDING_SCOPES];
    WGPUErrorType next_buffer_val_error;
    WGPUErrorType next_buffer_oom_error;
    bool size_driven_buffer_errors;
    bool yield_in_create_buffer;
    void (*on_scope_wait_hook)(void);
    int buffer_destroy_calls;
    WGPUErrorType next_texture_error;
    int texture_destroy_calls;
} MockState;

static MockState g_mock;

/* The swap tests present in the format surface negotiation picked. */
static const WinkWaffleSurfaceFormat k_format = WINK_WAFFLE_SURFACE_FORMAT_RGBA8;

static void reset_mock(void) {
    memset(&g_mock, 0, sizeof(g_mock));
    g_mock.next_future_id = 1u;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal;
    g_mock.caps_status = WGPUStatus_Success;
    g_mock.adapter_limits = (WGPULimits)WGPU_LIMITS_INIT;
    g_mock.adapter_limits_status = WGPUStatus_Success;
    g_mock.device_limits_status = WGPUStatus_Success;
    g_mock.caps_formats[0] = WGPUTextureFormat_BGRA8Unorm;
    g_mock.caps_formats[1] = WGPUTextureFormat_RGBA8Unorm;
    g_mock.caps_format_count = 2u;
}

static WGPUAdapter mock_new_adapter(void) {
    WGPUAdapter adapter = (WGPUAdapter)calloc(1u, sizeof(struct WGPUAdapterImpl));
    adapter->refs = 1;
    return adapter;
}

void wink_set_device_lost(void) {
    g_mock.wink_lost_flag = 1;
}

/* Mesa's half: the next glGetError reports GL_OUT_OF_MEMORY. */
void _mesa_note_out_of_memory(void) {
    mock_lock();
    g_mock.out_of_memory_notes += 1;
    mock_unlock();
}

int wink_device_lost(void) {
    return g_mock.wink_lost_flag;
}

WGPUInstance wgpuCreateInstance(WGPUInstanceDescriptor const *descriptor) {
    (void)descriptor;
    mock_lock();
    g_mock.live_instances += 1;
    mock_unlock();
    struct WGPUInstanceImpl *inst = (struct WGPUInstanceImpl *)calloc(1u, sizeof(*inst));
    if (inst != NULL) inst->refs = 1;
    return inst;
}

void wgpuInstanceAddRef(WGPUInstance instance) {
    if (instance == NULL) return;
    mock_lock();
    instance->refs += 1;
    mock_unlock();
}

void wgpuInstanceProcessEvents(WGPUInstance instance) {
    (void)instance;
}

static void deliver_device_loss(WGPUDevice device, WGPUDeviceLostReason reason) {
    WGPUDeviceLostCallback callback = g_mock.registered_device_lost_cb;
    assert(callback != NULL);
    g_mock.registered_device_lost_cb = NULL;
    /* Keep the SDK message identical across controls. Only reason and lifecycle matter. */
    WGPUStringView msg = { "Instance dropped", sizeof("Instance dropped") - 1u };
    callback(
        &device, reason, msg,
        g_mock.registered_device_lost_ud1, g_mock.registered_device_lost_ud2
    );
}

void wgpuInstanceRelease(WGPUInstance instance) {
    if (instance == NULL) return;
    mock_lock();
    instance->refs -= 1;
    if (instance->refs > 0) {
        mock_unlock();
        return;
    }
    PendingFutureKind kind = g_mock.pending_kind;
    WGPUBufferMapCallback map_cb = g_mock.pending_map_cb;
    WGPURequestAdapterCallback adapter_cb = g_mock.pending_adapter_cb;
    WGPURequestDeviceCallback device_cb = g_mock.pending_device_cb;
    void *ud1 = g_mock.pending_userdata1;
    void *ud2 = g_mock.pending_userdata2;
    g_mock.pending_kind = PENDING_NONE;
    g_mock.pending_map_cb = NULL;
    g_mock.pending_adapter_cb = NULL;
    g_mock.pending_device_cb = NULL;
    mock_unlock();

    /* The SDK delivers outstanding callbacks synchronously on the last release. */
    if (g_mock.loss_on_instance_drop) deliver_device_loss(NULL, g_mock.loss_on_instance_drop);

    if (kind == PENDING_MAP && map_cb != NULL) {
        WGPUStringView msg = { "Instance dropped", 16u };
        mock_lock();
        g_mock.map_callbacks_dispatched += 1;
        g_mock.last_map_status = WGPUMapAsyncStatus_CallbackCancelled;
        mock_unlock();
        map_cb(WGPUMapAsyncStatus_CallbackCancelled, msg, ud1, ud2);
    } else if (kind == PENDING_ADAPTER && adapter_cb != NULL) {
        mock_lock();
        g_mock.live_adapters += 1;
        mock_unlock();
        WGPUAdapter late_adapter = mock_new_adapter();
        WGPUStringView msg = { "late adapter", 12u };
        adapter_cb(WGPURequestAdapterStatus_Success, late_adapter, msg, ud1, ud2);
    } else if (kind == PENDING_DEVICE && device_cb != NULL) {
        mock_lock();
        g_mock.live_devices += 1;
        mock_unlock();
        WGPUDevice late_device = (WGPUDevice)calloc(1u, sizeof(struct WGPUDeviceImpl));
        WGPUStringView msg = { "late device", 11u };
        device_cb(WGPURequestDeviceStatus_Success, late_device, msg, ud1, ud2);
    }
    for (unsigned i = 0u; i < TEST_MAX_PENDING_SCOPES; ++i) {
        mock_lock();
        if (!g_mock.pending_scopes[i].active) {
            mock_unlock();
            continue;
        }
        WGPUPopErrorScopeCallback scb = g_mock.pending_scopes[i].cb;
        void *sud1 = g_mock.pending_scopes[i].ud1;
        void *sud2 = g_mock.pending_scopes[i].ud2;
        g_mock.pending_scopes[i].active = false;
        mock_unlock();
        if (scb != NULL) {
            WGPUStringView msg = { "Instance dropped", 16u };
            scb(WGPUPopErrorScopeStatus_CallbackCancelled, WGPUErrorType_Unknown, msg, sud1, sud2);
        }
    }
    mock_lock();
    g_mock.live_instances -= 1;
    mock_unlock();
    free(instance);
}

WGPUFuture wgpuInstanceRequestAdapter(
    WGPUInstance instance,
    WGPURequestAdapterOptions const *options,
    WGPURequestAdapterCallbackInfo callbackInfo
) {
    (void)instance;
    (void)options;
    uint64_t fid = g_mock.next_future_id++;
    g_mock.pending_kind = PENDING_ADAPTER;
    g_mock.pending_future_id = fid;
    g_mock.pending_adapter_cb = callbackInfo.callback;
    g_mock.pending_userdata1 = callbackInfo.userdata1;
    g_mock.pending_userdata2 = callbackInfo.userdata2;
    WGPUFuture out = { fid };
    return out;
}

WGPUFuture wgpuAdapterRequestDevice(
    WGPUAdapter adapter,
    WGPUDeviceDescriptor const *descriptor,
    WGPURequestDeviceCallbackInfo callbackInfo
) {
    (void)adapter;
    if (descriptor != NULL) {
        assert(descriptor->requiredLimits);
        g_mock.requested = *descriptor->requiredLimits;
        g_mock.registered_error_cb = descriptor->uncapturedErrorCallbackInfo.callback;
        g_mock.registered_device_lost_cb = descriptor->deviceLostCallbackInfo.callback;
        g_mock.registered_device_lost_ud1 = descriptor->deviceLostCallbackInfo.userdata1;
        g_mock.registered_device_lost_ud2 = descriptor->deviceLostCallbackInfo.userdata2;
    }
    uint64_t fid = g_mock.next_future_id++;
    g_mock.pending_kind = PENDING_DEVICE;
    g_mock.pending_future_id = fid;
    g_mock.pending_device_cb = callbackInfo.callback;
    g_mock.pending_userdata1 = callbackInfo.userdata1;
    g_mock.pending_userdata2 = callbackInfo.userdata2;
    WGPUFuture out = { fid };
    return out;
}

WGPUFuture wgpuBufferMapAsync(
    WGPUBuffer buffer,
    WGPUMapMode mode,
    size_t offset,
    size_t size,
    WGPUBufferMapCallbackInfo callbackInfo
) {
    (void)buffer;
    (void)mode;
    (void)offset;
    (void)size;
    mock_lock();
    if (g_mock.return_zero_map_future) {
        mock_unlock();
        WGPUFuture zero = { 0u };
        return zero;
    }
    uint64_t fid = g_mock.next_future_id++;
    g_mock.pending_kind = PENDING_MAP;
    g_mock.pending_future_id = fid;
    g_mock.pending_map_cb = callbackInfo.callback;
    g_mock.pending_userdata1 = callbackInfo.userdata1;
    g_mock.pending_userdata2 = callbackInfo.userdata2;
    mock_unlock();
    WGPUFuture out = { fid };
    return out;
}

#if defined(_REENTRANT)
static void (*g_on_wait_any_fail_hook)(void) = NULL;
#endif

WGPUWaitStatus wgpuInstanceWaitAny(
    WGPUInstance instance,
    size_t futureCount,
    WGPUFutureWaitInfo *futures,
    uint64_t timeoutNS
) {
    (void)instance;
    (void)timeoutNS;
    if (g_mock.fail_wait_any) {
#if defined(_REENTRANT)
        if (g_on_wait_any_fail_hook != NULL) g_on_wait_any_fail_hook();
#endif
        return WGPUWaitStatus_Error;
    }
    if (futureCount == 0u || futures == NULL) return WGPUWaitStatus_Error;
    mock_lock();
    for (unsigned i = 0u; i < TEST_MAX_PENDING_SCOPES; ++i) {
        if (!g_mock.pending_scopes[i].active) continue;
        if (g_mock.pending_scopes[i].fid != futures[0].future.id) continue;
        WGPUPopErrorScopeCallback scb = g_mock.pending_scopes[i].cb;
        void *sud1 = g_mock.pending_scopes[i].ud1;
        void *sud2 = g_mock.pending_scopes[i].ud2;
        WGPUErrorType err = g_mock.pending_scopes[i].err;
        void (*hook)(void) = g_mock.on_scope_wait_hook;
        g_mock.on_scope_wait_hook = NULL;
        g_mock.pending_scopes[i].active = false;
        mock_unlock();
        if (hook != NULL) hook();
        futures[0].completed = WGPU_TRUE;
        if (scb != NULL) {
            WGPUStringView msg = { NULL, 0u };
            scb(WGPUPopErrorScopeStatus_Success, err, msg, sud1, sud2);
        }
        return WGPUWaitStatus_Success;
    }
    mock_unlock();
    if (futures[0].future.id != g_mock.pending_future_id) return WGPUWaitStatus_Error;

    PendingFutureKind kind = g_mock.pending_kind;
    void *ud1 = g_mock.pending_userdata1;
    void *ud2 = g_mock.pending_userdata2;
    g_mock.pending_kind = PENDING_NONE;
    futures[0].completed = WGPU_TRUE;

    if (kind == PENDING_ADAPTER && g_mock.pending_adapter_cb != NULL) {
        WGPURequestAdapterCallback cb = g_mock.pending_adapter_cb;
        g_mock.pending_adapter_cb = NULL;
        g_mock.live_adapters += 1;
        WGPUAdapter adapter = mock_new_adapter();
        WGPUStringView msg = { NULL, 0u };
        cb(WGPURequestAdapterStatus_Success, adapter, msg, ud1, ud2);
        return WGPUWaitStatus_Success;
    }
    if (kind == PENDING_DEVICE && g_mock.pending_device_cb != NULL) {
        WGPURequestDeviceCallback cb = g_mock.pending_device_cb;
        g_mock.pending_device_cb = NULL;
        g_mock.live_devices += 1;
        WGPUDevice dev = (WGPUDevice)calloc(1u, sizeof(struct WGPUDeviceImpl));
        WGPUStringView msg = { NULL, 0u };
        cb(WGPURequestDeviceStatus_Success, dev, msg, ud1, ud2);
        return WGPUWaitStatus_Success;
    }
    if (kind == PENDING_MAP && g_mock.pending_map_cb != NULL) {
        WGPUBufferMapCallback cb = g_mock.pending_map_cb;
        g_mock.pending_map_cb = NULL;
        WGPUStringView msg = { "mapped-ok", 9u };
        g_mock.map_callbacks_dispatched += 1;
        g_mock.last_map_status = WGPUMapAsyncStatus_Success;
        cb(WGPUMapAsyncStatus_Success, msg, ud1, ud2);
        return WGPUWaitStatus_Success;
    }
    return WGPUWaitStatus_Error;
}

void wgpuAdapterGetFeatures(WGPUAdapter adapter, WGPUSupportedFeatures *features) {
    (void)adapter;
    features->featureCount = 0u;
    features->features = NULL;
}

void wgpuSupportedFeaturesFreeMembers(WGPUSupportedFeatures supportedFeatures) {
    (void)supportedFeatures;
}

WGPUStatus wgpuAdapterGetLimits(WGPUAdapter adapter, WGPULimits *limits) {
    (void)adapter;
    *limits = g_mock.adapter_limits;
    return g_mock.adapter_limits_status;
}

WGPUStatus wgpuDeviceGetLimits(WGPUDevice device, WGPULimits *limits) {
    (void)device;
    *limits = (WGPULimits)WGPU_LIMITS_INIT;
    limits->maxTextureDimension2D = g_mock.device_max_texture_2d;
    return g_mock.device_limits_status;
}

void wink_waffle_wgsl_cache_open(uint64_t caps_hash) {
    g_mock.wgsl_cache_open_calls += 1;
    g_mock.wgsl_cache_caps_hash = caps_hash;
}

void wink_waffle_wgsl_cache_close(void) {
    g_mock.wgsl_cache_close_calls += 1;
}

void wgpuAdapterAddRef(WGPUAdapter adapter) {
    adapter->refs += 1;
}

void wgpuAdapterRelease(WGPUAdapter adapter) {
    if (adapter == NULL) return;
    adapter->refs -= 1;
    if (adapter->refs > 0) return;
    g_mock.live_adapters -= 1;
    free(adapter);
}

WGPUStatus wgpuSurfaceGetCapabilities(
    WGPUSurface surface,
    WGPUAdapter adapter,
    WGPUSurfaceCapabilities *capabilities
) {
    assert(surface != NULL && adapter != NULL && adapter->refs > 0);
    g_mock.caps_calls += 1;
    if (g_mock.caps_status != WGPUStatus_Success) return g_mock.caps_status;
    size_t bytes = g_mock.caps_format_count * sizeof(WGPUTextureFormat);
    WGPUTextureFormat *formats = bytes > 0u ? malloc(bytes) : NULL;
    if (bytes > 0u) memcpy(formats, g_mock.caps_formats, bytes);
    capabilities->formatCount = g_mock.caps_format_count;
    capabilities->formats = formats;
    return WGPUStatus_Success;
}

void wgpuSurfaceCapabilitiesFreeMembers(WGPUSurfaceCapabilities surfaceCapabilities) {
    g_mock.caps_frees += 1;
    free((void *)surfaceCapabilities.formats);
}

void wgpuDeviceRelease(WGPUDevice device) {
    if (device == NULL) return;
    g_mock.live_devices -= 1;
    free(device);
}

WGPUSurface wgpuInstanceCreateSurface(WGPUInstance instance, WGPUSurfaceDescriptor const *descriptor) {
    (void)instance;
    g_mock.create_surface_calls += 1;
    if (descriptor != NULL && descriptor->nextInChain != NULL
        && (uint32_t)descriptor->nextInChain->sType == WAFFLE_GPU_SURFACE_SOURCE_WAFFLE) {
        const WGPUSurfaceSourceWaffle *src = (const WGPUSurfaceSourceWaffle *)descriptor->nextInChain;
        g_mock.last_direct_surface_id = src->surfaceId;
    }
    g_mock.live_surfaces += 1;
    return (WGPUSurface)calloc(1u, sizeof(struct WGPUSurfaceImpl));
}

void wgpuSurfaceConfigure(WGPUSurface surface, WGPUSurfaceConfiguration const *config) {
    (void)surface;
    g_mock.configure_calls += 1;
    g_mock.last_configure_format = config->format;
    g_mock.last_present_mode = config->presentMode;
}

void wgpuSurfaceUnconfigure(WGPUSurface surface) {
    (void)surface;
    g_mock.unconfigure_calls += 1;
}

void wgpuSurfaceGetCurrentTexture(WGPUSurface surface, WGPUSurfaceTexture *surfaceTexture) {
    (void)surface;
    *surfaceTexture = (WGPUSurfaceTexture)WGPU_SURFACE_TEXTURE_INIT;
    if (g_mock.acquire_sets_revoke_reason != WAFFLE_WGPU_WAYLAND_REVOKE_NONE) {
        g_mock.surface_revoke_reason = g_mock.acquire_sets_revoke_reason;
    }
    if (g_mock.acquire_sets_device_lost) {
        g_mock.wink_lost_flag = 1;
    }
    surfaceTexture->status = g_mock.next_acquire_status;
    if (g_mock.next_acquire_status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal
        || g_mock.next_acquire_status == WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
        g_mock.live_textures += 1;
        struct WGPUTextureImpl *tex = (struct WGPUTextureImpl *)calloc(1u, sizeof(*tex));
        tex->width = 256u;
        tex->height = 256u;
        surfaceTexture->texture = tex;
    }
}

WGPUStatus wgpuSurfacePresent(WGPUSurface surface) {
    (void)surface;
    g_mock.present_calls += 1;
    if (g_mock.present_sets_present_failed) {
        g_mock.surface_present_failed = true;
    }
    if (g_mock.present_sets_revoke_reason != WAFFLE_WGPU_WAYLAND_REVOKE_NONE) {
        g_mock.surface_revoke_reason = g_mock.present_sets_revoke_reason;
    }
    if (g_mock.present_sets_device_lost) {
        g_mock.wink_lost_flag = 1;
    }
    return g_mock.fail_surface_present ? WGPUStatus_Error : WGPUStatus_Success;
}

uint32_t wgpuTextureGetWidth(WGPUTexture texture) {
    return (texture != NULL) ? texture->width : 0u;
}

uint32_t wgpuTextureGetHeight(WGPUTexture texture) {
    return (texture != NULL) ? texture->height : 0u;
}

void wgpuTextureRelease(WGPUTexture texture) {
    if (texture == NULL) return;
    g_mock.live_textures -= 1;
    free(texture);
}

WGPUQueue wgpuDeviceGetQueue(WGPUDevice device) {
    (void)device;
    if (g_mock.fail_get_queue) return NULL;
    g_mock.live_queues += 1;
    return (WGPUQueue)calloc(1u, sizeof(struct WGPUQueueImpl));
}

void wgpuQueueSubmit(WGPUQueue queue, size_t commandCount, WGPUCommandBuffer const *commands) {
    assert(queue != NULL);
    assert(commandCount == 1u && commands != NULL && commands[0] != NULL);
    g_mock.submit_calls += 1;
}

void wgpuQueueRelease(WGPUQueue queue) {
    if (queue == NULL) return;
    g_mock.live_queues -= 1;
    free(queue);
}

WGPUCommandEncoder wgpuDeviceCreateCommandEncoder(
    WGPUDevice device,
    WGPUCommandEncoderDescriptor const *descriptor
) {
    (void)device;
    (void)descriptor;
    if (g_mock.fail_create_encoder) return NULL;
    g_mock.live_encoders += 1;
    return (WGPUCommandEncoder)calloc(1u, sizeof(struct WGPUCommandEncoderImpl));
}

void wgpuCommandEncoderCopyTextureToTexture(
    WGPUCommandEncoder commandEncoder,
    WGPUTexelCopyTextureInfo const *source,
    WGPUTexelCopyTextureInfo const *destination,
    WGPUExtent3D const *copySize
) {
    assert(commandEncoder != NULL && source != NULL && destination != NULL && copySize != NULL);
    g_mock.copy_calls += 1;
}

WGPUCommandBuffer wgpuCommandEncoderFinish(
    WGPUCommandEncoder commandEncoder,
    WGPUCommandBufferDescriptor const *descriptor
) {
    assert(commandEncoder != NULL);
    (void)descriptor;
    if (g_mock.fail_encoder_finish) return NULL;
    g_mock.live_cmds += 1;
    return (WGPUCommandBuffer)calloc(1u, sizeof(struct WGPUCommandBufferImpl));
}

void wgpuCommandEncoderRelease(WGPUCommandEncoder commandEncoder) {
    if (commandEncoder == NULL) return;
    g_mock.live_encoders -= 1;
    free(commandEncoder);
}

void wgpuCommandBufferRelease(WGPUCommandBuffer commandBuffer) {
    if (commandBuffer == NULL) return;
    g_mock.live_cmds -= 1;
    free(commandBuffer);
}

WGPUBool waffle_wgpu_surface_is_present_failed(WGPUSurface surface) {
    (void)surface;
    return g_mock.surface_present_failed ? WGPU_TRUE : WGPU_FALSE;
}

WaffleWgpuSurfaceWait waffle_wgpu_surface_wait_shown(WGPUSurface surface, uint64_t timeout_ns) {
    (void)surface;
    g_mock.wait_shown_calls += 1;
    g_mock.last_wait_shown_ns = timeout_ns;
    return WAFFLE_WGPU_SURFACE_WAIT_TIMED_OUT;
}

WaffleWgpuWaylandRevokeReason waffle_wgpu_surface_wayland_revoke_reason(WGPUSurface surface) {
    (void)surface;
    return g_mock.surface_revoke_reason;
}

static __attribute__((noinline)) void clobber_stack(void) {
    volatile unsigned char poison[32768];
    memset((void *)poison, 0xCC, sizeof(poison));
}

static void invoke_map_in_nested_frame(
    struct WGPUBufferImpl *buf,
    bool expected_ok,
    uint32_t expected_status
) {
    uint32_t status = 999u;
    char msg[64];
    bool ok = wink_waffle_map_buffer_read(buf, 0u, 16u, &status, msg, sizeof(msg));
    assert(ok == expected_ok);
    assert(status == expected_status);
}

static void test_map_wait_heap_storage(void) {
    reset_mock();
    wink_waffle_reset_device_lost();
    WGPUDevice dev = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev != NULL);

    struct WGPUBufferImpl buf = { 1 };
    /* 1. Normal readback completes and releases heap wait block. */
    invoke_map_in_nested_frame(&buf, true, (uint32_t)WGPUMapAsyncStatus_Success);
    assert(wink_waffle_live_map_waits() == 0u);
    assert(g_mock.map_callbacks_dispatched == 1);

    /* 2. Zero future with no synchronous callback frees heap wait immediately. */
    g_mock.return_zero_map_future = true;
    invoke_map_in_nested_frame(&buf, false, (uint32_t)WGPUMapAsyncStatus_Error);
    assert(wink_waffle_live_map_waits() == 0u);
    g_mock.return_zero_map_future = false;

    /* 3. Failed wait while future stays live -> stack frame exits & gets clobbered ->
     * instance release cancels future into valid heap storage (zero stack UAF, zero leak). */
    g_mock.fail_wait_any = true;
    invoke_map_in_nested_frame(&buf, false, (uint32_t)WGPUMapAsyncStatus_Error);
    assert(wink_waffle_live_map_waits() == 1u);
    assert(g_mock.map_callbacks_dispatched == 1);

    clobber_stack();
    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev);
    wink_waffle_release_device();
    wink_waffle_shutdown_instance();

    assert(g_mock.map_callbacks_dispatched == 2);
    assert(g_mock.last_map_status == WGPUMapAsyncStatus_CallbackCancelled);
    assert(wink_waffle_live_map_waits() == 0u);
    assert(g_mock.live_instances == 0);
    assert(g_mock.live_adapters == 0);
    assert(g_mock.live_devices == 0);
}

static void test_acquire_failed_wait_live_future_cancel(void) {
    /* Adapter request wait fails while future stays live; late adapter released on instance drop. */
    reset_mock();
    g_mock.fail_wait_any = true;
    assert(wink_waffle_acquire_device() == NULL);
    clobber_stack();
    wink_waffle_shutdown_instance();
    assert(g_mock.live_adapters == 0);
    assert(g_mock.live_instances == 0);
}

static void test_swap_checked_copy_submit_and_timeout(void) {
    reset_mock();
    wink_waffle_reset_device_lost();
    struct WGPUDeviceImpl dev = { 1 };
    struct WGPUSurfaceImpl surf = { 2 };
    struct WGPUTextureImpl from = { 256u, 256u };

    /* 1. Null queue: never presents, calls unconfigure, clears configured/confirmed, no leaks. */
    bool configured = false;
    bool confirmed = false;
    g_mock.fail_get_queue = true;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    assert(g_mock.present_calls == 0);
    assert(g_mock.unconfigure_calls == 1);
    assert(!configured && !confirmed);
    assert(g_mock.live_textures == 0 && g_mock.live_queues == 0);

    /* 2. Null encoder: releases queue & texture, calls unconfigure, never presents. */
    g_mock.fail_get_queue = false;
    g_mock.fail_create_encoder = true;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    assert(g_mock.present_calls == 0);
    assert(g_mock.unconfigure_calls == 2);
    assert(!configured && !confirmed);
    assert(g_mock.live_textures == 0 && g_mock.live_queues == 0 && g_mock.live_encoders == 0);

    /* 3. Null cmd: releases encoder, queue & texture, calls unconfigure, never presents. */
    g_mock.fail_create_encoder = false;
    g_mock.fail_encoder_finish = true;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    assert(g_mock.present_calls == 0);
    assert(g_mock.unconfigure_calls == 3);
    assert(!configured && !confirmed);
    assert(
        g_mock.live_textures == 0 && g_mock.live_queues == 0
        && g_mock.live_encoders == 0 && g_mock.live_cmds == 0
    );

    /* 4. Subsequent healthy swap re-configures and succeeds cleanly. */
    int prev_configures = g_mock.configure_calls;
    g_mock.fail_encoder_finish = false;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_OK
    );
    assert(g_mock.configure_calls == prev_configures + 1);
    assert(g_mock.submit_calls == 1);
    assert(g_mock.present_calls == 1);
    assert(configured && confirmed);
    assert(
        g_mock.live_textures == 0 && g_mock.live_queues == 0
        && g_mock.live_encoders == 0 && g_mock.live_cmds == 0
    );

    /* 5. A frame that still waits gives way to the next one, so no swap is refused. */
    assert(g_mock.last_present_mode == WGPUPresentMode_Mailbox);
    /* A swap without a texture shows nothing, and says so. The frames that wait are kept. */
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_Timeout;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    assert(configured);
    assert(g_mock.present_calls == 1);
    assert(g_mock.unconfigure_calls == 3);
    prev_configures = g_mock.configure_calls;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_OK
    );
    assert(g_mock.configure_calls == prev_configures);

    /* A blocked flush spends the ticket. Reconfiguring would cancel queued commits. */
    g_mock.fail_surface_present = true;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    assert(configured && confirmed);
    g_mock.fail_surface_present = false;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_OK
    );
    assert(g_mock.configure_calls == prev_configures);
    assert(g_mock.unconfigure_calls == 3);
    assert(g_mock.live_textures == 0 && g_mock.live_queues == 0);

    /* 6. The wait for the last frame has an end, and a lost device has none to wait for. */
    wink_waffle_wait_shown(&surf);
    assert(g_mock.wait_shown_calls == 1);
    assert(g_mock.last_wait_shown_ns == UINT64_C(1000000000));
    wink_waffle_wait_shown(NULL);
    g_mock.wink_lost_flag = 1;
    wink_waffle_wait_shown(&surf);
    assert(g_mock.wait_shown_calls == 1);
    g_mock.wink_lost_flag = 0;
}

static void test_direct_surface_and_configure_bounds(void) {
    reset_mock();
    wink_waffle_reset_device_lost();

    /* Reject missing descriptor and direct surface_id == 0 locally before creating surface. */
    assert(wink_waffle_create_surface(NULL) == NULL);
    WinkWaffleSurfaceDesc zero_desc = { WINK_WAFFLE_SURFACE_DIRECT, NULL, NULL, 0u };
    assert(wink_waffle_create_surface(&zero_desc) == NULL);
    assert(wink_waffle_create_direct_surface(0u) == NULL);
    assert(g_mock.create_surface_calls == 0);

    WinkWaffleSurfaceDesc ok_desc = { WINK_WAFFLE_SURFACE_DIRECT, NULL, NULL, 1u };
    void *surf = wink_waffle_create_surface(&ok_desc);
    assert(surf != NULL);
    assert(g_mock.create_surface_calls == 1);
    assert(g_mock.last_direct_surface_id == 1u);

    /* Reject 0 and > WINK_WAFFLE_MAX_SURFACE_DIM (4096) before wgpuSurfaceConfigure. */
    struct WGPUDeviceImpl dev = { 1 };
    bool configured = false;
    bool confirmed = false;
    assert(!wink_waffle_configure_surface(&dev, surf, k_format, 0u, 256u, true, &configured, &confirmed));
    assert(!wink_waffle_configure_surface(&dev, surf, k_format, 256u, 0u, true, &configured, &confirmed));
    assert(
        !wink_waffle_configure_surface(
            &dev, surf, k_format, WINK_WAFFLE_MAX_SURFACE_DIM + 1u, 256u, true, &configured, &confirmed
        )
    );
    assert(
        !wink_waffle_configure_surface(
            &dev, surf, k_format, 256u, WINK_WAFFLE_MAX_SURFACE_DIM + 1u, true, &configured, &confirmed
        )
    );
    assert(g_mock.configure_calls == 0);
    assert(!configured && !confirmed);

    /* Failure on unhealthy surface clears configured so same-size retry works once recovered. */
    g_mock.surface_present_failed = true;
    assert(!wink_waffle_configure_surface(&dev, surf, k_format, 320u, 240u, true, &configured, &confirmed));
    assert(!configured && !confirmed);
    g_mock.surface_present_failed = false;

    /* Same-size 320x240 retry succeeds after recovery (configured=true, confirmed=false). */
    assert(wink_waffle_configure_surface(&dev, surf, k_format, 320u, 240u, true, &configured, &confirmed));
    assert(g_mock.configure_calls == 1);
    assert(configured && !confirmed);

    /* Valid 4096x4096 marks submitted (configured=true) but NOT confirmed (confirmed=false). */
    configured = false;
    assert(
        wink_waffle_configure_surface(
            &dev, surf, k_format, WINK_WAFFLE_MAX_SURFACE_DIM, WINK_WAFFLE_MAX_SURFACE_DIM, true, &configured, &confirmed
        )
    );
    assert(g_mock.configure_calls == 2);
    assert(configured && !confirmed);

    free(surf);
    g_mock.live_surfaces -= 1;
    wink_waffle_shutdown_instance();
}

static void test_surface_format_negotiation(void) {
    reset_mock();
    wink_waffle_reset_device_lost();
    WinkWaffleSurfaceDesc desc = { WINK_WAFFLE_SURFACE_DIRECT, NULL, NULL, 3u };
    void *surf = wink_waffle_create_surface(&desc);
    assert(surf != NULL);

    /* No adapter yet: nothing to ask, so no format and no capabilities call. */
    assert(wink_waffle_surface_format(surf) == WINK_WAFFLE_SURFACE_FORMAT_NONE);
    assert(g_mock.caps_calls == 0);

    WGPUDevice dev = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev != NULL);
    assert(wink_waffle_surface_format(NULL) == WINK_WAFFLE_SURFACE_FORMAT_NONE);

    /* formats[0] is the browser's preferred canvas format. */
    assert(wink_waffle_surface_format(surf) == WINK_WAFFLE_SURFACE_FORMAT_BGRA8);
    g_mock.caps_formats[0] = WGPUTextureFormat_RGBA8Unorm;
    g_mock.caps_formats[1] = WGPUTextureFormat_BGRA8Unorm;
    assert(wink_waffle_surface_format(surf) == WINK_WAFFLE_SURFACE_FORMAT_RGBA8);

    /* A preferred format Wink cannot render into is refused, not swapped for a later one. */
    g_mock.caps_formats[0] = WGPUTextureFormat_RGBA16Float;
    assert(wink_waffle_surface_format(surf) == WINK_WAFFLE_SURFACE_FORMAT_NONE);
    g_mock.caps_format_count = 0u;
    assert(wink_waffle_surface_format(surf) == WINK_WAFFLE_SURFACE_FORMAT_NONE);
    assert(g_mock.caps_frees == g_mock.caps_calls);
    g_mock.caps_status = WGPUStatus_Error;
    assert(wink_waffle_surface_format(surf) == WINK_WAFFLE_SURFACE_FORMAT_NONE);
    assert(g_mock.caps_calls == 5 && g_mock.caps_frees == 4);

    /* Configure presents in the negotiated format and refuses NONE before reaching WebGPU. */
    bool configured = false;
    bool confirmed = false;
    assert(!wink_waffle_configure_surface(
        dev, surf, WINK_WAFFLE_SURFACE_FORMAT_NONE, 64u, 64u, true, &configured, &confirmed));
    assert(g_mock.configure_calls == 0 && !configured);
    assert(wink_waffle_configure_surface(
        dev, surf, WINK_WAFFLE_SURFACE_FORMAT_BGRA8, 64u, 64u, true, &configured, &confirmed));
    assert(g_mock.last_configure_format == WGPUTextureFormat_BGRA8Unorm);
    configured = false;
    assert(wink_waffle_configure_surface(
        dev, surf, WINK_WAFFLE_SURFACE_FORMAT_RGBA8, 64u, 64u, true, &configured, &confirmed));
    assert(g_mock.last_configure_format == WGPUTextureFormat_RGBA8Unorm);

    free(surf);
    g_mock.live_surfaces -= 1;
    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev);
    wink_waffle_release_device();
    assert(g_mock.live_adapters == 0);
    wink_waffle_shutdown_instance();
}

static void test_instance_drop(WGPUDeviceLostReason reason, bool expect_loss) {
    reset_mock();
    wink_waffle_reset_device_lost();
    WGPUDevice device = wink_waffle_acquire_device();
    assert(device != NULL);
    g_mock.loss_on_instance_drop = reason;
    wink_waffle_shutdown_instance();
    assert(g_mock.registered_device_lost_cb == NULL);
    assert(wink_device_lost() == expect_loss);
    assert(wink_waffle_unexpected_device_lost() == expect_loss);
    wgpuDeviceRelease(device);
    wink_waffle_release_device();
}

static void test_loss_before_instance_drop(WGPUDeviceLostReason reason, bool during_shutdown) {
    reset_mock();
    wink_waffle_reset_device_lost();
    WGPUDevice device = wink_waffle_acquire_device();
    assert(device != NULL);
    if (during_shutdown) wink_waffle_begin_shutdown();
    deliver_device_loss(device, reason);
    assert(wink_device_lost() == 1);
    assert(wink_waffle_unexpected_device_lost() == 1);
    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(device);
    wink_waffle_release_device();
    wink_waffle_shutdown_instance();
}

static void test_device_loss_latch_survives_shutdown_and_reinit(void) {
    reset_mock();
    wink_waffle_reset_device_lost();

    /* 1. Expected Destroyed during shutdown is NOT latched. */
    WGPUDevice dev1 = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev1 != NULL && g_mock.registered_device_lost_cb != NULL);
    wink_waffle_begin_shutdown();
    WGPUStringView msg = { "expected teardown", 17u };
    g_mock.registered_device_lost_cb(
        &dev1, WGPUDeviceLostReason_Destroyed, msg,
        g_mock.registered_device_lost_ud1, g_mock.registered_device_lost_ud2
    );
    wgpuDeviceRelease(dev1);
    wink_waffle_release_device();
    assert(wink_waffle_unexpected_device_lost() == 0);
    assert(g_mock.wink_lost_flag == 0);

    /* 2. Unexpected loss before shutdown latches and survives wink_shutdown() + reinit. */
    WGPUDevice dev2 = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev2 != NULL);
    WGPUStringView err_msg = { "gpu reset", 9u };
    g_mock.registered_device_lost_cb(
        &dev2, WGPUDeviceLostReason_Unknown, err_msg,
        g_mock.registered_device_lost_ud1, g_mock.registered_device_lost_ud2
    );
    assert(g_mock.wink_lost_flag == 1);
    assert(wink_waffle_unexpected_device_lost() == 1);

    /* Simulate wink_shutdown() releasing device and zeroing wink.lost. */
    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev2);
    wink_waffle_release_device();
    g_mock.wink_lost_flag = 0;
    assert(wink_waffle_unexpected_device_lost() == 1);

    /* Re-init on replacement dev3 must configure & present cleanly while diagnostic latch stays 1. */
    WGPUDevice dev3 = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev3 != NULL);
    assert(wink_device_lost() == 0);
    assert(wink_waffle_unexpected_device_lost() == 1);

    WinkWaffleSurfaceDesc d3 = { WINK_WAFFLE_SURFACE_DIRECT, NULL, NULL, 9u };
    void *surf3 = wink_waffle_create_surface(&d3);
    assert(surf3 != NULL);
    struct WGPUTextureImpl from3 = { 128u, 128u };
    bool configured3 = false;
    bool confirmed3 = false;
    WinkWaffleSwapResult sw3 = wink_waffle_swap_surface(
        dev3, surf3, k_format, &from3, 128u, 128u, true, &configured3, &confirmed3
    );
    assert(sw3 == WINK_WAFFLE_SWAP_OK);
    assert(configured3 && confirmed3);
    assert(g_mock.present_calls == 1);
    assert(wink_waffle_unexpected_device_lost() == 1);
    free(surf3);
    g_mock.live_surfaces -= 1;

    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev3);
    wink_waffle_release_device();
    g_mock.loss_on_instance_drop = WGPUDeviceLostReason_CallbackCancelled;
    wink_waffle_shutdown_instance();
    assert(g_mock.registered_device_lost_cb == NULL);
    assert(wink_device_lost() == 0);
    assert(wink_waffle_unexpected_device_lost() == 1);

    wink_waffle_reset_device_lost();
    assert(wink_waffle_unexpected_device_lost() == 0);
}

#if defined(_REENTRANT)
typedef struct DispatcherRaceArgs {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    bool armed;
    bool stop;
    WGPUBufferMapCallback cb;
    void *ud1;
    void *ud2;
    int dispatched;
} DispatcherRaceArgs;

static void *dispatcher_race_thread(void *arg) {
    DispatcherRaceArgs *st = (DispatcherRaceArgs *)arg;
    for (;;) {
        pthread_mutex_lock(&st->mu);
        while (!st->armed && !st->stop) {
            pthread_cond_wait(&st->cv, &st->mu);
        }
        if (st->stop && !st->armed) {
            pthread_mutex_unlock(&st->mu);
            break;
        }
        WGPUBufferMapCallback cb = st->cb;
        void *ud1 = st->ud1;
        void *ud2 = st->ud2;
        st->armed = false;
        pthread_mutex_unlock(&st->mu);

        if (cb != NULL) {
            WGPUStringView msg = { "race-ok", 7u };
            cb(WGPUMapAsyncStatus_Success, msg, ud1, ud2);
        }
        pthread_mutex_lock(&st->mu);
        st->dispatched += 1;
        pthread_cond_signal(&st->cv);
        pthread_mutex_unlock(&st->mu);
    }
    return NULL;
}

static DispatcherRaceArgs *g_active_race = NULL;

static void arm_dispatcher_on_wait_fail(void) {
    DispatcherRaceArgs *st = g_active_race;
    if (st == NULL) return;
    mock_lock();
    WGPUBufferMapCallback cb = g_mock.pending_map_cb;
    void *ud1 = g_mock.pending_userdata1;
    void *ud2 = g_mock.pending_userdata2;
    g_mock.pending_kind = PENDING_NONE;
    g_mock.pending_map_cb = NULL;
    mock_unlock();
    if (cb == NULL) return;

    pthread_mutex_lock(&st->mu);
    st->cb = cb;
    st->ud1 = ud1;
    st->ud2 = ud2;
    st->armed = true;
    pthread_cond_signal(&st->cv);
    pthread_mutex_unlock(&st->mu);
}

static void test_concurrent_wait_block_refcount(void) {
    reset_mock();
    wink_waffle_reset_device_lost();
    WGPUDevice dev = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev != NULL);

    DispatcherRaceArgs st;
    memset(&st, 0, sizeof(st));
    pthread_mutex_init(&st.mu, NULL);
    pthread_cond_init(&st.cv, NULL);
    g_active_race = &st;
    g_on_wait_any_fail_hook = arm_dispatcher_on_wait_fail;
    pthread_t tid;
    assert(pthread_create(&tid, NULL, dispatcher_race_thread, &st) == 0);

    struct WGPUBufferImpl buf = { 1 };
    g_mock.fail_wait_any = true;
    const int iterations = 200;
    for (int i = 0; i < iterations; ++i) {
        uint32_t status = 999u;
        char msg[64];
        bool ok = wink_waffle_map_buffer_read(&buf, 0u, 16u, &status, msg, sizeof(msg));
        assert(!ok);

        pthread_mutex_lock(&st.mu);
        while (st.dispatched <= i) {
            pthread_cond_wait(&st.cv, &st.mu);
        }
        pthread_mutex_unlock(&st.mu);
    }

    g_on_wait_any_fail_hook = NULL;
    g_active_race = NULL;
    pthread_mutex_lock(&st.mu);
    st.stop = true;
    pthread_cond_signal(&st.cv);
    pthread_mutex_unlock(&st.mu);
    assert(pthread_join(tid, NULL) == 0);
    pthread_cond_destroy(&st.cv);
    pthread_mutex_destroy(&st.mu);

    assert(wink_waffle_live_map_waits() == 0u);
    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev);
    wink_waffle_release_device();
    wink_waffle_shutdown_instance();
    assert(g_mock.live_instances == 0);
    assert(g_mock.live_adapters == 0);
    assert(g_mock.live_devices == 0);
}
#endif

static void test_surface_health_and_swap_rebind_classification(void) {
    reset_mock();
    wink_waffle_reset_device_lost();
    struct WGPUDeviceImpl dev = { 1 };
    struct WGPUSurfaceImpl surf = { 2 };
    struct WGPUTextureImpl from = { 256u, 256u };

    /* 1. wink_waffle_surface_health covers all 4 classifications and precedence rules. */
    assert(wink_waffle_surface_health(NULL) == WINK_WAFFLE_SURFACE_FATAL);
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_HEALTHY);
    g_mock.surface_present_failed = true;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_FATAL);
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_NEEDS_REBIND);
    g_mock.surface_present_failed = false;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_NEEDS_REBIND);
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_GRANT_REVOKED;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_FATAL);
    g_mock.surface_present_failed = true;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_FATAL);
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_FATAL);
    g_mock.surface_present_failed = false;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_FATAL);

    /* Device loss takes highest precedence over NULL, healthy, Resized, GrantRevoked, SurfaceLost. */
    g_mock.wink_lost_flag = 1;
    assert(wink_waffle_surface_health(NULL) == WINK_WAFFLE_SURFACE_DEVICE_LOST);
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_DEVICE_LOST);
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_DEVICE_LOST);
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_GRANT_REVOKED;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_DEVICE_LOST);
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_DEVICE_LOST);
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_NONE;
    g_mock.surface_present_failed = true;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_DEVICE_LOST);
    g_mock.surface_present_failed = false;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_DEVICE_LOST);
    g_mock.wink_lost_flag = 0;
    assert(wink_waffle_surface_health(&surf) == WINK_WAFFLE_SURFACE_HEALTHY);

    /* 2. Pre-configure REVOKE_RESIZED returns NEEDS_REBIND (even with configured/present_failed). */
    bool configured = true;
    bool confirmed = true;
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NEEDS_REBIND
    );
    assert(!configured && !confirmed);

    g_mock.surface_present_failed = true;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NEEDS_REBIND
    );
    assert(!configured && !confirmed);
    g_mock.surface_present_failed = false;

    /* Device loss always takes precedence over REVOKE_RESIZED. */
    g_mock.wink_lost_flag = 1;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_DEVICE_LOST
    );
    g_mock.wink_lost_flag = 0;

    /* Non-resize revokes stay strictly NO_CANVAS before configure. */
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_GRANT_REVOKED;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    g_mock.surface_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );

    /* 3. Acquire Lost + REVOKE_RESIZED -> NEEDS_REBIND; Lost + fatal/none -> NO_CANVAS. */
    reset_mock();
    configured = true;
    confirmed = true;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_Lost;
    g_mock.acquire_sets_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NEEDS_REBIND
    );
    assert(!configured && !confirmed);

    reset_mock();
    configured = true;
    confirmed = true;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_Lost;
    g_mock.acquire_sets_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_GRANT_REVOKED;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    assert(!configured && !confirmed);

    reset_mock();
    configured = true;
    confirmed = true;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_Lost;
    g_mock.acquire_sets_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    assert(!configured && !confirmed);

    reset_mock();
    configured = true;
    confirmed = true;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_Lost;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    assert(!configured && !confirmed);

    /* 4. Acquire Outdated -> NEEDS_REBIND when healthy; NO_CANVAS on fatal revoke; DEVICE_LOST on loss. */
    reset_mock();
    configured = false;
    confirmed = false;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_Outdated;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NEEDS_REBIND
    );
    assert(g_mock.configure_calls == 1);
    assert(!configured && !confirmed);

    reset_mock();
    configured = true;
    confirmed = true;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_Outdated;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NEEDS_REBIND
    );
    assert(!configured && !confirmed);

    reset_mock();
    configured = true;
    confirmed = true;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_Outdated;
    g_mock.acquire_sets_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_GRANT_REVOKED;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );
    assert(!configured && !confirmed);

    reset_mock();
    configured = true;
    confirmed = true;
    g_mock.next_acquire_status = WGPUSurfaceGetCurrentTextureStatus_Outdated;
    g_mock.acquire_sets_device_lost = true;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_DEVICE_LOST
    );
    assert(!configured && !confirmed);

    /* 5. Present failure with present_failed=1 + REVOKE_RESIZED -> NEEDS_REBIND. */
    reset_mock();
    configured = false;
    confirmed = false;
    g_mock.fail_surface_present = true;
    g_mock.present_sets_present_failed = true;
    g_mock.present_sets_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NEEDS_REBIND
    );
    assert(!configured && !confirmed);

    /* Present failure with GRANT_REVOKED / SURFACE_LOST / NONE -> NO_CANVAS; device lost -> DEVICE_LOST. */
    reset_mock();
    g_mock.fail_surface_present = true;
    g_mock.present_sets_present_failed = true;
    g_mock.present_sets_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_GRANT_REVOKED;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );

    reset_mock();
    g_mock.fail_surface_present = true;
    g_mock.present_sets_present_failed = true;
    g_mock.present_sets_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );

    reset_mock();
    g_mock.fail_surface_present = true;
    g_mock.present_sets_present_failed = true;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_NO_CANVAS
    );

    reset_mock();
    g_mock.fail_surface_present = true;
    g_mock.present_sets_present_failed = true;
    g_mock.present_sets_revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED;
    g_mock.present_sets_device_lost = true;
    assert(
        wink_waffle_swap_surface(&dev, &surf, k_format, &from, 256u, 256u, true, &configured, &confirmed)
        == WINK_WAFFLE_SWAP_DEVICE_LOST
    );

    assert(
        g_mock.live_textures == 0 && g_mock.live_queues == 0
        && g_mock.live_encoders == 0 && g_mock.live_cmds == 0
    );
}

static WGPULimits requested_limits(WGPULimits adapter, WGPUStatus status) {
    reset_mock();
    g_mock.adapter_limits = adapter;
    g_mock.adapter_limits_status = status;
    WGPUDevice dev = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev != NULL);
    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev);
    wink_waffle_release_device();
    wink_waffle_shutdown_instance();
    return g_mock.requested;
}

enum {
    TEST_GIB = 1u << 30,
    TEST_DEFAULT_MAX_BUFFER = 256u * 1024u * 1024u,
    TEST_OFFSET_ALIGNMENT_FLOOR = 32u,
    TEST_BUFFER_HEADROOM = 256u
};

/* Written out here rather than shared with wink_waffle.c, so that dropping a
 * field there fails this test. */
#define TEST_FORWARDED_U32_LIMITS(X) \
    X(maxTextureDimension1D) \
    X(maxTextureDimension2D) \
    X(maxTextureDimension3D) \
    X(maxTextureArrayLayers) \
    X(maxDynamicUniformBuffersPerPipelineLayout) \
    X(maxDynamicStorageBuffersPerPipelineLayout) \
    X(maxSampledTexturesPerShaderStage) \
    X(maxSamplersPerShaderStage) \
    X(maxStorageBuffersPerShaderStage) \
    X(maxStorageTexturesPerShaderStage) \
    X(maxUniformBuffersPerShaderStage) \
    X(maxVertexAttributes) \
    X(maxInterStageShaderVariables) \
    X(maxColorAttachmentBytesPerSample) \
    X(maxComputeWorkgroupStorageSize) \
    X(maxComputeInvocationsPerWorkgroup) \
    X(maxComputeWorkgroupSizeX) \
    X(maxComputeWorkgroupSizeY) \
    X(maxComputeWorkgroupSizeZ) \
    X(maxComputeWorkgroupsPerDimension)

static void test_forwarded_adapter_limits(void) {
    WGPULimits have = WGPU_LIMITS_INIT;
    uint32_t next = 1001u;
#define TEST_SET_LIMIT(field) have.field = next++;
    TEST_FORWARDED_U32_LIMITS(TEST_SET_LIMIT)
#undef TEST_SET_LIMIT
    WGPULimits want = requested_limits(have, WGPUStatus_Success);
#define TEST_CHECK_LIMIT(field) assert(want.field == have.field);
    TEST_FORWARDED_U32_LIMITS(TEST_CHECK_LIMIT)
#undef TEST_CHECK_LIMIT
}

static void test_adapter_limits(void) {
    WGPULimits have = WGPU_LIMITS_INIT;
    have.maxBufferSize = 4294967292ull;
    have.maxStorageBufferBindingSize = 2147483644u;
    have.maxUniformBufferBindingSize = 65536u;
    have.maxVertexBuffers = 12u;
    have.maxImmediateSize = 64u;
    have.maxTextureDimension3D = 4096u;
    have.minUniformBufferOffsetAlignment = 256u;
    have.minStorageBufferOffsetAlignment = 16u;
    WGPULimits want = requested_limits(have, WGPUStatus_Success);
    assert(want.maxBufferSize == have.maxBufferSize);
    /* gex_wgpu_resource_create's 1 GiB buffer cap, which is 16-byte aligned. */
    assert(want.maxStorageBufferBindingSize == TEST_GIB);
    assert(want.maxUniformBufferBindingSize == have.maxUniformBufferBindingSize);
    /* Unused limits (including Dawn's maxImmediateSize) are not forwarded. */
    assert(want.maxVertexBuffers == WGPU_LIMIT_U32_UNDEFINED);
    assert(want.maxImmediateSize == WGPU_LIMIT_U32_UNDEFINED);
    assert(want.maxTextureDimension3D == have.maxTextureDimension3D);
    assert(want.minUniformBufferOffsetAlignment == have.minUniformBufferOffsetAlignment);
    assert(want.minStorageBufferOffsetAlignment == TEST_OFFSET_ALIGNMENT_FLOOR);
    assert(want.maxTextureDimension2D == WGPU_LIMIT_U32_UNDEFINED);

    have.maxBufferSize = 268435456u;
    have.maxStorageBufferBindingSize = 134217728u;
    have.maxUniformBufferBindingSize = 131072u;
    have.maxTextureDimension3D = 0u;
    have.minUniformBufferOffsetAlignment = 0u;
    have.minStorageBufferOffsetAlignment = WGPU_LIMIT_U32_UNDEFINED;
    want = requested_limits(have, WGPUStatus_Success);
    assert(want.maxBufferSize == have.maxBufferSize);
    assert(want.maxStorageBufferBindingSize == have.maxStorageBufferBindingSize);
    assert(want.maxUniformBufferBindingSize == 65536u);
    assert(want.maxTextureDimension3D == WGPU_LIMIT_U32_UNDEFINED);
    assert(want.minUniformBufferOffsetAlignment == WGPU_LIMIT_U32_UNDEFINED);
    assert(want.minStorageBufferOffsetAlignment == WGPU_LIMIT_U32_UNDEFINED);

    /* A padded allocation of the GL maximum must still fit the binding. */
    have.maxStorageBufferBindingSize = 134217727u;
    want = requested_limits(have, WGPUStatus_Success);
    assert(want.maxStorageBufferBindingSize == 134217712u);
    assert(want.maxStorageBufferBindingSize % 16u == 0u);

    have.maxBufferSize = 1ull << 34;
    have.maxStorageBufferBindingSize = 1ull << 33;
    want = requested_limits(have, WGPUStatus_Success);
    assert(want.maxBufferSize == 4294967292ull);
    assert(want.maxStorageBufferBindingSize == TEST_GIB);

    /* An undefined buffer size leaves the device WebGPU's default. */
    have.maxBufferSize = WGPU_LIMIT_U64_UNDEFINED;
    have.maxStorageBufferBindingSize = 2147483644u;
    want = requested_limits(have, WGPUStatus_Success);
    assert(want.maxBufferSize == WGPU_LIMIT_U64_UNDEFINED);
    assert(want.maxStorageBufferBindingSize == TEST_DEFAULT_MAX_BUFFER - TEST_BUFFER_HEADROOM);

    /* A buffer of exactly maxBufferSize does not allocate on SwiftShader. */
    have.maxBufferSize = TEST_GIB;
    have.maxStorageBufferBindingSize = TEST_GIB;
    want = requested_limits(have, WGPUStatus_Success);
    assert(want.maxBufferSize == TEST_GIB);
    assert(want.maxStorageBufferBindingSize == TEST_GIB - TEST_BUFFER_HEADROOM);

    want = requested_limits(have, WGPUStatus_Error);
    assert(want.maxBufferSize == WGPU_LIMIT_U64_UNDEFINED);
    assert(want.maxStorageBufferBindingSize == WGPU_LIMIT_U64_UNDEFINED);
    assert(want.maxTextureDimension3D == WGPU_LIMIT_U32_UNDEFINED);
    assert(want.minStorageBufferOffsetAlignment == WGPU_LIMIT_U32_UNDEFINED);
}

/* The WGSL cache opens once per acquired device, keyed by the device's limits. */
static uint64_t acquire_and_read_caps_hash(uint32_t max_texture_2d, WGPUStatus limits_status) {
    reset_mock();
    wink_waffle_reset_device_lost();
    g_mock.device_max_texture_2d = max_texture_2d;
    g_mock.device_limits_status = limits_status;
    WGPUDevice dev = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev != NULL);
    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev);
    wink_waffle_release_device();
    wink_waffle_shutdown_instance();
    assert(g_mock.wgsl_cache_open_calls == (limits_status == WGPUStatus_Success ? 1 : 0));
    assert(g_mock.wgsl_cache_close_calls == 1);
    return g_mock.wgsl_cache_caps_hash;
}

static void test_wgsl_cache_keyed_by_device_caps(void) {
    uint64_t first = acquire_and_read_caps_hash(8192u, WGPUStatus_Success);
    uint64_t again = acquire_and_read_caps_hash(8192u, WGPUStatus_Success);
    uint64_t other = acquire_and_read_caps_hash(16384u, WGPUStatus_Success);
    assert(first == again);
    assert(first != other);
    (void)acquire_and_read_caps_hash(8192u, WGPUStatus_Error);
}

void wgpuDevicePushErrorScope(WGPUDevice device, WGPUErrorFilter filter) {
    (void)device;
    mock_lock();
    assert(g_mock.scope_depth < TEST_MAX_ERROR_SCOPES);
    g_mock.scope_filters[g_mock.scope_depth] = filter;
    g_mock.scope_errors[g_mock.scope_depth] = WGPUErrorType_NoError;
    g_mock.scope_depth += 1u;
    if (g_mock.scope_depth > g_mock.max_scope_depth) {
        g_mock.max_scope_depth = g_mock.scope_depth;
    }
    mock_unlock();
}

WGPUFuture wgpuDevicePopErrorScope(
    WGPUDevice device,
    WGPUPopErrorScopeCallbackInfo callbackInfo
) {
    (void)device;
    mock_lock();
    assert(g_mock.scope_depth > 0u);
    g_mock.scope_depth -= 1u;
    WGPUErrorFilter filter = g_mock.scope_filters[g_mock.scope_depth];
    WGPUErrorType err = g_mock.scope_errors[g_mock.scope_depth];
    uint64_t fid = g_mock.next_future_id++;
    for (unsigned i = 0u; i < TEST_MAX_PENDING_SCOPES; ++i) {
        if (g_mock.pending_scopes[i].active) continue;
        g_mock.pending_scopes[i].active = true;
        g_mock.pending_scopes[i].fid = fid;
        g_mock.pending_scopes[i].cb = callbackInfo.callback;
        g_mock.pending_scopes[i].ud1 = callbackInfo.userdata1;
        g_mock.pending_scopes[i].ud2 = callbackInfo.userdata2;
        g_mock.pending_scopes[i].filter = filter;
        g_mock.pending_scopes[i].err = err;
        mock_unlock();
        WGPUFuture out = { fid };
        return out;
    }
    mock_unlock();
    assert(false && "pending_scopes overflow");
    WGPUFuture zero = { 0u };
    return zero;
}

static void record_scope_error_locked(WGPUErrorFilter filter, WGPUErrorType err) {
    if (err == WGPUErrorType_NoError) return;
    for (unsigned i = g_mock.scope_depth; i > 0u; --i) {
        if (g_mock.scope_filters[i - 1u] != filter) continue;
        g_mock.scope_errors[i - 1u] = err;
        return;
    }
}

WGPUBuffer wgpuDeviceCreateBuffer(
    WGPUDevice device,
    WGPUBufferDescriptor const *descriptor
) {
    (void)device;
    bool should_yield = false;
    mock_lock();
    should_yield = g_mock.yield_in_create_buffer;
    WGPUErrorType val_err = g_mock.next_buffer_val_error;
    WGPUErrorType oom_err = g_mock.next_buffer_oom_error;
    if (g_mock.size_driven_buffer_errors && descriptor != NULL) {
        val_err = (descriptor->size == TEST_VAL_FAIL_SIZE)
            ? WGPUErrorType_Validation : WGPUErrorType_NoError;
        oom_err = (descriptor->size == TEST_OOM_FAIL_SIZE)
            ? WGPUErrorType_OutOfMemory : WGPUErrorType_NoError;
    }
    record_scope_error_locked(WGPUErrorFilter_Validation, val_err);
    record_scope_error_locked(WGPUErrorFilter_OutOfMemory, oom_err);
    g_mock.live_buffers += 1;
    mock_unlock();
#if defined(_REENTRANT)
    if (should_yield) sched_yield();
#else
    (void)should_yield;
#endif
    return (WGPUBuffer)calloc(1u, sizeof(struct WGPUBufferImpl));
}

void wgpuBufferDestroy(WGPUBuffer buffer) {
    (void)buffer;
    mock_lock();
    g_mock.buffer_destroy_calls += 1;
    mock_unlock();
}

void wgpuBufferRelease(WGPUBuffer buffer) {
    if (buffer == NULL) return;
    mock_lock();
    g_mock.live_buffers -= 1;
    mock_unlock();
    free(buffer);
}

WGPUTexture wgpuDeviceCreateTexture(
    WGPUDevice device,
    WGPUTextureDescriptor const *descriptor
) {
    (void)device;
    WGPUErrorFilter filter = g_mock.next_texture_error == WGPUErrorType_OutOfMemory
        ? WGPUErrorFilter_OutOfMemory : WGPUErrorFilter_Validation;
    record_scope_error_locked(filter, g_mock.next_texture_error);
    g_mock.live_textures += 1;
    WGPUTexture texture = (WGPUTexture)calloc(1u, sizeof(struct WGPUTextureImpl));
    texture->width = descriptor->size.width;
    texture->height = descriptor->size.height;
    return texture;
}

void wgpuTextureDestroy(WGPUTexture texture) {
    (void)texture;
    g_mock.texture_destroy_calls += 1;
}

static void test_out_of_memory_reaches_mesa(void) {
    reset_mock();
    WGPUDevice dev = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev != NULL && g_mock.registered_error_cb != NULL);
    WGPUStringView msg = { "error", 5u };
    uint32_t seen = wink_waffle_webgpu_error_count();

    g_mock.registered_error_cb(&dev, WGPUErrorType_Validation, msg, NULL, NULL);
    assert(g_mock.out_of_memory_notes == 0);
    g_mock.registered_error_cb(&dev, WGPUErrorType_OutOfMemory, msg, NULL, NULL);
    assert(g_mock.out_of_memory_notes == 1);
    assert(wink_waffle_webgpu_error_count() == seen + 2u);

    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev);
    wink_waffle_release_device();
    wink_waffle_shutdown_instance();
}

static WGPUDevice g_reentrant_check_dev = NULL;
static bool g_reentrant_check_ok = false;

static void reentrant_create_buffer_during_wait(void) {
    WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    desc.size = TEST_CLEAN_BUF_SIZE;
    desc.usage = WGPUBufferUsage_Storage;
    WGPUBuffer inner = (WGPUBuffer)wink_waffle_create_buffer_checked(g_reentrant_check_dev, &desc);
    assert(inner != NULL);
    wgpuBufferRelease(inner);
    g_reentrant_check_ok = true;
}

static void test_create_buffer_checked_error_scopes(void) {
    reset_mock();
    WGPUDevice dev = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev != NULL);
    assert(!wink_waffle_oom_seen());

    WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    desc.size = TEST_CLEAN_BUF_SIZE;
    desc.usage = WGPUBufferUsage_Storage;

    /* 1. Clean allocation returns valid buffer with zero OOM flags, and
     * WaitAny runs with g_waffle_scope_mutex unlocked (re-entrant call works). */
    g_mock.next_buffer_val_error = WGPUErrorType_NoError;
    g_mock.next_buffer_oom_error = WGPUErrorType_NoError;
    g_reentrant_check_dev = dev;
    g_reentrant_check_ok = false;
    g_mock.on_scope_wait_hook = reentrant_create_buffer_during_wait;
    WGPUBuffer ok_buf = (WGPUBuffer)wink_waffle_create_buffer_checked(dev, &desc);
    assert(ok_buf != NULL);
    assert(g_reentrant_check_ok);
    assert(g_mock.live_buffers == 1);
    assert(g_mock.scope_depth == 0u);
    assert(g_mock.max_scope_depth == TEST_EXPECTED_SCOPE_DEPTH);
    assert(!wink_waffle_oom_seen());
    assert(g_mock.out_of_memory_notes == 0);
    wgpuBufferRelease(ok_buf);
    assert(g_mock.live_buffers == 0);

    /* 2. Validation error destroys & releases invalid buffer without setting OOM. */
    g_mock.next_buffer_val_error = WGPUErrorType_Validation;
    g_mock.next_buffer_oom_error = WGPUErrorType_NoError;
    g_mock.buffer_destroy_calls = 0;
    WGPUBuffer val_buf = (WGPUBuffer)wink_waffle_create_buffer_checked(dev, &desc);
    assert(val_buf == NULL);
    assert(g_mock.live_buffers == 0);
    assert(g_mock.buffer_destroy_calls == 1);
    assert(g_mock.scope_depth == 0u);
    assert(!wink_waffle_oom_seen());
    assert(g_mock.out_of_memory_notes == 0);

    /* 3. OOM destroys & releases invalid buffer, notes GL_OUT_OF_MEMORY, latches oom_seen. */
    g_mock.next_buffer_val_error = WGPUErrorType_NoError;
    g_mock.next_buffer_oom_error = WGPUErrorType_OutOfMemory;
    g_mock.buffer_destroy_calls = 0;
    WGPUBuffer oom_buf = (WGPUBuffer)wink_waffle_create_buffer_checked(dev, &desc);
    assert(oom_buf == NULL);
    assert(g_mock.live_buffers == 0);
    assert(g_mock.buffer_destroy_calls == 1);
    assert(g_mock.scope_depth == 0u);
    assert(wink_waffle_oom_seen());
    assert(g_mock.out_of_memory_notes == 1);

    /* 4. WaitAny failure destroys buffer and instance teardown cancels pending waits cleanly. */
    g_mock.fail_wait_any = true;
    g_mock.buffer_destroy_calls = 0;
    WGPUBuffer wait_fail_buf = (WGPUBuffer)wink_waffle_create_buffer_checked(dev, &desc);
    assert(wait_fail_buf == NULL);
    assert(g_mock.live_buffers == 0);
    assert(g_mock.buffer_destroy_calls == 1);
    g_mock.fail_wait_any = false;

    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev);
    wink_waffle_release_device();
    assert(!wink_waffle_oom_seen());
    wink_waffle_shutdown_instance();
    assert(g_mock.live_instances == 0);
    assert(g_mock.live_buffers == 0);
}

/* A refused texture is destroyed and released, and only one that had no memory
 * is reported as GL_OUT_OF_MEMORY. */
static void test_create_texture_checked_error_scopes(void) {
    static const WGPUErrorType errors[] = {
        WGPUErrorType_NoError, WGPUErrorType_Validation, WGPUErrorType_OutOfMemory
    };
    WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    desc.size = (WGPUExtent3D){64u, 32u, 1u};
    desc.format = WGPUTextureFormat_R32Uint;
    desc.usage = WGPUTextureUsage_RenderAttachment;
    for (size_t i = 0u; i < sizeof(errors) / sizeof(errors[0]); ++i) {
        const bool made = errors[i] == WGPUErrorType_NoError;
        const bool no_memory = errors[i] == WGPUErrorType_OutOfMemory;
        reset_mock();
        WGPUDevice dev = (WGPUDevice)wink_waffle_acquire_device();
        assert(dev != NULL);
        const int textures = g_mock.live_textures;
        g_mock.next_texture_error = errors[i];
        WGPUTexture texture = (WGPUTexture)wink_waffle_create_texture_checked(dev, &desc);
        assert((texture != NULL) == made);
        assert(!made || wgpuTextureGetWidth(texture) == desc.size.width);
        assert(g_mock.live_textures == textures + (made ? 1 : 0));
        assert(g_mock.texture_destroy_calls == (made ? 0 : 1));
        assert(g_mock.scope_depth == 0u);
        assert(g_mock.max_scope_depth == TEST_EXPECTED_SCOPE_DEPTH);
        assert(wink_waffle_oom_seen() == no_memory);
        assert(g_mock.out_of_memory_notes == (no_memory ? 1 : 0));
        wgpuTextureRelease(texture);

        g_mock.next_texture_error = WGPUErrorType_NoError;
        g_mock.fail_wait_any = true;
        assert(wink_waffle_create_texture_checked(dev, &desc) == NULL);
        assert(g_mock.live_textures == textures);
        g_mock.fail_wait_any = false;

        wink_waffle_begin_shutdown();
        wgpuDeviceRelease(dev);
        wink_waffle_release_device();
        wink_waffle_shutdown_instance();
        assert(g_mock.live_instances == 0);
    }
}

#if defined(_REENTRANT)
enum {
    TEST_CONCURRENT_SCOPE_THREADS = 4,
    TEST_CONCURRENT_SCOPE_ITERS = 64
};

typedef struct ConcurrentBufArgs {
    WGPUDevice dev;
    int worker_id;
} ConcurrentBufArgs;

static void *concurrent_create_buffer_worker(void *arg) {
    ConcurrentBufArgs *a = (ConcurrentBufArgs *)arg;
    for (int i = 0; i < TEST_CONCURRENT_SCOPE_ITERS; ++i) {
        WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
        desc.usage = WGPUBufferUsage_Storage;
        int kind = (a->worker_id + i) % 3;
        if (kind == 0) desc.size = TEST_CLEAN_BUF_SIZE;
        else if (kind == 1) desc.size = TEST_VAL_FAIL_SIZE;
        else desc.size = TEST_OOM_FAIL_SIZE;

        WGPUBuffer buf = (WGPUBuffer)wink_waffle_create_buffer_checked(a->dev, &desc);
        if (kind == 0) {
            assert(buf != NULL);
            wgpuBufferRelease(buf);
        } else {
            assert(buf == NULL);
        }
    }
    return NULL;
}

static void test_concurrent_create_buffer_checked(void) {
    reset_mock();
    WGPUDevice dev = (WGPUDevice)wink_waffle_acquire_device();
    assert(dev != NULL);
    g_mock.size_driven_buffer_errors = true;
    g_mock.yield_in_create_buffer = true;

    pthread_t tids[TEST_CONCURRENT_SCOPE_THREADS];
    ConcurrentBufArgs args[TEST_CONCURRENT_SCOPE_THREADS];
    for (int t = 0; t < TEST_CONCURRENT_SCOPE_THREADS; ++t) {
        args[t].dev = dev;
        args[t].worker_id = t;
        assert(pthread_create(&tids[t], NULL, concurrent_create_buffer_worker, &args[t]) == 0);
    }
    for (int t = 0; t < TEST_CONCURRENT_SCOPE_THREADS; ++t) {
        assert(pthread_join(tids[t], NULL) == 0);
    }

    assert(g_mock.scope_depth == 0u);
    assert(g_mock.max_scope_depth == TEST_EXPECTED_SCOPE_DEPTH);
    assert(g_mock.live_buffers == 0);
    assert(wink_waffle_oom_seen());
    assert(g_mock.out_of_memory_notes > 0);

    wink_waffle_begin_shutdown();
    wgpuDeviceRelease(dev);
    wink_waffle_release_device();
    wink_waffle_shutdown_instance();
    assert(g_mock.live_instances == 0);
    assert(g_mock.live_buffers == 0);
}
#endif

int main(void) {
    test_forwarded_adapter_limits();
    test_adapter_limits();
    test_wgsl_cache_keyed_by_device_caps();
    test_map_wait_heap_storage();
    test_acquire_failed_wait_live_future_cancel();
    test_swap_checked_copy_submit_and_timeout();
    test_surface_health_and_swap_rebind_classification();
    test_direct_surface_and_configure_bounds();
    test_surface_format_negotiation();
    test_instance_drop(WGPUDeviceLostReason_CallbackCancelled, false);
    test_instance_drop(WGPUDeviceLostReason_Unknown, true);
    test_instance_drop(WGPUDeviceLostReason_FailedCreation, true);
    test_loss_before_instance_drop(WGPUDeviceLostReason_CallbackCancelled, false);
    test_loss_before_instance_drop(WGPUDeviceLostReason_CallbackCancelled, true);
    test_loss_before_instance_drop(WGPUDeviceLostReason_Destroyed, false);
    test_device_loss_latch_survives_shutdown_and_reinit();
    test_out_of_memory_reaches_mesa();
    test_create_buffer_checked_error_scopes();
    test_create_texture_checked_error_scopes();
#if defined(_REENTRANT)
    test_concurrent_wait_block_refcount();
    test_concurrent_create_buffer_checked();
#endif
    printf("WINK_BACKEND_UNIT_OK\n");
    return 0;
}
