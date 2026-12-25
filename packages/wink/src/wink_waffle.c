/* SPDX-License-Identifier: MIT */
/*
 * Waffle platform backend for Wink (replaces library_wink.js on wasm32-wasip1
 * and wasm32-wasip1-threads). Uses libwaffle-webgpu.a directly with TimedWaitAny
 * blocking waits, adapter feature intersection, adapter-clamped limits,
 * thread-safe heap-owned wait callback storage, checked surface copy/submit/
 * present, and Wayland/direct surfaces.
 */
#include "wink_waffle.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"

#if defined(__wasm_atomics__) || defined(_REENTRANT)
#define WAFFLE_WINK_THREADED 1
#include <pthread.h>
#include <stdatomic.h>
static pthread_mutex_t g_waffle_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_waffle_scope_mutex = PTHREAD_MUTEX_INITIALIZER;
static inline void wink_waffle_lock(void) { pthread_mutex_lock(&g_waffle_mutex); }
static inline void wink_waffle_unlock(void) { pthread_mutex_unlock(&g_waffle_mutex); }
static inline void wink_waffle_scope_lock(void) { pthread_mutex_lock(&g_waffle_scope_mutex); }
static inline void wink_waffle_scope_unlock(void) { pthread_mutex_unlock(&g_waffle_scope_mutex); }
typedef _Atomic uint32_t wink_atomic_u32;
typedef _Atomic bool wink_atomic_bool;
static inline uint32_t wink_atomic_inc_u32(wink_atomic_u32 *v) {
    return atomic_fetch_add_explicit(v, 1u, memory_order_relaxed);
}
static inline uint32_t wink_atomic_load_u32(const wink_atomic_u32 *v) {
    return atomic_load_explicit(v, memory_order_acquire);
}
static inline void wink_atomic_store_u32(wink_atomic_u32 *v, uint32_t val) {
    atomic_store_explicit(v, val, memory_order_release);
}
static inline bool wink_atomic_load_bool(const wink_atomic_bool *v) {
    return atomic_load_explicit(v, memory_order_acquire);
}
static inline void wink_atomic_store_bool(wink_atomic_bool *v, bool val) {
    atomic_store_explicit(v, val, memory_order_release);
}
#else
static inline void wink_waffle_lock(void) {}
static inline void wink_waffle_unlock(void) {}
static inline void wink_waffle_scope_lock(void) {}
static inline void wink_waffle_scope_unlock(void) {}
typedef uint32_t wink_atomic_u32;
typedef bool wink_atomic_bool;
static inline uint32_t wink_atomic_inc_u32(wink_atomic_u32 *v) { return (*v)++; }
static inline uint32_t wink_atomic_load_u32(const wink_atomic_u32 *v) { return *v; }
static inline void wink_atomic_store_u32(wink_atomic_u32 *v, uint32_t val) { *v = val; }
static inline bool wink_atomic_load_bool(const wink_atomic_bool *v) { return *v; }
static inline void wink_atomic_store_bool(wink_atomic_bool *v, bool val) { *v = val; }
#endif

/* Defined by wink.c. */
extern void wink_set_device_lost(void);
extern int wink_device_lost(void);

enum {
    WINK_WAFFLE_TIMED_WAIT_MAX = 16u,
    WINK_WAFFLE_MAX_LOGGED_ERRORS = 32u,
    WINK_WAFFLE_WAIT_INITIAL_REFS = 2u,
    WINK_WAFFLE_COPY_ALIGNMENT = 4u,
    WINK_WAFFLE_MAX_UNIFORM_BLOCK = 64u * 1024u,
    /* gex_wgpu_resource_create pads every buffer to 16 bytes and refuses a
     * PIPE_BUFFER over 1 GiB. A buffer the CPU writes or maps gets a guest
     * memory shadow of its whole size, so the cap is a wasm32 constraint. */
    WINK_WAFFLE_GL_BUFFER_ALIGNMENT = 16u,
    WINK_WAFFLE_GL_BUFFER_MAX = 1u << 30,
    /* Dawn's Vulkan backend allocates a few bytes past every vertex or index
     * buffer, which each gex_wgpu buffer is, and the driver aligns the result.
     * Where maxBufferSize is also the largest allocation, as on SwiftShader,
     * buffers of it or 16 bytes less fail. 256 is the largest offset
     * alignment a device may ask for. */
    WINK_WAFFLE_BUFFER_HEADROOM = 256u,
    /* WebGPU refuses offset alignments below its defaults' floor of 32. */
    WINK_WAFFLE_MIN_OFFSET_ALIGNMENT = 32u,
    /* What a device gets for an undefined maxBufferSize request. */
    WINK_WAFFLE_DEFAULT_MAX_BUFFER_SIZE = 256u * 1024u * 1024u
};

/* Desired feature list matching upstream library_wink.js:114-124, and PrimitiveIndex. */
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
    /* The driver numbers the triangles of a draw with it (gex_wgpu_depth_split.h). */
    WGPUFeatureName_PrimitiveIndex,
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

typedef struct WinkWaffleErrorScopeWait {
    uint32_t refs;
    WGPUPopErrorScopeStatus status;
    WGPUErrorType type;
    bool done;
} WinkWaffleErrorScopeWait;

static WGPUInstance g_waffle_instance = NULL;
static WGPUAdapter g_waffle_adapter = NULL;
static wink_atomic_u32 g_waffle_error_count = 0u;
static wink_atomic_bool g_waffle_oom_seen = false;
static uint32_t g_waffle_live_map_waits = 0u;
static wink_atomic_bool g_waffle_shutting_down = false;
/* The SDK cancels pending callbacks synchronously on the thread dropping
 * the instance. Ordinary device shutdown keeps that instance alive. */
static _Thread_local bool g_waffle_releasing_instance = false;
static wink_atomic_bool g_waffle_unexpected_device_lost = false;
static bool g_waffle_atexit_registered = false;

void wink_waffle_shutdown_instance(void) {
    wink_atomic_store_bool(&g_waffle_shutting_down, true);
    wink_waffle_lock();
    WGPUAdapter adapter = g_waffle_adapter;
    WGPUInstance inst = g_waffle_instance;
    g_waffle_adapter = NULL;
    g_waffle_instance = NULL;
    wink_waffle_unlock();

    if (inst != NULL) {
        wgpuInstanceProcessEvents(inst);
    }
    if (adapter != NULL) {
        wgpuAdapterRelease(adapter);
    }
    if (inst != NULL) {
        g_waffle_releasing_instance = true;
        wgpuInstanceRelease(inst);
        g_waffle_releasing_instance = false;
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

static bool adapter_wait_release_locked(AdapterWait *wait, WGPUAdapter *out_release) {
    if (wait == NULL) return false;
    wait->refs -= 1u;
    if (wait->refs > 0u) return false;
    *out_release = wait->adapter;
    wait->adapter = NULL;
    return true;
}

static bool device_wait_release_locked(DeviceWait *wait, WGPUDevice *out_release) {
    if (wait == NULL) return false;
    wait->refs -= 1u;
    if (wait->refs > 0u) return false;
    *out_release = wait->device;
    wait->device = NULL;
    return true;
}

static bool map_wait_release_locked(WinkWaffleMapWait *wait) {
    if (wait == NULL) return false;
    wait->refs -= 1u;
    if (wait->refs > 0u) return false;
    if (g_waffle_live_map_waits > 0u) {
        g_waffle_live_map_waits -= 1u;
    }
    return true;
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
    WGPUAdapter abandoned_adapter = NULL;
    WGPUAdapter owned_adapter = NULL;
    bool log_failure = false;

    wink_waffle_lock();
    if (wait->abandoned) {
        abandoned_adapter = adapter;
    } else {
        wait->status = status;
        wait->adapter = adapter;
        wait->done = true;
        log_failure = (status != WGPURequestAdapterStatus_Success);
    }
    bool should_free = adapter_wait_release_locked(wait, &owned_adapter);
    wink_waffle_unlock();

    if (log_failure) {
        fprintf(
            stderr,
            "wink: adapter request failed: %.*s\n",
            string_view_len(message),
            string_view_text(message)
        );
    }
    if (abandoned_adapter != NULL) wgpuAdapterRelease(abandoned_adapter);
    if (owned_adapter != NULL) wgpuAdapterRelease(owned_adapter);
    if (should_free) free(wait);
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
    WGPUDevice abandoned_device = NULL;
    WGPUDevice owned_device = NULL;
    bool log_failure = false;

    wink_waffle_lock();
    if (wait->abandoned) {
        abandoned_device = device;
    } else {
        wait->status = status;
        wait->device = device;
        wait->done = true;
        log_failure = (status != WGPURequestDeviceStatus_Success);
    }
    bool should_free = device_wait_release_locked(wait, &owned_device);
    wink_waffle_unlock();

    if (log_failure) {
        fprintf(
            stderr,
            "wink: device request failed: %.*s\n",
            string_view_len(message),
            string_view_text(message)
        );
    }
    if (abandoned_device != NULL) wgpuDeviceRelease(abandoned_device);
    if (owned_device != NULL) wgpuDeviceRelease(owned_device);
    if (should_free) free(wait);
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

    wink_waffle_lock();
    wait->status = status;
    if (message.data != NULL && message.length != 0u) {
        size_t len = (message.length == WGPU_STRLEN) ? strlen(message.data) : message.length;
        size_t cap = sizeof(wait->message) - 1u;
        size_t n = (len < cap) ? len : cap;
        memcpy(wait->message, message.data, n);
        wait->message[n] = '\0';
    }
    wait->done = true;
    bool should_free = map_wait_release_locked(wait);
    wink_waffle_unlock();

    if (should_free) free(wait);
}

void wink_waffle_handle_device_lost(uint32_t reason, const char *message, size_t message_len) {
    if (reason == WGPUDeviceLostReason_CallbackCancelled && g_waffle_releasing_instance) {
        return;
    }
    if (wink_atomic_load_bool(&g_waffle_shutting_down)
        && reason == (uint32_t)WGPUDeviceLostReason_Destroyed) {
        return;
    }
    wink_atomic_store_bool(&g_waffle_unexpected_device_lost, true);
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

/* Mesa, main/errors.c: glGetError returns GL_OUT_OF_MEMORY from now on. */
extern void _mesa_note_out_of_memory(void);

static void on_error_scope_popped(
    WGPUPopErrorScopeStatus status,
    WGPUErrorType type,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)message;
    (void)userdata2;
    WinkWaffleErrorScopeWait *wait = (WinkWaffleErrorScopeWait *)userdata1;
    if (wait == NULL) return;
    wink_waffle_lock();
    wait->status = status;
    wait->type = type;
    wait->done = true;
    wait->refs -= 1u;
    bool should_free = (wait->refs == 0u);
    wink_waffle_unlock();
    if (should_free) free(wait);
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
    if (type == WGPUErrorType_OutOfMemory) {
        wink_atomic_store_bool(&g_waffle_oom_seen, true);
        _mesa_note_out_of_memory();
    }
    uint32_t seen = wink_atomic_inc_u32(&g_waffle_error_count);
    if (seen >= WINK_WAFFLE_MAX_LOGGED_ERRORS) return;
    fprintf(
        stderr,
        "wink: WebGPU error (type=%u): %.*s\n",
        (unsigned)type,
        string_view_len(message),
        string_view_text(message)
    );
}

static WGPUInstance ensure_and_retain_instance(void) {
    wink_waffle_lock();
    if (g_waffle_instance == NULL) {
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
    }
    WGPUInstance inst = g_waffle_instance;
    if (inst != NULL) {
        wgpuInstanceAddRef(inst);
    }
    wink_waffle_unlock();
    return inst;
}

static WGPUInstance retain_existing_instance(void) {
    wink_waffle_lock();
    WGPUInstance inst = g_waffle_instance;
    if (inst != NULL) {
        wgpuInstanceAddRef(inst);
    }
    wink_waffle_unlock();
    return inst;
}

static bool wink_waffle_wait_future_for(WGPUInstance inst, WGPUFuture future, uint64_t timeout_ns) {
    if (inst == NULL || future.id == 0u) return false;
    WGPUFutureWaitInfo wait_info = WGPU_FUTURE_WAIT_INFO_INIT;
    wait_info.future = future;
    WGPUWaitStatus status = wgpuInstanceWaitAny(inst, 1u, &wait_info, timeout_ns);
    return status == WGPUWaitStatus_Success && wait_info.completed != 0u;
}

static bool wink_waffle_wait_future_on(WGPUInstance inst, WGPUFuture future) {
    return wink_waffle_wait_future_for(inst, future, UINT64_MAX);
}

static bool wink_waffle_wait_future(WGPUFuture future) {
    if (future.id == 0u) return false;
    WGPUInstance inst = retain_existing_instance();
    if (inst == NULL) return false;
    bool ok = wink_waffle_wait_future_on(inst, future);
    wgpuInstanceRelease(inst);
    return ok;
}

bool wink_waffle_wait(uint64_t future_id) {
    return wink_waffle_wait_future((WGPUFuture){ future_id });
}

bool wink_waffle_poll(uint64_t future_id) {
    WGPUInstance inst = retain_existing_instance();
    if (inst == NULL) return false;
    const bool ran = wink_waffle_wait_future_for(inst, (WGPUFuture){ future_id }, 0u);
    wgpuInstanceRelease(inst);
    return ran;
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
    wink_waffle_lock();
    g_waffle_live_map_waits += 1u;
    wink_waffle_unlock();

    WGPUBufferMapCallbackInfo cb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = on_buffer_map_done;
    cb.userdata1 = wait;

    WGPUFuture future = wgpuBufferMapAsync(
        (WGPUBuffer)buffer, WGPUMapMode_Read, offset, size, cb
    );
    bool wait_ok = (future.id != 0u) && wink_waffle_wait_future(future);

    bool ok = false;
    wink_waffle_lock();
    if (future.id == 0u) {
        ok = wait->done;
        if (!ok) {
            (void)map_wait_release_locked(wait);
        }
    } else {
        ok = wait_ok && wait->done;
    }
    if (ok) {
        if (out_status != NULL) *out_status = (uint32_t)wait->status;
        copy_wait_message(wait, out_message, out_message_cap);
    }
    bool should_free = map_wait_release_locked(wait);
    wink_waffle_unlock();

    if (should_free) free(wait);
    return ok;
}

static WinkWaffleErrorScopeWait *alloc_error_scope_wait(void) {
    WinkWaffleErrorScopeWait *wait =
        (WinkWaffleErrorScopeWait *)calloc(1u, sizeof(*wait));
    if (wait == NULL) return NULL;
    wait->refs = WINK_WAFFLE_WAIT_INITIAL_REFS;
    wait->status = WGPUPopErrorScopeStatus_Error;
    wait->type = WGPUErrorType_Unknown;
    return wait;
}

static WGPUFuture pop_error_scope_begin(
    WGPUDevice dev,
    WinkWaffleErrorScopeWait *wait
) {
    WGPUPopErrorScopeCallbackInfo cb = WGPU_POP_ERROR_SCOPE_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = on_error_scope_popped;
    cb.userdata1 = wait;
    return wgpuDevicePopErrorScope(dev, cb);
}

static bool pop_error_scope_finish(
    WGPUInstance inst,
    WGPUFuture future,
    WinkWaffleErrorScopeWait *wait,
    WGPUPopErrorScopeStatus *out_status,
    WGPUErrorType *out_type
) {
    *out_status = WGPUPopErrorScopeStatus_Error;
    *out_type = WGPUErrorType_Unknown;
    if (wait == NULL) return false;
    bool wait_ok = (future.id != 0u) && wink_waffle_wait_future_on(inst, future);
    bool ok = false;
    wink_waffle_lock();
    if (future.id == 0u) {
        ok = wait->done;
        if (!ok) wait->refs -= 1u;
    } else {
        ok = wait_ok && wait->done;
    }
    if (ok) {
        *out_status = wait->status;
        *out_type = wait->type;
    }
    wait->refs -= 1u;
    bool should_free = (wait->refs == 0u);
    wink_waffle_unlock();
    if (should_free) free(wait);
    return ok;
}

bool wink_waffle_oom_seen(void) {
    return wink_atomic_load_bool(&g_waffle_oom_seen);
}

typedef struct WinkWaffleErrorScopes {
    WGPUInstance instance;
    WinkWaffleErrorScopeWait *validation;
    WinkWaffleErrorScopeWait *oom;
} WinkWaffleErrorScopes;

/* Opens OutOfMemory + Validation error scopes on dev and holds the scope lock
 * until error_scopes_close: Push -> create -> Pop is serialized across threads
 * sharing dev, so that LIFO error scopes cannot interleave. */
static bool error_scopes_open(WGPUDevice dev, WinkWaffleErrorScopes *scopes) {
    scopes->instance = retain_existing_instance();
    if (scopes->instance == NULL) return false;
    scopes->validation = alloc_error_scope_wait();
    scopes->oom = alloc_error_scope_wait();
    if (scopes->validation == NULL || scopes->oom == NULL) {
        free(scopes->validation);
        free(scopes->oom);
        wgpuInstanceRelease(scopes->instance);
        return false;
    }
    wink_waffle_scope_lock();
    wgpuDevicePushErrorScope(dev, WGPUErrorFilter_OutOfMemory);
    wgpuDevicePushErrorScope(dev, WGPUErrorFilter_Validation);
    return true;
}

/* Closes them and waits for the answer: whether nothing went wrong between. An
 * allocation that failed is reported as GL_OUT_OF_MEMORY. */
static bool error_scopes_close(WGPUDevice dev, WinkWaffleErrorScopes *scopes) {
    WGPUFuture val_future = pop_error_scope_begin(dev, scopes->validation);
    WGPUFuture oom_future = pop_error_scope_begin(dev, scopes->oom);
    /* Released before WaitAny so pop callbacks cannot deadlock and other
     * threads can proceed. */
    wink_waffle_scope_unlock();

    WGPUPopErrorScopeStatus val_status = WGPUPopErrorScopeStatus_Error;
    WGPUErrorType val_type = WGPUErrorType_Unknown;
    bool val_ok = pop_error_scope_finish(
        scopes->instance, val_future, scopes->validation, &val_status, &val_type);

    WGPUPopErrorScopeStatus oom_status = WGPUPopErrorScopeStatus_Error;
    WGPUErrorType oom_type = WGPUErrorType_Unknown;
    bool oom_ok = pop_error_scope_finish(
        scopes->instance, oom_future, scopes->oom, &oom_status, &oom_type);
    wgpuInstanceRelease(scopes->instance);

    bool hit_oom = oom_ok && oom_status == WGPUPopErrorScopeStatus_Success
        && oom_type == WGPUErrorType_OutOfMemory;
    if (hit_oom) {
        wink_atomic_store_bool(&g_waffle_oom_seen, true);
        _mesa_note_out_of_memory();
    }
    return val_ok && oom_ok
        && val_status == WGPUPopErrorScopeStatus_Success
        && oom_status == WGPUPopErrorScopeStatus_Success
        && val_type == WGPUErrorType_NoError
        && oom_type == WGPUErrorType_NoError;
}

/* Create a WebGPU buffer inside error scopes so a GPU-side allocation failure
 * (which returns a non-NULL invalid WGPUBuffer in WebGPU/Dawn) is caught
 * immediately, destroyed, reported as GL_OUT_OF_MEMORY, and never returned to
 * cascade into BindGroup / CommandBuffer errors. */
void *wink_waffle_create_buffer_checked(void *device, const void *desc) {
    if (device == NULL || desc == NULL) return NULL;
    WGPUDevice dev = (WGPUDevice)device;
    WinkWaffleErrorScopes scopes;
    if (!error_scopes_open(dev, &scopes)) return NULL;
    WGPUBuffer buf = wgpuDeviceCreateBuffer(dev, (const WGPUBufferDescriptor *)desc);
    if (error_scopes_close(dev, &scopes) || buf == NULL) return buf;
    wgpuBufferDestroy(buf);
    wgpuBufferRelease(buf);
    return NULL;
}

/* The same for a texture. */
void *wink_waffle_create_texture_checked(void *device, const void *desc) {
    if (device == NULL || desc == NULL) return NULL;
    WGPUDevice dev = (WGPUDevice)device;
    WinkWaffleErrorScopes scopes;
    if (!error_scopes_open(dev, &scopes)) return NULL;
    WGPUTexture texture = wgpuDeviceCreateTexture(dev, (const WGPUTextureDescriptor *)desc);
    if (error_scopes_close(dev, &scopes) || texture == NULL) return texture;
    wgpuTextureDestroy(texture);
    wgpuTextureRelease(texture);
    return NULL;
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

/* Standard WebGPU upper-bound limits that gex_wgpu reads or relies on.
 * Unused fields (including Dawn's maxImmediateSize) stay undefined so
 * requestDevice only asks for limits Wink actually consumes. */
#define WINK_WAFFLE_USED_U32_LIMITS(X) \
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

static uint32_t upper_u32_limit(uint32_t available) {
    if (available == WGPU_LIMIT_U32_UNDEFINED || available == 0u) return WGPU_LIMIT_U32_UNDEFINED;
    return available;
}

static uint64_t buffer_limit(uint64_t available, uint64_t ceiling, uint64_t alignment) {
    if (available == WGPU_LIMIT_U64_UNDEFINED || available == 0u) return WGPU_LIMIT_U64_UNDEFINED;
    uint64_t bytes = available < ceiling ? available : ceiling;
    uint64_t aligned = bytes - bytes % alignment;
    return aligned == 0u ? WGPU_LIMIT_U64_UNDEFINED : aligned;
}

static uint64_t granted_buffer_size(uint64_t requested) {
    return requested == WGPU_LIMIT_U64_UNDEFINED ? WINK_WAFFLE_DEFAULT_MAX_BUFFER_SIZE : requested;
}

/* Lower is better for an alignment, down to WebGPU's floor. */
static uint32_t offset_alignment(uint32_t available) {
    if (available == WGPU_LIMIT_U32_UNDEFINED || available == 0u) return WGPU_LIMIT_U32_UNDEFINED;
    return available > WINK_WAFFLE_MIN_OFFSET_ALIGNMENT ? available : WINK_WAFFLE_MIN_OFFSET_ALIGNMENT;
}

static WGPULimits required_limits_for_adapter(WGPUAdapter adapter) {
    WGPULimits have = WGPU_LIMITS_INIT;
    WGPULimits want = WGPU_LIMITS_INIT;
    if (wgpuAdapterGetLimits(adapter, &have) != WGPUStatus_Success) return want;

#define WINK_WAFFLE_COPY_U32_LIMIT(field) want.field = upper_u32_limit(have.field);
    WINK_WAFFLE_USED_U32_LIMITS(WINK_WAFFLE_COPY_U32_LIMIT)
#undef WINK_WAFFLE_COPY_U32_LIMIT

    /* GPU-only copies use unsigned byte counts. Queue writes and read maps
     * cross the wire in slices. */
    want.maxBufferSize = buffer_limit(have.maxBufferSize, UINT32_MAX, WINK_WAFFLE_COPY_ALIGNMENT);
    /* GL_MAX_SHADER_STORAGE_BLOCK_SIZE and GL_MAX_TEXTURE_BUFFER_SIZE come
     * from this binding size: a GL buffer that large must allocate, pad and
     * bind within the buffer size the device can really allocate. */
    uint64_t buffer = granted_buffer_size(want.maxBufferSize) - WINK_WAFFLE_BUFFER_HEADROOM;
    uint64_t gl_buffer = buffer < WINK_WAFFLE_GL_BUFFER_MAX ? buffer : WINK_WAFFLE_GL_BUFFER_MAX;
    want.maxStorageBufferBindingSize =
        buffer_limit(have.maxStorageBufferBindingSize, gl_buffer, WINK_WAFFLE_GL_BUFFER_ALIGNMENT);
    /* gex_wgpu_init_caps exposes 64 KiB uniform blocks. */
    want.maxUniformBufferBindingSize = buffer_limit(
        have.maxUniformBufferBindingSize, WINK_WAFFLE_MAX_UNIFORM_BLOCK, WINK_WAFFLE_GL_BUFFER_ALIGNMENT
    );
    want.minUniformBufferOffsetAlignment = offset_alignment(have.minUniformBufferOffsetAlignment);
    want.minStorageBufferOffsetAlignment = offset_alignment(have.minStorageBufferOffsetAlignment);
    return want;
}

/* Every WGPULimits field, so the WGSL cache file is keyed by all of them. */
#define WINK_WAFFLE_LIMIT_FIELDS(X) \
    X(maxTextureDimension1D) \
    X(maxTextureDimension2D) \
    X(maxTextureDimension3D) \
    X(maxTextureArrayLayers) \
    X(maxBindGroups) \
    X(maxBindGroupsPlusVertexBuffers) \
    X(maxBindingsPerBindGroup) \
    X(maxDynamicUniformBuffersPerPipelineLayout) \
    X(maxDynamicStorageBuffersPerPipelineLayout) \
    X(maxSampledTexturesPerShaderStage) \
    X(maxSamplersPerShaderStage) \
    X(maxStorageBuffersPerShaderStage) \
    X(maxStorageTexturesPerShaderStage) \
    X(maxUniformBuffersPerShaderStage) \
    X(maxUniformBufferBindingSize) \
    X(maxStorageBufferBindingSize) \
    X(minUniformBufferOffsetAlignment) \
    X(minStorageBufferOffsetAlignment) \
    X(maxVertexBuffers) \
    X(maxBufferSize) \
    X(maxVertexAttributes) \
    X(maxVertexBufferArrayStride) \
    X(maxInterStageShaderVariables) \
    X(maxColorAttachments) \
    X(maxColorAttachmentBytesPerSample) \
    X(maxComputeWorkgroupStorageSize) \
    X(maxComputeInvocationsPerWorkgroup) \
    X(maxComputeWorkgroupSizeX) \
    X(maxComputeWorkgroupSizeY) \
    X(maxComputeWorkgroupSizeZ) \
    X(maxComputeWorkgroupsPerDimension) \
    X(maxImmediateSize)

static const uint64_t k_fnv1a_offset = 0xcbf29ce484222325ull;
static const uint64_t k_fnv1a_prime = 0x100000001b3ull;
enum { WINK_WAFFLE_BITS_PER_BYTE = 8u, WINK_WAFFLE_BYTE_MASK = 0xffu };

static uint64_t fnv1a_u64(uint64_t hash, uint64_t value) {
    for (unsigned i = 0u; i < sizeof(value); ++i) {
        hash ^= (value >> (i * WINK_WAFFLE_BITS_PER_BYTE)) & WINK_WAFFLE_BYTE_MASK;
        hash *= k_fnv1a_prime;
    }
    return hash;
}

/* The device's limits and features: what Wink's translated shaders target. */
static bool device_caps_hash(
    WGPUDevice device,
    const WGPUFeatureName *features,
    size_t feature_count,
    uint64_t *out_hash
) {
    WGPULimits limits = WGPU_LIMITS_INIT;
    if (wgpuDeviceGetLimits(device, &limits) != WGPUStatus_Success) return false;
    uint64_t hash = k_fnv1a_offset;
#define WINK_WAFFLE_HASH_LIMIT(field) hash = fnv1a_u64(hash, (uint64_t)limits.field);
    WINK_WAFFLE_LIMIT_FIELDS(WINK_WAFFLE_HASH_LIMIT)
#undef WINK_WAFFLE_HASH_LIMIT
    hash = fnv1a_u64(hash, (uint64_t)feature_count);
    for (size_t i = 0u; i < feature_count; ++i) {
        hash = fnv1a_u64(hash, (uint64_t)features[i]);
    }
    *out_hash = hash;
    return true;
}

static WGPUAdapter request_adapter_blocking(WGPUInstance inst) {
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

    WGPUFuture future = wgpuInstanceRequestAdapter(inst, &adapter_opts, adapter_cb);
    bool wait_ok = (future.id != 0u) && wink_waffle_wait_future_on(inst, future);

    WGPUAdapter result = NULL;
    WGPUAdapter owned_release = NULL;
    wink_waffle_lock();
    bool ok = (future.id == 0u ? wait->done : (wait_ok && wait->done))
        && wait->status == WGPURequestAdapterStatus_Success
        && wait->adapter != NULL;
    if (ok) {
        result = wait->adapter;
        wait->adapter = NULL;
    } else if (future.id != 0u) {
        wait->abandoned = true;
    } else if (!wait->done) {
        (void)adapter_wait_release_locked(wait, &owned_release);
    }
    bool should_free = adapter_wait_release_locked(wait, &owned_release);
    wink_waffle_unlock();

    if (owned_release != NULL) wgpuAdapterRelease(owned_release);
    if (should_free) free(wait);
    return result;
}

static WGPUDevice request_device_blocking(
    WGPUInstance inst,
    WGPUAdapter adapter,
    const WGPUDeviceDescriptor *desc
) {
    DeviceWait *wait = (DeviceWait *)calloc(1u, sizeof(*wait));
    if (wait == NULL) return NULL;
    wait->refs = WINK_WAFFLE_WAIT_INITIAL_REFS;
    wait->status = WGPURequestDeviceStatus_Error;

    WGPURequestDeviceCallbackInfo dev_cb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dev_cb.mode = WGPUCallbackMode_WaitAnyOnly;
    dev_cb.callback = on_device_ready;
    dev_cb.userdata1 = wait;

    WGPUFuture future = wgpuAdapterRequestDevice(adapter, desc, dev_cb);
    bool wait_ok = (future.id != 0u) && wink_waffle_wait_future_on(inst, future);

    WGPUDevice result = NULL;
    WGPUDevice owned_release = NULL;
    wink_waffle_lock();
    bool ok = (future.id == 0u ? wait->done : (wait_ok && wait->done))
        && wait->status == WGPURequestDeviceStatus_Success
        && wait->device != NULL;
    if (ok) {
        result = wait->device;
        wait->device = NULL;
    } else if (future.id != 0u) {
        wait->abandoned = true;
    } else if (!wait->done) {
        (void)device_wait_release_locked(wait, &owned_release);
    }
    bool should_free = device_wait_release_locked(wait, &owned_release);
    wink_waffle_unlock();

    if (owned_release != NULL) wgpuDeviceRelease(owned_release);
    if (should_free) free(wait);
    return result;
}

static void replace_stored_adapter(WGPUAdapter next) {
    wink_waffle_lock();
    WGPUAdapter prev = g_waffle_adapter;
    g_waffle_adapter = next;
    wink_waffle_unlock();
    if (prev != NULL) {
        wgpuAdapterRelease(prev);
    }
}

void *wink_waffle_acquire_device(void) {
    wink_atomic_store_bool(&g_waffle_shutting_down, false);
    wink_atomic_store_bool(&g_waffle_oom_seen, false);
    WGPUInstance inst = ensure_and_retain_instance();
    if (inst == NULL) {
        fprintf(stderr, "wink: wgpuCreateInstance failed\n");
        return NULL;
    }

    WGPUAdapter adapter = request_adapter_blocking(inst);
    if (adapter == NULL) {
        wgpuInstanceRelease(inst);
        return NULL;
    }

    WGPUFeatureName required_features[WINK_WAFFLE_DESIRED_FEATURE_COUNT];
    size_t feature_count = intersect_adapter_features(
        adapter, required_features, WINK_WAFFLE_DESIRED_FEATURE_COUNT
    );
    WGPULimits required_limits = required_limits_for_adapter(adapter);

    WGPUDeviceDescriptor dev_desc = WGPU_DEVICE_DESCRIPTOR_INIT;
    dev_desc.requiredFeatureCount = feature_count;
    dev_desc.requiredFeatures = (feature_count > 0u) ? required_features : NULL;
    dev_desc.requiredLimits = &required_limits;
    dev_desc.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowSpontaneous;
    dev_desc.deviceLostCallbackInfo.callback = on_device_lost;
    dev_desc.uncapturedErrorCallbackInfo.callback = on_uncaptured_error;

    WGPUDevice device = request_device_blocking(inst, adapter, &dev_desc);
    wgpuInstanceRelease(inst);
    if (device == NULL) {
        wgpuAdapterRelease(adapter);
        return NULL;
    }
    replace_stored_adapter(adapter);
    uint64_t caps_hash = 0u;
    if (device_caps_hash(device, required_features, feature_count, &caps_hash)) {
        wink_waffle_wgsl_cache_open(caps_hash);
    }
    return device;
}

void wink_waffle_begin_shutdown(void) {
    wink_atomic_store_bool(&g_waffle_shutting_down, true);
}

void wink_waffle_release_device(void) {
    wink_atomic_store_bool(&g_waffle_shutting_down, true);
    wink_atomic_store_bool(&g_waffle_oom_seen, false);
    WGPUInstance inst = retain_existing_instance();
    if (inst != NULL) {
        wgpuInstanceProcessEvents(inst);
        wgpuInstanceRelease(inst);
    }
    replace_stored_adapter(NULL);
    wink_waffle_wgsl_cache_close();
    /* Keep the process-wide WGPUInstance alive across wink_shutdown()/wink_init()
     * cycles so primary graphics sessions reuse their single runtime_gpu connection;
     * wink_waffle_atexit() releases g_waffle_instance cleanly on process exit. */
}

void *wink_waffle_create_wayland_surface(void *wl_display, void *wl_surface) {
    if (wl_display == NULL || wl_surface == NULL) return NULL;
    WGPUInstance inst = ensure_and_retain_instance();
    if (inst == NULL) return NULL;
    WGPUSurfaceSourceWaylandSurface wl_src = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
    wl_src.display = wl_display;
    wl_src.surface = wl_surface;
    WGPUSurfaceDescriptor desc = WGPU_SURFACE_DESCRIPTOR_INIT;
    desc.nextInChain = &wl_src.chain;
    WGPUSurface surface = wgpuInstanceCreateSurface(inst, &desc);
    wgpuInstanceRelease(inst);
    return surface;
}

void *wink_waffle_create_direct_surface(uint32_t surface_id) {
    if (surface_id == 0u) return NULL;
    WGPUInstance inst = ensure_and_retain_instance();
    if (inst == NULL) return NULL;
    WGPUSurfaceSourceWaffle direct_src;
    direct_src.chain.next = NULL;
    direct_src.chain.sType = (WGPUSType)WAFFLE_GPU_SURFACE_SOURCE_WAFFLE;
    direct_src.surfaceId = surface_id;
    WGPUSurfaceDescriptor desc = WGPU_SURFACE_DESCRIPTOR_INIT;
    desc.nextInChain = &direct_src.chain;
    WGPUSurface surface = wgpuInstanceCreateSurface(inst, &desc);
    wgpuInstanceRelease(inst);
    return surface;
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

WinkWaffleSurfaceHealth wink_waffle_surface_health(void *surface) {
    if (wink_device_lost() != 0) return WINK_WAFFLE_SURFACE_DEVICE_LOST;
    if (surface == NULL) return WINK_WAFFLE_SURFACE_FATAL;
    WGPUSurface surf = (WGPUSurface)surface;
    WaffleWgpuWaylandRevokeReason revoke = waffle_wgpu_surface_wayland_revoke_reason(surf);
    if (revoke == WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED) return WINK_WAFFLE_SURFACE_NEEDS_REBIND;
    if (revoke != WAFFLE_WGPU_WAYLAND_REVOKE_NONE) return WINK_WAFFLE_SURFACE_FATAL;
    if (waffle_wgpu_surface_is_present_failed(surf)) return WINK_WAFFLE_SURFACE_FATAL;
    return WINK_WAFFLE_SURFACE_HEALTHY;
}

static bool surface_is_healthy(WGPUSurface surface) {
    return wink_waffle_surface_health(surface) == WINK_WAFFLE_SURFACE_HEALTHY;
}

static WGPUAdapter retain_stored_adapter(void) {
    wink_waffle_lock();
    WGPUAdapter adapter = g_waffle_adapter;
    if (adapter != NULL) wgpuAdapterAddRef(adapter);
    wink_waffle_unlock();
    return adapter;
}

static WinkWaffleSurfaceFormat surface_format_from_wgpu(WGPUTextureFormat format) {
    if (format == WGPUTextureFormat_BGRA8Unorm) return WINK_WAFFLE_SURFACE_FORMAT_BGRA8;
    if (format == WGPUTextureFormat_RGBA8Unorm) return WINK_WAFFLE_SURFACE_FORMAT_RGBA8;
    return WINK_WAFFLE_SURFACE_FORMAT_NONE;
}

static WGPUTextureFormat surface_format_to_wgpu(WinkWaffleSurfaceFormat format) {
    if (format == WINK_WAFFLE_SURFACE_FORMAT_BGRA8) return WGPUTextureFormat_BGRA8Unorm;
    if (format == WINK_WAFFLE_SURFACE_FORMAT_RGBA8) return WGPUTextureFormat_RGBA8Unorm;
    return WGPUTextureFormat_Undefined;
}

WinkWaffleSurfaceFormat wink_waffle_surface_format(void *surface) {
    if (surface == NULL) return WINK_WAFFLE_SURFACE_FORMAT_NONE;
    WGPUAdapter adapter = retain_stored_adapter();
    if (adapter == NULL) return WINK_WAFFLE_SURFACE_FORMAT_NONE;
    WGPUSurfaceCapabilities caps = WGPU_SURFACE_CAPABILITIES_INIT;
    WGPUStatus status = wgpuSurfaceGetCapabilities((WGPUSurface)surface, adapter, &caps);
    wgpuAdapterRelease(adapter);
    if (status != WGPUStatus_Success) return WINK_WAFFLE_SURFACE_FORMAT_NONE;
    /* formats[0] is the browser's preferred canvas format. */
    WinkWaffleSurfaceFormat format = caps.formatCount > 0u
        ? surface_format_from_wgpu(caps.formats[0])
        : WINK_WAFFLE_SURFACE_FORMAT_NONE;
    wgpuSurfaceCapabilitiesFreeMembers(caps);
    return format;
}

static bool surface_dims_valid(uint32_t width, uint32_t height) {
    if (width == 0u || height == 0u) return false;
    return width <= WINK_WAFFLE_MAX_SURFACE_DIM && height <= WINK_WAFFLE_MAX_SURFACE_DIM;
}

bool wink_waffle_configure_surface(
    void *device,
    void *surface,
    WinkWaffleSurfaceFormat format,
    uint32_t width,
    uint32_t height,
    bool opaque,
    bool *io_configured,
    bool *io_confirmed
) {
    if (io_configured == NULL || io_confirmed == NULL) return false;
    WGPUSurface surf = (WGPUSurface)surface;
    WGPUTextureFormat wgpu_format = surface_format_to_wgpu(format);
    if (device == NULL || wgpu_format == WGPUTextureFormat_Undefined
        || !surface_dims_valid(width, height) || !surface_is_healthy(surf)) {
        *io_configured = false;
        *io_confirmed = false;
        return false;
    }
    if (*io_configured) return true;

    WGPUSurfaceConfiguration cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.device = (WGPUDevice)device;
    cfg.format = wgpu_format;
    cfg.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopyDst;
    cfg.width = width;
    cfg.height = height;
    cfg.alphaMode = opaque ? WGPUCompositeAlphaMode_Opaque : WGPUCompositeAlphaMode_Premultiplied;
    /* A frame that still waits gives way to the next one, so a swap need not skip its frame.
       Pacing is wink_waffle_wait_shown's. */
    cfg.presentMode = WGPUPresentMode_Mailbox;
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

static WinkWaffleSwapResult rebind_swap_state(bool *io_configured, bool *io_confirmed) {
    *io_configured = false;
    *io_confirmed = false;
    return wink_device_lost() != 0
        ? WINK_WAFFLE_SWAP_DEVICE_LOST
        : WINK_WAFFLE_SWAP_NEEDS_REBIND;
}

static bool surface_has_resize_revoke(WGPUSurface surf) {
    if (surf == NULL || wink_device_lost() != 0) return false;
    return waffle_wgpu_surface_wayland_revoke_reason(surf) == WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED;
}

static WinkWaffleSwapResult classify_acquire_failure(
    WGPUSurface surf,
    WGPUSurfaceGetCurrentTextureStatus status,
    bool *io_configured,
    bool *io_confirmed
) {
    if (wink_device_lost() != 0) {
        return fail_swap_state(io_configured, io_confirmed);
    }
    WaffleWgpuWaylandRevokeReason revoke = waffle_wgpu_surface_wayland_revoke_reason(surf);
    if (revoke == WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED) {
        return rebind_swap_state(io_configured, io_confirmed);
    }
    if (status == WGPUSurfaceGetCurrentTextureStatus_Outdated
        && revoke == WAFFLE_WGPU_WAYLAND_REVOKE_NONE) {
        return rebind_swap_state(io_configured, io_confirmed);
    }
    /* This frame is lost and reported, but configuring again would cancel the ones that wait. */
    if (status == WGPUSurfaceGetCurrentTextureStatus_Timeout) return WINK_WAFFLE_SWAP_NO_CANVAS;
    return fail_swap_state(io_configured, io_confirmed);
}

/* As Mesa's WebAssembly wait for an animation frame. Mesa on Wayland waits without a limit, which
   holds a program in its swap for as long as its window is hidden. */
#define WINK_WAFFLE_SHOWN_WAIT_NS UINT64_C(1000000000)

void wink_waffle_wait_shown(void *surface) {
    if (surface == NULL || wink_device_lost() != 0) return;
    (void)waffle_wgpu_surface_wait_shown((WGPUSurface)surface, WINK_WAFFLE_SHOWN_WAIT_NS);
}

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
) {
    if (io_configured == NULL || io_confirmed == NULL) {
        return wink_device_lost() != 0
            ? WINK_WAFFLE_SWAP_DEVICE_LOST
            : WINK_WAFFLE_SWAP_NO_CANVAS;
    }
    if (wink_device_lost() != 0) {
        return fail_swap_state(io_configured, io_confirmed);
    }
    if (surface == NULL || device == NULL) {
        return fail_swap_state(io_configured, io_confirmed);
    }
    WGPUSurface surf = (WGPUSurface)surface;
    if (!surface_dims_valid(width, height)) {
        return fail_swap_state(io_configured, io_confirmed);
    }
    if (!wink_waffle_configure_surface(
            device, surface, format, width, height, opaque, io_configured, io_confirmed)) {
        if (surface_has_resize_revoke(surf)) {
            return rebind_swap_state(io_configured, io_confirmed);
        }
        return fail_swap_state(io_configured, io_confirmed);
    }

    WGPUSurfaceTexture current = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(surf, &current);

    bool acquired_ok = current.texture != NULL
        && (current.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal
            || current.status == WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal);
    if (!acquired_ok) {
        if (current.texture != NULL) wgpuTextureRelease(current.texture);
        return classify_acquire_failure(surf, current.status, io_configured, io_confirmed);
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
    if (present == WGPUStatus_Success) return WINK_WAFFLE_SWAP_OK;

    WinkWaffleSurfaceHealth health = wink_waffle_surface_health(surf);
    /* A flush timeout leaves the committed frame in Wayland's queue. */
    if (health == WINK_WAFFLE_SURFACE_HEALTHY) return WINK_WAFFLE_SWAP_NO_CANVAS;
    if (health == WINK_WAFFLE_SURFACE_NEEDS_REBIND) {
        return rebind_swap_state(io_configured, io_confirmed);
    }
    return fail_swap_state(io_configured, io_confirmed);
}

void wink_waffle_yield_frames(int frames) {
    (void)frames;
    WGPUInstance inst = retain_existing_instance();
    if (inst != NULL) {
        wgpuInstanceProcessEvents(inst);
        wgpuInstanceRelease(inst);
    }
}

void *wink_waffle_webgpu_instance(void) {
    wink_waffle_lock();
    WGPUInstance inst = g_waffle_instance;
    wink_waffle_unlock();
    return inst;
}

uint32_t wink_waffle_webgpu_error_count(void) {
    return wink_atomic_load_u32(&g_waffle_error_count);
}

void wink_waffle_reset_error_count(void) {
    wink_atomic_store_u32(&g_waffle_error_count, 0u);
}

int wink_waffle_unexpected_device_lost(void) {
    return wink_atomic_load_bool(&g_waffle_unexpected_device_lost) ? 1 : 0;
}

void wink_waffle_reset_device_lost(void) {
    wink_atomic_store_bool(&g_waffle_unexpected_device_lost, false);
}

uint32_t wink_waffle_live_map_waits(void) {
    wink_waffle_lock();
    uint32_t count = g_waffle_live_map_waits;
    wink_waffle_unlock();
    return count;
}
