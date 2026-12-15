#define _POSIX_C_SOURCE 200809L
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"

#define E2E_CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "WGPU_THREADED_E2E_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

enum {
    E2E_TIMED_WAIT_MAX = 16u,
    E2E_ELEM_COUNT = 256u,
    E2E_WORKGROUP_SIZE = 64u,
    E2E_HANDOFF_JOBS = 8u,
    E2E_CONCURRENT_ITERS = 8u,
    E2E_QUEUE_CAP = 4u,
    E2E_TEARDOWN_ELEMS = 262144u, /* 1 MiB -> multi-slice readback */
    E2E_SLEEP_SLICE_NS = 1000000,
    E2E_WAIT_START_NS = 20000000,
    E2E_MUL_FACTOR = 3u,
    E2E_ADD_OFFSET = 7u,
    E2E_SEED_PRE_ARRIVAL = 100u,
    E2E_SEED_HANDOFF_BASE = 1000u,
    E2E_SEED_CONCURRENT_BASE = 5000u
};

static const char k_compute_wgsl[] =
    "@group(0) @binding(0) var<storage, read> src_buf: array<u32>;\n"
    "@group(0) @binding(1) var<storage, read_write> dst_buf: array<u32>;\n"
    "@compute @workgroup_size(64)\n"
    "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {\n"
    "  let i = gid.x;\n"
    "  if (i < arrayLength(&dst_buf)) {\n"
    "    dst_buf[i] = src_buf[i] * 3u + 7u;\n"
    "  }\n"
    "}\n";

static _Atomic uint32_t g_uncaptured_errors = 0u;
static _Atomic uint32_t g_device_lost_count = 0u;

typedef struct AdapterOut {
    int called;
    WGPURequestAdapterStatus status;
    WGPUAdapter adapter;
} AdapterOut;

typedef struct DeviceOut {
    int called;
    WGPURequestDeviceStatus status;
    WGPUDevice device;
} DeviceOut;

typedef struct MapOut {
    _Atomic int called;
    WGPUMapAsyncStatus status;
} MapOut;

typedef struct WorkSignal {
    _Atomic int done;
    WGPUQueueWorkDoneStatus status;
} WorkSignal;

typedef struct LostOut {
    int called;
    WGPUDeviceLostReason reason;
} LostOut;

static void on_adapter(
    WGPURequestAdapterStatus st,
    WGPUAdapter adapter,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)msg;
    (void)u2;
    AdapterOut *o = (AdapterOut *)u1;
    o->called += 1;
    o->status = st;
    o->adapter = adapter;
}

static void on_device(
    WGPURequestDeviceStatus st,
    WGPUDevice dev,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)msg;
    (void)u2;
    DeviceOut *o = (DeviceOut *)u1;
    o->called += 1;
    o->status = st;
    o->device = dev;
}

static void on_uncaptured(
    WGPUDevice const *dev,
    WGPUErrorType type,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)dev;
    (void)u1;
    (void)u2;
    atomic_fetch_add_explicit(&g_uncaptured_errors, 1u, memory_order_relaxed);
    fprintf(
        stderr,
        "wgpu_threaded_e2e uncaptured error type=%u: %.*s\n",
        (unsigned)type,
        (int)((msg.data != NULL && msg.length != WGPU_STRLEN) ? msg.length : 0u),
        msg.data != NULL ? msg.data : ""
    );
}

static void on_device_lost_spontaneous(
    WGPUDevice const *dev,
    WGPUDeviceLostReason reason,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)dev;
    (void)msg;
    (void)u1;
    (void)u2;
    if (reason != WGPUDeviceLostReason_Destroyed) {
        atomic_fetch_add_explicit(&g_device_lost_count, 1u, memory_order_relaxed);
    }
}

static void on_device_lost_waitany(
    WGPUDevice const *dev,
    WGPUDeviceLostReason reason,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)dev;
    (void)msg;
    (void)u2;
    LostOut *o = (LostOut *)u1;
    o->called += 1;
    o->reason = reason;
}

static void on_map(WGPUMapAsyncStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg;
    (void)u2;
    MapOut *o = (MapOut *)u1;
    o->status = st;
    atomic_fetch_add_explicit(&o->called, 1, memory_order_release);
}

static void on_work_signal(WGPUQueueWorkDoneStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg;
    (void)u2;
    WorkSignal *s = (WorkSignal *)u1;
    s->status = st;
    atomic_store_explicit(&s->done, 1, memory_order_release);
}

static void wait_future_blocking(WGPUInstance inst, WGPUFuture f) {
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = f;
    WGPUWaitStatus ws = wgpuInstanceWaitAny(inst, 1u, &wi, UINT64_MAX);
    E2E_CHECK(ws == WGPUWaitStatus_Success && wi.completed != 0u, "wait_future_blocking");
}

static WGPUInstance create_timed_instance(void) {
    WGPUInstanceFeatureName feat = WGPUInstanceFeatureName_TimedWaitAny;
    WGPUInstanceLimits lim = WGPU_INSTANCE_LIMITS_INIT;
    lim.timedWaitAnyMaxCount = E2E_TIMED_WAIT_MAX;
    WGPUInstanceDescriptor desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    desc.requiredFeatureCount = 1u;
    desc.requiredFeatures = &feat;
    desc.requiredLimits = &lim;
    WGPUInstance inst = wgpuCreateInstance(&desc);
    E2E_CHECK(inst != NULL, "wgpuCreateInstance");
    return inst;
}

static WGPUAdapter request_adapter(WGPUInstance inst) {
    AdapterOut ao = { 0, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo cb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = on_adapter;
    cb.userdata1 = &ao;
    wait_future_blocking(inst, wgpuInstanceRequestAdapter(inst, NULL, cb));
    E2E_CHECK(ao.called == 1 && ao.status == WGPURequestAdapterStatus_Success && ao.adapter != NULL,
              "request_adapter");
    return ao.adapter;
}

static WGPUDevice request_device(WGPUInstance inst, WGPUAdapter adapter, LostOut *waitany_lost) {
    DeviceOut dout = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPUDeviceDescriptor dd = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd.uncapturedErrorCallbackInfo.callback = on_uncaptured;
    if (waitany_lost != NULL) {
        dd.deviceLostCallbackInfo.mode = WGPUCallbackMode_WaitAnyOnly;
        dd.deviceLostCallbackInfo.callback = on_device_lost_waitany;
        dd.deviceLostCallbackInfo.userdata1 = waitany_lost;
    } else {
        dd.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowSpontaneous;
        dd.deviceLostCallbackInfo.callback = on_device_lost_spontaneous;
    }
    WGPURequestDeviceCallbackInfo cb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    cb.mode = WGPUCallbackMode_WaitAnyOnly;
    cb.callback = on_device;
    cb.userdata1 = &dout;
    wait_future_blocking(inst, wgpuAdapterRequestDevice(adapter, &dd, cb));
    E2E_CHECK(dout.called == 1 && dout.status == WGPURequestDeviceStatus_Success && dout.device != NULL,
              "request_device");
    return dout.device;
}

typedef struct ComputeCtx {
    WGPUInstance inst;
    WGPUDevice dev;
    WGPUQueue queue;
    WGPUComputePipeline pipeline;
    WGPUBindGroupLayout bgl;
} ComputeCtx;

static void create_compute_pipeline(ComputeCtx *ctx) {
    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ k_compute_wgsl, WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUShaderModule sm = wgpuDeviceCreateShaderModule(ctx->dev, &smd);
    E2E_CHECK(sm != NULL, "createShaderModule");

    WGPUComputePipelineDescriptor cpd = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd.compute.module = sm;
    cpd.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    ctx->pipeline = wgpuDeviceCreateComputePipeline(ctx->dev, &cpd);
    E2E_CHECK(ctx->pipeline != NULL, "createComputePipeline");
    ctx->bgl = wgpuComputePipelineGetBindGroupLayout(ctx->pipeline, 0u);
    E2E_CHECK(ctx->bgl != NULL, "getBindGroupLayout");
    wgpuShaderModuleRelease(sm);
}

static void create_job_buffers(
    WGPUDevice dev,
    WGPUQueue queue,
    uint32_t elem_count,
    uint32_t seed,
    WGPUBuffer *out_src,
    WGPUBuffer *out_dst,
    WGPUBuffer *out_readback
) {
    size_t byte_size = (size_t)elem_count * sizeof(uint32_t);
    WGPUBufferDescriptor src_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    src_desc.size = byte_size;
    src_desc.usage = WGPUBufferUsage_Storage | WGPUBufferUsage_CopyDst;
    WGPUBuffer src = wgpuDeviceCreateBuffer(dev, &src_desc);

    WGPUBufferDescriptor dst_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    dst_desc.size = byte_size;
    dst_desc.usage = WGPUBufferUsage_Storage | WGPUBufferUsage_CopySrc;
    WGPUBuffer dst = wgpuDeviceCreateBuffer(dev, &dst_desc);

    WGPUBufferDescriptor rb_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    rb_desc.size = byte_size;
    rb_desc.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
    WGPUBuffer rb = wgpuDeviceCreateBuffer(dev, &rb_desc);
    E2E_CHECK(src != NULL && dst != NULL && rb != NULL, "create_job_buffers");

    uint32_t *input = (uint32_t *)malloc(byte_size);
    E2E_CHECK(input != NULL, "malloc input");
    for (uint32_t i = 0u; i < elem_count; ++i) {
        input[i] = seed + i;
    }
    wgpuQueueWriteBuffer(queue, src, 0u, input, byte_size);
    free(input);

    *out_src = src;
    *out_dst = dst;
    *out_readback = rb;
}

static void submit_compute_job(
    const ComputeCtx *ctx,
    WGPUBuffer src,
    WGPUBuffer dst,
    WGPUBuffer rb,
    uint32_t elem_count
) {
    size_t byte_size = (size_t)elem_count * sizeof(uint32_t);
    WGPUBindGroupEntry entries[2] = { WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT };
    entries[0].binding = 0u;
    entries[0].buffer = src;
    entries[0].size = byte_size;
    entries[1].binding = 1u;
    entries[1].buffer = dst;
    entries[1].size = byte_size;

    WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    bgd.layout = ctx->bgl;
    bgd.entryCount = 2u;
    bgd.entries = entries;
    WGPUBindGroup bg = wgpuDeviceCreateBindGroup(ctx->dev, &bgd);
    E2E_CHECK(bg != NULL, "createBindGroup");

    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(ctx->dev, NULL);
    WGPUComputePassEncoder cp = wgpuCommandEncoderBeginComputePass(enc, NULL);
    wgpuComputePassEncoderSetPipeline(cp, ctx->pipeline);
    wgpuComputePassEncoderSetBindGroup(cp, 0u, bg, 0u, NULL);
    uint32_t groups = (elem_count + E2E_WORKGROUP_SIZE - 1u) / E2E_WORKGROUP_SIZE;
    wgpuComputePassEncoderDispatchWorkgroups(cp, groups, 1u, 1u);
    wgpuComputePassEncoderEnd(cp);
    wgpuCommandEncoderCopyBufferToBuffer(enc, dst, 0u, rb, 0u, byte_size);
    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);

    wgpuQueueSubmit(ctx->queue, 1u, &cb);
    wgpuCommandBufferRelease(cb);
    wgpuComputePassEncoderRelease(cp);
    wgpuCommandEncoderRelease(enc);
    wgpuBindGroupRelease(bg);
}

static void verify_readback_bytes(WGPUBuffer rb, uint32_t elem_count, uint32_t seed) {
    size_t byte_size = (size_t)elem_count * sizeof(uint32_t);
    const uint32_t *out = (const uint32_t *)wgpuBufferGetConstMappedRange(rb, 0u, byte_size);
    E2E_CHECK(out != NULL, "getConstMappedRange");
    for (uint32_t i = 0u; i < elem_count; ++i) {
        uint32_t expected = (seed + i) * E2E_MUL_FACTOR + E2E_ADD_OFFSET;
        E2E_CHECK(out[i] == expected, "GPU readback value mismatch");
    }
    wgpuBufferUnmap(rb);
}

/* ------------------------------------------------------------------------- */
/* Test 1: Completion arriving BEFORE waiter enters wgpuInstanceWaitAny      */
/* ------------------------------------------------------------------------- */
static void run_pre_arrival_test(const ComputeCtx *ctx) {
    WGPUBuffer src = NULL;
    WGPUBuffer dst = NULL;
    WGPUBuffer rb = NULL;
    create_job_buffers(
        ctx->dev, ctx->queue, E2E_ELEM_COUNT, E2E_SEED_PRE_ARRIVAL, &src, &dst, &rb
    );
    submit_compute_job(ctx, src, dst, rb, E2E_ELEM_COUNT);

    MapOut mout = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mout;
    size_t byte_size = (size_t)E2E_ELEM_COUNT * sizeof(uint32_t);
    WGPUFuture map_fut = wgpuBufferMapAsync(rb, WGPUMapMode_Read, 0u, byte_size, mcb);

    /* Submit an AllowSpontaneous sentinel AFTER mapAsync so we deterministically know
       the sole-reader dispatcher has drained the GPU reply BEFORE we enter WaitAny. */
    WorkSignal sig = { 0, WGPUQueueWorkDoneStatus_Error };
    WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    wcb.mode = WGPUCallbackMode_AllowSpontaneous;
    wcb.callback = on_work_signal;
    wcb.userdata1 = &sig;
    (void)wgpuQueueOnSubmittedWorkDone(ctx->queue, wcb);

    struct timespec nap = { 0, E2E_SLEEP_SLICE_NS };
    while (atomic_load_explicit(&sig.done, memory_order_acquire) == 0) {
        nanosleep(&nap, NULL);
    }
    E2E_CHECK(sig.status == WGPUQueueWorkDoneStatus_Success, "pre-arrival sentinel ok");

    /* Wait briefly for mapAsync completion to be drained into guest state by the dispatcher. */
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = map_fut;
    WGPUWaitStatus ws = WGPUWaitStatus_TimedOut;
    for (int retry = 0; retry < 500; ++retry) {
        E2E_CHECK(atomic_load_explicit(&mout.called, memory_order_acquire) == 0,
                  "WaitAnyOnly callback must not fire spontaneously");
        ws = wgpuInstanceWaitAny(ctx->inst, 1u, &wi, 0u);
        if (ws == WGPUWaitStatus_Success) break;
        nanosleep(&nap, NULL);
    }
    E2E_CHECK(ws == WGPUWaitStatus_Success && wi.completed != 0u, "zero-timeout WaitAny observed pre-arrival");
    E2E_CHECK(atomic_load_explicit(&mout.called, memory_order_acquire) == 1
              && mout.status == WGPUMapAsyncStatus_Success, "pre-arrival map succeeded");
    verify_readback_bytes(rb, E2E_ELEM_COUNT, E2E_SEED_PRE_ARRIVAL);

    wgpuBufferRelease(rb);
    wgpuBufferRelease(dst);
    wgpuBufferRelease(src);
    printf("PRE_ARRIVAL_OK elems=%u\n", (unsigned)E2E_ELEM_COUNT);
    fflush(stdout);
}

/* ------------------------------------------------------------------------- */
/* Test 2: Multi-thread create -> handoff -> submit -> mapAsync -> release   */
/* ------------------------------------------------------------------------- */
typedef struct HandoffJob {
    WGPUBuffer src;
    WGPUBuffer dst;
    WGPUBuffer rb;
    uint32_t seed;
} HandoffJob;

typedef struct HandoffQueue {
    const ComputeCtx *ctx;
    pthread_mutex_t mu;
    pthread_cond_t not_empty;
    pthread_cond_t not_full;
    HandoffJob ring[E2E_QUEUE_CAP];
    size_t head;
    size_t tail;
    size_t count;
    int producer_done;
} HandoffQueue;

static void *producer_thread_fn(void *arg) {
    HandoffQueue *q = (HandoffQueue *)arg;
    for (uint32_t i = 0u; i < E2E_HANDOFF_JOBS; ++i) {
        uint32_t seed = E2E_SEED_HANDOFF_BASE + i * 100u;
        HandoffJob job = { NULL, NULL, NULL, seed };
        create_job_buffers(
            q->ctx->dev, q->ctx->queue, E2E_ELEM_COUNT, seed, &job.src, &job.dst, &job.rb
        );
        pthread_mutex_lock(&q->mu);
        while (q->count == E2E_QUEUE_CAP) {
            pthread_cond_wait(&q->not_full, &q->mu);
        }
        q->ring[q->tail] = job;
        q->tail = (q->tail + 1u) % E2E_QUEUE_CAP;
        q->count += 1u;
        pthread_cond_signal(&q->not_empty);
        pthread_mutex_unlock(&q->mu);
    }
    pthread_mutex_lock(&q->mu);
    q->producer_done = 1;
    pthread_cond_broadcast(&q->not_empty);
    pthread_mutex_unlock(&q->mu);
    return NULL;
}

static int pop_handoff_job(HandoffQueue *q, HandoffJob *out) {
    pthread_mutex_lock(&q->mu);
    while (q->count == 0u && !q->producer_done) {
        pthread_cond_wait(&q->not_empty, &q->mu);
    }
    if (q->count == 0u) {
        pthread_mutex_unlock(&q->mu);
        return 0;
    }
    *out = q->ring[q->head];
    q->head = (q->head + 1u) % E2E_QUEUE_CAP;
    q->count -= 1u;
    pthread_cond_signal(&q->not_full);
    pthread_mutex_unlock(&q->mu);
    return 1;
}

static void *consumer_thread_fn(void *arg) {
    HandoffQueue *q = (HandoffQueue *)arg;
    size_t byte_size = (size_t)E2E_ELEM_COUNT * sizeof(uint32_t);
    uint32_t completed = 0u;
    HandoffJob job;
    while (pop_handoff_job(q, &job)) {
        submit_compute_job(q->ctx, job.src, job.dst, job.rb, E2E_ELEM_COUNT);

        MapOut mout = { 0, WGPUMapAsyncStatus_Error };
        WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
        mcb.mode = WGPUCallbackMode_WaitAnyOnly;
        mcb.callback = on_map;
        mcb.userdata1 = &mout;
        WGPUFuture fut = wgpuBufferMapAsync(job.rb, WGPUMapMode_Read, 0u, byte_size, mcb);
        wait_future_blocking(q->ctx->inst, fut);
        E2E_CHECK(atomic_load_explicit(&mout.called, memory_order_acquire) == 1
                  && mout.status == WGPUMapAsyncStatus_Success, "consumer mapAsync ok");
        verify_readback_bytes(job.rb, E2E_ELEM_COUNT, job.seed);

        wgpuBufferRelease(job.rb);
        wgpuBufferRelease(job.dst);
        wgpuBufferRelease(job.src);
        completed += 1u;
    }
    E2E_CHECK(completed == E2E_HANDOFF_JOBS, "consumer completed all handoff jobs");
    return NULL;
}

static void *concurrent_worker_fn(void *arg) {
    const ComputeCtx *ctx = (const ComputeCtx *)arg;
    size_t byte_size = (size_t)E2E_ELEM_COUNT * sizeof(uint32_t);
    for (uint32_t i = 0u; i < E2E_CONCURRENT_ITERS; ++i) {
        uint32_t seed = E2E_SEED_CONCURRENT_BASE + i * 77u;
        WGPUBuffer src = NULL;
        WGPUBuffer dst = NULL;
        WGPUBuffer rb = NULL;
        create_job_buffers(ctx->dev, ctx->queue, E2E_ELEM_COUNT, seed, &src, &dst, &rb);
        submit_compute_job(ctx, src, dst, rb, E2E_ELEM_COUNT);

        WGPULimits lim = WGPU_LIMITS_INIT;
        E2E_CHECK(wgpuDeviceGetLimits(ctx->dev, &lim) == WGPUStatus_Success,
                  "concurrent worker getLimits");

        MapOut mout = { 0, WGPUMapAsyncStatus_Error };
        WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
        mcb.mode = WGPUCallbackMode_WaitAnyOnly;
        mcb.callback = on_map;
        mcb.userdata1 = &mout;
        WGPUFuture fut = wgpuBufferMapAsync(rb, WGPUMapMode_Read, 0u, byte_size, mcb);
        wait_future_blocking(ctx->inst, fut);
        E2E_CHECK(atomic_load_explicit(&mout.called, memory_order_acquire) == 1
                  && mout.status == WGPUMapAsyncStatus_Success, "concurrent worker mapAsync ok");
        verify_readback_bytes(rb, E2E_ELEM_COUNT, seed);

        wgpuBufferRelease(rb);
        wgpuBufferRelease(dst);
        wgpuBufferRelease(src);
    }
    return NULL;
}

static void run_concurrent_handoff_test(const ComputeCtx *ctx) {
    HandoffQueue hq;
    memset(&hq, 0, sizeof(hq));
    hq.ctx = ctx;
    pthread_mutex_init(&hq.mu, NULL);
    pthread_cond_init(&hq.not_empty, NULL);
    pthread_cond_init(&hq.not_full, NULL);

    pthread_t prod;
    pthread_t cons;
    pthread_t worker;
    E2E_CHECK(pthread_create(&prod, NULL, producer_thread_fn, &hq) == 0, "create producer");
    E2E_CHECK(pthread_create(&cons, NULL, consumer_thread_fn, &hq) == 0, "create consumer");
    E2E_CHECK(pthread_create(&worker, NULL, concurrent_worker_fn, (void *)ctx) == 0, "create worker");

    E2E_CHECK(pthread_join(prod, NULL) == 0, "join producer");
    E2E_CHECK(pthread_join(cons, NULL) == 0, "join consumer");
    E2E_CHECK(pthread_join(worker, NULL) == 0, "join worker");

    pthread_cond_destroy(&hq.not_full);
    pthread_cond_destroy(&hq.not_empty);
    pthread_mutex_destroy(&hq.mu);

    printf("CONCURRENT_HANDOFF_OK handoff=%u concurrent=%u\n",
           (unsigned)E2E_HANDOFF_JOBS, (unsigned)E2E_CONCURRENT_ITERS);
    fflush(stdout);
}

/* ------------------------------------------------------------------------- */
/* Test 3a: Waiter thread cleanly wakes on concurrent DeviceRelease          */
/* ------------------------------------------------------------------------- */
typedef struct WaitCancelArgs {
    WGPUInstance inst;
    WGPUFuture lost_future;
    _Atomic int entered;
    WGPUWaitStatus wait_status;
    WGPUBool completed;
} WaitCancelArgs;

static void *wait_cancel_thread_fn(void *arg) {
    WaitCancelArgs *a = (WaitCancelArgs *)arg;
    atomic_store_explicit(&a->entered, 1, memory_order_release);
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = a->lost_future;
    a->wait_status = wgpuInstanceWaitAny(a->inst, 1u, &wi, UINT64_MAX);
    a->completed = wi.completed;
    return NULL;
}

static void run_inflight_wait_cancel_test(WGPUInstance inst) {
    WGPUAdapter adapter2 = request_adapter(inst);
    LostOut lout = { 0, WGPUDeviceLostReason_Unknown };
    WGPUDevice dev2 = request_device(inst, adapter2, &lout);
    WGPUFuture lost_f = wgpuDeviceGetLostFuture(dev2);

    WaitCancelArgs args = { inst, lost_f, 0, WGPUWaitStatus_Error, WGPU_FALSE };
    pthread_t waiter;
    E2E_CHECK(pthread_create(&waiter, NULL, wait_cancel_thread_fn, &args) == 0, "create waiter");

    struct timespec nap = { 0, E2E_SLEEP_SLICE_NS };
    while (atomic_load_explicit(&args.entered, memory_order_acquire) == 0) {
        nanosleep(&nap, NULL);
    }
    struct timespec settle_wait = { 0, E2E_WAIT_START_NS };
    nanosleep(&settle_wait, NULL);

    wgpuDeviceRelease(dev2);
    E2E_CHECK(pthread_join(waiter, NULL) == 0, "join waiter");
    E2E_CHECK(args.wait_status == WGPUWaitStatus_Success && args.completed != 0u,
              "waiter woke on DeviceRelease");
    E2E_CHECK(lout.called == 1 && lout.reason == WGPUDeviceLostReason_Destroyed,
              "DeviceRelease settled DeviceLost");
    wgpuAdapterRelease(adapter2);
    printf("INFLIGHT_WAIT_CANCEL_OK\n");
    fflush(stdout);
}

static int run_main_suite(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);
    WGPUQueue queue = wgpuDeviceGetQueue(dev);

    ComputeCtx ctx = { inst, dev, queue, NULL, NULL };
    create_compute_pipeline(&ctx);

    run_pre_arrival_test(&ctx);
    run_concurrent_handoff_test(&ctx);
    run_inflight_wait_cancel_test(inst);

    wgpuBindGroupLayoutRelease(ctx.bgl);
    wgpuComputePipelineRelease(ctx.pipeline);
    wgpuQueueRelease(queue);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);

    uint32_t errs = atomic_load_explicit(&g_uncaptured_errors, memory_order_acquire);
    uint32_t lost = atomic_load_explicit(&g_device_lost_count, memory_order_acquire);
    E2E_CHECK(errs == 0u, "zero uncaptured WebGPU errors");
    E2E_CHECK(lost == 0u, "zero unexpected device lost");

    printf("THREADED_WEBGPU_E2E_OK errors=%u lost=%u\n", errs, lost);
    fflush(stdout);
    return 0;
}

static int run_teardown_inflight_suite(void) {
    WGPUInstance inst = create_timed_instance();
    WGPUAdapter adapter = request_adapter(inst);
    WGPUDevice dev = request_device(inst, adapter, NULL);
    WGPUQueue queue = wgpuDeviceGetQueue(dev);

    ComputeCtx ctx = { inst, dev, queue, NULL, NULL };
    create_compute_pipeline(&ctx);

    WGPUBuffer src = NULL;
    WGPUBuffer dst = NULL;
    WGPUBuffer rb = NULL;
    create_job_buffers(ctx.dev, ctx.queue, E2E_TEARDOWN_ELEMS, 42u, &src, &dst, &rb);
    submit_compute_job(&ctx, src, dst, rb, E2E_TEARDOWN_ELEMS);

    /* Leave a 1 MiB multi-slice async readback actively in flight across teardown! */
    MapOut mout = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mout;
    size_t byte_size = (size_t)E2E_TEARDOWN_ELEMS * sizeof(uint32_t);
    (void)wgpuBufferMapAsync(rb, WGPUMapMode_Read, 0u, byte_size, mcb);

    /* Tear down everything cleanly while readback is actively in flight. */
    wgpuBufferRelease(rb);
    wgpuBufferRelease(dst);
    wgpuBufferRelease(src);
    wgpuBindGroupLayoutRelease(ctx.bgl);
    wgpuComputePipelineRelease(ctx.pipeline);
    wgpuQueueRelease(queue);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);

    printf("TEARDOWN_INFLIGHT_OK\n");
    fflush(stdout);
    return 0;
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "teardown") == 0) {
        return run_teardown_inflight_suite();
    }
    return run_main_suite();
}
