#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"

#define TCHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "THREADED_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

typedef struct { int called; WGPURequestAdapterStatus status; WGPUAdapter adapter; } AdapterOut;
typedef struct { int called; WGPURequestDeviceStatus status; WGPUDevice device; } DeviceOut;
typedef struct { int called; WGPUDeviceLostReason reason; WGPUDevice reported_device; } LossOut;

static void on_adapter(WGPURequestAdapterStatus st, WGPUAdapter a, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    AdapterOut *o = (AdapterOut *)u1;
    o->called += 1;
    o->status = st;
    o->adapter = a;
}

static void on_device(WGPURequestDeviceStatus st, WGPUDevice d, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    DeviceOut *o = (DeviceOut *)u1;
    o->called += 1;
    o->status = st;
    o->device = d;
}

static void on_lost(
    WGPUDevice const *dev,
    WGPUDeviceLostReason reason,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)msg; (void)u2;
    LossOut *o = (LossOut *)u1;
    o->called += 1;
    o->reason = reason;
    o->reported_device = (dev != NULL) ? *dev : (WGPUDevice)(uintptr_t)0xBAD;
}

static void sleep_ms(long ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000L;
    ts.tv_nsec = (ms % 1000L) * 1000000L;
    (void)nanosleep(&ts, NULL);
}

static void wait_one(WGPUInstance inst, WGPUFuture f) {
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = f;
    WGPUWaitStatus ws = wgpuInstanceWaitAny(inst, 1u, &wi, UINT64_MAX);
    TCHECK(ws == WGPUWaitStatus_Success && wi.completed, "wait_one");
}

static WGPUInstance create_timed_instance(void) {
    WGPUInstanceFeatureName feat = WGPUInstanceFeatureName_TimedWaitAny;
    WGPUInstanceLimits lim = WGPU_INSTANCE_LIMITS_INIT;
    lim.timedWaitAnyMaxCount = 16u;
    WGPUInstanceDescriptor desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    desc.requiredFeatureCount = 1u;
    desc.requiredFeatures = &feat;
    desc.requiredLimits = &lim;
    WGPUInstance inst = wgpuCreateInstance(&desc);
    TCHECK(inst != NULL, "create_timed_instance");
    return inst;
}

static WGPUAdapter request_adapter(WGPUInstance inst) {
    AdapterOut ao = { 0, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo cb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = on_adapter;
    cb.userdata1 = &ao;
    wait_one(inst, wgpuInstanceRequestAdapter(inst, NULL, cb));
    TCHECK(ao.called == 1 && ao.adapter != NULL, "request_adapter");
    return ao.adapter;
}

static WGPUDevice request_device(WGPUInstance inst, WGPUAdapter adapter, LossOut *loss) {
    DeviceOut dout = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPUDeviceDescriptor dd = WGPU_DEVICE_DESCRIPTOR_INIT;
    if (loss != NULL) {
        dd.deviceLostCallbackInfo.mode = WGPUCallbackMode_WaitAnyOnly;
        dd.deviceLostCallbackInfo.callback = on_lost;
        dd.deviceLostCallbackInfo.userdata1 = loss;
    }
    WGPURequestDeviceCallbackInfo cb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = on_device;
    cb.userdata1 = &dout;
    wait_one(inst, wgpuAdapterRequestDevice(adapter, &dd, cb));
    TCHECK(dout.called == 1 && dout.device != NULL, "request_device");
    return dout.device;
}

/* ------------------------------------------------------------------------- */
/* Test 1 & 2: WaitAny(-1) unblocked by concurrent DeviceDestroy / final DeviceRelease */
/* ------------------------------------------------------------------------- */
typedef struct DeviceActionArgs {
    WGPUDevice dev;
    _Atomic int *waiter_entered;
    int do_release_instead_of_destroy;
} DeviceActionArgs;

static void *device_action_thread(void *arg) {
    DeviceActionArgs *a = (DeviceActionArgs *)arg;
    while (atomic_load_explicit(a->waiter_entered, memory_order_acquire) == 0) {
        sleep_ms(1L);
    }
    /* Give Thread A time to park inside runtime_gpu.completions(-1). */
    sleep_ms(25L);
    if (a->do_release_instead_of_destroy) {
        wgpuDeviceRelease(a->dev);
    } else {
        wgpuDeviceDestroy(a->dev);
    }
    return NULL;
}

static void test_waitany_unblocked_by_other_thread(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);

    /* Case A: Thread A blocks in WaitAny(UINT64_MAX) while Thread B calls wgpuDeviceDestroy */
    LossOut loss_destroy = { 0, WGPUDeviceLostReason_Unknown, NULL };
    WGPUDevice dev1 = request_device(inst, adapter, &loss_destroy);
    WGPUFuture lost_f1 = wgpuDeviceGetLostFuture(dev1);

    _Atomic int entered1 = 0;
    DeviceActionArgs args1 = { dev1, &entered1, 0 };
    pthread_t t1;
    TCHECK(pthread_create(&t1, NULL, device_action_thread, &args1) == 0, "pthread_create destroy");

    atomic_store_explicit(&entered1, 1, memory_order_release);
    WGPUFutureWaitInfo wi1 = WGPU_FUTURE_WAIT_INFO_INIT;
    wi1.future = lost_f1;
    WGPUWaitStatus ws1 = wgpuInstanceWaitAny(inst, 1u, &wi1, UINT64_MAX);
    TCHECK(pthread_join(t1, NULL) == 0, "pthread_join destroy");
    TCHECK(ws1 == WGPUWaitStatus_Success && wi1.completed, "WaitAny must wake on concurrent DeviceDestroy");
    TCHECK(loss_destroy.called == 1 && loss_destroy.reason == WGPUDeviceLostReason_Destroyed
           && loss_destroy.reported_device == dev1,
           "DeviceDestroy loss must report live device");
    wgpuDeviceRelease(dev1);

    /* Case B: Thread A blocks in WaitAny(UINT64_MAX) while Thread B calls final wgpuDeviceRelease */
    LossOut loss_release = { 0, WGPUDeviceLostReason_Unknown, (WGPUDevice)(uintptr_t)0x1 };
    WGPUDevice dev2 = request_device(inst, adapter, &loss_release);
    WGPUFuture lost_f2 = wgpuDeviceGetLostFuture(dev2);

    _Atomic int entered2 = 0;
    DeviceActionArgs args2 = { dev2, &entered2, 1 };
    pthread_t t2;
    TCHECK(pthread_create(&t2, NULL, device_action_thread, &args2) == 0, "pthread_create release");

    atomic_store_explicit(&entered2, 1, memory_order_release);
    WGPUFutureWaitInfo wi2 = WGPU_FUTURE_WAIT_INFO_INIT;
    wi2.future = lost_f2;
    WGPUWaitStatus ws2 = wgpuInstanceWaitAny(inst, 1u, &wi2, UINT64_MAX);
    TCHECK(pthread_join(t2, NULL) == 0, "pthread_join release");
    TCHECK(ws2 == WGPUWaitStatus_Success && wi2.completed, "WaitAny must wake on concurrent final DeviceRelease");
    TCHECK(loss_release.called == 1 && loss_release.reason == WGPUDeviceLostReason_Destroyed
           && loss_release.reported_device == NULL,
           "final DeviceRelease loss must report NULL device");

    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* ------------------------------------------------------------------------- */
/* Test 3: Concurrent pass / bundle recording racing End & Finish            */
/* ------------------------------------------------------------------------- */
typedef struct RenderRaceArgs {
    WGPURenderPassEncoder rp;
    _Atomic int *go;
} RenderRaceArgs;

static void *render_record_thread(void *arg) {
    RenderRaceArgs *a = (RenderRaceArgs *)arg;
    while (atomic_load_explicit(a->go, memory_order_acquire) == 0) {}
    for (uint32_t i = 0u; i < 200u; ++i) {
        wgpuRenderPassEncoderDraw(a->rp, 3u, 1u, 0u, 0u);
        wgpuRenderPassEncoderInsertDebugMarker(a->rp, (WGPUStringView){ "tA", 2u });
    }
    return NULL;
}

typedef struct ComputeRaceArgs {
    WGPUComputePassEncoder cp;
    _Atomic int *go;
} ComputeRaceArgs;

static void *compute_record_thread(void *arg) {
    ComputeRaceArgs *a = (ComputeRaceArgs *)arg;
    while (atomic_load_explicit(a->go, memory_order_acquire) == 0) {}
    for (uint32_t i = 0u; i < 200u; ++i) {
        wgpuComputePassEncoderDispatchWorkgroups(a->cp, 1u, 1u, 1u);
        wgpuComputePassEncoderInsertDebugMarker(a->cp, (WGPUStringView){ "cA", 2u });
    }
    return NULL;
}

typedef struct BundleRaceArgs {
    WGPURenderBundleEncoder rbe;
    _Atomic int *go;
} BundleRaceArgs;

static void *bundle_record_thread(void *arg) {
    BundleRaceArgs *a = (BundleRaceArgs *)arg;
    while (atomic_load_explicit(a->go, memory_order_acquire) == 0) {}
    for (uint32_t i = 0u; i < 200u; ++i) {
        wgpuRenderBundleEncoderDraw(a->rbe, 3u, 1u, 0u, 0u);
        wgpuRenderBundleEncoderInsertDebugMarker(a->rbe, (WGPUStringView){ "bA", 2u });
    }
    return NULL;
}

static void test_concurrent_encoder_recording(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);
    WGPUQueue queue = wgpuDeviceGetQueue(dev);

    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.size.width = 16u;
    td.size.height = 16u;
    td.size.depthOrArrayLayers = 1u;
    td.mipLevelCount = 1u;
    td.sampleCount = 1u;
    td.dimension = WGPUTextureDimension_2D;
    td.format = WGPUTextureFormat_RGBA8Unorm;
    td.usage = WGPUTextureUsage_RenderAttachment;
    WGPUTexture tex = wgpuDeviceCreateTexture(dev, &td);
    WGPUTextureView view = wgpuTextureCreateView(tex, NULL);

    /* Render pass recording racing End + Finish */
    WGPUCommandEncoder enc1 = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = view;
    ca.loadOp = WGPULoadOp_Clear;
    ca.storeOp = WGPUStoreOp_Store;
    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rpd.colorAttachmentCount = 1u;
    rpd.colorAttachments = &ca;
    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc1, &rpd);
    TCHECK(rp != NULL, "begin render pass");

    _Atomic int go1 = 0;
    RenderRaceArgs rargs = { rp, &go1 };
    pthread_t tr;
    TCHECK(pthread_create(&tr, NULL, render_record_thread, &rargs) == 0, "pthread_create render");
    atomic_store_explicit(&go1, 1, memory_order_release);
    for (uint32_t i = 0u; i < 60u; ++i) {
        wgpuRenderPassEncoderDraw(rp, 3u, 1u, 0u, 0u);
    }
    wgpuRenderPassEncoderEnd(rp);
    WGPUCommandBuffer cb1 = wgpuCommandEncoderFinish(enc1, NULL);
    TCHECK(pthread_join(tr, NULL) == 0, "pthread_join render");
    TCHECK(cb1 != NULL, "render finish after concurrent recording");
    wgpuQueueSubmit(queue, 1u, &cb1);
    wgpuCommandBufferRelease(cb1);
    wgpuRenderPassEncoderRelease(rp);
    wgpuCommandEncoderRelease(enc1);

    /* Compute pass recording racing End + Finish */
    WGPUCommandEncoder enc2 = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPUComputePassEncoder cp = wgpuCommandEncoderBeginComputePass(enc2, NULL);
    TCHECK(cp != NULL, "begin compute pass");
    _Atomic int go2 = 0;
    ComputeRaceArgs cargs = { cp, &go2 };
    pthread_t tc;
    TCHECK(pthread_create(&tc, NULL, compute_record_thread, &cargs) == 0, "pthread_create compute");
    atomic_store_explicit(&go2, 1, memory_order_release);
    for (uint32_t i = 0u; i < 60u; ++i) {
        wgpuComputePassEncoderDispatchWorkgroups(cp, 1u, 1u, 1u);
    }
    wgpuComputePassEncoderEnd(cp);
    WGPUCommandBuffer cb2 = wgpuCommandEncoderFinish(enc2, NULL);
    TCHECK(pthread_join(tc, NULL) == 0, "pthread_join compute");
    TCHECK(cb2 != NULL, "compute finish after concurrent recording");
    wgpuQueueSubmit(queue, 1u, &cb2);
    wgpuCommandBufferRelease(cb2);
    wgpuComputePassEncoderRelease(cp);
    wgpuCommandEncoderRelease(enc2);

    /* Render bundle recording racing Finish */
    WGPUTextureFormat fmt = WGPUTextureFormat_RGBA8Unorm;
    WGPURenderBundleEncoderDescriptor rbed = WGPU_RENDER_BUNDLE_ENCODER_DESCRIPTOR_INIT;
    rbed.colorFormatCount = 1u;
    rbed.colorFormats = &fmt;
    rbed.sampleCount = 1u;
    WGPURenderBundleEncoder rbe = wgpuDeviceCreateRenderBundleEncoder(dev, &rbed);
    TCHECK(rbe != NULL, "create render bundle encoder");
    _Atomic int go3 = 0;
    BundleRaceArgs bargs = { rbe, &go3 };
    pthread_t tb;
    TCHECK(pthread_create(&tb, NULL, bundle_record_thread, &bargs) == 0, "pthread_create bundle");
    atomic_store_explicit(&go3, 1, memory_order_release);
    for (uint32_t i = 0u; i < 60u; ++i) {
        wgpuRenderBundleEncoderDraw(rbe, 3u, 1u, 0u, 0u);
    }
    WGPURenderBundle rb = wgpuRenderBundleEncoderFinish(rbe, NULL);
    TCHECK(pthread_join(tb, NULL) == 0, "pthread_join bundle");
    TCHECK(rb != NULL, "bundle finish after concurrent recording");
    wgpuRenderBundleRelease(rb);
    wgpuRenderBundleEncoderRelease(rbe);

    wgpuTextureViewRelease(view);
    wgpuTextureRelease(tex);
    wgpuQueueRelease(queue);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* ------------------------------------------------------------------------- */
/* Test 4: Reentrant Wayland poll_private_queue on real pthread mutex        */
/* ------------------------------------------------------------------------- */
typedef struct ReentrantWlState {
    WGPUSurface surface;
    int poll_calls;
    int reentrant_checks;
} ReentrantWlState;

static ReentrantWlState g_wl_state = { NULL, 0, 0 };

static WaffleWgpuWaylandSurface *reentrant_wl_bind(
    void *wl_display,
    void *wl_surface,
    uint32_t *out_binding_id,
    uint32_t *out_resize_gen
) {
    (void)wl_display; (void)wl_surface;
    *out_binding_id = 301u;
    *out_resize_gen = 1u;
    return (WaffleWgpuWaylandSurface *)&g_wl_state;
}

static int reentrant_wl_redeem_and_commit(
    WaffleWgpuWaylandSurface *ws,
    uint32_t ticket,
    uint32_t width,
    uint32_t height
) {
    (void)ws; (void)ticket; (void)width; (void)height;
    return WAFFLE_WGPU_WAYLAND_COMMIT_OK;
}

static int reentrant_wl_abandon(WaffleWgpuWaylandSurface *ws, uint32_t ticket) {
    (void)ws; (void)ticket;
    return 0;
}

static void reentrant_wl_poll(WaffleWgpuWaylandSurface *ws) {
    ReentrantWlState *st = (ReentrantWlState *)ws;
    st->poll_calls += 1;
    if (st->surface != NULL) {
        /* Acquires conn->mutex (non-recursive pthread_mutex_t on wasm32-wasip1-threads)!
           Would self-deadlock immediately if poll_private_queue ran inside conn->mutex. */
        (void)waffle_wgpu_surface_is_awaiting_credit(st->surface);
        (void)waffle_wgpu_surface_is_present_failed(st->surface);
        st->reentrant_checks += 1;
    }
}

static WaffleWgpuWaylandRevokeReason reentrant_wl_revoke(WaffleWgpuWaylandSurface *ws) {
    (void)ws;
    return WAFFLE_WGPU_WAYLAND_REVOKE_NONE;
}

static void reentrant_wl_destroy(WaffleWgpuWaylandSurface *ws) {
    (void)ws;
}

static const WaffleWgpuWaylandBridge k_reentrant_bridge = {
    .bind = reentrant_wl_bind,
    .redeem_and_commit = reentrant_wl_redeem_and_commit,
    .abandon_ticket = reentrant_wl_abandon,
    .poll_private_queue = reentrant_wl_poll,
    .revoke_reason = reentrant_wl_revoke,
    .destroy = reentrant_wl_destroy,
};

static void test_reentrant_wayland_poll_hook(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);

    g_wl_state.surface = NULL;
    g_wl_state.poll_calls = 0;
    g_wl_state.reentrant_checks = 0;
    waffle_wgpu_register_wayland_bridge(&k_reentrant_bridge);

    WGPUSurfaceSourceWaylandSurface wl_src = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
    wl_src.display = &g_wl_state;
    wl_src.surface = &g_wl_state;
    WGPUSurfaceDescriptor sdesc = WGPU_SURFACE_DESCRIPTOR_INIT;
    sdesc.nextInChain = &wl_src.chain;
    WGPUSurface surf = wgpuInstanceCreateSurface(inst, &sdesc);
    TCHECK(surf != NULL, "create reentrant wayland surface");
    g_wl_state.surface = surf;

    WGPUSurfaceConfiguration cfg = WGPU_SURFACE_CONFIGURATION_INIT;
    cfg.device = dev;
    cfg.format = WGPUTextureFormat_RGBA8Unorm;
    cfg.usage = WGPUTextureUsage_RenderAttachment;
    cfg.width = 64u;
    cfg.height = 64u;
    cfg.alphaMode = WGPUCompositeAlphaMode_Opaque;
    cfg.presentMode = WGPUPresentMode_Fifo;
    wgpuSurfaceConfigure(surf, &cfg);

    /* Exercise every path that invokes poll_private_queue! */
    wgpuInstanceProcessEvents(inst);
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(surf, &st);
    TCHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL,
           "reentrant poll during GetCurrentTexture");
    wgpuTextureRelease(st.texture);
    TCHECK(wgpuSurfacePresent(surf) == WGPUStatus_Success, "reentrant poll during Present");
    TCHECK(waffle_wgpu_surface_wayland_revoke_reason(surf) == WAFFLE_WGPU_WAYLAND_REVOKE_NONE,
           "reentrant poll during revoke_reason");
    TCHECK(g_wl_state.poll_calls >= 4 && g_wl_state.reentrant_checks >= 4,
           "reentrant Wayland poll_private_queue hooks ran without self-deadlock");

    g_wl_state.surface = NULL;
    wgpuSurfaceRelease(surf);
    waffle_wgpu_register_wayland_bridge(NULL);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

int main(void) {
    test_waitany_unblocked_by_other_thread();
    printf("THREADED_WAITANY_UNBLOCK_OK\n");
    fflush(stdout);

    test_concurrent_encoder_recording();
    printf("THREADED_ENCODER_SYNC_OK\n");
    fflush(stdout);

    test_reentrant_wayland_poll_hook();
    printf("THREADED_REENTRANT_POLL_OK\n");
    fflush(stdout);

    printf("PASS threaded-conformance\n");
    return 0;
}
