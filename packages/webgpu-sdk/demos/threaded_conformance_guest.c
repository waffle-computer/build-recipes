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
#include "wgpu_demo_surface.h"

__attribute__((import_module("test_sync"), import_name("parked_completions_total")))
extern uint32_t test_sync_parked_completions_total(void);

__attribute__((import_module("test_sync"), import_name("wait_parked_completions")))
extern uint32_t test_sync_wait_parked_completions(uint32_t target_total);

__attribute__((import_module("test_sync"), import_name("gpu_close_count")))
extern uint32_t test_sync_gpu_close_count(void);

extern void waffle_wgpu_set_wire_slot_wait_hook(void (*hook)(void));

static _Atomic uint32_t g_wire_slot_waits = 0u;

static void on_wire_slot_wait(void) {
    atomic_fetch_add_explicit(&g_wire_slot_waits, 1u, memory_order_release);
}

static void wait_for_wire_slot_wait(uint32_t target) {
    struct timespec nap = { 0, 1000000 };
    while (atomic_load_explicit(&g_wire_slot_waits, memory_order_acquire) < target) {
        nanosleep(&nap, NULL);
    }
}

#define TCHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "THREADED_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

typedef struct { int called; WGPURequestAdapterStatus status; WGPUAdapter adapter; } AdapterOut;
typedef struct { int called; WGPURequestDeviceStatus status; WGPUDevice device; } DeviceOut;
typedef struct { int called; WGPUDeviceLostReason reason; WGPUDevice reported_device; } LossOut;
typedef struct { int called; WGPUQueueWorkDoneStatus status; } WorkOut;
typedef struct { int called; WGPUMapAsyncStatus status; } MapOut;
typedef struct { int called; WGPUCreatePipelineAsyncStatus status; WGPUComputePipeline pipeline; } ComputePipeOut;

typedef struct DropProbe {
    pthread_t releaser;
    _Atomic int wrong_thread;
    unsigned delivered;
} DropProbe;

static int check_drop_thread(DropProbe *probe) {
    if (probe == NULL) return 1;
    if (!pthread_equal(pthread_self(), probe->releaser)) {
        atomic_store(&probe->wrong_thread, 1);
        return 0;
    }
    /* Give the reader a full poll cycle to compete for the remaining batches. */
    if (probe->delivered++ == 0u) {
        (void)test_sync_wait_parked_completions(test_sync_parked_completions_total() + 1u);
    }
    return 1;
}

static void on_adapter(WGPURequestAdapterStatus st, WGPUAdapter a, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    AdapterOut *o = (AdapterOut *)u1;
    o->called += 1;
    o->status = st;
    o->adapter = a;
}

static void on_device(WGPURequestDeviceStatus st, WGPUDevice d, WGPUStringView msg, void *u1, void *u2) {
    (void)msg;
    if (!check_drop_thread(u2)) return;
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

static void on_work(WGPUQueueWorkDoneStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg;
    if (!check_drop_thread(u2)) return;
    WorkOut *o = (WorkOut *)u1;
    o->called += 1;
    o->status = st;
}

static void on_map(WGPUMapAsyncStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    MapOut *o = (MapOut *)u1;
    o->called += 1;
    o->status = st;
}

static void on_compute_pipe(
    WGPUCreatePipelineAsyncStatus st,
    WGPUComputePipeline p,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)msg; (void)u2;
    ComputePipeOut *o = (ComputePipeOut *)u1;
    o->called += 1;
    o->status = st;
    o->pipeline = p;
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

static WGPUDevice request_device_with_descriptor(
    WGPUInstance inst, WGPUAdapter adapter, const WGPUDeviceDescriptor *descriptor
) {
    DeviceOut dout = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPURequestDeviceCallbackInfo cb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = on_device;
    cb.userdata1 = &dout;
    wait_one(inst, wgpuAdapterRequestDevice(adapter, descriptor, cb));
    TCHECK(dout.called == 1 && dout.device != NULL, "request_device");
    return dout.device;
}

static WGPUDevice request_device(WGPUInstance inst, WGPUAdapter adapter, LossOut *loss) {
    WGPUDeviceDescriptor dd = WGPU_DEVICE_DESCRIPTOR_INIT;
    if (loss != NULL) {
        dd.deviceLostCallbackInfo.mode = WGPUCallbackMode_WaitAnyOnly;
        dd.deviceLostCallbackInfo.callback = on_lost;
        dd.deviceLostCallbackInfo.userdata1 = loss;
    }
    return request_device_with_descriptor(inst, adapter, &dd);
}

/* ------------------------------------------------------------------------- */
/* Test 1 & 2: WaitAny(-1) unblocked by concurrent DeviceDestroy / final DeviceRelease */
/* ------------------------------------------------------------------------- */
enum DeviceActionMode {
    DEV_ACTION_DESTROY = 0,
    DEV_ACTION_RELEASE = 1,
    DEV_ACTION_RELEASE_AND_PROCESS = 2
};

typedef struct DeviceActionArgs {
    WGPUInstance inst;
    WGPUDevice dev;
    uint32_t target_parked;
    enum DeviceActionMode mode;
} DeviceActionArgs;

static void *device_action_thread(void *arg) {
    DeviceActionArgs *a = (DeviceActionArgs *)arg;
    /* Deterministic barrier: wait until Thread A has genuinely entered runtime_gpu.completions. */
    (void)test_sync_wait_parked_completions(a->target_parked);
    if (a->mode == DEV_ACTION_DESTROY) {
        wgpuDeviceDestroy(a->dev);
        return NULL;
    }
    wgpuDeviceRelease(a->dev);
    if (a->mode == DEV_ACTION_RELEASE_AND_PROCESS) {
        wgpuInstanceProcessEvents(a->inst);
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

    uint32_t target1 = test_sync_parked_completions_total() + 1u;
    DeviceActionArgs args1 = { inst, dev1, target1, DEV_ACTION_DESTROY };
    pthread_t t1;
    TCHECK(pthread_create(&t1, NULL, device_action_thread, &args1) == 0, "pthread_create destroy");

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

    uint32_t target2 = test_sync_parked_completions_total() + 1u;
    DeviceActionArgs args2 = { inst, dev2, target2, DEV_ACTION_RELEASE };
    pthread_t t2;
    TCHECK(pthread_create(&t2, NULL, device_action_thread, &args2) == 0, "pthread_create release");

    WGPUFutureWaitInfo wi2 = WGPU_FUTURE_WAIT_INFO_INIT;
    wi2.future = lost_f2;
    WGPUWaitStatus ws2 = wgpuInstanceWaitAny(inst, 1u, &wi2, UINT64_MAX);
    TCHECK(pthread_join(t2, NULL) == 0, "pthread_join release");
    TCHECK(ws2 == WGPUWaitStatus_Success && wi2.completed, "WaitAny must wake on concurrent final DeviceRelease");
    TCHECK(loss_release.called == 1 && loss_release.reason == WGPUDeviceLostReason_Destroyed
           && loss_release.reported_device == NULL,
           "final DeviceRelease loss must report NULL device");

    /* Case C: Host suppresses DEVICE_LOST when OP_RELEASE_OBJECT follows OP_DEVICE_DESTROY;
       Thread B releases device + calls ProcessEvents while Thread A is parked in WaitAny(-1). */
    LossOut loss_suppressed = { 0, WGPUDeviceLostReason_Unknown, (WGPUDevice)(uintptr_t)0x1 };
    WGPUDevice dev3 = request_device(inst, adapter, &loss_suppressed);
    WGPUFuture lost_f3 = wgpuDeviceGetLostFuture(dev3);
    wgpuDeviceSetLabel(dev3, (WGPUStringView){ "SUPPRESS_DEVICE_LOST_ON_DESTROY", WGPU_STRLEN });
    wgpuInstanceProcessEvents(inst);

    uint32_t target3 = test_sync_parked_completions_total() + 1u;
    DeviceActionArgs args3 = { inst, dev3, target3, DEV_ACTION_RELEASE_AND_PROCESS };
    pthread_t t3;
    TCHECK(pthread_create(&t3, NULL, device_action_thread, &args3) == 0, "pthread_create suppressed");

    WGPUFutureWaitInfo wi3 = WGPU_FUTURE_WAIT_INFO_INIT;
    wi3.future = lost_f3;
    WGPUWaitStatus ws3 = wgpuInstanceWaitAny(inst, 1u, &wi3, UINT64_MAX);
    TCHECK(pthread_join(t3, NULL) == 0, "pthread_join suppressed");
    TCHECK(ws3 == WGPUWaitStatus_Success && wi3.completed,
           "WaitAny must wake via local settlement even when host suppresses DEVICE_LOST");
    TCHECK(loss_suppressed.called == 1 && loss_suppressed.reason == WGPUDeviceLostReason_Destroyed
           && loss_suppressed.reported_device == NULL,
           "suppressed-host final DeviceRelease loss must report NULL device");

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
    cfg.format = wgpu_demo_preferred_format(surf, adapter);
    TCHECK(cfg.format == WGPUTextureFormat_BGRA8Unorm, "mock preferred surface format");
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

/* ------------------------------------------------------------------------- */
/* Test 5: Saturated 64-slot FIFO backpressure (async_pipe & payload_queue)  */
/* ------------------------------------------------------------------------- */
typedef struct AsyncPipePubArgs {
    WGPUDevice dev;
    const WGPUComputePipelineDescriptor *desc;
    WGPUCreateComputePipelineAsyncCallbackInfo cb;
    WGPUFuture out_future;
} AsyncPipePubArgs;

static void *async_pipe_pub_thread(void *arg) {
    AsyncPipePubArgs *a = (AsyncPipePubArgs *)arg;
    a->out_future = wgpuDeviceCreateComputePipelineAsync(a->dev, a->desc, a->cb);
    return NULL;
}

typedef struct MapPubArgs {
    WGPUBuffer buf;
    WGPUBufferMapCallbackInfo cb;
    WGPUFuture out_future;
} MapPubArgs;

static void *map_pub_thread(void *arg) {
    MapPubArgs *a = (MapPubArgs *)arg;
    a->out_future = wgpuBufferMapAsync(a->buf, WGPUMapMode_Read, 0u, 64u, a->cb);
    return NULL;
}

static void saturate_wire_slots(
    WGPUInstance inst, WGPUDevice dev, WGPUQueue q, WorkOut *outs, WGPUFuture *futs, DropProbe *probe
) {
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "HOLD_BATCH_START", WGPU_STRLEN });
    wgpuInstanceProcessEvents(inst);
    for (uint32_t i = 0u; i < 64u; ++i) {
        outs[i].called = 0;
        outs[i].status = WGPUQueueWorkDoneStatus_Error;
        WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
        wcb.mode = WGPUCallbackMode_WaitAnyOnly;
        wcb.callback = on_work;
        wcb.userdata1 = &outs[i];
        wcb.userdata2 = probe;
        futs[i] = wgpuQueueOnSubmittedWorkDone(q, wcb);
    }
}

static void drain_saturated_work(WGPUInstance inst, WorkOut *outs, WGPUFuture *futs) {
    for (uint32_t i = 0u; i < 64u; ++i) {
        wait_one(inst, futs[i]);
        TCHECK(outs[i].called == 1 && outs[i].status == WGPUQueueWorkDoneStatus_Success,
               "saturated workDone completed");
    }
}

static void test_saturated_fifo_backpressure(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);
    WGPUQueue q = wgpuDeviceGetQueue(dev);

    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ "@compute @workgroup_size(1) fn main() {}", WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUShaderModule sm = wgpuDeviceCreateShaderModule(dev, &smd);

    WGPUConstantEntry dup_consts[2] = { WGPU_CONSTANT_ENTRY_INIT, WGPU_CONSTANT_ENTRY_INIT };
    dup_consts[0].key = (WGPUStringView){ "dup_k", WGPU_STRLEN };
    dup_consts[0].value = 1.0;
    dup_consts[1].key = (WGPUStringView){ "dup_k", WGPU_STRLEN };
    dup_consts[1].value = 2.0;

    WGPUComputePipelineDescriptor cpd_bad = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd_bad.label = (WGPUStringView){ "FIFO_PIPE_1", WGPU_STRLEN };
    cpd_bad.compute.module = sm;
    cpd_bad.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    cpd_bad.compute.constantCount = 2u;
    cpd_bad.compute.constants = dup_consts;

    WGPUComputePipelineDescriptor cpd_ok = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd_ok.label = (WGPUStringView){ "FIFO_PIPE_2", WGPU_STRLEN };
    cpd_ok.compute.module = sm;
    cpd_ok.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };

    /* Subtest A: async_pipe saturated 64 wire slots + 2 concurrent publishers */
    WorkOut wouts[64];
    WGPUFuture wfuts[64];
    saturate_wire_slots(inst, dev, q, wouts, wfuts, NULL);

    ComputePipeOut cp1 = { 0, WGPUCreatePipelineAsyncStatus_Success, (WGPUComputePipeline)(uintptr_t)0x1 };
    ComputePipeOut cp2 = { 0, WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    WGPUCreateComputePipelineAsyncCallbackInfo ccb1 = WGPU_CREATE_COMPUTE_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    ccb1.mode = WGPUCallbackMode_WaitAnyOnly;
    ccb1.callback = on_compute_pipe;
    ccb1.userdata1 = &cp1;
    WGPUCreateComputePipelineAsyncCallbackInfo ccb2 = ccb1;
    ccb2.userdata1 = &cp2;

    uint32_t wait_a = atomic_load_explicit(&g_wire_slot_waits, memory_order_acquire) + 1u;
    AsyncPipePubArgs ap_args = { dev, &cpd_bad, ccb1, { 0u } };
    pthread_t tp1;
    TCHECK(pthread_create(&tp1, NULL, async_pipe_pub_thread, &ap_args) == 0, "pthread_create async_pipe");
    /* Deterministic barrier: wait until publisher 1 actually blocks in wire_wait_slot_available
       holding async_pipe_busy, so publisher 2 deterministically queues behind it before flush. */
    wait_for_wire_slot_wait(wait_a);

    WGPUFuture f_cp2 = wgpuDeviceCreateComputePipelineAsync(dev, &cpd_ok, ccb2);
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "HOLD_BATCH_FLUSH", WGPU_STRLEN });
    wgpuInstanceProcessEvents(inst);
    TCHECK(pthread_join(tp1, NULL) == 0, "pthread_join async_pipe");

    wait_one(inst, ap_args.out_future);
    wait_one(inst, f_cp2);
    drain_saturated_work(inst, wouts, wfuts);
    TCHECK(cp1.called == 1 && cp1.status != WGPUCreatePipelineAsyncStatus_Success && cp1.pipeline == NULL,
           "saturated async_pipe publisher 1 kept exception attribution without overwrite");
    TCHECK(cp2.called == 1 && cp2.status == WGPUCreatePipelineAsyncStatus_Success && cp2.pipeline != NULL,
           "saturated async_pipe publisher 2 succeeded strictly after publisher 1");
    wgpuComputePipelineRelease(cp2.pipeline);

    /* Subtest B: payload_queue saturated 64 wire slots + 2 concurrent publishers */
    WGPUBufferDescriptor bd1 = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd1.label = (WGPUStringView){ "FIFO_MAP_1", WGPU_STRLEN };
    bd1.size = 64u;
    bd1.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
    WGPUBufferDescriptor bd2 = bd1;
    bd2.label = (WGPUStringView){ "FIFO_MAP_2", WGPU_STRLEN };
    WGPUBuffer buf1 = wgpuDeviceCreateBuffer(dev, &bd1);
    WGPUBuffer buf2 = wgpuDeviceCreateBuffer(dev, &bd2);
    uint8_t fill1[64];
    uint8_t fill2[64];
    memset(fill1, 0xA1u, sizeof(fill1));
    memset(fill2, 0xB2u, sizeof(fill2));
    wgpuQueueWriteBuffer(q, buf1, 0u, fill1, sizeof(fill1));
    wgpuQueueWriteBuffer(q, buf2, 0u, fill2, sizeof(fill2));

    saturate_wire_slots(inst, dev, q, wouts, wfuts, NULL);

    MapOut m1 = { 0, WGPUMapAsyncStatus_Error };
    MapOut m2 = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb1 = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb1.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb1.callback = on_map;
    mcb1.userdata1 = &m1;
    WGPUBufferMapCallbackInfo mcb2 = mcb1;
    mcb2.userdata1 = &m2;

    uint32_t wait_b = atomic_load_explicit(&g_wire_slot_waits, memory_order_acquire) + 1u;
    MapPubArgs mp_args = { buf1, mcb1, { 0u } };
    pthread_t tp2;
    TCHECK(pthread_create(&tp2, NULL, map_pub_thread, &mp_args) == 0, "pthread_create payload_queue");
    /* Deterministic barrier: wait until publisher 1 blocks in wire_wait_slot_available
       holding payload_busy, so publisher 2 queues behind it and returns before flush. */
    wait_for_wire_slot_wait(wait_b);

    WGPUFuture f_m2 = wgpuBufferMapAsync(buf2, WGPUMapMode_Read, 0u, 64u, mcb2);
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "HOLD_BATCH_FLUSH", WGPU_STRLEN });
    wgpuInstanceProcessEvents(inst);
    TCHECK(pthread_join(tp2, NULL) == 0, "pthread_join payload_queue");

    wait_one(inst, mp_args.out_future);
    wait_one(inst, f_m2);
    drain_saturated_work(inst, wouts, wfuts);
    TCHECK(m1.called == 1 && m1.status == WGPUMapAsyncStatus_Success, "saturated payload pub 1 succeeded");
    TCHECK(m2.called == 1 && m2.status == WGPUMapAsyncStatus_Success, "saturated payload pub 2 succeeded");
    const uint8_t *p1 = (const uint8_t *)wgpuBufferGetConstMappedRange(buf1, 0u, 64u);
    const uint8_t *p2 = (const uint8_t *)wgpuBufferGetConstMappedRange(buf2, 0u, 64u);
    TCHECK(p1 != NULL && p1[0] == 0xA1u && p1[63] == 0xA1u, "payload pub 1 bytes intact");
    TCHECK(p2 != NULL && p2[0] == 0xB2u && p2[63] == 0xB2u, "payload pub 2 bytes intact");
    wgpuBufferUnmap(buf1);
    wgpuBufferUnmap(buf2);

    wgpuBufferRelease(buf2);
    wgpuBufferRelease(buf1);
    wgpuShaderModuleRelease(sm);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* ------------------------------------------------------------------------- */
/* Test 6: Saturated RequestDevice parked in wire_alloc_token vs instance drop */
/* ------------------------------------------------------------------------- */
typedef struct DevReqParkArgs {
    WGPUAdapter adapter;
    WGPURequestDeviceCallbackInfo cb;
    WGPUFuture out_future;
} DevReqParkArgs;

static void *request_device_park_thread(void *arg) {
    DevReqParkArgs *a = (DevReqParkArgs *)arg;
    a->out_future = wgpuAdapterRequestDevice(a->adapter, NULL, a->cb);
    return NULL;
}

static void test_saturated_request_device_vs_instance_drop(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);
    WGPUQueue q = wgpuDeviceGetQueue(dev);

    static DropProbe probe;
    probe = (DropProbe){ .releaser = pthread_self() };
    static WorkOut wouts[64];
    WGPUFuture wfuts[64];
    saturate_wire_slots(inst, dev, q, wouts, wfuts, &probe);

    static DeviceOut d_parked;
    d_parked = (DeviceOut){ 0, WGPURequestDeviceStatus_Success, NULL };
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &d_parked;
    dcb.userdata2 = &probe;

    uint32_t wait_park = atomic_load_explicit(&g_wire_slot_waits, memory_order_acquire) + 1u;
    DevReqParkArgs args = { adapter, dcb, { 0u } };
    pthread_t t;
    TCHECK(pthread_create(&t, NULL, request_device_park_thread, &args) == 0, "pthread_create parked req_dev");
    wait_for_wire_slot_wait(wait_park);

    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuInstanceRelease(inst);
    TCHECK(!atomic_load(&probe.wrong_thread), "cancellation escaped the releasing thread");
    TCHECK(probe.delivered == 65u, "all cancellations must finish before instance release returns");
    for (size_t i = 0; i < 64u; ++i) {
        TCHECK(wouts[i].called == 1 && wouts[i].status == WGPUQueueWorkDoneStatus_CallbackCancelled,
               "each WaitAnyOnly work callback must cancel exactly once");
    }
    TCHECK(d_parked.called == 1 && d_parked.status == WGPURequestDeviceStatus_CallbackCancelled
           && d_parked.device == NULL,
           "parked RequestDevice must cancel exactly once with NULL device on instance drop");
    TCHECK(pthread_join(t, NULL) == 0, "pthread_join parked req_dev");
    wgpuAdapterRelease(adapter);
}

/* ------------------------------------------------------------------------- */
/* Test 7: Completion arriving BEFORE waiter enters wgpuInstanceWaitAny      */
/* ------------------------------------------------------------------------- */
typedef struct SponSignalOut {
    _Atomic int done;
    WGPUQueueWorkDoneStatus status;
} SponSignalOut;

static void on_spon_signal(WGPUQueueWorkDoneStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    SponSignalOut *s = (SponSignalOut *)u1;
    s->status = st;
    atomic_store_explicit(&s->done, 1, memory_order_release);
}

static void test_pre_arrival_before_wait_any(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);
    WGPUQueue q = wgpuDeviceGetQueue(dev);

    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = 64u;
    bd.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
    WGPUBuffer buf = wgpuDeviceCreateBuffer(dev, &bd);
    uint8_t fill[64];
    memset(fill, 0x5Au, sizeof(fill));
    wgpuQueueWriteBuffer(q, buf, 0u, fill, sizeof(fill));

    MapOut mout = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mout;
    WGPUFuture map_fut = wgpuBufferMapAsync(buf, WGPUMapMode_Read, 0u, 64u, mcb);

    SponSignalOut sig = { 0, WGPUQueueWorkDoneStatus_Error };
    WGPUQueueWorkDoneCallbackInfo scb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    scb.mode = WGPUCallbackMode_AllowSpontaneous;
    scb.callback = on_spon_signal;
    scb.userdata1 = &sig;
    (void)wgpuQueueOnSubmittedWorkDone(q, scb);

    /* Wait for the sole-reader dispatcher to drain BOTH replies BEFORE calling WaitAny. */
    struct timespec nap = { 0, 1000000 };
    while (atomic_load_explicit(&sig.done, memory_order_acquire) == 0) {
        nanosleep(&nap, NULL);
    }
    TCHECK(sig.status == WGPUQueueWorkDoneStatus_Success, "spontaneous sentinel succeeded");
    /* WaitAnyOnly callback MUST NOT have been invoked by the dispatcher! */
    TCHECK(mout.called == 0, "WaitAnyOnly callback must stay pending until WaitAny");

    /* Now call WaitAny with timeout=0: must observe pre-arrived completion immediately. */
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = map_fut;
    WGPUWaitStatus ws = wgpuInstanceWaitAny(inst, 1u, &wi, 0u);
    TCHECK(ws == WGPUWaitStatus_Success && wi.completed, "zero-timeout WaitAny observes pre-arrived map");
    TCHECK(mout.called == 1 && mout.status == WGPUMapAsyncStatus_Success, "pre-arrived map succeeded");
    const uint8_t *mapped = (const uint8_t *)wgpuBufferGetConstMappedRange(buf, 0u, 64u);
    TCHECK(mapped != NULL && mapped[0] == 0x5Au && mapped[63] == 0x5Au, "pre-arrived bytes intact");
    wgpuBufferUnmap(buf);

    wgpuBufferRelease(buf);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* ------------------------------------------------------------------------- */
/* Test 8: Dispatcher-thread callback reentrant query + self-release         */
/* ------------------------------------------------------------------------- */
typedef struct SelfReleaseOut {
    WGPUInstance inst;
    WGPUAdapter adapter;
    WGPUDevice dev;
    WGPUQueue queue;
    _Atomic int done;
    int limits_ok;
    uint32_t closes_at_return;
} SelfReleaseOut;

static void on_spon_reentrant_and_self_release(
    WGPUQueueWorkDoneStatus st,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)msg; (void)u2;
    SelfReleaseOut *s = (SelfReleaseOut *)u1;
    TCHECK(st == WGPUQueueWorkDoneStatus_Success, "self-release workDone success");
    /* Reentrant blocking sync query ON the dispatcher thread must NOT deadlock! */
    WGPULimits lim = WGPU_LIMITS_INIT;
    s->limits_ok = (wgpuDeviceGetLimits(s->dev, &lim) == WGPUStatus_Success);
    wgpuQueueRelease(s->queue);
    wgpuDeviceRelease(s->dev);
    wgpuAdapterRelease(s->adapter);
    wgpuInstanceRelease(s->inst);
    s->closes_at_return = test_sync_gpu_close_count();
    atomic_store_explicit(&s->done, 1, memory_order_release);
}

static void test_dispatcher_reentrant_and_self_release(void) {
    uint32_t expected_closes = test_sync_gpu_close_count() + 1u;
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);
    WGPUQueue q = wgpuDeviceGetQueue(dev);

    SelfReleaseOut ctx = { .inst = inst, .adapter = adapter, .dev = dev, .queue = q };
    WGPUQueueWorkDoneCallbackInfo cb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_AllowSpontaneous;
    cb.callback = on_spon_reentrant_and_self_release;
    cb.userdata1 = &ctx;
    (void)wgpuQueueOnSubmittedWorkDone(q, cb);

    struct timespec nap = { 0, 1000000 };
    while (atomic_load_explicit(&ctx.done, memory_order_acquire) == 0) {
        nanosleep(&nap, NULL);
    }
    TCHECK(ctx.closes_at_return == expected_closes, "self-release must close before returning");
    TCHECK(ctx.limits_ok == 1, "reentrant wgpuDeviceGetLimits on dispatcher thread succeeded");
}

/* ------------------------------------------------------------------------- */
/* Test 9: Dispatcher drops last buffer/conn ref while applying map batch    */
/* ------------------------------------------------------------------------- */
static void on_inflight_drop_map(
    WGPUMapAsyncStatus st,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)st; (void)msg; (void)u1; (void)u2;
}

static void test_dispatcher_inflight_map_final_drop_closes_connection(void) {
    enum { INFLIGHT_MAP_BYTES = 1024u * 1024u };
    uint32_t expected_closes = test_sync_gpu_close_count() + 1u;
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);
    WGPUQueue q = wgpuDeviceGetQueue(dev);

    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = INFLIGHT_MAP_BYTES;
    bd.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
    WGPUBuffer buf = wgpuDeviceCreateBuffer(dev, &bd);
    TCHECK(buf != NULL, "inflight drop buffer");

    /* Start a multi-slice readback map (WaitAnyOnly), then immediately drop EVERY
       application handle while the map op's internal buffer ref still keeps conn alive.
       When the dispatcher processes the map completion and drops the buffer's last ref,
       conn must close cleanly without self-deadlocking on conn->mutex. */
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_inflight_drop_map;
    (void)wgpuBufferMapAsync(buf, WGPUMapMode_Read, 0u, INFLIGHT_MAP_BYTES, mcb);

    wgpuBufferRelease(buf);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);

    TCHECK(test_sync_gpu_close_count() == expected_closes, "map release must close before returning");
}

typedef struct BlockedCallback {
    pthread_mutex_t mutex;
    _Atomic int entered;
    SponSignalOut result;
} BlockedCallback;

static void on_blocked_work(WGPUQueueWorkDoneStatus st, WGPUStringView msg, void *u1, void *u2) {
    BlockedCallback *ctx = u1;
    atomic_store(&ctx->entered, 1);
    pthread_mutex_lock(&ctx->mutex);
    pthread_mutex_unlock(&ctx->mutex);
    on_spon_signal(st, msg, &ctx->result, u2);
}

/* Pause the idle reader after it unlocks. A join lets it continue, so the
   test observes both sides of the handoff without timing the poll slice. */
enum ReaderGate { GATE_OFF, GATE_ARMED, GATE_PAUSED, GATE_JOINING, GATE_JOINED };
static _Atomic enum ReaderGate reader_gate = GATE_OFF;
static pthread_t release_thread;

extern int __real_pthread_mutex_unlock(pthread_mutex_t *mutex);
extern int __real_pthread_join(pthread_t thread, void **result);

int __wrap_pthread_mutex_unlock(pthread_mutex_t *mutex) {
    int rc = __real_pthread_mutex_unlock(mutex);
    if (atomic_load(&reader_gate) != GATE_ARMED || pthread_equal(pthread_self(), release_thread)) return rc;
    atomic_store(&reader_gate, GATE_PAUSED);
    struct timespec nap = { 0, 1000000 };
    while (atomic_load(&reader_gate) == GATE_PAUSED) nanosleep(&nap, NULL);
    return rc;
}

int __wrap_pthread_join(pthread_t thread, void **result) {
    if (atomic_load(&reader_gate) != GATE_PAUSED) return __real_pthread_join(thread, result);
    atomic_store(&reader_gate, GATE_JOINING);
    int rc = __real_pthread_join(thread, result);
    if (rc == 0) atomic_store(&reader_gate, GATE_JOINED);
    return rc;
}

static void pause_reader_before_join(void) {
    release_thread = pthread_self();
    (void)test_sync_wait_parked_completions(test_sync_parked_completions_total() + 1u);
    atomic_store(&reader_gate, GATE_ARMED);
    struct timespec nap = { 0, 1000000 };
    while (atomic_load(&reader_gate) != GATE_PAUSED) nanosleep(&nap, NULL);
}

static void test_immediate_reopen(void) {
    enum { REOPEN_COUNT = 12 };
    uint32_t closes = test_sync_gpu_close_count();
    for (unsigned i = 0u; i < REOPEN_COUNT; ++i) {
        WGPUInstance instance = create_timed_instance();
        WGPUAdapter adapter = request_adapter(instance);
        wgpuInstanceRelease(instance);
        pause_reader_before_join();
        wgpuAdapterRelease(adapter);
        TCHECK(test_sync_gpu_close_count() == ++closes, "last child release must close before returning");
        TCHECK(atomic_load(&reader_gate) == GATE_JOINED, "last release must join the idle dispatcher");
    }
}

enum ErrorDelivery { ERROR_NONE, ERROR_DURING_JOIN, ERROR_OUTSIDE_JOIN };

static void on_barrier_error(
    WGPUDevice const *device, WGPUErrorType type, WGPUStringView message, void *u1, void *u2
) {
    (void)device; (void)type; (void)message; (void)u2;
    _Atomic enum ErrorDelivery *observed = u1;
    atomic_store(observed, atomic_load(&reader_gate) == GATE_JOINING ? ERROR_DURING_JOIN : ERROR_OUTSIDE_JOIN);
}

static void test_release_during_barrier(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    _Atomic enum ErrorDelivery observed = ERROR_NONE;
    WGPUDeviceDescriptor dd = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd.uncapturedErrorCallbackInfo.callback = on_barrier_error;
    dd.uncapturedErrorCallbackInfo.userdata1 = &observed;
    WGPUDevice dev = request_device_with_descriptor(inst, adapter, &dd);
    wgpuAdapterRelease(adapter);

    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ "@compute @workgroup_size(1) fn main() {}", WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUComputePipelineDescriptor desc = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    desc.compute.module = wgpuDeviceCreateShaderModule(dev, &smd);
    desc.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    ComputePipeOut pipelines = { 0 };
    WGPUCreateComputePipelineAsyncCallbackInfo cb = WGPU_CREATE_COMPUTE_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = on_compute_pipe;
    cb.userdata1 = &pipelines;

    /* Completing the first pipeline makes the dispatcher drain the sync
       pipeline's error-scope barrier before publishing the second. */
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "HOLD_BATCH_START", WGPU_STRLEN });
    (void)wgpuDeviceCreateComputePipelineAsync(dev, &desc, cb);
    WGPUComputePipeline sync = wgpuDeviceCreateComputePipeline(dev, &desc);
    TCHECK(sync != NULL, "sync pipeline");
    wgpuComputePipelineRelease(sync);
    (void)wgpuDeviceCreateComputePipelineAsync(dev, &desc, cb);
    wgpuShaderModuleRelease(desc.compute.module);
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "HOLD_BATCH_FLUSH", WGPU_STRLEN });
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "HOLD_BATCH_START", WGPU_STRLEN });
    wgpuInstanceProcessEvents(inst);
    (void)test_sync_wait_parked_completions(test_sync_parked_completions_total() + 1u);
    wgpuInstanceRelease(inst);
    TCHECK(pipelines.called == 2 && pipelines.status == WGPUCreatePipelineAsyncStatus_CallbackCancelled,
           "instance drop must cancel both pipeline requests");

    wgpuDeviceSetLabel(dev, (WGPUStringView){ "HOLD_BATCH_END", WGPU_STRLEN });
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "SUPPRESS_DEVICE_LOST_ON_DESTROY", WGPU_STRLEN });
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "EMIT_UNCAPTURED_ERROR", WGPU_STRLEN });
    wgpuDeviceDestroy(dev);
    pause_reader_before_join();
    wgpuDeviceRelease(dev);
    TCHECK(atomic_load(&reader_gate) == GATE_JOINED, "join the nested barrier reader");
    TCHECK(atomic_load(&observed) != ERROR_DURING_JOIN, "error callback entered while joining the dispatcher");
    TCHECK(atomic_load(&observed) == ERROR_NONE, "unclaimed error delivered after device loss");
}

static void test_release_during_callback(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);
    WGPUQueue q = wgpuDeviceGetQueue(dev);
    BlockedCallback ctx = { PTHREAD_MUTEX_INITIALIZER, 0, { 0, WGPUQueueWorkDoneStatus_Error } };
    pthread_mutex_lock(&ctx.mutex);
    WGPUQueueWorkDoneCallbackInfo cb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_AllowSpontaneous;
    cb.callback = on_blocked_work;
    cb.userdata1 = &ctx;
    (void)wgpuQueueOnSubmittedWorkDone(q, cb);

    struct timespec nap = { 0, 1000000 };
    while (!atomic_load(&ctx.entered)) nanosleep(&nap, NULL);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
    WGPUInstance next = create_timed_instance();
    WGPUAdapter replacement = request_adapter(next);
    pthread_mutex_unlock(&ctx.mutex);
    while (!atomic_load(&ctx.result.done)) nanosleep(&nap, NULL);
    TCHECK(ctx.result.status == WGPUQueueWorkDoneStatus_Success, "in-flight callback must finish successfully");
    pthread_mutex_destroy(&ctx.mutex);
    wgpuAdapterRelease(replacement);
    wgpuInstanceRelease(next);
}

int main(int argc, char **argv) {
    if (argc == 2) {
        if (strcmp(argv[1], "reopen") == 0) test_immediate_reopen();
        else if (strcmp(argv[1], "blocked") == 0) test_release_during_callback();
        else if (strcmp(argv[1], "barrier") == 0) test_release_during_barrier();
        else return 1;
        printf("PASS %s\n", argv[1]);
        return 0;
    }
    waffle_wgpu_set_wire_slot_wait_hook(on_wire_slot_wait);
    test_waitany_unblocked_by_other_thread();
    printf("THREADED_WAITANY_UNBLOCK_OK\n");
    fflush(stdout);

    test_concurrent_encoder_recording();
    printf("THREADED_ENCODER_SYNC_OK\n");
    fflush(stdout);

    test_reentrant_wayland_poll_hook();
    printf("THREADED_REENTRANT_POLL_OK\n");
    fflush(stdout);

    test_saturated_fifo_backpressure();
    printf("THREADED_FIFO_BACKPRESSURE_OK\n");
    fflush(stdout);

    test_saturated_request_device_vs_instance_drop();
    printf("THREADED_SATURATED_REQ_DEV_DROP_OK\n");
    fflush(stdout);

    test_pre_arrival_before_wait_any();
    printf("THREADED_PRE_ARRIVAL_OK\n");
    fflush(stdout);

    test_dispatcher_reentrant_and_self_release();
    printf("THREADED_DISPATCHER_SELF_RELEASE_OK\n");
    fflush(stdout);

    test_dispatcher_inflight_map_final_drop_closes_connection();
    printf("THREADED_INFLIGHT_MAP_FINAL_DROP_OK\n");
    fflush(stdout);

    waffle_wgpu_set_wire_slot_wait_hook(NULL);
    printf("PASS threaded-conformance\n");
    return 0;
}
