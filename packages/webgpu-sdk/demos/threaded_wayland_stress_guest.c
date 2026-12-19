#define _GNU_SOURCE 1
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <wayland-client.h>
#include <webgpu/webgpu.h>
#include "waffle-webgpu-v1-client-protocol.h"
#include "waffle_webgpu.h"
#include "waffle_webgpu_wayland.h"
#include "wgpu_demo_surface.h"

#define SCHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "WL_THREADED_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

enum {
    WL_STRESS_FRAMES = 200u,
    WL_STRESS_MAX_BUFFERS = 256u,
    WL_OVERLAPPING_FRAMES = 2u,
    WL_MAILBOX_FRAMES = 3u,
    WL_DISPLAY_FD = 15
};

typedef struct FakeWlBuffer {
    const struct wl_buffer_listener *listener;
    void *data;
    _Atomic uint32_t destroyed;
} FakeWlBuffer;

static pthread_mutex_t g_stub_mu = PTHREAD_MUTEX_INITIALIZER;
static const struct wl_registry_listener *g_reg_listener = NULL;
static void *g_reg_data = NULL;
static const struct waffle_webgpu_surface_v1_listener *g_surf_listener = NULL;
static void *g_surf_data = NULL;
static int g_roundtrip_step = 0;

static FakeWlBuffer g_buf_pool[WL_STRESS_MAX_BUFFERS];
static FakeWlBuffer *g_attached_buf = NULL;
static FakeWlBuffer *g_release_queue[WL_STRESS_MAX_BUFFERS];
static size_t g_release_head = 0u;
static size_t g_release_tail = 0u;
static _Atomic uint32_t g_total_redeemed = 0u;
static unsigned g_abandoned = 0u;
static _Atomic uint32_t g_total_destroyed = 0u;
static _Atomic uint32_t g_double_destroys = 0u;

static int g_dummy_display = 1;
static int g_dummy_surface = 2;
static int g_dummy_queue = 3;
static int g_dummy_wrapper = 4;
static int g_dummy_registry = 5;
static int g_dummy_manager = 6;
static int g_dummy_gpu_surf = 7;

static int is_fake_buffer(const void *ptr) {
    const uintptr_t p = (uintptr_t)ptr;
    const uintptr_t lo = (uintptr_t)&g_buf_pool[0];
    const uintptr_t hi = (uintptr_t)&g_buf_pool[WL_STRESS_MAX_BUFFERS];
    return p >= lo && p < hi;
}

struct wl_event_queue *wl_display_create_queue(struct wl_display *d) {
    (void)d;
    return (struct wl_event_queue *)&g_dummy_queue;
}
void wl_event_queue_destroy(struct wl_event_queue *q) { (void)q; }
void *wl_proxy_create_wrapper(void *proxy) {
    (void)proxy;
    return &g_dummy_wrapper;
}
void wl_proxy_wrapper_destroy(void *wrapper) { (void)wrapper; }
void wl_proxy_set_queue(struct wl_proxy *proxy, struct wl_event_queue *queue) {
    (void)proxy; (void)queue;
}
uint32_t wl_proxy_get_version(struct wl_proxy *proxy) {
    (void)proxy;
    return 4u;
}

void wl_proxy_destroy(struct wl_proxy *proxy) {
    if (!is_fake_buffer(proxy)) return;
    FakeWlBuffer *buf = (FakeWlBuffer *)proxy;
    uint32_t prev = atomic_fetch_add_explicit(&buf->destroyed, 1u, memory_order_acq_rel);
    if (prev != 0u) {
        atomic_fetch_add_explicit(&g_double_destroys, 1u, memory_order_relaxed);
    } else {
        atomic_fetch_add_explicit(&g_total_destroyed, 1u, memory_order_relaxed);
    }
}

int wl_proxy_add_listener(struct wl_proxy *proxy, void (**impl)(void), void *data) {
    pthread_mutex_lock(&g_stub_mu);
    if (proxy == (struct wl_proxy *)&g_dummy_registry) {
        g_reg_listener = (const struct wl_registry_listener *)impl;
        g_reg_data = data;
    } else if (proxy == (struct wl_proxy *)&g_dummy_gpu_surf) {
        g_surf_listener = (const struct waffle_webgpu_surface_v1_listener *)impl;
        g_surf_data = data;
    } else if (is_fake_buffer(proxy)) {
        FakeWlBuffer *buf = (FakeWlBuffer *)proxy;
        buf->listener = (const struct wl_buffer_listener *)impl;
        buf->data = data;
    }
    pthread_mutex_unlock(&g_stub_mu);
    return 0;
}

struct wl_proxy *wl_proxy_marshal_flags(
    struct wl_proxy *proxy,
    uint32_t opcode,
    const struct wl_interface *interface,
    uint32_t version,
    uint32_t flags,
    ...
) {
    (void)version;
    if ((flags & WL_MARSHAL_FLAG_DESTROY) != 0u && is_fake_buffer(proxy)) {
        wl_proxy_destroy(proxy);
        return NULL;
    }
    if (proxy == (struct wl_proxy *)&g_dummy_wrapper && interface == &wl_registry_interface) {
        return (struct wl_proxy *)&g_dummy_registry;
    }
    if (proxy == (struct wl_proxy *)&g_dummy_registry && interface == &waffle_webgpu_manager_v1_interface) {
        return (struct wl_proxy *)&g_dummy_manager;
    }
    if (proxy == (struct wl_proxy *)&g_dummy_manager && interface == &waffle_webgpu_surface_v1_interface) {
        return (struct wl_proxy *)&g_dummy_gpu_surf;
    }
    if (proxy == (struct wl_proxy *)&g_dummy_gpu_surf && opcode == WAFFLE_WEBGPU_SURFACE_V1_ABANDON_TICKET) {
        ++g_abandoned;
        return NULL;
    }
    if (proxy == (struct wl_proxy *)&g_dummy_gpu_surf && opcode == WAFFLE_WEBGPU_SURFACE_V1_REDEEM_TICKET) {
        uint32_t idx = atomic_fetch_add_explicit(&g_total_redeemed, 1u, memory_order_acq_rel);
        SCHECK(idx < WL_STRESS_MAX_BUFFERS, "fake buffer pool overflow");
        FakeWlBuffer *buf = &g_buf_pool[idx];
        atomic_store_explicit(&buf->destroyed, 0u, memory_order_relaxed);
        pthread_mutex_lock(&g_stub_mu);
        g_attached_buf = buf;
        pthread_mutex_unlock(&g_stub_mu);
        return (struct wl_proxy *)buf;
    }
    if (proxy == (struct wl_proxy *)&g_dummy_surface && opcode == WL_SURFACE_COMMIT) {
        pthread_mutex_lock(&g_stub_mu);
        if (g_attached_buf != NULL && g_release_tail < WL_STRESS_MAX_BUFFERS) {
            g_release_queue[g_release_tail++] = g_attached_buf;
            g_attached_buf = NULL;
        }
        pthread_mutex_unlock(&g_stub_mu);
    }
    return NULL;
}

int wl_display_roundtrip_queue(struct wl_display *d, struct wl_event_queue *q) {
    (void)d; (void)q;
    g_roundtrip_step += 1;
    if (g_roundtrip_step == 1 && g_reg_listener != NULL) {
        g_reg_listener->global(
            g_reg_data, (struct wl_registry *)&g_dummy_registry, 1u, waffle_webgpu_manager_v1_interface.name, 1u
        );
    } else if (g_roundtrip_step == 2 && g_surf_listener != NULL) {
        g_surf_listener->bound(g_surf_data, (struct waffle_webgpu_surface_v1 *)&g_dummy_gpu_surf, 205u, 1u);
    }
    return 0;
}

int wl_display_dispatch_queue_pending(struct wl_display *d, struct wl_event_queue *q) {
    (void)d; (void)q;
    int dispatched = 0;
    for (;;) {
        FakeWlBuffer *buf = NULL;
        const struct wl_buffer_listener *listener = NULL;
        void *data = NULL;
        pthread_mutex_lock(&g_stub_mu);
        if (g_release_head < g_release_tail) {
            buf = g_release_queue[g_release_head++];
            listener = buf->listener;
            data = buf->data;
        }
        pthread_mutex_unlock(&g_stub_mu);
        if (buf == NULL) break;
        /* Invoke listener with display mutex unlocked, matching real libwayland. */
        if (listener != NULL && listener->release != NULL) {
            listener->release(data, (struct wl_buffer *)buf);
        }
        dispatched += 1;
    }
    return dispatched;
}

/* Flush stub state for testing stale success vs concurrent EAGAIN retry ordering */
enum FlushMode {
    FLUSH_OK, FLUSH_BLOCKED, FLUSH_OVERLAP, FLUSH_WRITABLE, FLUSH_REVOKED
};
static _Atomic int g_flush_mode = FLUSH_OK;
static _Atomic int g_stale_flush_entered = 0;
static _Atomic int g_stale_flush_release = 0;
static _Atomic uint32_t g_flush_calls_after_race = 0u;
static WGPUSurface g_mailbox;
static unsigned g_waits;
static unsigned g_flushed;

int wl_display_get_fd(struct wl_display *display) {
    SCHECK(display == (struct wl_display *)&g_dummy_display, "poll the Wayland display");
    return WL_DISPLAY_FD;
}

int ppoll(struct pollfd *fds, nfds_t n, const struct timespec *timeout, const sigset_t *mask) {
    SCHECK(n == 1 && fds->fd == WL_DISPLAY_FD && fds->events == POLLOUT, "wait only for writable");
    SCHECK(timeout && (timeout->tv_sec || timeout->tv_nsec) && !mask, "bounded blocking wait");
    /* This locks the same non-recursive connection mutex as Present. */
    SCHECK(!waffle_wgpu_surface_is_present_failed(g_mailbox), "GPU connection usable while blocked");
    ++g_waits;
    int mode = atomic_load(&g_flush_mode);
    if (mode == FLUSH_BLOCKED) return 0;
    if (mode == FLUSH_REVOKED) {
        g_surf_listener->revoked(g_surf_data, (struct waffle_webgpu_surface_v1 *)&g_dummy_gpu_surf,
                                 WAFFLE_WEBGPU_SURFACE_V1_REVOKE_REASON_RESIZED);
    }
    if (mode == FLUSH_WRITABLE && g_waits == 1u) {
        errno = EINTR;
        return -1;
    }
    fds->revents = POLLOUT;
    return 1;
}

int wl_display_dispatch_queue_timeout(
    struct wl_display *d,
    struct wl_event_queue *q,
    const struct timespec *timeout
) {
    (void)timeout;
    return wl_display_dispatch_queue_pending(d, q);
}

int wl_display_get_error(struct wl_display *d) {
    (void)d;
    return 0;
}

int wl_display_flush(struct wl_display *d) {
    (void)d;
    int mode = atomic_load_explicit(&g_flush_mode, memory_order_acquire);
    if (mode == FLUSH_OK) {
        atomic_fetch_add_explicit(&g_flush_calls_after_race, 1u, memory_order_relaxed);
        return 0;
    }
    /* The first writable indication races another writer. */
    if (mode == FLUSH_WRITABLE && g_waits >= 3u) {
        ++g_flushed;
        return 0;
    }
    if (mode == FLUSH_REVOKED && g_waits) return 0;
    if (mode != FLUSH_OVERLAP) {
        errno = EAGAIN;
        return -1;
    }
    if (atomic_exchange_explicit(&g_stale_flush_entered, 1, memory_order_acq_rel) == 0) {
        while (atomic_load_explicit(&g_stale_flush_release, memory_order_acquire) == 0) {
            /* Spin briefly until the overlapping Present hits EAGAIN. */
        }
        return 0;
    }
    errno = EAGAIN;
    return -1;
}

const struct wl_interface wl_registry_interface = { "wl_registry", 1, 0, NULL, 0, NULL };
const struct wl_interface wl_surface_interface = { "wl_surface", 4, 0, NULL, 0, NULL };
const struct wl_interface wl_buffer_interface = { "wl_buffer", 1, 0, NULL, 0, NULL };

typedef struct { int called; WGPUAdapter adapter; } AdapterOut;
typedef struct { int called; WGPUDevice device; } DeviceOut;

static void on_adapter(WGPURequestAdapterStatus st, WGPUAdapter a, WGPUStringView msg, void *u1, void *u2) {
    (void)st; (void)msg; (void)u2;
    AdapterOut *o = (AdapterOut *)u1;
    o->called += 1;
    o->adapter = a;
}

static void on_device(WGPURequestDeviceStatus st, WGPUDevice d, WGPUStringView msg, void *u1, void *u2) {
    (void)st; (void)msg; (void)u2;
    DeviceOut *o = (DeviceOut *)u1;
    o->called += 1;
    o->device = d;
}

typedef struct PollWorkerArgs {
    WGPUInstance inst;
    _Atomic int *stop;
    _Atomic uint32_t *poll_iters;
} PollWorkerArgs;

static void *poll_events_worker(void *arg) {
    PollWorkerArgs *a = (PollWorkerArgs *)arg;
    while (atomic_load_explicit(a->stop, memory_order_acquire) == 0) {
        wgpuInstanceProcessEvents(a->inst);
        atomic_fetch_add_explicit(a->poll_iters, 1u, memory_order_relaxed);
    }
    return NULL;
}

static void *poll_once_worker(void *arg) {
    WGPUInstance inst = (WGPUInstance)arg;
    wgpuInstanceProcessEvents(inst);
    return NULL;
}

static void test_overlapping_stale_flush_vs_eagain(WGPUInstance inst, WGPUSurface surf) {
    /* 1. Trigger initial EAGAIN so flush_pending becomes 1. */
    atomic_store_explicit(&g_flush_mode, FLUSH_BLOCKED, memory_order_release);
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(surf, &st);
    SCHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL,
           "acquire before initial EAGAIN");
    wgpuTextureRelease(st.texture);
    SCHECK(wgpuSurfacePresent(surf) == WGPUStatus_Success, "present 1 with EAGAIN succeeds");

    /* 2. Start Thread A polling: it claims flush_pending=0 and parks inside wl_display_flush
          before returning 0 (stale success). */
    atomic_store_explicit(&g_stale_flush_entered, 0, memory_order_release);
    atomic_store_explicit(&g_stale_flush_release, 0, memory_order_release);
    atomic_store_explicit(&g_flush_mode, FLUSH_OVERLAP, memory_order_release);
    pthread_t stale_poller;
    SCHECK(pthread_create(&stale_poller, NULL, poll_once_worker, inst) == 0, "pthread_create stale_poller");
    while (atomic_load_explicit(&g_stale_flush_entered, memory_order_acquire) == 0) {
        /* Wait until Thread A is paused inside wl_display_flush. */
    }

    /* 3. While Thread A is paused, main thread presents a newer frame that gets EAGAIN
          (re-arming flush_pending=1). */
    st = (WGPUSurfaceTexture)WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(surf, &st);
    SCHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL,
           "acquire during stale flush overlap");
    wgpuTextureRelease(st.texture);
    SCHECK(wgpuSurfacePresent(surf) == WGPUStatus_Success, "present 2 overlapping EAGAIN succeeds");

    /* 4. Unblock Thread A so its older flush returns 0 — must NOT erase present 2's retry! */
    atomic_store_explicit(&g_stale_flush_release, 1, memory_order_release);
    SCHECK(pthread_join(stale_poller, NULL) == 0, "pthread_join stale_poller");

    /* 5. Switch stub to ok and call ProcessEvents WITHOUT another Present: retry MUST flush! */
    atomic_store_explicit(&g_flush_calls_after_race, 0u, memory_order_release);
    atomic_store_explicit(&g_flush_mode, FLUSH_OK, memory_order_release);
    wgpuInstanceProcessEvents(inst);
    SCHECK(atomic_load_explicit(&g_flush_calls_after_race, memory_order_acquire) >= 1u,
           "newer EAGAIN retry MUST NOT be erased by stale successful flush");
}

static WGPUStatus mailbox_present(enum FlushMode mode) {
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(g_mailbox, &st);
    SCHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture,
           "acquire mailbox texture");
    wgpuTextureRelease(st.texture);
    g_waits = 0u;
    atomic_store(&g_flush_mode, mode);
    WGPUStatus result = wgpuSurfacePresent(g_mailbox);
    atomic_store(&g_flush_mode, FLUSH_OK);
    SCHECK(g_abandoned == 0u, "a queued commit owns its ticket even on failure");
    return result;
}

static void test_mailbox_flush(WGPUSurface surface, WGPUSurfaceConfiguration cfg) {
    cfg.presentMode = WGPUPresentMode_Mailbox;
    wgpuSurfaceConfigure(surface, &cfg);
    g_mailbox = surface;
    WGPUStatus writable = mailbox_present(FLUSH_WRITABLE);
    unsigned sent_at_return = g_flushed;
    WGPUStatus blocked = mailbox_present(FLUSH_BLOCKED);
    printf("mailbox: flushed before return=%u, blocked returned success=%d\n",
           sent_at_return, blocked == WGPUStatus_Success);
    SCHECK(writable == WGPUStatus_Success && sent_at_return == 1u,
           "mailbox flush finishes without a later event pump");
    SCHECK(blocked == WGPUStatus_Error && g_waits == 1u, "blocked mailbox fails on poll timeout");
    SCHECK(waffle_wgpu_surface_wayland_revoke_reason(surface) == WAFFLE_WGPU_WAYLAND_REVOKE_NONE,
           "a flush timeout leaves the surface live");
    SCHECK(mailbox_present(FLUSH_REVOKED) == WGPUStatus_Error, "resize while waiting fails present");
    SCHECK(waffle_wgpu_surface_wayland_revoke_reason(surface) == WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED,
           "preserve the resize reason");
}

int main(void) {
    waffle_wgpu_wayland_init();

    WGPUInstanceFeatureName feat = WGPUInstanceFeatureName_TimedWaitAny;
    WGPUInstanceLimits lim = WGPU_INSTANCE_LIMITS_INIT;
    lim.timedWaitAnyMaxCount = 16u;
    WGPUInstanceDescriptor desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    desc.requiredFeatureCount = 1u;
    desc.requiredFeatures = &feat;
    desc.requiredLimits = &lim;
    WGPUInstance inst = wgpuCreateInstance(&desc);
    SCHECK(inst != NULL, "create instance");

    AdapterOut ao = { 0, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &ao;
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = wgpuInstanceRequestAdapter(inst, NULL, acb);
    SCHECK(wgpuInstanceWaitAny(inst, 1u, &wi, UINT64_MAX) == WGPUWaitStatus_Success && ao.adapter != NULL,
           "request adapter");

    DeviceOut dout = { 0, NULL };
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dout;
    wi = (WGPUFutureWaitInfo)WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = wgpuAdapterRequestDevice(ao.adapter, NULL, dcb);
    SCHECK(wgpuInstanceWaitAny(inst, 1u, &wi, UINT64_MAX) == WGPUWaitStatus_Success && dout.device != NULL,
           "request device");

    WGPUSurfaceSourceWaylandSurface wl_src = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
    wl_src.display = &g_dummy_display;
    wl_src.surface = &g_dummy_surface;
    WGPUSurfaceDescriptor sdesc = WGPU_SURFACE_DESCRIPTOR_INIT;
    sdesc.nextInChain = &wl_src.chain;
    WGPUSurface surf = wgpuInstanceCreateSurface(inst, &sdesc);
    SCHECK(surf != NULL, "create real wayland surface");

    WGPUSurfaceConfiguration cfg = WGPU_SURFACE_CONFIGURATION_INIT;
    cfg.device = dout.device;
    cfg.format = wgpu_demo_preferred_format(surf, ao.adapter);
    SCHECK(cfg.format == WGPUTextureFormat_BGRA8Unorm, "mock preferred surface format");
    cfg.usage = WGPUTextureUsage_RenderAttachment;
    cfg.width = 64u;
    cfg.height = 64u;
    cfg.alphaMode = WGPUCompositeAlphaMode_Opaque;
    cfg.presentMode = WGPUPresentMode_Fifo;
    wgpuSurfaceConfigure(surf, &cfg);

    _Atomic int stop = 0;
    _Atomic uint32_t poll_iters = 0u;
    PollWorkerArgs pargs = { inst, &stop, &poll_iters };
    pthread_t poller;
    SCHECK(pthread_create(&poller, NULL, poll_events_worker, &pargs) == 0, "pthread_create poller");

    for (uint32_t frame = 0u; frame < WL_STRESS_FRAMES; ++frame) {
        WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
        wgpuSurfaceGetCurrentTexture(surf, &st);
        SCHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL,
               "acquire texture during concurrent poll");
        wgpuTextureRelease(st.texture);
        SCHECK(wgpuSurfacePresent(surf) == WGPUStatus_Success, "present during concurrent poll");
    }

    atomic_store_explicit(&stop, 1, memory_order_release);
    SCHECK(pthread_join(poller, NULL) == 0, "pthread_join poller");

    test_overlapping_stale_flush_vs_eagain(inst, surf);
    wgpuInstanceProcessEvents(inst);
    test_mailbox_flush(surf, cfg);

    wgpuSurfaceRelease(surf);
    wgpuDeviceRelease(dout.device);
    wgpuAdapterRelease(ao.adapter);
    wgpuInstanceRelease(inst);

    uint32_t redeemed = atomic_load_explicit(&g_total_redeemed, memory_order_acquire);
    uint32_t destroyed = atomic_load_explicit(&g_total_destroyed, memory_order_acquire);
    uint32_t doubles = atomic_load_explicit(&g_double_destroys, memory_order_acquire);
    uint32_t polls = atomic_load_explicit(&poll_iters, memory_order_acquire);
    const uint32_t expected_frames = WL_STRESS_FRAMES + WL_OVERLAPPING_FRAMES + WL_MAILBOX_FRAMES;
    SCHECK(redeemed == expected_frames, "every ticket redeemed once");
    SCHECK(destroyed == expected_frames, "every wl_buffer destroyed with zero leaks");
    SCHECK(doubles == 0u, "zero double-destroys under concurrent poll + present");
    SCHECK(polls > 0u, "concurrent poller ran ProcessEvents");

    printf("THREADED_WAYLAND_BRIDGE_STRESS_OK redeemed=%u destroyed=%u polls=%u\n", redeemed, destroyed, polls);
    printf("PASS threaded-wayland-stress\n");
    return 0;
}
