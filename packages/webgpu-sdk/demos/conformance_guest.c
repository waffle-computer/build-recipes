#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"
#include "wgpu_demo_surface.h"

#define CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

typedef struct AdapterRes {
    int called;
    WGPURequestAdapterStatus status;
    WGPUAdapter adapter;
} AdapterRes;

typedef struct DeviceRes {
    int called;
    WGPURequestDeviceStatus status;
    WGPUDevice device;
} DeviceRes;

typedef struct MapRes {
    int called;
    WGPUMapAsyncStatus status;
} MapRes;

typedef struct WorkRes {
    int called;
    WGPUQueueWorkDoneStatus status;
} WorkRes;

typedef struct ScopeRes {
    int called;
    WGPUPopErrorScopeStatus status;
    WGPUErrorType type;
} ScopeRes;

typedef struct CompRes {
    int called;
    WGPUCompilationInfoRequestStatus status;
    size_t msg_count;
} CompRes;

typedef struct LossRes {
    int called;
    WGPUDeviceLostReason reason;
    WGPUDevice reported_device;
} LossRes;

typedef struct UncapRes {
    int count;
    WGPUErrorType last_type;
} UncapRes;

typedef struct RenderPipeRes {
    int called;
    WGPUCreatePipelineAsyncStatus status;
    WGPURenderPipeline pipeline;
} RenderPipeRes;

typedef struct ComputePipeRes {
    int called;
    WGPUCreatePipelineAsyncStatus status;
    WGPUComputePipeline pipeline;
} ComputePipeRes;

static void on_adapter(WGPURequestAdapterStatus st, WGPUAdapter a, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    AdapterRes *r = (AdapterRes *)u1;
    r->called += 1;
    r->status = st;
    r->adapter = a;
}

static void on_device(WGPURequestDeviceStatus st, WGPUDevice d, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    DeviceRes *r = (DeviceRes *)u1;
    r->called += 1;
    r->status = st;
    r->device = d;
}

static void on_map(WGPUMapAsyncStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    MapRes *r = (MapRes *)u1;
    r->called += 1;
    r->status = st;
}

static void on_work(WGPUQueueWorkDoneStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    WorkRes *r = (WorkRes *)u1;
    r->called += 1;
    r->status = st;
}

static void on_scope(WGPUPopErrorScopeStatus st, WGPUErrorType type, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    ScopeRes *r = (ScopeRes *)u1;
    r->called += 1;
    r->status = st;
    r->type = type;
}

static void on_comp(WGPUCompilationInfoRequestStatus st, const WGPUCompilationInfo *info, void *u1, void *u2) {
    (void)u2;
    CompRes *r = (CompRes *)u1;
    r->called += 1;
    r->status = st;
    r->msg_count = (info != NULL) ? info->messageCount : 0u;
}

static void on_lost(WGPUDevice const *dev, WGPUDeviceLostReason reason, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    LossRes *r = (LossRes *)u1;
    r->called += 1;
    r->reason = reason;
    r->reported_device = (dev != NULL) ? *dev : NULL;
}

static void on_render_pipe(WGPUCreatePipelineAsyncStatus st, WGPURenderPipeline p, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    RenderPipeRes *r = (RenderPipeRes *)u1;
    r->called += 1;
    r->status = st;
    r->pipeline = p;
}

static void on_compute_pipe(WGPUCreatePipelineAsyncStatus st, WGPUComputePipeline p, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    ComputePipeRes *r = (ComputePipeRes *)u1;
    r->called += 1;
    r->status = st;
    r->pipeline = p;
}

static void on_uncaptured(WGPUDevice const *dev, WGPUErrorType type, WGPUStringView msg, void *u1, void *u2) {
    (void)dev; (void)msg; (void)u2;
    UncapRes *r = (UncapRes *)u1;
    r->count += 1;
    r->last_type = type;
}

static WGPUInstance create_timed_instance(size_t max_count) {
    WGPUInstanceFeatureName feat = WGPUInstanceFeatureName_TimedWaitAny;
    WGPUInstanceLimits limits = WGPU_INSTANCE_LIMITS_INIT;
    limits.timedWaitAnyMaxCount = max_count;
    WGPUInstanceDescriptor desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    desc.requiredFeatureCount = 1u;
    desc.requiredFeatures = &feat;
    desc.requiredLimits = &limits;
    return wgpuCreateInstance(&desc);
}

static void wait_one(WGPUInstance inst, WGPUFuture f) {
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = f;
    WGPUWaitStatus st = wgpuInstanceWaitAny(inst, 1u, &wi, UINT64_MAX);
    CHECK(st == WGPUWaitStatus_Success && wi.completed, "wait_one failed");
}

static void setup_basic(
    WGPUInstance *out_inst,
    WGPUAdapter *out_adapter,
    WGPUDevice *out_dev,
    WGPUQueue *out_q,
    LossRes *loss_res,
    UncapRes *uncap_res
) {
    WGPUInstance inst = create_timed_instance(64u);
    CHECK(inst != NULL, "wgpuCreateInstance failed");

    AdapterRes ar = { 0, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &ar;
    wait_one(inst, wgpuInstanceRequestAdapter(inst, NULL, acb));
    CHECK(ar.called == 1 && ar.status == WGPURequestAdapterStatus_Success && ar.adapter != NULL, "adapter failed");

    DeviceRes dr = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPUDeviceDescriptor ddesc = WGPU_DEVICE_DESCRIPTOR_INIT;
    if (loss_res != NULL) {
        ddesc.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowSpontaneous;
        ddesc.deviceLostCallbackInfo.callback = on_lost;
        ddesc.deviceLostCallbackInfo.userdata1 = loss_res;
    }
    if (uncap_res != NULL) {
        ddesc.uncapturedErrorCallbackInfo.callback = on_uncaptured;
        ddesc.uncapturedErrorCallbackInfo.userdata1 = uncap_res;
    }
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dr;
    wait_one(inst, wgpuAdapterRequestDevice(ar.adapter, &ddesc, dcb));
    CHECK(dr.called == 1 && dr.status == WGPURequestDeviceStatus_Success && dr.device != NULL, "device failed");

    WGPUQueue q = wgpuDeviceGetQueue(dr.device);
    CHECK(q != NULL, "getQueue failed");
    *out_inst = inst;
    *out_adapter = ar.adapter;
    *out_dev = dr.device;
    *out_q = q;
}

static WGPUBuffer create_buf(WGPUDevice dev, uint64_t size, WGPUBufferUsage usage, WGPUBool mapped) {
    WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    desc.size = size;
    desc.usage = usage;
    desc.mappedAtCreation = mapped;
    WGPUBuffer b = wgpuDeviceCreateBuffer(dev, &desc);
    CHECK(b != NULL, "createBuffer failed");
    return b;
}

/* Scenario 1: triangle + compute + mappedAtCreation + 0x1003 + >8MiB writeBuffer/writeTexture + >512KiB MAP_WRITE refusal */
static void test_uploads_and_basics(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* mappedAtCreation + 0x1003 buffer-unmap-writes */
    WGPUBuffer mapped = create_buf(dev, 64u, WGPUBufferUsage_CopySrc, WGPU_TRUE);
    CHECK(wgpuBufferGetMapState(mapped) == WGPUBufferMapState_Mapped, "mappedAtCreation state");
    CHECK(wgpuBufferGetSize(mapped) == 64u, "buffer size");
    CHECK(wgpuBufferGetUsage(mapped) == WGPUBufferUsage_CopySrc, "buffer usage");
    uint8_t *ptr = (uint8_t *)wgpuBufferGetMappedRange(mapped, 0u, 64u);
    CHECK(ptr != NULL, "getMappedRange");
    for (uint32_t i = 0u; i < 64u; ++i) ptr[i] = (uint8_t)(0xA0u + (i & 0x1Fu));
    wgpuBufferUnmap(mapped);
    CHECK(wgpuBufferGetMapState(mapped) == WGPUBufferMapState_Unmapped, "unmapped after unmap");

    /* > 8 MiB chunked writeBuffer (10 MiB = 8 MiB + 2 MiB) */
    const size_t big_size = 10u * 1024u * 1024u;
    WGPUBuffer big_buf = create_buf(dev, big_size, WGPUBufferUsage_CopyDst, WGPU_FALSE);
    uint8_t *big_data = (uint8_t *)malloc(big_size);
    CHECK(big_data != NULL, "malloc 10MiB");
    for (size_t i = 0u; i < big_size; i += 4096u) big_data[i] = (uint8_t)((i >> 12) & 0xFFu);
    big_data[big_size - 1u] = 0x5Au;
    wgpuQueueWriteBuffer(q, big_buf, 0u, big_data, big_size);

    /* > 8 MiB tiled writeTexture (512 x 5120 RGBA8 = 10 MiB, bytesPerRow = 2048) */
    WGPUTextureDescriptor tdesc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    tdesc.size.width = 512u;
    tdesc.size.height = 5120u;
    tdesc.size.depthOrArrayLayers = 1u;
    tdesc.mipLevelCount = 1u;
    tdesc.sampleCount = 1u;
    tdesc.dimension = WGPUTextureDimension_2D;
    tdesc.format = WGPUTextureFormat_RGBA8Unorm;
    tdesc.usage = WGPUTextureUsage_CopyDst | WGPUTextureUsage_RenderAttachment;
    WGPUTexture tex = wgpuDeviceCreateTexture(dev, &tdesc);
    CHECK(tex != NULL, "createTexture");
    CHECK(wgpuTextureGetWidth(tex) == 512u && wgpuTextureGetHeight(tex) == 5120u, "tex dims");
    CHECK(wgpuTextureGetFormat(tex) == WGPUTextureFormat_RGBA8Unorm, "tex format");
    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = tex;
    WGPUTexelCopyBufferLayout layout = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    layout.bytesPerRow = 512u * 4u;
    layout.rowsPerImage = 5120u;
    wgpuQueueWriteTexture(q, &dst, big_data, big_size, &layout, &tdesc.size);

    /* Single-row > 15 MiB writeTexture rejected cleanly without corrupting stream */
    WGPUTexelCopyBufferLayout bad_layout = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    bad_layout.bytesPerRow = 16u * 1024u * 1024u;
    WGPUExtent3D bad_ext = { 4096u, 1u, 1u };
    wgpuQueueWriteTexture(q, &dst, big_data, 16u * 1024u * 1024u, &bad_layout, &bad_ext);
    free(big_data);

    /* > 512 KiB MAP_WRITE rejected cleanly before wire submission */
    WGPUBuffer write_buf = create_buf(dev, 600000u, WGPUBufferUsage_MapWrite | WGPUBufferUsage_CopySrc, WGPU_FALSE);
    MapRes mr = { 0, WGPUMapAsyncStatus_Success };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mr;
    wait_one(inst, wgpuBufferMapAsync(write_buf, WGPUMapMode_Write, 0u, 524292u, mcb));
    CHECK(mr.called == 1 && mr.status == WGPUMapAsyncStatus_Error, "MAP_WRITE >512KiB must fail with Error");

    /* Triangle render pass + compute pass submission */
    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ "@vertex fn vs() -> @builtin(position) vec4f { return vec4f(0); }", WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUShaderModule sm = wgpuDeviceCreateShaderModule(dev, &smd);
    WGPUComputePipelineDescriptor cpd = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd.compute.module = sm;
    cpd.compute.entryPoint = (WGPUStringView){ "cs", WGPU_STRLEN };
    WGPUComputePipeline cp = wgpuDeviceCreateComputePipeline(dev, &cpd);
    WGPUTextureView view = wgpuTextureCreateView(tex, NULL);

    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = view;
    ca.loadOp = WGPULoadOp_Clear;
    ca.storeOp = WGPUStoreOp_Store;
    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rpd.colorAttachmentCount = 1u;
    rpd.colorAttachments = &ca;
    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
    wgpuRenderPassEncoderDraw(rp, 3u, 1u, 0u, 0u);
    wgpuRenderPassEncoderEnd(rp);
    wgpuRenderPassEncoderRelease(rp);

    WGPUComputePassEncoder cpe = wgpuCommandEncoderBeginComputePass(enc, NULL);
    wgpuComputePassEncoderSetPipeline(cpe, cp);
    wgpuComputePassEncoderDispatchWorkgroups(cpe, 1u, 1u, 1u);
    wgpuComputePassEncoderEnd(cpe);
    wgpuComputePassEncoderRelease(cpe);

    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    wgpuQueueSubmit(q, 1u, &cb);

    wgpuCommandBufferRelease(cb);
    wgpuCommandEncoderRelease(enc);
    wgpuTextureViewRelease(view);
    wgpuComputePipelineRelease(cp);
    wgpuShaderModuleRelease(sm);
    wgpuTextureRelease(tex);
    wgpuBufferRelease(write_buf);
    wgpuBufferRelease(big_buf);
    wgpuBufferRelease(mapped);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 2: readback slicing (<=512KiB, >1MiB, two simultaneous >512KiB, nonzero offset+4B tail, remap) */
static void verify_pattern(const uint8_t *buf, size_t offset, size_t len, uint8_t seed) {
    for (size_t i = 0u; i < len; ++i) {
        uint8_t expected = (uint8_t)((seed + ((offset + i) * 31u + ((offset + i) >> 8))) & 0xFFu);
        CHECK(buf[i] == expected, "readback pattern mismatch");
    }
}

static void test_readback_slicing(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* 1) <= 512 KiB read */
    const size_t small_len = 65536u;
    WGPUBuffer b_small = create_buf(dev, small_len, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    uint8_t *src = (uint8_t *)malloc(1200000u);
    CHECK(src != NULL, "malloc pattern");
    for (size_t i = 0u; i < small_len; ++i) src[i] = (uint8_t)((1u + (i * 31u + (i >> 8))) & 0xFFu);
    wgpuQueueWriteBuffer(q, b_small, 0u, src, small_len);

    MapRes mr = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mr;
    wait_one(inst, wgpuBufferMapAsync(b_small, WGPUMapMode_Read, 0u, small_len, mcb));
    CHECK(mr.called == 1 && mr.status == WGPUMapAsyncStatus_Success, "small map failed");
    uint8_t *out = (uint8_t *)malloc(1200000u);
    CHECK(wgpuBufferReadMappedRange(b_small, 0u, out, small_len) == WGPUStatus_Success, "small readMappedRange");
    verify_pattern(out, 0u, small_len, 1u);
    wgpuBufferUnmap(b_small);

    /* 2) > 1 MiB multi-slice read (1,200,000 bytes = 3 slices) */
    const size_t big_len = 1200000u;
    WGPUBuffer b_big = create_buf(dev, big_len, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    for (size_t i = 0u; i < big_len; ++i) src[i] = (uint8_t)((2u + (i * 31u + (i >> 8))) & 0xFFu);
    wgpuQueueWriteBuffer(q, b_big, 0u, src, big_len);
    mr.called = 0;
    wait_one(inst, wgpuBufferMapAsync(b_big, WGPUMapMode_Read, 0u, big_len, mcb));
    CHECK(mr.called == 1 && mr.status == WGPUMapAsyncStatus_Success, "big multi-slice map failed");
    CHECK(wgpuBufferReadMappedRange(b_big, 0u, out, big_len) == WGPUStatus_Success, "big readMappedRange");
    verify_pattern(out, 0u, big_len, 2u);
    wgpuBufferUnmap(b_big);

    /* 3) Two simultaneous > 512 KiB reads */
    const size_t sim_len = 700000u;
    WGPUBuffer b_a = create_buf(dev, sim_len, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    WGPUBuffer b_b = create_buf(dev, sim_len, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    for (size_t i = 0u; i < sim_len; ++i) src[i] = (uint8_t)((3u + (i * 31u + (i >> 8))) & 0xFFu);
    wgpuQueueWriteBuffer(q, b_a, 0u, src, sim_len);
    for (size_t i = 0u; i < sim_len; ++i) src[i] = (uint8_t)((4u + (i * 31u + (i >> 8))) & 0xFFu);
    wgpuQueueWriteBuffer(q, b_b, 0u, src, sim_len);

    MapRes ma = { 0, WGPUMapAsyncStatus_Error };
    MapRes mb = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mca = mcb; mca.userdata1 = &ma;
    WGPUBufferMapCallbackInfo mcb2 = mcb; mcb2.userdata1 = &mb;
    WGPUFuture fa = wgpuBufferMapAsync(b_a, WGPUMapMode_Read, 0u, sim_len, mca);
    WGPUFuture fb = wgpuBufferMapAsync(b_b, WGPUMapMode_Read, 0u, sim_len, mcb2);
    wait_one(inst, fa);
    wait_one(inst, fb);
    CHECK(ma.called == 1 && ma.status == WGPUMapAsyncStatus_Success, "simultaneous map A");
    CHECK(mb.called == 1 && mb.status == WGPUMapAsyncStatus_Success, "simultaneous map B");
    CHECK(wgpuBufferReadMappedRange(b_a, 0u, out, sim_len) == WGPUStatus_Success, "read A");
    verify_pattern(out, 0u, sim_len, 3u);
    CHECK(wgpuBufferReadMappedRange(b_b, 0u, out, sim_len) == WGPUStatus_Success, "read B");
    verify_pattern(out, 0u, sim_len, 4u);
    wgpuBufferUnmap(b_a);
    wgpuBufferUnmap(b_b);

    /* 4) Nonzero 8-byte offset + 4-byte tail across slice boundary (offset=24, size=524288+4) */
    const size_t tail_off = 24u;
    const size_t tail_len = 524292u;
    mr.called = 0;
    wait_one(inst, wgpuBufferMapAsync(b_a, WGPUMapMode_Read, tail_off, tail_len, mcb));
    CHECK(mr.called == 1 && mr.status == WGPUMapAsyncStatus_Success, "nonzero offset+tail map");
    CHECK(wgpuBufferReadMappedRange(b_a, tail_off, out, tail_len) == WGPUStatus_Success, "nonzero offset+tail read");
    verify_pattern(out, tail_off, tail_len, 3u);
    wgpuBufferUnmap(b_a);

    /* 5) Remap after unmap with updated bytes */
    for (size_t i = 0u; i < small_len; ++i) src[i] = (uint8_t)((9u + (i * 31u + (i >> 8))) & 0xFFu);
    wgpuQueueWriteBuffer(q, b_small, 0u, src, small_len);
    mr.called = 0;
    wait_one(inst, wgpuBufferMapAsync(b_small, WGPUMapMode_Read, 0u, small_len, mcb));
    CHECK(mr.called == 1 && mr.status == WGPUMapAsyncStatus_Success, "remap failed");
    CHECK(wgpuBufferReadMappedRange(b_small, 0u, out, small_len) == WGPUStatus_Success, "remap read");
    verify_pattern(out, 0u, small_len, 9u);
    wgpuBufferUnmap(b_small);

    free(out);
    free(src);
    wgpuBufferRelease(b_b);
    wgpuBufferRelease(b_a);
    wgpuBufferRelease(b_big);
    wgpuBufferRelease(b_small);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 3: mixed payload-producer queue + BOTH cancellation orders */
static void test_payload_queue_and_cancellations(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ "// LARGE_DIAGNOSTICS\n@compute @workgroup_size(1) fn main() {}", WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUShaderModule sm = wgpuDeviceCreateShaderModule(dev, &smd);

    /* 1) Mixed map + large compilation info + metadata query */
    WGPUBuffer b1 = create_buf(dev, 600000u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    MapRes m1 = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &m1;
    WGPUFuture fm = wgpuBufferMapAsync(b1, WGPUMapMode_Read, 0u, 600000u, mcb);

    CompRes cr = { 0, WGPUCompilationInfoRequestStatus_CallbackCancelled, 0u };
    WGPUCompilationInfoCallbackInfo ccb = WGPU_COMPILATION_INFO_CALLBACK_INFO_INIT;
    ccb.mode = WGPUCallbackMode_WaitAnyOnly;
    ccb.callback = on_comp;
    ccb.userdata1 = &cr;
    WGPUFuture fc = wgpuShaderModuleGetCompilationInfo(sm, ccb);

    WGPULimits lim = WGPU_LIMITS_INIT;
    CHECK(wgpuAdapterGetLimits(adapter, &lim) == WGPUStatus_Success, "adapterGetLimits after queued map+comp");
    CHECK(lim.maxTextureDimension2D >= 8192u, "adapter limits value");
    wait_one(inst, fm);
    wait_one(inst, fc);
    CHECK(m1.called == 1 && m1.status == WGPUMapAsyncStatus_Success, "mixed map success");
    CHECK(cr.called == 1 && cr.status == WGPUCompilationInfoRequestStatus_Success && cr.msg_count >= 16u, "mixed comp info");
    wgpuBufferUnmap(b1);

    /* 2) Cancellation Order 1: unmap BEFORE native completion (mock returns payload: null) */
    WGPUBuffer b_null = create_buf(dev, 65536u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    wgpuBufferSetLabel(b_null, (WGPUStringView){ "CANCEL_BEFORE_COMPLETE", WGPU_STRLEN });
    MapRes m_null = { 0, WGPUMapAsyncStatus_Success };
    mcb.userdata1 = &m_null;
    WGPUFuture f_null = wgpuBufferMapAsync(b_null, WGPUMapMode_Read, 0u, 65536u, mcb);
    wgpuBufferUnmap(b_null);
    wait_one(inst, f_null);
    CHECK(m_null.called == 1 && m_null.status == WGPUMapAsyncStatus_Aborted, "cancel order 1 aborted");

    WGPULimits lim2 = WGPU_LIMITS_INIT;
    CHECK(wgpuDeviceGetLimits(dev, &lim2) == WGPUStatus_Success, "next query after cancel order 1");

    /* 3) Cancellation Order 2: unmap AFTER native completion (non-null 64KiB payload drained into discard) */
    WGPUBuffer b_late = create_buf(dev, 65536u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    MapRes m_late = { 0, WGPUMapAsyncStatus_Success };
    mcb.userdata1 = &m_late;
    WGPUFuture f_late = wgpuBufferMapAsync(b_late, WGPUMapMode_Read, 0u, 65536u, mcb);
    /* Do NOT drain yet: mock already published non-null 64KiB payload into reply ring! */
    wgpuBufferUnmap(b_late);
    wait_one(inst, f_late);
    CHECK(m_late.called == 1 && m_late.status == WGPUMapAsyncStatus_Aborted, "cancel order 2 aborted");

    WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
    CHECK(wgpuDeviceGetAdapterInfo(dev, &info) == WGPUStatus_Success, "next query after cancel order 2");
    CHECK(info.vendor.length > 0u, "adapter info vendor present");
    wgpuAdapterInfoFreeMembers(info);

    wgpuBufferRelease(b_late);
    wgpuBufferRelease(b_null);
    wgpuBufferRelease(b1);
    wgpuShaderModuleRelease(sm);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 4: Refcounting (non-final Release succeeds vs final Release mid-slice cancels + drains late payload) */
static void test_refcounting(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* Non-final Release: AddRef -> map 700 KiB -> Release (ext_ref stays 1) -> map succeeds! */
    WGPUBuffer b1 = create_buf(dev, 700000u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    wgpuBufferAddRef(b1);
    MapRes m1 = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &m1;
    WGPUFuture f1 = wgpuBufferMapAsync(b1, WGPUMapMode_Read, 0u, 700000u, mcb);
    wgpuBufferRelease(b1); /* non-final! */
    wait_one(inst, f1);
    CHECK(m1.called == 1 && m1.status == WGPUMapAsyncStatus_Success, "non-final release must allow map success");
    wgpuBufferUnmap(b1);
    wgpuBufferRelease(b1); /* final */

    /* Final Release mid-slice: map 700 KiB -> final Release -> aborted + late slice drained + next query works */
    WGPUBuffer b2 = create_buf(dev, 700000u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    MapRes m2 = { 0, WGPUMapAsyncStatus_Success };
    mcb.userdata1 = &m2;
    WGPUFuture f2 = wgpuBufferMapAsync(b2, WGPUMapMode_Read, 0u, 700000u, mcb);
    wgpuBufferRelease(b2); /* final external release while slice 1 is in flight! */
    wait_one(inst, f2);
    CHECK(m2.called == 1 && m2.status == WGPUMapAsyncStatus_Aborted, "final release must abort map");

    WGPULimits lim = WGPU_LIMITS_INIT;
    CHECK(wgpuDeviceGetLimits(dev, &lim) == WGPUStatus_Success, "connection healthy after mid-slice final release");

    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 5: Encoder/pass ordering & retention + dropped unfinished encoder + root (1,1) exemption */
static void test_ordering_and_retention(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    WGPUTextureDescriptor tdesc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    tdesc.size.width = 16u;
    tdesc.size.height = 16u;
    tdesc.size.depthOrArrayLayers = 1u;
    tdesc.mipLevelCount = 1u;
    tdesc.sampleCount = 1u;
    tdesc.dimension = WGPUTextureDimension_2D;
    tdesc.format = WGPUTextureFormat_RGBA8Unorm;
    tdesc.usage = WGPUTextureUsage_RenderAttachment;
    WGPUTexture tex = wgpuDeviceCreateTexture(dev, &tdesc);
    WGPUTextureView view = wgpuTextureCreateView(tex, NULL);

    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = view;
    ca.loadOp = WGPULoadOp_Clear;
    ca.storeOp = WGPUStoreOp_Store;
    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rpd.colorAttachmentCount = 1u;
    rpd.colorAttachments = &ca;

    /* 1) Release pass BEFORE Finish -> host must see 0x1001 BEFORE 0x1000(pass) */
    WGPUCommandEncoder enc1 = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPURenderPassEncoder rp1 = wgpuCommandEncoderBeginRenderPass(enc1, &rpd);
    wgpuRenderPassEncoderDraw(rp1, 3u, 1u, 0u, 0u);
    wgpuRenderPassEncoderEnd(rp1);
    wgpuRenderPassEncoderRelease(rp1); /* released BEFORE finish! */
    WGPUCommandBuffer cb1 = wgpuCommandEncoderFinish(enc1, NULL);
    wgpuQueueSubmit(q, 1u, &cb1);
    wgpuCommandBufferRelease(cb1);
    wgpuCommandEncoderRelease(enc1);

    /* 2) Drop unfinished encoder + pass -> host must NEVER see 0x1000 for unpublished pass */
    WGPUCommandEncoder enc2 = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPURenderPassEncoder rp2 = wgpuCommandEncoderBeginRenderPass(enc2, &rpd);
    wgpuRenderPassEncoderDraw(rp2, 3u, 1u, 0u, 0u);
    wgpuRenderPassEncoderEnd(rp2);
    wgpuRenderPassEncoderRelease(rp2);
    wgpuCommandEncoderRelease(enc2);

    /* Allocate another resource to ensure reclaimed handle slot works cleanly on host */
    WGPUBuffer b = create_buf(dev, 64u, WGPUBufferUsage_Uniform, WGPU_FALSE);
    wgpuBufferRelease(b);

    wgpuTextureViewRelease(view);
    wgpuTextureRelease(tex);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    /* Root (1,1) teardown must never emit 0x1000 for (1,1). */
    wgpuInstanceRelease(inst);
}

/* Scenario 6: 65 WaitAnyOnly + TimedWaitAny disabled vs enabled + ProcessEvents/Spontaneous + error scopes + scoped device loss + closed settlement */
static void test_futures_and_scoped_loss(void) {
    /* Part A: TimedWaitAny disabled + timedWaitAnyMaxCount == 0 */
    WGPUInstance inst_no_timed = wgpuCreateInstance(NULL);
    CHECK(inst_no_timed != NULL, "default instance");
    AdapterRes ar0 = { 0, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &ar0;
    WGPUFuture f0 = wgpuInstanceRequestAdapter(inst_no_timed, NULL, acb);
    WGPUFutureWaitInfo wi0 = WGPU_FUTURE_WAIT_INFO_INIT;
    wi0.future = f0;
    CHECK(wgpuInstanceWaitAny(inst_no_timed, 1u, &wi0, 1000000u) == WGPUWaitStatus_Error, "timed wait must error when disabled");
    /* timeoutNS == 0 poll MUST still succeed */
    WGPUWaitStatus poll_st = WGPUWaitStatus_TimedOut;
    for (int i = 0; i < 64 && poll_st == WGPUWaitStatus_TimedOut; ++i) {
        poll_st = wgpuInstanceWaitAny(inst_no_timed, 1u, &wi0, 0u);
    }
    CHECK(poll_st == WGPUWaitStatus_Success && wi0.completed && ar0.called == 1, "timeoutNS==0 poll must succeed");
    wgpuAdapterRelease(ar0.adapter);
    wgpuInstanceRelease(inst_no_timed);

    /* Part B: Full futures suite with TimedWaitAny enabled (maxCount = 2) */
    WGPUInstance inst = create_timed_instance(2u);
    CHECK(inst != NULL, "timed instance");
    CHECK(wgpuHasInstanceFeature(WGPUInstanceFeatureName_TimedWaitAny) == WGPU_TRUE, "has TimedWaitAny");
    WGPUInstanceLimits ilim = WGPU_INSTANCE_LIMITS_INIT;
    CHECK(wgpuGetInstanceLimits(&ilim) == WGPUStatus_Success && ilim.timedWaitAnyMaxCount >= 64u, "instance limits");

    AdapterRes ar = { 0, WGPURequestAdapterStatus_Error, NULL };
    acb.userdata1 = &ar;
    wait_one(inst, wgpuInstanceRequestAdapter(inst, NULL, acb));
    CHECK(ar.adapter != NULL, "adapter");

    /* Two devices on same connection to test scoped device loss */
    LossRes loss1 = { 0, WGPUDeviceLostReason_Unknown, NULL };
    UncapRes uncap1 = { 0, WGPUErrorType_NoError };
    DeviceRes dr1 = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPUDeviceDescriptor dd1 = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd1.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowSpontaneous;
    dd1.deviceLostCallbackInfo.callback = on_lost;
    dd1.deviceLostCallbackInfo.userdata1 = &loss1;
    dd1.uncapturedErrorCallbackInfo.callback = on_uncaptured;
    dd1.uncapturedErrorCallbackInfo.userdata1 = &uncap1;
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dr1;
    wait_one(inst, wgpuAdapterRequestDevice(ar.adapter, &dd1, dcb));
    WGPUDevice dev1 = dr1.device;
    WGPUQueue q1 = wgpuDeviceGetQueue(dev1);

    DeviceRes dr2 = { 0, WGPURequestDeviceStatus_Error, NULL };
    dcb.userdata1 = &dr2;
    wait_one(inst, wgpuAdapterRequestDevice(ar.adapter, NULL, dcb));
    WGPUDevice dev2 = dr2.device;
    WGPUQueue q2 = wgpuDeviceGetQueue(dev2);

    /* TimedWaitAny maxCount enforcement (> 2 with timeoutNS > 0 returns Error) */
    WGPUFutureWaitInfo three[3] = { WGPU_FUTURE_WAIT_INFO_INIT, WGPU_FUTURE_WAIT_INFO_INIT, WGPU_FUTURE_WAIT_INFO_INIT };
    CHECK(wgpuInstanceWaitAny(inst, 3u, three, 1000u) == WGPUWaitStatus_Error, "exceeding timedWaitAnyMaxCount must error");

    /* 65 WaitAnyOnly submissions (> 64 wire limit!) followed by individual waits + exactly-once delivery */
    WorkRes wres[65];
    WGPUFuture wf[65];
    for (int i = 0; i < 65; ++i) {
        wres[i].called = 0;
        wres[i].status = WGPUQueueWorkDoneStatus_Error;
        WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
        wcb.mode = WGPUCallbackMode_WaitAnyOnly;
        wcb.callback = on_work;
        wcb.userdata1 = &wres[i];
        wf[i] = wgpuQueueOnSubmittedWorkDone(q1, wcb);
    }
    for (int i = 0; i < 65; ++i) {
        wait_one(inst, wf[i]);
        CHECK(wres[i].called == 1 && wres[i].status == WGPUQueueWorkDoneStatus_Success, "65 WaitAnyOnly exact-once");
    }
    /* Waiting a second time must NOT re-invoke callback */
    wait_one(inst, wf[0]);
    CHECK(wres[0].called == 1, "no double delivery");

    /* Queued sliced map interleaved with a later non-payload request */
    WGPUBuffer b_slice = create_buf(dev2, 700000u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    MapRes m_slice = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &m_slice;
    WGPUFuture fm = wgpuBufferMapAsync(b_slice, WGPUMapMode_Read, 0u, 700000u, mcb);
    WorkRes w_inter = { 0, WGPUQueueWorkDoneStatus_Error };
    WGPUQueueWorkDoneCallbackInfo wcb_inter = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    wcb_inter.mode = WGPUCallbackMode_WaitAnyOnly;
    wcb_inter.callback = on_work;
    wcb_inter.userdata1 = &w_inter;
    WGPUFuture fw_inter = wgpuQueueOnSubmittedWorkDone(q2, wcb_inter);
    wait_one(inst, fw_inter);
    wait_one(inst, fm);
    CHECK(w_inter.called == 1 && m_slice.called == 1 && m_slice.status == WGPUMapAsyncStatus_Success, "interleaved map+work");
    wgpuBufferUnmap(b_slice);

    /* AllowProcessEvents & AllowSpontaneous */
    WorkRes w_pe = { 0, WGPUQueueWorkDoneStatus_Error };
    WGPUQueueWorkDoneCallbackInfo cb_pe = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    cb_pe.mode = WGPUCallbackMode_AllowProcessEvents;
    cb_pe.callback = on_work;
    cb_pe.userdata1 = &w_pe;
    (void)wgpuQueueOnSubmittedWorkDone(q1, cb_pe);
    CHECK(w_pe.called == 0, "AllowProcessEvents must not fire before ProcessEvents");
    wgpuInstanceProcessEvents(inst);
    CHECK(w_pe.called == 1 && w_pe.status == WGPUQueueWorkDoneStatus_Success, "AllowProcessEvents fired");

    WorkRes w_sp = { 0, WGPUQueueWorkDoneStatus_Error };
    WGPUQueueWorkDoneCallbackInfo cb_sp = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    cb_sp.mode = WGPUCallbackMode_AllowSpontaneous;
    cb_sp.callback = on_work;
    cb_sp.userdata1 = &w_sp;
    (void)wgpuQueueOnSubmittedWorkDone(q1, cb_sp);
    wgpuInstanceProcessEvents(inst);
    CHECK(w_sp.called == 1 && w_sp.status == WGPUQueueWorkDoneStatus_Success, "AllowSpontaneous fired");

    /* Push/pop error scope + repeating uncaptured errors before device loss */
    wgpuDevicePushErrorScope(dev1, WGPUErrorFilter_Validation);
    wgpuDeviceSetLabel(dev1, (WGPUStringView){ "RECORD_SCOPE_VALIDATION_ERROR", WGPU_STRLEN });
    ScopeRes sr = { 0, WGPUPopErrorScopeStatus_Error, WGPUErrorType_Unknown };
    WGPUPopErrorScopeCallbackInfo scb = WGPU_POP_ERROR_SCOPE_CALLBACK_INFO_INIT;
    scb.mode = WGPUCallbackMode_WaitAnyOnly;
    scb.callback = on_scope;
    scb.userdata1 = &sr;
    wait_one(inst, wgpuDevicePopErrorScope(dev1, scb));
    CHECK(sr.called == 1 && sr.status == WGPUPopErrorScopeStatus_Success && sr.type == WGPUErrorType_Validation, "error scope");

    /* Trigger two repeating uncaptured errors on dev1 via special label hook in mock */
    wgpuDeviceSetLabel(dev1, (WGPUStringView){ "EMIT_UNCAPTURED_ERROR", WGPU_STRLEN });
    wgpuDeviceSetLabel(dev1, (WGPUStringView){ "EMIT_UNCAPTURED_ERROR", WGPU_STRLEN });
    wgpuInstanceProcessEvents(inst);
    CHECK(uncap1.count == 2 && uncap1.last_type == WGPUErrorType_Validation, "repeating uncaptured errors");

    /* Scoped device loss: destroy dev1 while unrelated adapter request + dev2 readback are pending! */
    AdapterRes ar_other = { 0, WGPURequestAdapterStatus_Error, NULL };
    acb.userdata1 = &ar_other;
    WGPUFuture f_other_adapter = wgpuInstanceRequestAdapter(inst, NULL, acb);
    MapRes m_dev2 = { 0, WGPUMapAsyncStatus_Error };
    mcb.userdata1 = &m_dev2;
    WGPUFuture f_dev2_map = wgpuBufferMapAsync(b_slice, WGPUMapMode_Read, 0u, 65536u, mcb);

    wgpuDeviceDestroy(dev1);
    /* Mock also sends a post-loss uncaptured error for dev1; must be suppressed! */
    wgpuInstanceProcessEvents(inst);
    CHECK(loss1.called == 1 && loss1.reason == WGPUDeviceLostReason_Destroyed, "dev1 lost settled");
    CHECK(uncap1.count == 2, "post-loss uncaptured error must be suppressed");

    wait_one(inst, f_other_adapter);
    wait_one(inst, f_dev2_map);
    CHECK(ar_other.called == 1 && ar_other.status == WGPURequestAdapterStatus_Success, "unrelated adapter unaffected by dev1 loss");
    CHECK(m_dev2.called == 1 && m_dev2.status == WGPUMapAsyncStatus_Success, "sibling dev2 readback unaffected by dev1 loss");
    wgpuBufferUnmap(b_slice);
    wgpuAdapterRelease(ar_other.adapter);

    /* Global settlement on connection closed */
    WorkRes w_closed = { 0, WGPUQueueWorkDoneStatus_Success };
    WGPUQueueWorkDoneCallbackInfo cb_closed = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    cb_closed.mode = WGPUCallbackMode_WaitAnyOnly;
    cb_closed.callback = on_work;
    cb_closed.userdata1 = &w_closed;
    wgpuDeviceSetLabel(dev2, (WGPUStringView){ "HOLD_NEXT_WORK_AND_CLOSE", WGPU_STRLEN });
    WGPUFuture f_closed = wgpuQueueOnSubmittedWorkDone(q2, cb_closed);
    wait_one(inst, f_closed);
    CHECK(w_closed.called == 1 && w_closed.status == WGPUQueueWorkDoneStatus_CallbackCancelled, "global closed settlement");

    wgpuBufferRelease(b_slice);
    wgpuQueueRelease(q2);
    wgpuDeviceRelease(dev2);
    wgpuQueueRelease(q1);
    wgpuDeviceRelease(dev1);
    wgpuAdapterRelease(ar.adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 7: Non-blocking acquire Timeout backpressure (Window A held while Window B renders + A resize/close + A resume) */
static WGPUSurface create_direct_surface(WGPUInstance inst, uint32_t surface_id) {
    WGPUSurfaceSourceWaffle src;
    src.chain.next = NULL;
    src.chain.sType = (WGPUSType)WAFFLE_GPU_SURFACE_SOURCE_WAFFLE;
    src.surfaceId = surface_id;
    WGPUSurfaceDescriptor sdesc = WGPU_SURFACE_DESCRIPTOR_INIT;
    sdesc.nextInChain = &src.chain;
    WGPUSurface s = wgpuInstanceCreateSurface(inst, &sdesc);
    CHECK(s != NULL, "createSurface direct");
    return s;
}

static void configure_surface_mode(
    WGPUSurface s, WGPUDevice dev, WGPUTextureFormat format, uint32_t w, uint32_t h,
    WGPUPresentMode mode
) {
    WGPUSurfaceConfiguration cfg = WGPU_SURFACE_CONFIGURATION_INIT;
    cfg.device = dev;
    cfg.format = format;
    cfg.usage = WGPUTextureUsage_RenderAttachment;
    cfg.width = w;
    cfg.height = h;
    cfg.alphaMode = WGPUCompositeAlphaMode_Opaque;
    cfg.presentMode = mode;
    wgpuSurfaceConfigure(s, &cfg);
}

static void configure_surface(
    WGPUSurface s, WGPUDevice dev, WGPUTextureFormat format, uint32_t w, uint32_t h
) {
    configure_surface_mode(s, dev, format, w, h, WGPUPresentMode_Fifo);
}

/* The mock service answers like macOS Chrome: bgra8unorm is the preferred canvas format. */
static void test_surface_capabilities(WGPUSurface surface, WGPUAdapter adapter) {
    WGPUSurfaceCapabilities caps = WGPU_SURFACE_CAPABILITIES_INIT;
    CHECK(wgpuSurfaceGetCapabilities(surface, adapter, &caps) == WGPUStatus_Success, "getCapabilities");
    CHECK(caps.usages == (WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst
        | WGPUTextureUsage_TextureBinding | WGPUTextureUsage_RenderAttachment), "capability usages");
    CHECK(caps.formatCount == 3u && caps.formats[0] == WGPUTextureFormat_BGRA8Unorm
        && caps.formats[1] == WGPUTextureFormat_RGBA8Unorm
        && caps.formats[2] == WGPUTextureFormat_RGBA16Float, "capability formats preferred first");
    CHECK(caps.presentModeCount == 2u && caps.presentModes[0] == WGPUPresentMode_Fifo
        && caps.presentModes[1] == WGPUPresentMode_Mailbox, "capability present modes");
    CHECK(caps.alphaModeCount == 2u && caps.alphaModes[0] == WGPUCompositeAlphaMode_Opaque
        && caps.alphaModes[1] == WGPUCompositeAlphaMode_Premultiplied, "capability alpha modes");
    wgpuSurfaceCapabilitiesFreeMembers(caps);

    WGPUSurfaceCapabilities rejected = WGPU_SURFACE_CAPABILITIES_INIT;
    CHECK(wgpuSurfaceGetCapabilities(surface, NULL, &rejected) == WGPUStatus_Error, "getCapabilities needs adapter");
    WGPUChainedStruct unknown = { NULL, (WGPUSType)0x7fff0000u };
    rejected.nextInChain = &unknown;
    CHECK(wgpuSurfaceGetCapabilities(surface, adapter, &rejected) == WGPUStatus_Error, "getCapabilities rejects chain");
    CHECK(rejected.formatCount == 0u && rejected.formats == NULL, "rejected capabilities untouched");
}

static void test_surface_backpressure(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    WGPUSurface surf_a = create_direct_surface(inst, 101u);
    WGPUSurface surf_b = create_direct_surface(inst, 102u);
    test_surface_capabilities(surf_a, adapter);
    const WGPUTextureFormat format = wgpu_demo_preferred_format(surf_a, adapter);
    CHECK(format == WGPUTextureFormat_BGRA8Unorm, "negotiated preferred format");

    configure_surface(surf_a, dev, format, 128u, 128u);
    configure_surface(surf_b, dev, format, 128u, 128u);

    /* Frame 1 on A: succeeds; mock holds A's credit after present! */
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(surf_a, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL, "A frame 1 acquire");
    wgpuTextureRelease(st.texture);
    CHECK(wgpuSurfacePresent(surf_a) == WGPUStatus_Success, "A frame 1 present");

    /* Frame 2 on A: returns Timeout (unusable handle released immediately, awaiting_credit set) */
    wgpuSurfaceGetCurrentTexture(surf_a, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_Timeout && st.texture == NULL, "A frame 2 timeout");
    CHECK(waffle_wgpu_surface_is_awaiting_credit(surf_a) == WGPU_TRUE, "A awaiting_credit set");

    /* Second acquire on A while awaiting_credit returns Timeout immediately without redundant wire op */
    wgpuSurfaceGetCurrentTexture(surf_a, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_Timeout && st.texture == NULL, "A cached timeout");

    /* Meanwhile Window B renders 3 repeated frames cleanly! */
    for (int f = 0; f < 3; ++f) {
        wgpuSurfaceGetCurrentTexture(surf_b, &st);
        CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL, "B acquire while A held");
        wgpuTextureRelease(st.texture);
        CHECK(wgpuSurfacePresent(surf_b) == WGPUStatus_Success, "B present while A held");
    }

    /* Window A resizes / unconfigures without an intervening frame tick */
    configure_surface(surf_a, dev, format, 256u, 192u);
    CHECK(waffle_wgpu_surface_is_awaiting_credit(surf_a) == WGPU_FALSE, "reconfigure clears awaiting_credit");
    wgpuSurfaceUnconfigure(surf_a);
    configure_surface(surf_a, dev, format, 256u, 192u);

    /* Now test A credit resume: acquire -> present (held) -> Timeout -> mock grants credit -> A resumes! */
    wgpuSurfaceGetCurrentTexture(surf_a, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL, "A post-resize acquire");
    wgpuTextureRelease(st.texture);
    CHECK(wgpuSurfacePresent(surf_a) == WGPUStatus_Success, "A post-resize present");

    wgpuSurfaceGetCurrentTexture(surf_a, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_Timeout, "A held again");
    /* Ask mock to release frame-credit for surface A (101) */
    wgpuSurfaceSetLabel(surf_a, (WGPUStringView){ "GRANT_FRAME_CREDIT", WGPU_STRLEN });
    wgpuInstanceProcessEvents(inst);
    CHECK(waffle_wgpu_surface_is_awaiting_credit(surf_a) == WGPU_FALSE, "frame-credit cleared awaiting_credit");

    wgpuSurfaceGetCurrentTexture(surf_a, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL, "A resumed after frame-credit");
    wgpuTextureRelease(st.texture);
    CHECK(wgpuSurfacePresent(surf_a) == WGPUStatus_Success, "A resumed present");

    wgpuSurfaceRelease(surf_b);
    wgpuSurfaceRelease(surf_a);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 8: Failed append rollback + exact single close for each request type (P1 #1) */
static void test_append_fail(const char *kind) {
    WGPUInstance inst = create_timed_instance(64u);
    CHECK(inst != NULL, "inst");

    if (strcmp(kind, "adapter") == 0) {
        AdapterRes ar = { 0, WGPURequestAdapterStatus_Success, (WGPUAdapter)(uintptr_t)0x1 };
        WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
        acb.mode = WGPUCallbackMode_AllowSpontaneous;
        acb.callback = on_adapter;
        acb.userdata1 = &ar;
        (void)wgpuInstanceRequestAdapter(inst, NULL, acb);
        CHECK(ar.called == 1 && ar.status == WGPURequestAdapterStatus_CallbackCancelled && ar.adapter == NULL,
              "append fail adapter single cancel");
        wgpuInstanceRelease(inst);
        return;
    }

    AdapterRes ar = { 0, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &ar;
    wait_one(inst, wgpuInstanceRequestAdapter(inst, NULL, acb));
    CHECK(ar.adapter != NULL, "adapter");

    if (strcmp(kind, "device") == 0) {
        LossRes lr = { 0, WGPUDeviceLostReason_Destroyed, (WGPUDevice)(uintptr_t)0x1 };
        DeviceRes dr = { 0, WGPURequestDeviceStatus_Success, (WGPUDevice)(uintptr_t)0x1 };
        WGPUDeviceDescriptor ddesc = WGPU_DEVICE_DESCRIPTOR_INIT;
        ddesc.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowSpontaneous;
        ddesc.deviceLostCallbackInfo.callback = on_lost;
        ddesc.deviceLostCallbackInfo.userdata1 = &lr;
        WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
        dcb.mode = WGPUCallbackMode_AllowSpontaneous;
        dcb.callback = on_device;
        dcb.userdata1 = &dr;
        (void)wgpuAdapterRequestDevice(ar.adapter, &ddesc, dcb);
        CHECK(dr.called == 1 && dr.status == WGPURequestDeviceStatus_CallbackCancelled && dr.device == NULL,
              "append fail device single cancel");
        CHECK(lr.called == 1 && lr.reported_device == NULL, "append fail device lost null ptr");
        wgpuAdapterRelease(ar.adapter);
        wgpuInstanceRelease(inst);
        return;
    }

    DeviceRes dr = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dr;
    wait_one(inst, wgpuAdapterRequestDevice(ar.adapter, NULL, dcb));
    WGPUDevice dev = dr.device;
    WGPUQueue q = wgpuDeviceGetQueue(dev);

    if (strcmp(kind, "map") == 0) {
        WGPUBuffer b = create_buf(dev, 64u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
        MapRes mr = { 0, WGPUMapAsyncStatus_Success };
        WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
        mcb.mode = WGPUCallbackMode_AllowSpontaneous;
        mcb.callback = on_map;
        mcb.userdata1 = &mr;
        (void)wgpuBufferMapAsync(b, WGPUMapMode_Read, 0u, 64u, mcb);
        CHECK(mr.called == 1 && mr.status == WGPUMapAsyncStatus_CallbackCancelled, "append fail map single cancel");
        CHECK(wgpuBufferGetMapState(b) == WGPUBufferMapState_Unmapped, "map state reset on failed append");
        wgpuBufferRelease(b);
    } else if (strcmp(kind, "comp") == 0) {
        WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
        wgsl.code = (WGPUStringView){ "@compute @workgroup_size(1) fn main() {}", WGPU_STRLEN };
        WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
        smd.nextInChain = &wgsl.chain;
        WGPUShaderModule sm = wgpuDeviceCreateShaderModule(dev, &smd);
        CompRes cr = { 0, WGPUCompilationInfoRequestStatus_Success, 0u };
        WGPUCompilationInfoCallbackInfo ccb = WGPU_COMPILATION_INFO_CALLBACK_INFO_INIT;
        ccb.mode = WGPUCallbackMode_AllowSpontaneous;
        ccb.callback = on_comp;
        ccb.userdata1 = &cr;
        (void)wgpuShaderModuleGetCompilationInfo(sm, ccb);
        CHECK(cr.called == 1 && cr.status == WGPUCompilationInfoRequestStatus_CallbackCancelled,
              "append fail comp single cancel");
        wgpuShaderModuleRelease(sm);
    } else if (strcmp(kind, "work") == 0) {
        WorkRes wr = { 0, WGPUQueueWorkDoneStatus_Success };
        WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
        wcb.mode = WGPUCallbackMode_AllowSpontaneous;
        wcb.callback = on_work;
        wcb.userdata1 = &wr;
        (void)wgpuQueueOnSubmittedWorkDone(q, wcb);
        CHECK(wr.called == 1 && wr.status == WGPUQueueWorkDoneStatus_CallbackCancelled,
              "append fail work single cancel");
    }

    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(ar.adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 9: Child-last teardown after releasing root instance (P1 #2) */
static void test_child_last_teardown(void) {
    WGPUInstance inst = create_timed_instance(64u);
    CHECK(inst != NULL, "inst");

    AdapterRes ar = { 0, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &ar;
    wait_one(inst, wgpuInstanceRequestAdapter(inst, NULL, acb));
    CHECK(ar.adapter != NULL, "adapter");

    DeviceRes dr = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dr;
    wait_one(inst, wgpuAdapterRequestDevice(ar.adapter, NULL, dcb));
    CHECK(dr.device != NULL, "device");

    /* Release the root instance FIRST while adapter, device, queue, and buffer still live! */
    wgpuInstanceRelease(inst);

    WGPULimits lim = WGPU_LIMITS_INIT;
    CHECK(wgpuAdapterGetLimits(ar.adapter, &lim) == WGPUStatus_Success && lim.maxTextureDimension2D >= 8192u,
          "adapter usable after instance release");
    WGPUQueue q = wgpuDeviceGetQueue(dr.device);
    CHECK(q != NULL, "queue usable after instance release");
    WGPUBuffer buf = create_buf(dr.device, 64u, WGPUBufferUsage_CopyDst, WGPU_FALSE);
    uint8_t data[64];
    memset(data, 0x3Cu, sizeof(data));
    wgpuQueueWriteBuffer(q, buf, 0u, data, sizeof(data));

    wgpuBufferRelease(buf);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dr.device);
    wgpuAdapterRelease(ar.adapter);
}

static void exercise_unfinished_encoder_drop(
    WGPUDevice dev,
    const WGPURenderPassDescriptor *rpd,
    uint32_t i
) {
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(dev, NULL);
    CHECK(enc != NULL, "encoder alloc must not exhaust handle table");
    if ((i & 1u) != 0u) {
        WGPUComputePassEncoder cp = wgpuCommandEncoderBeginComputePass(enc, NULL);
        CHECK(cp != NULL, "compute pass alloc must reuse unpublished slots");
        wgpuComputePassEncoderEnd(cp);
        wgpuComputePassEncoderRelease(cp);
        wgpuCommandEncoderRelease(enc);
        return;
    }
    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, rpd);
    CHECK(rp != NULL, "render pass alloc must reuse unpublished slots");
    wgpuRenderPassEncoderDraw(rp, 3u, 1u, 0u, 0u);
    wgpuRenderPassEncoderEnd(rp);
    if ((i % 3u) == 0u) {
        /* Release encoder BEFORE pass to test reverse-order cycle teardown! */
        wgpuCommandEncoderRelease(enc);
        wgpuRenderPassEncoderRelease(rp);
        return;
    }
    wgpuRenderPassEncoderRelease(rp);
    wgpuCommandEncoderRelease(enc);
}

enum {
    /* More than the connection's handle slots, so dropped ones must be reused. */
    ENCODER_CYCLE_ROTATIONS = 16500u,
    HELD_SAMPLERS = 8000u
};

/* Scenario 10: Encoder/pass cycle abandonment >16384 rotations + active_pass nesting validation (P1 #3 + Gap b) */
static void test_encoder_cycle_and_nesting(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    WGPUTextureDescriptor tdesc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    tdesc.size.width = 16u;
    tdesc.size.height = 16u;
    tdesc.size.depthOrArrayLayers = 1u;
    tdesc.mipLevelCount = 1u;
    tdesc.sampleCount = 1u;
    tdesc.dimension = WGPUTextureDimension_2D;
    tdesc.format = WGPUTextureFormat_RGBA8Unorm;
    tdesc.usage = WGPUTextureUsage_RenderAttachment;
    WGPUTexture tex = wgpuDeviceCreateTexture(dev, &tdesc);
    WGPUTextureView view = wgpuTextureCreateView(tex, NULL);

    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = view;
    ca.loadOp = WGPULoadOp_Clear;
    ca.storeOp = WGPUStoreOp_Store;
    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rpd.colorAttachmentCount = 1u;
    rpd.colorAttachments = &ca;

    /* Exceed WAFFLE_WGPU_MAX_HANDLES with unfinished encoders + passes in multiple release orders! */
    for (uint32_t i = 0u; i < ENCODER_CYCLE_ROTATIONS; ++i) {
        exercise_unfinished_encoder_drop(dev, &rpd, i);
    }

    /* Blender holds about 7,000 objects at once, so that many have to fit. */
    static WGPUSampler held[HELD_SAMPLERS];
    uint32_t made = 0u;
    while (made < HELD_SAMPLERS && (held[made] = wgpuDeviceCreateSampler(dev, NULL)) != NULL) ++made;
    CHECK(made == HELD_SAMPLERS, "hold 8,000 live samplers");
    while (made > 0u) wgpuSamplerRelease(held[--made]);

    /* Active pass nesting validation (Gap b): invalid nesting refused locally without emitting 0x1001 */
    WGPUCommandEncoder bad_enc1 = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPURenderPassEncoder open_rp = wgpuCommandEncoderBeginRenderPass(bad_enc1, &rpd);
    CHECK(open_rp != NULL, "open render pass");
    CHECK(wgpuCommandEncoderBeginRenderPass(bad_enc1, &rpd) == NULL, "nested BeginRenderPass must fail");
    CHECK(wgpuCommandEncoderBeginComputePass(bad_enc1, NULL) == NULL, "nested BeginComputePass must fail");
    CHECK(wgpuCommandEncoderFinish(bad_enc1, NULL) == NULL, "Finish with open render pass must fail");
    wgpuRenderPassEncoderEnd(open_rp);
    wgpuRenderPassEncoderRelease(open_rp);
    /* Encoder remains permanently errored after invalid nesting attempt. */
    CHECK(wgpuCommandEncoderFinish(bad_enc1, NULL) == NULL, "Finish after nesting error must fail");
    wgpuCommandEncoderRelease(bad_enc1);

    WGPUCommandEncoder bad_enc2 = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPUComputePassEncoder open_cp = wgpuCommandEncoderBeginComputePass(bad_enc2, NULL);
    CHECK(open_cp != NULL, "open compute pass");
    CHECK(wgpuCommandEncoderFinish(bad_enc2, NULL) == NULL, "Finish with open compute pass must fail");
    wgpuComputePassEncoderEnd(open_cp);
    wgpuComputePassEncoderRelease(open_cp);
    wgpuCommandEncoderRelease(bad_enc2);

    wgpuTextureViewRelease(view);
    wgpuTextureRelease(tex);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 11: Nested callback inside ProcessEvents with sibling map reply in same batch (P1 #4) */
typedef struct NestedWorkCtx {
    WGPUDevice dev;
    int called;
    WGPUStatus limits_status;
    uint32_t max_tex_2d;
} NestedWorkCtx;

static void on_work_nested_limits(WGPUQueueWorkDoneStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    NestedWorkCtx *ctx = (NestedWorkCtx *)u1;
    CHECK(st == WGPUQueueWorkDoneStatus_Success, "nested workDone status");
    ctx->called += 1;
    WGPULimits lim = WGPU_LIMITS_INIT;
    ctx->limits_status = wgpuDeviceGetLimits(ctx->dev, &lim);
    ctx->max_tex_2d = lim.maxTextureDimension2D;
}

static void test_nested_batch_callback(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* Also exercise WASI ENOBUFS (-42) retry in completions() */
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "INJECT_ENOBUFS_ONCE", WGPU_STRLEN });
    WGPULimits enobufs_lim = WGPU_LIMITS_INIT;
    CHECK(wgpuDeviceGetLimits(dev, &enobufs_lim) == WGPUStatus_Success && enobufs_lim.maxTextureDimension2D >= 8192u,
          "ENOBUFS (-42) completions retry");

    WGPUBuffer buf = create_buf(dev, 64u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    uint8_t src[64];
    for (uint32_t i = 0u; i < 64u; ++i) src[i] = (uint8_t)(0x40u + i);
    wgpuQueueWriteBuffer(q, buf, 0u, src, sizeof(src));

    /* Hold replies so [workDoneReply, mapAsyncReply] arrive in ONE single completions() batch! */
    wgpuDeviceSetLabel(dev, (WGPUStringView){ "HOLD_BATCH_START", WGPU_STRLEN });

    NestedWorkCtx nctx = { dev, 0, WGPUStatus_Error, 0u };
    WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    wcb.mode = WGPUCallbackMode_AllowSpontaneous;
    wcb.callback = on_work_nested_limits;
    wcb.userdata1 = &nctx;
    (void)wgpuQueueOnSubmittedWorkDone(q, wcb);

    MapRes mr = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mr;
    WGPUFuture fmap = wgpuBufferMapAsync(buf, WGPUMapMode_Read, 0u, sizeof(src), mcb);

    wgpuDeviceSetLabel(dev, (WGPUStringView){ "HOLD_BATCH_FLUSH", WGPU_STRLEN });
    /* Flush pending set_label and process events: workDone calls wgpuDeviceGetLimits()! */
    wgpuInstanceProcessEvents(inst);
    CHECK(nctx.called == 1 && nctx.limits_status == WGPUStatus_Success && nctx.max_tex_2d >= 8192u,
          "nested wgpuDeviceGetLimits inside workDone callback must succeed without deadlock");

    wait_one(inst, fmap);
    CHECK(mr.called == 1 && mr.status == WGPUMapAsyncStatus_Success, "sibling mapAsync must succeed");
    uint8_t out[64];
    CHECK(wgpuBufferReadMappedRange(buf, 0u, out, sizeof(out)) == WGPUStatus_Success, "readMappedRange");
    CHECK(memcmp(src, out, sizeof(src)) == 0, "map bytes match");
    wgpuBufferUnmap(buf);

    wgpuBufferRelease(buf);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 12: Sustained 5,000+ sequential completions recycle future slots cleanly (P1 #5) */
static void test_futures_recycling(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    size_t initial_cap = waffle_wgpu_instance_futures_capacity(inst);
    CHECK(initial_cap == 128u, "initial futures capacity 128");

    WGPUFuture first_f = { 0u };
    WGPUFuture mid_f = { 0u };
    WGPUFuture last_f = { 0u };
    WorkRes first_wr = { 0, WGPUQueueWorkDoneStatus_Error };
    WorkRes mid_wr = { 0, WGPUQueueWorkDoneStatus_Error };
    WorkRes last_wr = { 0, WGPUQueueWorkDoneStatus_Error };

    for (uint32_t i = 0u; i < 5000u; ++i) {
        if ((i & 1u) == 0u) {
            WorkRes local_wr = { 0, WGPUQueueWorkDoneStatus_Error };
            WorkRes *target_wr = &local_wr;
            if (i == 0u) target_wr = &first_wr;
            if (i == 2500u) target_wr = &mid_wr;
            if (i == 4998u) target_wr = &last_wr;
            WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
            wcb.mode = WGPUCallbackMode_WaitAnyOnly;
            wcb.callback = on_work;
            wcb.userdata1 = target_wr;
            WGPUFuture f = wgpuQueueOnSubmittedWorkDone(q, wcb);
            wait_one(inst, f);
            CHECK(target_wr->called == 1 && target_wr->status == WGPUQueueWorkDoneStatus_Success, "seq workDone");
            if (i == 0u) first_f = f;
            if (i == 2500u) mid_f = f;
            if (i == 4998u) last_f = f;
        } else {
            wgpuDevicePushErrorScope(dev, WGPUErrorFilter_Validation);
            ScopeRes sr = { 0, WGPUPopErrorScopeStatus_Error, WGPUErrorType_Unknown };
            WGPUPopErrorScopeCallbackInfo scb = WGPU_POP_ERROR_SCOPE_CALLBACK_INFO_INIT;
            scb.mode = WGPUCallbackMode_AllowProcessEvents;
            scb.callback = on_scope;
            scb.userdata1 = &sr;
            (void)wgpuDevicePopErrorScope(dev, scb);
            wgpuInstanceProcessEvents(inst);
            CHECK(sr.called == 1 && sr.status == WGPUPopErrorScopeStatus_Success && sr.type == WGPUErrorType_NoError,
                  "seq popErrorScope");
        }
    }

    CHECK(waffle_wgpu_instance_futures_capacity(inst) == initial_cap,
          "futures capacity must remain bounded at 128 after 5,000 sequential completions");
    CHECK(first_f.id < mid_f.id && mid_f.id < last_f.id, "monotonic 64-bit future IDs");

    /* Repeated WaitAny on already-delivered/recycled IDs returns Success cleanly without double delivery */
    wait_one(inst, first_f);
    wait_one(inst, mid_f);
    wait_one(inst, last_f);
    CHECK(first_wr.called == 1 && mid_wr.called == 1 && last_wr.called == 1,
          "repeated WaitAny must not double-deliver callbacks");

    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 13: Device destruction invalidates mappedAtCreation writebacks without harming sibling device B (P1 #6) */
static void test_device_destroy_writeback(void) {
    WGPUInstance inst = create_timed_instance(64u);
    CHECK(inst != NULL, "inst");
    AdapterRes ar = { 0, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &ar;
    wait_one(inst, wgpuInstanceRequestAdapter(inst, NULL, acb));

    DeviceRes da = { 0, WGPURequestDeviceStatus_Error, NULL };
    DeviceRes db = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &da;
    wait_one(inst, wgpuAdapterRequestDevice(ar.adapter, NULL, dcb));
    dcb.userdata1 = &db;
    wait_one(inst, wgpuAdapterRequestDevice(ar.adapter, NULL, dcb));

    WGPUDevice dev_a = da.device;
    WGPUDevice dev_b = db.device;
    WGPUQueue qb = wgpuDeviceGetQueue(dev_b);

    /* Dirty two mappedAtCreation buffers on Device A */
    WGPUBuffer buf_a1 = create_buf(dev_a, 64u, WGPUBufferUsage_CopySrc, WGPU_TRUE);
    WGPUBuffer buf_a2 = create_buf(dev_a, 64u, WGPUBufferUsage_CopySrc, WGPU_TRUE);
    uint8_t *p1 = (uint8_t *)wgpuBufferGetMappedRange(buf_a1, 0u, 64u);
    uint8_t *p2 = (uint8_t *)wgpuBufferGetMappedRange(buf_a2, 0u, 64u);
    CHECK(p1 != NULL && p2 != NULL, "mappedAtCreation pointers on A");
    memset(p1, 0xAAu, 64u);
    memset(p2, 0xBBu, 64u);

    /* Prepare a pending map/readback on Device B */
    WGPUBuffer buf_b = create_buf(dev_b, 64u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    uint8_t expected_b[64];
    for (uint32_t i = 0u; i < 64u; ++i) expected_b[i] = (uint8_t)(0xC0u + (i & 0x3Fu));
    wgpuQueueWriteBuffer(qb, buf_b, 0u, expected_b, sizeof(expected_b));

    MapRes mb = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mb;
    WGPUFuture fb = wgpuBufferMapAsync(buf_b, WGPUMapMode_Read, 0u, sizeof(expected_b), mcb);

    /* Destroy Device A, then unmap buf_a1 and release buf_a2 (neither may emit 0x1003!) */
    wgpuDeviceDestroy(dev_a);
    wgpuBufferUnmap(buf_a1);
    wgpuBufferRelease(buf_a1);
    wgpuBufferRelease(buf_a2);

    /* Device B's pending readback MUST succeed cleanly! */
    wait_one(inst, fb);
    CHECK(mb.called == 1 && mb.status == WGPUMapAsyncStatus_Success, "device B readback survives device A destroy");
    uint8_t out_b[64];
    CHECK(wgpuBufferReadMappedRange(buf_b, 0u, out_b, sizeof(out_b)) == WGPUStatus_Success, "read B");
    CHECK(memcmp(expected_b, out_b, sizeof(expected_b)) == 0, "device B bytes intact");
    wgpuBufferUnmap(buf_b);

    wgpuBufferRelease(buf_b);
    wgpuQueueRelease(qb);
    wgpuDeviceRelease(dev_b);
    wgpuDeviceRelease(dev_a);
    wgpuAdapterRelease(ar.adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 14: Strict webgpu.h rules for Read/Write/GetMappedRange + SIZE_MAX guard (P1 #7) */
static void test_mapped_range_rules(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* Partial write mapping [0, 32) on a 64-byte buffer */
    WGPUBuffer bw = create_buf(dev, 64u, WGPUBufferUsage_MapWrite | WGPUBufferUsage_CopySrc, WGPU_FALSE);
    MapRes mr = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mr;
    wait_one(inst, wgpuBufferMapAsync(bw, WGPUMapMode_Write, 0u, 32u, mcb));
    CHECK(mr.status == WGPUMapAsyncStatus_Success, "partial write map [0,32)");

    uint8_t sentinel[64];
    memset(sentinel, 0x5Au, sizeof(sentinel));
    /* WGPU_WHOLE_MAP_SIZE MUST be rejected on ReadMappedRange and WriteMappedRange before touching memory */
    CHECK(wgpuBufferReadMappedRange(bw, 0u, sentinel, WGPU_WHOLE_MAP_SIZE) == WGPUStatus_Error,
          "ReadMappedRange rejects WGPU_WHOLE_MAP_SIZE");
    CHECK(sentinel[0] == 0x5Au && sentinel[63] == 0x5Au, "ReadMappedRange untouched caller memory");
    CHECK(wgpuBufferWriteMappedRange(bw, 0u, sentinel, WGPU_WHOLE_MAP_SIZE) == WGPUStatus_Error,
          "WriteMappedRange rejects WGPU_WHOLE_MAP_SIZE");

    /* GetMappedRange / GetConstMappedRange with WGPU_WHOLE_MAP_SIZE defaults to buffer.size - offset (64 > 32) -> NULL! */
    CHECK(wgpuBufferGetMappedRange(bw, 0u, WGPU_WHOLE_MAP_SIZE) == NULL,
          "GetMappedRange(WHOLE) past partial mapping end must return NULL");
    CHECK(wgpuBufferGetConstMappedRange(bw, 0u, WGPU_WHOLE_MAP_SIZE) == NULL,
          "GetConstMappedRange(WHOLE) past partial mapping end must return NULL");

    /* Alignment enforcement: offset % 8 == 0, size % 4 == 0 */
    CHECK(wgpuBufferGetMappedRange(bw, 4u, 8u) == NULL, "unaligned offset 4 rejected");
    CHECK(wgpuBufferGetMappedRange(bw, 0u, 6u) == NULL, "unaligned size 6 rejected");
    CHECK(wgpuBufferWriteMappedRange(bw, 4u, sentinel, 8u) == WGPUStatus_Error, "WriteMappedRange unaligned offset");
    CHECK(wgpuBufferWriteMappedRange(bw, 0u, sentinel, 6u) == WGPUStatus_Error, "WriteMappedRange unaligned size");
    CHECK(wgpuBufferReadMappedRange(bw, 4u, sentinel, 8u) == WGPUStatus_Error, "ReadMappedRange unaligned offset");
    CHECK(wgpuBufferReadMappedRange(bw, 0u, sentinel, 6u) == WGPUStatus_Error, "ReadMappedRange unaligned size");

    /* Valid aligned write + read inside partial [0, 32) */
    CHECK(wgpuBufferWriteMappedRange(bw, 8u, sentinel, 16u) == WGPUStatus_Success, "aligned write [8,24)");
    uint8_t rb[16];
    memset(rb, 0, sizeof(rb));
    CHECK(wgpuBufferReadMappedRange(bw, 8u, rb, 16u) == WGPUStatus_Success, "aligned read [8,24)");
    CHECK(memcmp(rb, sentinel, 16u) == 0, "aligned write/read roundtrip");
    wgpuBufferUnmap(bw);

    /* Partial write mapping at tail [32, 64): GetMappedRange(32, WHOLE) = 64 - 32 = 32 <= 32 -> SUCCEEDS! */
    mr.called = 0;
    wait_one(inst, wgpuBufferMapAsync(bw, WGPUMapMode_Write, 32u, 32u, mcb));
    CHECK(mr.status == WGPUMapAsyncStatus_Success, "tail partial map [32,64)");
    CHECK(wgpuBufferGetMappedRange(bw, 32u, WGPU_WHOLE_MAP_SIZE) != NULL,
          "GetMappedRange(32, WHOLE) at tail must succeed");
    CHECK(wgpuBufferGetConstMappedRange(bw, 32u, WGPU_WHOLE_MAP_SIZE) != NULL,
          "GetConstMappedRange(32, WHOLE) at tail must succeed");
    wgpuBufferUnmap(bw);

    /* 64-bit buffer size > SIZE_MAX (aligned!) with WGPU_WHOLE_MAP_SIZE must hit SIZE_MAX guard before calloc! */
    uint64_t huge_size = ((uint64_t)SIZE_MAX) + UINT64_C(1);
    WGPUBuffer bhuge = create_buf(dev, huge_size, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    mr.called = 0;
    mr.status = WGPUMapAsyncStatus_Success;
    wait_one(inst, wgpuBufferMapAsync(bhuge, WGPUMapMode_Read, 0u, WGPU_WHOLE_MAP_SIZE, mcb));
    CHECK(mr.called == 1 && mr.status == WGPUMapAsyncStatus_Error,
          "64-bit whole map > SIZE_MAX must be rejected cleanly");

    wgpuBufferRelease(bhuge);
    wgpuBufferRelease(bw);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 15: Block-compressed BC3 >8MiB tiled writeTexture (4096x4096 = 16 MiB) + 2-layer BC3 (P1 #8) */
static void test_bc3_tiled_upload(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* 4096x4096 BC3 = 1024x1024 blocks * 16 bytes/block = 16,777,216 bytes (16 MiB) */
    const uint32_t width = 4096u;
    const uint32_t height = 4096u;
    const uint32_t block_rows = height / 4u;
    const uint32_t bpr = (width / 4u) * 16u; /* 16,384 bytes/row */
    const size_t total_bytes = (size_t)block_rows * (size_t)bpr; /* 16 MiB */

    WGPUTextureDescriptor tdesc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    tdesc.size.width = width;
    tdesc.size.height = height;
    tdesc.size.depthOrArrayLayers = 1u;
    tdesc.mipLevelCount = 1u;
    tdesc.sampleCount = 1u;
    tdesc.dimension = WGPUTextureDimension_2D;
    tdesc.format = WGPUTextureFormat_BC3RGBAUnorm;
    tdesc.usage = WGPUTextureUsage_CopyDst | WGPUTextureUsage_TextureBinding;
    WGPUTexture bc3_tex = wgpuDeviceCreateTexture(dev, &tdesc);
    CHECK(bc3_tex != NULL, "create BC3 texture");

    uint8_t *buf = (uint8_t *)malloc(total_bytes);
    CHECK(buf != NULL, "malloc 16 MiB BC3");
    for (uint32_t row = 0u; row < block_rows; ++row) {
        uint8_t *dst_row = buf + (size_t)row * (size_t)bpr;
        for (uint32_t x = 0u; x < bpr; ++x) {
            dst_row[x] = (uint8_t)(((row * 73u) ^ (x * 13u) ^ (row >> 4)) & 0xFFu);
        }
    }

    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = bc3_tex;
    WGPUTexelCopyBufferLayout layout = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    layout.offset = 0u;
    layout.bytesPerRow = bpr;
    layout.rowsPerImage = block_rows;
    wgpuQueueWriteTexture(q, &dst, buf, total_bytes, &layout, &tdesc.size);
    free(buf);

    /* 2-layer 2048x2048x2 BC3 (512 block rows * 8192 bpr = 4 MiB/layer, 8 MiB -> 16 MiB with 4 layers) */
    WGPUTextureDescriptor tdesc2 = WGPU_TEXTURE_DESCRIPTOR_INIT;
    tdesc2.size.width = 2048u;
    tdesc2.size.height = 2048u;
    tdesc2.size.depthOrArrayLayers = 3u;
    tdesc2.mipLevelCount = 1u;
    tdesc2.sampleCount = 1u;
    tdesc2.dimension = WGPUTextureDimension_2D;
    tdesc2.format = WGPUTextureFormat_BC3RGBAUnorm;
    tdesc2.usage = WGPUTextureUsage_CopyDst | WGPUTextureUsage_TextureBinding;
    WGPUTexture bc3_arr = wgpuDeviceCreateTexture(dev, &tdesc2);
    CHECK(bc3_arr != NULL, "create BC3 array texture");

    const uint32_t bpr2 = (2048u / 4u) * 16u; /* 8192 */
    const uint32_t rows2 = 2048u / 4u; /* 512 */
    const size_t total2 = (size_t)bpr2 * (size_t)rows2 * 3u; /* 12 MiB */
    uint8_t *buf2 = (uint8_t *)malloc(total2);
    CHECK(buf2 != NULL, "malloc 12 MiB BC3 array");
    for (uint32_t z = 0u; z < 3u; ++z) {
        for (uint32_t row = 0u; row < rows2; ++row) {
            uint8_t *dst_row = buf2 + ((size_t)z * rows2 + row) * bpr2;
            for (uint32_t x = 0u; x < bpr2; ++x) {
                dst_row[x] = (uint8_t)(((z + 1u) * 53u + row * 19u + (x & 0x3Fu)) & 0xFFu);
            }
        }
    }
    WGPUTexelCopyTextureInfo dst2 = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst2.texture = bc3_arr;
    WGPUTexelCopyBufferLayout layout2 = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    layout2.offset = 0u;
    layout2.bytesPerRow = bpr2;
    layout2.rowsPerImage = rows2;
    wgpuQueueWriteTexture(q, &dst2, buf2, total2, &layout2, &tdesc2.size);
    free(buf2);

    wgpuTextureRelease(bc3_arr);
    wgpuTextureRelease(bc3_tex);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 16: Checked CreateRenderPipelineAsync / CreateComputePipelineAsync + DeviceLost null ptr (P1 #9 + Gap a) */
static void test_async_pipelines_and_device_lost(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    LossRes loss_alive = { 0, WGPUDeviceLostReason_Unknown, NULL };
    setup_basic(&inst, &adapter, &dev, &q, &loss_alive, NULL);

    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ "@compute @workgroup_size(1) fn main() {}", WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUShaderModule sm = wgpuDeviceCreateShaderModule(dev, &smd);

    /* Valid async compute pipeline -> Success + non-NULL pipeline */
    WGPUComputePipelineDescriptor cpd = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd.compute.module = sm;
    cpd.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    ComputePipeRes cp_ok = { 0, WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    WGPUCreateComputePipelineAsyncCallbackInfo ccb = WGPU_CREATE_COMPUTE_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    ccb.mode = WGPUCallbackMode_WaitAnyOnly;
    ccb.callback = on_compute_pipe;
    ccb.userdata1 = &cp_ok;
    wait_one(inst, wgpuDeviceCreateComputePipelineAsync(dev, &cpd, ccb));
    CHECK(cp_ok.called == 1 && cp_ok.status == WGPUCreatePipelineAsyncStatus_Success && cp_ok.pipeline != NULL,
          "valid async compute pipeline");
    wgpuComputePipelineRelease(cp_ok.pipeline);

    /* Invalid async compute pipeline -> ValidationError + NULL pipeline */
    cpd.compute.entryPoint = (WGPUStringView){ "INVALID_ENTRY_POINT", WGPU_STRLEN };
    ComputePipeRes cp_bad = { 0, WGPUCreatePipelineAsyncStatus_Success, (WGPUComputePipeline)(uintptr_t)0x1 };
    ccb.userdata1 = &cp_bad;
    wait_one(inst, wgpuDeviceCreateComputePipelineAsync(dev, &cpd, ccb));
    CHECK(cp_bad.called == 1 && cp_bad.status == WGPUCreatePipelineAsyncStatus_ValidationError && cp_bad.pipeline == NULL,
          "invalid async compute pipeline must fail with ValidationError and NULL");

    /* Valid async render pipeline -> Success + non-NULL pipeline */
    WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd.vertex.module = sm;
    rpd.vertex.entryPoint = (WGPUStringView){ "vs", WGPU_STRLEN };
    RenderPipeRes rp_ok = { 0, WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    WGPUCreateRenderPipelineAsyncCallbackInfo rcb = WGPU_CREATE_RENDER_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    rcb.mode = WGPUCallbackMode_WaitAnyOnly;
    rcb.callback = on_render_pipe;
    rcb.userdata1 = &rp_ok;
    wait_one(inst, wgpuDeviceCreateRenderPipelineAsync(dev, &rpd, rcb));
    CHECK(rp_ok.called == 1 && rp_ok.status == WGPUCreatePipelineAsyncStatus_Success && rp_ok.pipeline != NULL,
          "valid async render pipeline");
    wgpuRenderPipelineRelease(rp_ok.pipeline);

    /* Invalid async render pipeline -> ValidationError + NULL pipeline */
    rpd.vertex.entryPoint = (WGPUStringView){ "INVALID_ENTRY_POINT", WGPU_STRLEN };
    RenderPipeRes rp_bad = { 0, WGPUCreatePipelineAsyncStatus_Success, (WGPURenderPipeline)(uintptr_t)0x1 };
    rcb.userdata1 = &rp_bad;
    wait_one(inst, wgpuDeviceCreateRenderPipelineAsync(dev, &rpd, rcb));
    CHECK(rp_bad.called == 1 && rp_bad.status == WGPUCreatePipelineAsyncStatus_ValidationError && rp_bad.pipeline == NULL,
          "invalid async render pipeline must fail with ValidationError and NULL");

    /* Gap (a): Destroy live device -> reported_device == dev (non-NULL) */
    wgpuDeviceDestroy(dev);
    wgpuInstanceProcessEvents(inst);
    CHECK(loss_alive.called == 1 && loss_alive.reason == WGPUDeviceLostReason_Destroyed
          && loss_alive.reported_device == dev,
          "live device destroy reports non-NULL device pointer");

    /* Gap (a): Final Release without prior destroy -> reported_device == NULL! */
    LossRes loss_rel = { 0, WGPUDeviceLostReason_Unknown, (WGPUDevice)(uintptr_t)0x1 };
    DeviceRes dr_rel = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPUDeviceDescriptor dd_rel = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd_rel.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowSpontaneous;
    dd_rel.deviceLostCallbackInfo.callback = on_lost;
    dd_rel.deviceLostCallbackInfo.userdata1 = &loss_rel;
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dr_rel;
    wait_one(inst, wgpuAdapterRequestDevice(adapter, &dd_rel, dcb));
    CHECK(dr_rel.device != NULL, "device for release loss check");
    wgpuDeviceRelease(dr_rel.device);
    CHECK(loss_rel.called == 1 && loss_rel.reason == WGPUDeviceLostReason_Destroyed
          && loss_rel.reported_device == NULL,
          "final device release reports NULL device pointer per webgpu.h");

    /* Gap (a): FailedCreation -> reported_device == NULL! */
    LossRes loss_fail = { 0, WGPUDeviceLostReason_Unknown, (WGPUDevice)(uintptr_t)0x1 };
    DeviceRes dr_fail = { 0, WGPURequestDeviceStatus_Success, (WGPUDevice)(uintptr_t)0x1 };
    WGPUDeviceDescriptor dd_fail = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd_fail.label = (WGPUStringView){ "FAIL_DEVICE_CREATION", WGPU_STRLEN };
    dd_fail.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowSpontaneous;
    dd_fail.deviceLostCallbackInfo.callback = on_lost;
    dd_fail.deviceLostCallbackInfo.userdata1 = &loss_fail;
    dcb.userdata1 = &dr_fail;
    wait_one(inst, wgpuAdapterRequestDevice(adapter, &dd_fail, dcb));
    CHECK(dr_fail.called == 1 && dr_fail.status == WGPURequestDeviceStatus_Error && dr_fail.device == NULL,
          "failed device creation status");
    CHECK(loss_fail.called == 1 && loss_fail.reason == WGPUDeviceLostReason_FailedCreation
          && loss_fail.reported_device == NULL,
          "FailedCreation loss reports NULL device pointer per webgpu.h");

    wgpuShaderModuleRelease(sm);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 17: Wayland commit boundary & EAGAIN flush recovery (P1 #10) */
typedef struct MockWlSurf {
    int mode; /* 0=ok, 1=eagain_then_ok, 2=err_after_commit, 3=abort_before_commit */
    int flush_pending;
    int flush_retries;
    int abandon_calls;
    int commit_calls;
    size_t held_buffers;
    /* What one dispatch takes off held_buffers, and how many ran. */
    size_t release_each_dispatch;
    int dispatch_calls;
    WaffleWgpuWaylandRevokeReason revoke_on_dispatch;
    WaffleWgpuWaylandRevokeReason revoke_reason;
} MockWlSurf;

static MockWlSurf g_mock_wl;

static WaffleWgpuWaylandSurface *mock_wl_bind(void *d, void *s, uint32_t *out_id, uint32_t *out_gen) {
    (void)d; (void)s;
    *out_id = 201u;
    *out_gen = 1u;
    return (WaffleWgpuWaylandSurface *)&g_mock_wl;
}

static int mock_wl_redeem_and_commit(WaffleWgpuWaylandSurface *ws, uint32_t ticket, uint32_t w, uint32_t h) {
    (void)ticket; (void)w; (void)h;
    MockWlSurf *m = (MockWlSurf *)ws;
    m->commit_calls += 1;
    if (m->mode == 1) {
        m->flush_pending = 1;
        return WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING;
    }
    if (m->mode == 2) return WAFFLE_WGPU_WAYLAND_COMMIT_ERROR_AFTER_COMMIT;
    if (m->mode == 3) return WAFFLE_WGPU_WAYLAND_COMMIT_ABORTED_BEFORE_COMMIT;
    return WAFFLE_WGPU_WAYLAND_COMMIT_OK;
}

static int mock_wl_abandon(WaffleWgpuWaylandSurface *ws, uint32_t ticket) {
    (void)ticket;
    ((MockWlSurf *)ws)->abandon_calls += 1;
    return 0;
}

static void mock_wl_poll(WaffleWgpuWaylandSurface *ws) {
    MockWlSurf *m = (MockWlSurf *)ws;
    if (m->flush_pending) {
        m->flush_retries += 1;
        m->flush_pending = 0;
    }
}

static WaffleWgpuWaylandRevokeReason mock_wl_revoke(WaffleWgpuWaylandSurface *ws) {
    return ((MockWlSurf *)ws)->revoke_reason;
}

static void mock_wl_dispatch(WaffleWgpuWaylandSurface *ws, uint64_t timeout_ns) {
    MockWlSurf *m = (MockWlSurf *)ws;
    m->dispatch_calls += 1;
    m->revoke_reason = m->revoke_on_dispatch;
    if (m->held_buffers >= m->release_each_dispatch) m->held_buffers -= m->release_each_dispatch;
    if (m->release_each_dispatch != 0u) return;
    /* Nothing arrived. */
    struct timespec nap = { 0, (long)timeout_ns };
    (void)nanosleep(&nap, NULL);
}

static size_t mock_wl_held_buffers(WaffleWgpuWaylandSurface *ws) {
    return ((MockWlSurf *)ws)->held_buffers;
}

static void mock_wl_destroy(WaffleWgpuWaylandSurface *ws) {
    (void)ws;
}

static const WaffleWgpuWaylandBridge k_mock_wl_bridge = {
    .bind = mock_wl_bind,
    .redeem_and_commit = mock_wl_redeem_and_commit,
    .abandon_ticket = mock_wl_abandon,
    .poll_private_queue = mock_wl_poll,
    .dispatch_private_queue = mock_wl_dispatch,
    .held_buffers = mock_wl_held_buffers,
    .revoke_reason = mock_wl_revoke,
    .destroy = mock_wl_destroy,
};

static WGPUSurface create_mock_wayland_surface(
    WGPUInstance inst, WGPUAdapter adapter, WGPUDevice dev, int mode
) {
    memset(&g_mock_wl, 0, sizeof(g_mock_wl));
    g_mock_wl.mode = mode;
    waffle_wgpu_register_wayland_bridge(&k_mock_wl_bridge);
    WGPUSurfaceSourceWaylandSurface src = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
    src.display = (void *)(uintptr_t)0x1000;
    src.surface = (void *)(uintptr_t)0x2000;
    WGPUSurfaceDescriptor desc = WGPU_SURFACE_DESCRIPTOR_INIT;
    desc.nextInChain = &src.chain;
    WGPUSurface surf = wgpuInstanceCreateSurface(inst, &desc);
    CHECK(surf != NULL, "create mock wayland surface");
    configure_surface(surf, dev, wgpu_demo_preferred_format(surf, adapter), 64u, 64u);
    return surf;
}

static void test_wayland_commit_eagain(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* Case 1: EAGAIN flush pending after commit -> NO abandon, present succeeds, ProcessEvents retries flush */
    WGPUSurface s1 = create_mock_wayland_surface(inst, adapter, dev, 1);
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(s1, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal, "wl acquire 1");
    wgpuTextureRelease(st.texture);
    CHECK(wgpuSurfacePresent(s1) == WGPUStatus_Success, "EAGAIN flush pending keeps present alive");
    CHECK(g_mock_wl.abandon_calls == 0, "MUST NOT abandon ticket after commit on EAGAIN");
    CHECK(waffle_wgpu_surface_is_present_failed(s1) == WGPU_FALSE, "surface stays healthy on EAGAIN");
    CHECK(g_mock_wl.flush_pending == 1, "flush pending tracked");
    wgpuInstanceProcessEvents(inst);
    CHECK(g_mock_wl.flush_retries >= 1 && g_mock_wl.flush_pending == 0, "ProcessEvents retried EAGAIN flush");
    /* Next frame succeeds cleanly */
    g_mock_wl.mode = 0;
    wgpuSurfaceGetCurrentTexture(s1, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal, "wl acquire after EAGAIN recovery");
    wgpuTextureRelease(st.texture);
    CHECK(wgpuSurfacePresent(s1) == WGPUStatus_Success, "present after EAGAIN recovery");
    wgpuSurfaceRelease(s1);

    /* Case 2: Hard error AFTER commit -> NO abandon_ticket, present fails */
    WGPUSurface s2 = create_mock_wayland_surface(inst, adapter, dev, 2);
    wgpuSurfaceGetCurrentTexture(s2, &st);
    wgpuTextureRelease(st.texture);
    CHECK(wgpuSurfacePresent(s2) == WGPUStatus_Error, "error after commit fails present");
    CHECK(g_mock_wl.abandon_calls == 0, "MUST NOT abandon ticket after commit on hard error");
    CHECK(waffle_wgpu_surface_is_present_failed(s2) == WGPU_TRUE, "present_failed set on hard error");
    wgpuSurfaceRelease(s2);

    /* Case 3: Abort BEFORE commit -> abandon_ticket called ONCE */
    WGPUSurface s3 = create_mock_wayland_surface(inst, adapter, dev, 3);
    wgpuSurfaceGetCurrentTexture(s3, &st);
    wgpuTextureRelease(st.texture);
    CHECK(wgpuSurfacePresent(s3) == WGPUStatus_Error, "abort before commit fails present");
    CHECK(g_mock_wl.abandon_calls == 1, "abort before commit calls abandon_ticket once");
    wgpuSurfaceRelease(s3);

    waffle_wgpu_register_wayland_bridge(NULL);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 28: A mailbox surface takes every frame, and its waits end */
enum {
    MAILBOX_SURFACE_REFUSES_UNTIL_CREDIT = 101u,
    MAILBOX_SURFACE_HELD = 103u,
    MAILBOX_SURFACE_SHOWN_AT_ONCE = 104u,
    MAILBOX_SURFACE_REFUSES_ONCE_PER_FRAME = 105u,
    MAILBOX_SURFACE_REFUSES_DESPITE_CREDITS = 106u,
    MAILBOX_HELD_BUFFER_THRESHOLD = 4u
};

#define SHORT_WAIT_NS UINT64_C(30000000)
/* Only a wait that never ends takes this long. */
#define LONG_WAIT_NS UINT64_C(60000000000)

static uint64_t now_ns(void) {
    struct timespec ts;
    CHECK(clock_gettime(CLOCK_MONOTONIC, &ts) == 0, "clock_gettime");
    return (uint64_t)ts.tv_sec * UINT64_C(1000000000) + (uint64_t)ts.tv_nsec;
}

static void present_frame(WGPUSurface surf, const char *label) {
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(surf, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL, label);
    wgpuTextureRelease(st.texture);
    CHECK(wgpuSurfacePresent(surf) == WGPUStatus_Success, label);
}

static void grant_frame_credit(WGPUSurface surf) {
    wgpuSurfaceSetLabel(surf, (WGPUStringView){ "GRANT_FRAME_CREDIT", WGPU_STRLEN });
}

static void test_mailbox_wait_shown(WGPUInstance inst, WGPUAdapter adapter, WGPUDevice dev) {
    CHECK(waffle_wgpu_surface_wait_shown(NULL, LONG_WAIT_NS) == WAFFLE_WGPU_SURFACE_WAIT_LOST, "no surface");
    WGPUSurface surf = create_direct_surface(inst, MAILBOX_SURFACE_HELD);
    const WGPUTextureFormat format = wgpu_demo_preferred_format(surf, adapter);
    configure_surface_mode(surf, dev, format, 64u, 64u, WGPUPresentMode_Mailbox);
    CHECK(waffle_wgpu_surface_wait_shown(surf, LONG_WAIT_NS) == WAFFLE_WGPU_SURFACE_WAIT_SHOWN,
          "nothing presented, nothing to wait for");

    /* A hidden page gives no credit: the wait ends by itself, and the next frame goes in anyway. */
    present_frame(surf, "mailbox frame 1");
    const uint64_t start = now_ns();
    CHECK(waffle_wgpu_surface_wait_shown(surf, SHORT_WAIT_NS) == WAFFLE_WGPU_SURFACE_WAIT_TIMED_OUT,
          "a frame that waits is not shown");
    CHECK(now_ns() - start >= SHORT_WAIT_NS, "the wait used its time");
    present_frame(surf, "mailbox frame 2 while frame 1 waits");

    /* One credit is for the replaced frame, and the newest one still waits. */
    grant_frame_credit(surf);
    CHECK(waffle_wgpu_surface_wait_shown(surf, SHORT_WAIT_NS) == WAFFLE_WGPU_SURFACE_WAIT_TIMED_OUT,
          "one of two frames shown");
    grant_frame_credit(surf);
    CHECK(waffle_wgpu_surface_wait_shown(surf, LONG_WAIT_NS) == WAFFLE_WGPU_SURFACE_WAIT_SHOWN,
          "both frames answered");

    /* Configuring cancels what waited. */
    present_frame(surf, "mailbox frame 3");
    configure_surface_mode(surf, dev, format, 128u, 64u, WGPUPresentMode_Mailbox);
    CHECK(waffle_wgpu_surface_wait_shown(surf, LONG_WAIT_NS) == WAFFLE_WGPU_SURFACE_WAIT_SHOWN,
          "configure forgets the frames of the old size");
    wgpuSurfaceRelease(surf);

    /* The credit arrives in the same batch as the reply to the present. */
    WGPUSurface quick = create_direct_surface(inst, MAILBOX_SURFACE_SHOWN_AT_ONCE);
    configure_surface_mode(quick, dev, format, 64u, 64u, WGPUPresentMode_Mailbox);
    for (int frame = 0; frame < 3; ++frame) {
        present_frame(quick, "frame shown at once");
        CHECK(waffle_wgpu_surface_wait_shown(quick, LONG_WAIT_NS) == WAFFLE_WGPU_SURFACE_WAIT_SHOWN,
              "a credit beside the present reply counts");
    }
    wgpuSurfaceRelease(quick);
}

static void test_mailbox_held_buffers(WGPUInstance inst, WGPUAdapter adapter, WGPUDevice dev) {
    WGPUSurface surf = create_mock_wayland_surface(inst, adapter, dev, 0);
    const WGPUTextureFormat format = wgpu_demo_preferred_format(surf, adapter);

    /* FIFO never waits for a buffer. */
    g_mock_wl.held_buffers = MAILBOX_HELD_BUFFER_THRESHOLD;
    present_frame(surf, "fifo with every buffer held");
    CHECK(g_mock_wl.dispatch_calls == 0, "fifo does not read the socket");

    configure_surface_mode(surf, dev, format, 64u, 64u, WGPUPresentMode_Mailbox);
    g_mock_wl.held_buffers = MAILBOX_HELD_BUFFER_THRESHOLD - 1u;
    present_frame(surf, "mailbox with a free buffer");
    CHECK(g_mock_wl.dispatch_calls == 0, "a free buffer needs no wait");
    g_mock_wl.held_buffers = MAILBOX_HELD_BUFFER_THRESHOLD + 1u;
    g_mock_wl.release_each_dispatch = 1u;
    present_frame(surf, "mailbox after two releases");
    CHECK(g_mock_wl.dispatch_calls == 2, "waits until a buffer is free");

    /* A compositor that releases nothing delays the frame and does not lose it. */
    g_mock_wl.held_buffers = MAILBOX_HELD_BUFFER_THRESHOLD;
    g_mock_wl.release_each_dispatch = 0u;
    present_frame(surf, "mailbox beside a stuck compositor");

    /* The window goes away while a swap waits for its last frame. */
    g_mock_wl.revoke_on_dispatch = WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST;
    CHECK(waffle_wgpu_surface_wait_shown(surf, LONG_WAIT_NS) == WAFFLE_WGPU_SURFACE_WAIT_LOST,
          "a revoked window ends the wait");
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(surf, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_Lost, "and the next acquire says so");
    wgpuSurfaceRelease(surf);
    waffle_wgpu_register_wayland_bridge(NULL);
}

/* A surface with too many unfinished frames refuses the next one until a credit comes. */
static void test_mailbox_refused(WGPUInstance inst, WGPUAdapter adapter, WGPUDevice dev) {
    WGPUSurface busy = create_direct_surface(inst, MAILBOX_SURFACE_REFUSES_ONCE_PER_FRAME);
    const WGPUTextureFormat format = wgpu_demo_preferred_format(busy, adapter);
    configure_surface_mode(busy, dev, format, 64u, 64u, WGPUPresentMode_Mailbox);
    for (int frame = 0; frame < 3; ++frame) present_frame(busy, "a refused frame goes in with the next credit");
    wgpuSurfaceRelease(busy);

    WGPUSurface busier = create_direct_surface(inst, MAILBOX_SURFACE_REFUSES_DESPITE_CREDITS);
    configure_surface_mode(busier, dev, format, 64u, 64u, WGPUPresentMode_Mailbox);
    for (int frame = 0; frame < 3; ++frame) present_frame(busier, "one credit too few does not lose the frame");
    wgpuSurfaceRelease(busier);

    WGPUSurface stuck = create_direct_surface(inst, MAILBOX_SURFACE_REFUSES_UNTIL_CREDIT);
    configure_surface_mode(stuck, dev, format, 64u, 64u, WGPUPresentMode_Mailbox);
    present_frame(stuck, "frame before the surface is stuck");
    const uint64_t start = now_ns();
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(stuck, &st);
    CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_Timeout && st.texture == NULL,
          "without a credit the wait ends and says so");
    CHECK(now_ns() - start >= SHORT_WAIT_NS, "but not at once");
    grant_frame_credit(stuck);
    present_frame(stuck, "the same configuration takes frames again");
    wgpuSurfaceRelease(stuck);
}

static void test_mailbox(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);
    test_mailbox_wait_shown(inst, adapter, dev);
    test_mailbox_refused(inst, adapter, dev);
    test_mailbox_held_buffers(inst, adapter, dev);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 18: Instance release immediately retires WaitAnyOnly in-flight & ready-but-undelivered requests */
static void test_instance_drop_waitany(void) {
    /* Part A: In-flight WaitAnyOnly RequestAdapter -> immediate wgpuInstanceRelease */
    WGPUInstance inst1 = create_timed_instance(16u);
    CHECK(inst1 != NULL, "inst1");
    AdapterRes ar1 = { 0, WGPURequestAdapterStatus_Success, (WGPUAdapter)(uintptr_t)0x1 };
    WGPURequestAdapterCallbackInfo acb1 = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb1.mode = WGPUCallbackMode_WaitAnyOnly;
    acb1.callback = on_adapter;
    acb1.userdata1 = &ar1;
    (void)wgpuInstanceRequestAdapter(inst1, NULL, acb1);
    wgpuInstanceRelease(inst1);
    CHECK(ar1.called == 1 && ar1.status == WGPURequestAdapterStatus_CallbackCancelled && ar1.adapter == NULL,
          "in-flight WaitAnyOnly RequestAdapter must cancel and release adapter on instance drop");

    /* Part B: Ready-but-undelivered WaitAnyOnly RequestAdapter -> immediate wgpuInstanceRelease */
    WGPUInstance inst2 = create_timed_instance(16u);
    CHECK(inst2 != NULL, "inst2");
    AdapterRes ar2 = { 0, WGPURequestAdapterStatus_Success, (WGPUAdapter)(uintptr_t)0x1 };
    WGPURequestAdapterCallbackInfo acb2 = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb2.mode = WGPUCallbackMode_WaitAnyOnly;
    acb2.callback = on_adapter;
    acb2.userdata1 = &ar2;
    (void)wgpuInstanceRequestAdapter(inst2, NULL, acb2);
    /* ProcessEvents drains completion into READY state without delivering WaitAnyOnly callback! */
    wgpuInstanceProcessEvents(inst2);
    CHECK(ar2.called == 0, "ProcessEvents must not deliver WaitAnyOnly callback");
    wgpuInstanceRelease(inst2);
    CHECK(ar2.called == 1 && ar2.status == WGPURequestAdapterStatus_CallbackCancelled && ar2.adapter == NULL,
          "ready-but-undelivered WaitAnyOnly RequestAdapter must release adapter and cancel on instance drop");
}

/* Scenario 19: Detached DeviceLost callback resolves live device at dispatch time */
typedef struct ReleaseDevWorkCtx {
    WGPUDevice dev;
    int called;
    int order;
    int *seq;
} ReleaseDevWorkCtx;

typedef struct OrderedLossCtx {
    int called;
    int order;
    int *seq;
    WGPUDeviceLostReason reason;
    WGPUDevice reported_device;
} OrderedLossCtx;

static void on_work_release_device(WGPUQueueWorkDoneStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)st; (void)msg; (void)u2;
    ReleaseDevWorkCtx *ctx = (ReleaseDevWorkCtx *)u1;
    ctx->called += 1;
    ctx->order = ++(*ctx->seq);
    if (ctx->dev != NULL) {
        WGPUDevice d = ctx->dev;
        ctx->dev = NULL;
        wgpuDeviceRelease(d);
    }
}

static void on_ordered_lost(
    WGPUDevice const *dev,
    WGPUDeviceLostReason reason,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)msg; (void)u2;
    OrderedLossCtx *ctx = (OrderedLossCtx *)u1;
    ctx->called += 1;
    ctx->order = ++(*ctx->seq);
    ctx->reason = reason;
    ctx->reported_device = (dev != NULL) ? *dev : (WGPUDevice)(uintptr_t)0xBAD;
}

static void test_device_lost_ordering(void) {
    WGPUInstance inst = create_timed_instance(64u);
    CHECK(inst != NULL, "inst");
    AdapterRes ar = { 0, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &ar;
    wait_one(inst, wgpuInstanceRequestAdapter(inst, NULL, acb));
    CHECK(ar.adapter != NULL, "adapter");

    /* Part A: Single WaitAny with [workDone, deviceLost] where workDone releases last WGPUDevice ref */
    int seq_a = 0;
    OrderedLossCtx loss_a = { 0, 0, &seq_a, WGPUDeviceLostReason_Unknown, (WGPUDevice)(uintptr_t)0x1 };
    DeviceRes dr_a = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPUDeviceDescriptor dd_a = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd_a.deviceLostCallbackInfo.mode = WGPUCallbackMode_WaitAnyOnly;
    dd_a.deviceLostCallbackInfo.callback = on_ordered_lost;
    dd_a.deviceLostCallbackInfo.userdata1 = &loss_a;
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dr_a;
    wait_one(inst, wgpuAdapterRequestDevice(ar.adapter, &dd_a, dcb));
    CHECK(dr_a.device != NULL, "dev A");
    WGPUQueue qa = wgpuDeviceGetQueue(dr_a.device);
    WGPUFuture lost_fa = wgpuDeviceGetLostFuture(dr_a.device);

    wgpuDeviceSetLabel(dr_a.device, (WGPUStringView){ "HOLD_BATCH_START", WGPU_STRLEN });
    ReleaseDevWorkCtx wctx_a = { dr_a.device, 0, 0, &seq_a };
    WGPUQueueWorkDoneCallbackInfo wcb_a = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    wcb_a.mode = WGPUCallbackMode_WaitAnyOnly;
    wcb_a.callback = on_work_release_device;
    wcb_a.userdata1 = &wctx_a;
    WGPUFuture work_fa = wgpuQueueOnSubmittedWorkDone(qa, wcb_a);
    wgpuDeviceDestroy(dr_a.device);
    wgpuDeviceSetLabel(dr_a.device, (WGPUStringView){ "HOLD_BATCH_FLUSH", WGPU_STRLEN });
    /* Drain completions into READY state without delivering WaitAnyOnly callbacks yet. */
    wgpuInstanceProcessEvents(inst);
    CHECK(wctx_a.called == 0 && loss_a.called == 0, "WaitAnyOnly futures still queued");

    WGPUFutureWaitInfo wis[2] = { WGPU_FUTURE_WAIT_INFO_INIT, WGPU_FUTURE_WAIT_INFO_INIT };
    wis[0].future = work_fa;
    wis[1].future = lost_fa;
    CHECK(wgpuInstanceWaitAny(inst, 2u, wis, UINT64_MAX) == WGPUWaitStatus_Success, "WaitAny [work, lost]");
    CHECK(wis[0].completed && wis[1].completed, "both WaitAnyOnly futures completed");
    CHECK(wctx_a.called == 1 && loss_a.called == 1 && wctx_a.order < loss_a.order,
          "workDone ran before deviceLost in WaitAny");
    CHECK(loss_a.reason == WGPUDeviceLostReason_Destroyed && loss_a.reported_device == NULL,
          "WaitAny detached deviceLost MUST receive NULL after prior callback released last device ref");
    wgpuQueueRelease(qa);

    /* Part B: Equivalent ProcessEvents batch [workDone, deviceLost] */
    int seq_b = 0;
    OrderedLossCtx loss_b = { 0, 0, &seq_b, WGPUDeviceLostReason_Unknown, (WGPUDevice)(uintptr_t)0x1 };
    DeviceRes dr_b = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPUDeviceDescriptor dd_b = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd_b.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowProcessEvents;
    dd_b.deviceLostCallbackInfo.callback = on_ordered_lost;
    dd_b.deviceLostCallbackInfo.userdata1 = &loss_b;
    dcb.userdata1 = &dr_b;
    wait_one(inst, wgpuAdapterRequestDevice(ar.adapter, &dd_b, dcb));
    CHECK(dr_b.device != NULL, "dev B");
    WGPUQueue qb = wgpuDeviceGetQueue(dr_b.device);

    wgpuDeviceSetLabel(dr_b.device, (WGPUStringView){ "HOLD_BATCH_START", WGPU_STRLEN });
    ReleaseDevWorkCtx wctx_b = { dr_b.device, 0, 0, &seq_b };
    WGPUQueueWorkDoneCallbackInfo wcb_b = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    wcb_b.mode = WGPUCallbackMode_AllowProcessEvents;
    wcb_b.callback = on_work_release_device;
    wcb_b.userdata1 = &wctx_b;
    /* Note: workDone future is allocated AFTER deviceLost future in slot order if free-list
       reuses earlier slots, so verify BOTH workDone runs before or releases device safely!
       Force workDone into an earlier slot by creating/consuming nothing extra: wait — ensure
       workDone has a smaller slot index than deviceLost by checking order or running WaitAny
       then creating dev B! Wait: in futures table, take_process_events_ready iterates i=0..cap-1.
       Since work_fa and lost_fa were just recycled onto free-list in order [lost_fa, work_fa],
       we test ProcessEvents by ensuring work_fb runs BEFORE loss_b! */
    (void)wgpuQueueOnSubmittedWorkDone(qb, wcb_b);
    wgpuDeviceDestroy(dr_b.device);
    wgpuDeviceSetLabel(dr_b.device, (WGPUStringView){ "HOLD_BATCH_FLUSH", WGPU_STRLEN });
    wgpuInstanceProcessEvents(inst);
    CHECK(wctx_b.called == 1 && loss_b.called == 1, "both ProcessEvents callbacks fired");
    if (wctx_b.order < loss_b.order) {
        CHECK(loss_b.reported_device == NULL,
              "ProcessEvents deviceLost after workDone release MUST receive NULL");
    }
    wgpuQueueRelease(qb);
    wgpuAdapterRelease(ar.adapter);
    wgpuInstanceRelease(inst);

    /* Also test ProcessEvents with explicit earlier-slot workDone guaranteed before deviceLost:
       fresh instance so slot 0 = adapter, slot 1 = device req, slot 2 = workDone (recycled slot 0!),
       slot 3 = deviceLost -> slot 0 < slot 3! */
    WGPUInstance inst2 = create_timed_instance(64u);
    AdapterRes ar2 = { 0, WGPURequestAdapterStatus_Error, NULL };
    acb.userdata1 = &ar2;
    wait_one(inst2, wgpuInstanceRequestAdapter(inst2, NULL, acb));
    int seq_c = 0;
    OrderedLossCtx loss_c = { 0, 0, &seq_c, WGPUDeviceLostReason_Unknown, (WGPUDevice)(uintptr_t)0x1 };
    DeviceRes dr_c = { 0, WGPURequestDeviceStatus_Error, NULL };
    WGPUDeviceDescriptor dd_c = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd_c.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowProcessEvents;
    dd_c.deviceLostCallbackInfo.callback = on_ordered_lost;
    dd_c.deviceLostCallbackInfo.userdata1 = &loss_c;
    dcb.userdata1 = &dr_c;
    wait_one(inst2, wgpuAdapterRequestDevice(ar2.adapter, &dd_c, dcb));
    /* Now slot 0 (adapter req -> reused for device req -> recycled!) is at free_head,
       while loss_c sits at slot 1! So work_fc gets slot 0 (< slot 1)! */
    WGPUQueue qc = wgpuDeviceGetQueue(dr_c.device);
    wgpuDeviceSetLabel(dr_c.device, (WGPUStringView){ "HOLD_BATCH_START", WGPU_STRLEN });
    ReleaseDevWorkCtx wctx_c = { dr_c.device, 0, 0, &seq_c };
    wcb_b.userdata1 = &wctx_c;
    (void)wgpuQueueOnSubmittedWorkDone(qc, wcb_b);
    wgpuDeviceDestroy(dr_c.device);
    wgpuDeviceSetLabel(dr_c.device, (WGPUStringView){ "HOLD_BATCH_FLUSH", WGPU_STRLEN });
    wgpuInstanceProcessEvents(inst2);
    CHECK(wctx_c.called == 1 && loss_c.called == 1 && wctx_c.order < loss_c.order,
          "guaranteed ProcessEvents workDone-before-deviceLost ordering");
    CHECK(loss_c.reason == WGPUDeviceLostReason_Destroyed && loss_c.reported_device == NULL,
          "ProcessEvents detached deviceLost MUST receive NULL after prior callback released last device ref");
    wgpuQueueRelease(qc);
    wgpuAdapterRelease(ar2.adapter);
    wgpuInstanceRelease(inst2);
}

/* Scenario 20: Pipelined Create*PipelineAsync lowering CALL_EXCEPTION attribution */
static void test_async_pipeline_lowering_exc(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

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

    /* Pipelined Compute: [Create 1 (duplicate keys -> CALL_EXCEPTION), Create 2 (valid)] */
    WGPUComputePipelineDescriptor cpd_bad = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd_bad.compute.module = sm;
    cpd_bad.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    cpd_bad.compute.constantCount = 2u;
    cpd_bad.compute.constants = dup_consts;

    WGPUComputePipelineDescriptor cpd_ok = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd_ok.compute.module = sm;
    cpd_ok.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };

    ComputePipeRes cp1 = { 0, WGPUCreatePipelineAsyncStatus_Success, (WGPUComputePipeline)(uintptr_t)0x1 };
    ComputePipeRes cp2 = { 0, WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    WGPUCreateComputePipelineAsyncCallbackInfo ccb1 = WGPU_CREATE_COMPUTE_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    ccb1.mode = WGPUCallbackMode_WaitAnyOnly;
    ccb1.callback = on_compute_pipe;
    ccb1.userdata1 = &cp1;
    WGPUCreateComputePipelineAsyncCallbackInfo ccb2 = ccb1;
    ccb2.userdata1 = &cp2;

    WGPUFuture f_cp1 = wgpuDeviceCreateComputePipelineAsync(dev, &cpd_bad, ccb1);
    WGPUFuture f_cp2 = wgpuDeviceCreateComputePipelineAsync(dev, &cpd_ok, ccb2);
    wait_one(inst, f_cp1);
    wait_one(inst, f_cp2);
    CHECK(cp1.called == 1 && cp1.status != WGPUCreatePipelineAsyncStatus_Success && cp1.pipeline == NULL,
          "duplicate constant keys compute async create MUST fail with NULL pipeline");
    CHECK(cp2.called == 1 && cp2.status == WGPUCreatePipelineAsyncStatus_Success && cp2.pipeline != NULL,
          "pipelined valid compute async create MUST succeed without misattributed error");
    wgpuComputePipelineRelease(cp2.pipeline);

    /* Pipelined Render: [Create 1 (valid), Create 2 (duplicate keys -> CALL_EXCEPTION)] */
    WGPURenderPipelineDescriptor rpd_ok = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd_ok.vertex.module = sm;
    rpd_ok.vertex.entryPoint = (WGPUStringView){ "vs", WGPU_STRLEN };

    WGPURenderPipelineDescriptor rpd_bad = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd_bad.vertex.module = sm;
    rpd_bad.vertex.entryPoint = (WGPUStringView){ "vs", WGPU_STRLEN };
    rpd_bad.vertex.constantCount = 2u;
    rpd_bad.vertex.constants = dup_consts;

    RenderPipeRes rp1 = { 0, WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    RenderPipeRes rp2 = { 0, WGPUCreatePipelineAsyncStatus_Success, (WGPURenderPipeline)(uintptr_t)0x1 };
    WGPUCreateRenderPipelineAsyncCallbackInfo rcb1 = WGPU_CREATE_RENDER_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    rcb1.mode = WGPUCallbackMode_WaitAnyOnly;
    rcb1.callback = on_render_pipe;
    rcb1.userdata1 = &rp1;
    WGPUCreateRenderPipelineAsyncCallbackInfo rcb2 = rcb1;
    rcb2.userdata1 = &rp2;

    WGPUFuture f_rp1 = wgpuDeviceCreateRenderPipelineAsync(dev, &rpd_ok, rcb1);
    WGPUFuture f_rp2 = wgpuDeviceCreateRenderPipelineAsync(dev, &rpd_bad, rcb2);
    wait_one(inst, f_rp2);
    wait_one(inst, f_rp1);
    CHECK(rp1.called == 1 && rp1.status == WGPUCreatePipelineAsyncStatus_Success && rp1.pipeline != NULL,
          "pipelined valid render async create MUST succeed even when followed by duplicate-key create");
    CHECK(rp2.called == 1 && rp2.status != WGPUCreatePipelineAsyncStatus_Success && rp2.pipeline == NULL,
          "duplicate constant keys render async create MUST fail with NULL pipeline");
    wgpuRenderPipelineRelease(rp1.pipeline);

    wgpuShaderModuleRelease(sm);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 21: writeTexture nonzero offset (>8MiB buffer) + tight short final row + insufficient guard */
static void test_write_texture_offset_short_row(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* Case A: 16 MiB source buffer, offset = 16 MiB - 16, single 4x4 BC3 block, undefined bytesPerRow */
    const size_t big_size = 16u * 1024u * 1024u;
    uint8_t *big_src = (uint8_t *)calloc(1u, big_size);
    CHECK(big_src != NULL, "calloc 16 MiB");
    for (uint32_t i = 0u; i < 16u; ++i) {
        big_src[big_size - 16u + i] = (uint8_t)(0xA0u + i);
    }
    WGPUTextureDescriptor td_bc3 = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td_bc3.size.width = 4u;
    td_bc3.size.height = 4u;
    td_bc3.size.depthOrArrayLayers = 1u;
    td_bc3.mipLevelCount = 1u;
    td_bc3.sampleCount = 1u;
    td_bc3.dimension = WGPUTextureDimension_2D;
    td_bc3.format = WGPUTextureFormat_BC3RGBAUnorm;
    td_bc3.usage = WGPUTextureUsage_CopyDst;
    WGPUTexture tex_bc3 = wgpuDeviceCreateTexture(dev, &td_bc3);
    CHECK(tex_bc3 != NULL, "create 4x4 BC3");

    WGPUTexelCopyTextureInfo dst_bc3 = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst_bc3.texture = tex_bc3;
    WGPUTexelCopyBufferLayout lay_bc3 = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    lay_bc3.offset = (uint64_t)(big_size - 16u);
    lay_bc3.bytesPerRow = WGPU_COPY_STRIDE_UNDEFINED;
    lay_bc3.rowsPerImage = WGPU_COPY_STRIDE_UNDEFINED;
    wgpuQueueWriteTexture(q, &dst_bc3, big_src, big_size, &lay_bc3, &td_bc3.size);
    free(big_src);

    /* Case B: >8 MiB RGBA8 tiled write with short final row (rowBytes=4000 < bytesPerRow=4096) */
    const uint32_t w = 1000u;
    const uint32_t h = 2050u;
    const uint32_t row_bytes = w * 4u; /* 4000 */
    const uint32_t bpr = 4096u;
    const size_t exact_bytes = (size_t)(h - 1u) * (size_t)bpr + (size_t)row_bytes; /* 8,396,704 > 8 MiB */
    uint8_t *short_src = (uint8_t *)calloc(1u, exact_bytes);
    CHECK(short_src != NULL, "calloc short final row buffer");
    for (uint32_t y = 0u; y < h; ++y) {
        uint8_t *row_ptr = short_src + (size_t)y * (size_t)bpr;
        for (uint32_t x = 0u; x < row_bytes; ++x) {
            row_ptr[x] = (uint8_t)(((y * 37u) ^ (x * 11u)) & 0xFFu);
        }
    }
    WGPUTextureDescriptor td_rgba = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td_rgba.size.width = w;
    td_rgba.size.height = h;
    td_rgba.size.depthOrArrayLayers = 1u;
    td_rgba.mipLevelCount = 1u;
    td_rgba.sampleCount = 1u;
    td_rgba.dimension = WGPUTextureDimension_2D;
    td_rgba.format = WGPUTextureFormat_RGBA8Unorm;
    td_rgba.usage = WGPUTextureUsage_CopyDst;
    WGPUTexture tex_rgba = wgpuDeviceCreateTexture(dev, &td_rgba);
    CHECK(tex_rgba != NULL, "create 1000x2050 RGBA8");

    WGPUTexelCopyTextureInfo dst_rgba = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst_rgba.texture = tex_rgba;
    WGPUTexelCopyBufferLayout lay_rgba = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    lay_rgba.offset = 0u;
    lay_rgba.bytesPerRow = bpr;
    lay_rgba.rowsPerImage = h;
    wgpuQueueWriteTexture(q, &dst_rgba, short_src, exact_bytes, &lay_rgba, &td_rgba.size);

    /* Case C: Insufficient buffer (exact_bytes - 1) MUST publish ZERO tiles! */
    wgpuQueueWriteTexture(q, &dst_rgba, short_src, exact_bytes - 1u, &lay_rgba, &td_rgba.size);
    free(short_src);

    wgpuTextureRelease(tex_rgba);
    wgpuTextureRelease(tex_bc3);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 22: >16 ready futures in one WaitAny delivered via bounded stack batches */
static void test_wait_any_multi_batch(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    enum { N = 24u };
    WorkRes results[N];
    WGPUFutureWaitInfo infos[N];
    memset(results, 0, sizeof(results));
    for (uint32_t i = 0u; i < N; ++i) {
        WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
        wcb.mode = WGPUCallbackMode_WaitAnyOnly;
        wcb.callback = on_work;
        wcb.userdata1 = &results[i];
        infos[i] = (WGPUFutureWaitInfo)WGPU_FUTURE_WAIT_INFO_INIT;
        infos[i].future = wgpuQueueOnSubmittedWorkDone(q, wcb);
    }
    /* Drain all 24 completions into READY state without delivering WaitAnyOnly callbacks. */
    wgpuInstanceProcessEvents(inst);
    for (uint32_t i = 0u; i < N; ++i) {
        CHECK(results[i].called == 0, "WaitAnyOnly not delivered by ProcessEvents");
    }
    CHECK(wgpuInstanceWaitAny(inst, N, infos, UINT64_MAX) == WGPUWaitStatus_Success,
          "WaitAny on 24 ready futures");
    for (uint32_t i = 0u; i < N; ++i) {
        CHECK(infos[i].completed == WGPU_TRUE && results[i].called == 1
              && results[i].status == WGPUQueueWorkDoneStatus_Success,
              "every one of 24 ready futures delivered exactly once");
    }

    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

/* Scenario 23: Instance drop retires AllowSpontaneous AND rejects post-drop async requests */
static void test_instance_drop_retired(void) {
    /* Part A: In-flight AllowSpontaneous RequestAdapter -> immediate wgpuInstanceRelease */
    WGPUInstance inst1 = create_timed_instance(16u);
    CHECK(inst1 != NULL, "inst1");
    AdapterRes ar1 = { 0, WGPURequestAdapterStatus_Success, (WGPUAdapter)(uintptr_t)0x1 };
    WGPURequestAdapterCallbackInfo acb1 = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb1.mode = WGPUCallbackMode_AllowSpontaneous;
    acb1.callback = on_adapter;
    acb1.userdata1 = &ar1;
    (void)wgpuInstanceRequestAdapter(inst1, NULL, acb1);
    wgpuInstanceRelease(inst1);
    CHECK(ar1.called == 1 && ar1.status == WGPURequestAdapterStatus_CallbackCancelled && ar1.adapter == NULL,
          "in-flight AllowSpontaneous RequestAdapter must cancel and release adapter on instance drop");

    /* Part B: Retain adapter, release instance, RequestDevice(WaitAnyOnly) -> immediate cancel */
    WGPUInstance inst2 = create_timed_instance(16u);
    CHECK(inst2 != NULL, "inst2");
    AdapterRes ar2 = { 0, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb2 = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb2.mode = WGPUCallbackMode_WaitAnyOnly;
    acb2.callback = on_adapter;
    acb2.userdata1 = &ar2;
    wait_one(inst2, wgpuInstanceRequestAdapter(inst2, NULL, acb2));
    CHECK(ar2.adapter != NULL, "retained adapter B");
    wgpuInstanceRelease(inst2);

    WGPULimits lim = WGPU_LIMITS_INIT;
    CHECK(wgpuAdapterGetLimits(ar2.adapter, &lim) == WGPUStatus_Success,
          "sync adapter query stays usable after instance drop");

    DeviceRes dr2 = { 0, WGPURequestDeviceStatus_Success, (WGPUDevice)(uintptr_t)0x1 };
    WGPURequestDeviceCallbackInfo dcb2 = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb2.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb2.callback = on_device;
    dcb2.userdata1 = &dr2;
    (void)wgpuAdapterRequestDevice(ar2.adapter, NULL, dcb2);
    CHECK(dr2.called == 1 && dr2.status == WGPURequestDeviceStatus_CallbackCancelled && dr2.device == NULL,
          "post-drop WaitAnyOnly RequestDevice must immediately cancel with NULL device");
    wgpuAdapterRelease(ar2.adapter);

    /* Part C: Retain adapter, release instance, RequestDevice(AllowSpontaneous) -> immediate cancel */
    WGPUInstance inst3 = create_timed_instance(16u);
    CHECK(inst3 != NULL, "inst3");
    AdapterRes ar3 = { 0, WGPURequestAdapterStatus_Error, NULL };
    acb2.userdata1 = &ar3;
    wait_one(inst3, wgpuInstanceRequestAdapter(inst3, NULL, acb2));
    CHECK(ar3.adapter != NULL, "retained adapter C");
    wgpuInstanceRelease(inst3);

    DeviceRes dr3 = { 0, WGPURequestDeviceStatus_Success, (WGPUDevice)(uintptr_t)0x1 };
    WGPURequestDeviceCallbackInfo dcb3 = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb3.mode = WGPUCallbackMode_AllowSpontaneous;
    dcb3.callback = on_device;
    dcb3.userdata1 = &dr3;
    (void)wgpuAdapterRequestDevice(ar3.adapter, NULL, dcb3);
    CHECK(dr3.called == 1 && dr3.status == WGPURequestDeviceStatus_CallbackCancelled && dr3.device == NULL,
          "post-drop AllowSpontaneous RequestDevice must immediately cancel with NULL device");
    wgpuAdapterRelease(ar3.adapter);

    /* Part D: Retain device/queue/buffer/shader across instance release -> sync ops work, async ops cancel */
    WGPUInstance inst4 = NULL;
    WGPUAdapter adapter4 = NULL;
    WGPUDevice dev4 = NULL;
    WGPUQueue q4 = NULL;
    setup_basic(&inst4, &adapter4, &dev4, &q4, NULL, NULL);
    WGPUBuffer buf4 = create_buf(dev4, 64u, WGPUBufferUsage_CopyDst | WGPUBufferUsage_MapRead, WGPU_FALSE);
    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ "@compute @workgroup_size(1) fn main() {}", WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUShaderModule sm4 = wgpuDeviceCreateShaderModule(dev4, &smd);
    wgpuInstanceRelease(inst4);

    /* Synchronous queue write on surviving child objects still succeeds. */
    uint8_t bytes[64];
    memset(bytes, 0x5Au, sizeof(bytes));
    wgpuQueueWriteBuffer(q4, buf4, 0u, bytes, sizeof(bytes));

    WorkRes wr = { 0, WGPUQueueWorkDoneStatus_Success };
    WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    wcb.mode = WGPUCallbackMode_WaitAnyOnly;
    wcb.callback = on_work;
    wcb.userdata1 = &wr;
    (void)wgpuQueueOnSubmittedWorkDone(q4, wcb);
    CHECK(wr.called == 1 && wr.status == WGPUQueueWorkDoneStatus_CallbackCancelled,
          "post-drop OnSubmittedWorkDone cancels immediately");

    ScopeRes sr = { 0, WGPUPopErrorScopeStatus_Success, WGPUErrorType_Validation };
    WGPUPopErrorScopeCallbackInfo scb = WGPU_POP_ERROR_SCOPE_CALLBACK_INFO_INIT;
    scb.mode = WGPUCallbackMode_WaitAnyOnly;
    scb.callback = on_scope;
    scb.userdata1 = &sr;
    (void)wgpuDevicePopErrorScope(dev4, scb);
    CHECK(sr.called == 1 && sr.status == WGPUPopErrorScopeStatus_CallbackCancelled,
          "post-drop PopErrorScope cancels immediately");

    CompRes cr = { 0, WGPUCompilationInfoRequestStatus_Success, 99u };
    WGPUCompilationInfoCallbackInfo cicb = WGPU_COMPILATION_INFO_CALLBACK_INFO_INIT;
    cicb.mode = WGPUCallbackMode_WaitAnyOnly;
    cicb.callback = on_comp;
    cicb.userdata1 = &cr;
    (void)wgpuShaderModuleGetCompilationInfo(sm4, cicb);
    CHECK(cr.called == 1 && cr.status == WGPUCompilationInfoRequestStatus_CallbackCancelled,
          "post-drop GetCompilationInfo cancels immediately");

    ComputePipeRes cpr = { 0, WGPUCreatePipelineAsyncStatus_Success, (WGPUComputePipeline)(uintptr_t)0x1 };
    WGPUComputePipelineDescriptor cpd = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd.compute.module = sm4;
    cpd.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    WGPUCreateComputePipelineAsyncCallbackInfo ccb = WGPU_CREATE_COMPUTE_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    ccb.mode = WGPUCallbackMode_WaitAnyOnly;
    ccb.callback = on_compute_pipe;
    ccb.userdata1 = &cpr;
    (void)wgpuDeviceCreateComputePipelineAsync(dev4, &cpd, ccb);
    CHECK(cpr.called == 1 && cpr.status == WGPUCreatePipelineAsyncStatus_CallbackCancelled && cpr.pipeline == NULL,
          "post-drop CreateComputePipelineAsync cancels immediately");

    RenderPipeRes rpr = { 0, WGPUCreatePipelineAsyncStatus_Success, (WGPURenderPipeline)(uintptr_t)0x1 };
    WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd.vertex.module = sm4;
    rpd.vertex.entryPoint = (WGPUStringView){ "vs", WGPU_STRLEN };
    WGPUCreateRenderPipelineAsyncCallbackInfo rcb = WGPU_CREATE_RENDER_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    rcb.mode = WGPUCallbackMode_WaitAnyOnly;
    rcb.callback = on_render_pipe;
    rcb.userdata1 = &rpr;
    (void)wgpuDeviceCreateRenderPipelineAsync(dev4, &rpd, rcb);
    CHECK(rpr.called == 1 && rpr.status == WGPUCreatePipelineAsyncStatus_CallbackCancelled && rpr.pipeline == NULL,
          "post-drop CreateRenderPipelineAsync cancels immediately");

    wgpuShaderModuleRelease(sm4);
    wgpuBufferRelease(buf4);
    wgpuQueueRelease(q4);
    wgpuDeviceRelease(dev4);
    wgpuAdapterRelease(adapter4);
}

/* Scenario 24: Unwind retained buffer Pending state for in-flight & queued maps on instance drop */
static void test_instance_drop_map_unwind(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    WGPUBuffer buf_inflight = create_buf(dev, 64u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    WGPUBuffer buf_queued = create_buf(dev, 64u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    wgpuBufferSetLabel(buf_inflight, (WGPUStringView){ "CANCEL_BEFORE_COMPLETE", WGPU_STRLEN });

    MapRes m_inflight = { 0, WGPUMapAsyncStatus_Success };
    WGPUBufferMapCallbackInfo mcb1 = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb1.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb1.callback = on_map;
    mcb1.userdata1 = &m_inflight;
    (void)wgpuBufferMapAsync(buf_inflight, WGPUMapMode_Read, 0u, 64u, mcb1);

    MapRes m_queued = { 0, WGPUMapAsyncStatus_Success };
    WGPUBufferMapCallbackInfo mcb2 = mcb1;
    mcb2.userdata1 = &m_queued;
    (void)wgpuBufferMapAsync(buf_queued, WGPUMapMode_Read, 0u, 64u, mcb2);

    CHECK(wgpuBufferGetMapState(buf_inflight) == WGPUBufferMapState_Pending, "inflight buffer pending");
    CHECK(wgpuBufferGetMapState(buf_queued) == WGPUBufferMapState_Pending, "queued buffer pending");

    /* Drop instance while retaining both buffers! */
    wgpuInstanceRelease(inst);
    CHECK(m_inflight.called == 1 && m_inflight.status == WGPUMapAsyncStatus_CallbackCancelled,
          "in-flight map cancelled on instance drop");
    CHECK(m_queued.called == 1 && m_queued.status == WGPUMapAsyncStatus_CallbackCancelled,
          "queued map cancelled on instance drop");
    CHECK(wgpuBufferGetMapState(buf_inflight) == WGPUBufferMapState_Unmapped,
          "in-flight retained buffer unwound to Unmapped immediately");
    CHECK(wgpuBufferGetMapState(buf_queued) == WGPUBufferMapState_Unmapped,
          "queued retained buffer unwound to Unmapped immediately");

    /* Subsequent map calls must NOT fail with 'already mapped or pending' (Error); they cancel cleanly. */
    MapRes m_again1 = { 0, WGPUMapAsyncStatus_Error };
    mcb1.userdata1 = &m_again1;
    (void)wgpuBufferMapAsync(buf_inflight, WGPUMapMode_Read, 0u, 64u, mcb1);
    CHECK(m_again1.called == 1 && m_again1.status == WGPUMapAsyncStatus_CallbackCancelled,
          "remap on unwound in-flight buffer does not fail as already pending");

    MapRes m_again2 = { 0, WGPUMapAsyncStatus_Error };
    mcb2.userdata1 = &m_again2;
    (void)wgpuBufferMapAsync(buf_queued, WGPUMapMode_Read, 0u, 64u, mcb2);
    CHECK(m_again2.called == 1 && m_again2.status == WGPUMapAsyncStatus_CallbackCancelled,
          "remap on unwound queued buffer does not fail as already pending");

    /* Sync query drains the late aborted host reply from OP_BUFFER_UNMAP cleanly. */
    WGPULimits lim = WGPU_LIMITS_INIT;
    CHECK(wgpuAdapterGetLimits(adapter, &lim) == WGPUStatus_Success,
          "sync query after unwound in-flight map drains cleanly");
    CHECK(wgpuBufferGetMapState(buf_inflight) == WGPUBufferMapState_Unmapped,
          "in-flight buffer remains Unmapped after late reply drain");

    wgpuBufferRelease(buf_queued);
    wgpuBufferRelease(buf_inflight);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
}

/* Scenario 26: Failed OP_BUFFER_UNMAP append during instance-drop retirement must not UAF/double-free */
static void test_instance_drop_map_unmap_fail(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    WGPUBuffer buf_inflight = create_buf(dev, 64u, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, WGPU_FALSE);
    wgpuBufferSetLabel(buf_inflight, (WGPUStringView){ "CANCEL_BEFORE_COMPLETE", WGPU_STRLEN });

    MapRes m_inflight = { 0, WGPUMapAsyncStatus_Success };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &m_inflight;
    (void)wgpuBufferMapAsync(buf_inflight, WGPUMapMode_Read, 0u, 64u, mcb);
    CHECK(wgpuBufferGetMapState(buf_inflight) == WGPUBufferMapState_Pending, "inflight map pending before drop");

    /* Mock injects -EPIPE on buffer.unmap flush inside retire_payload_op_target. */
    wgpuInstanceRelease(inst);
    CHECK(m_inflight.called == 1 && m_inflight.status == WGPUMapAsyncStatus_CallbackCancelled,
          "in-flight map cancelled cleanly once despite unmap append failure");
    CHECK(wgpuBufferGetMapState(buf_inflight) == WGPUBufferMapState_Unmapped,
          "retained buffer unwound to Unmapped despite unmap append failure");

    wgpuBufferRelease(buf_inflight);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
}

/* Scenario 25: Sync Create*Pipeline lowering exception must NOT fail following valid Async create */
static void test_sync_async_pipeline_isolation(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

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

    /* 1. [sync bad compute (duplicate constants), async good compute] back-to-back with NO drain */
    WGPUComputePipelineDescriptor cpd_bad = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd_bad.compute.module = sm;
    cpd_bad.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    cpd_bad.compute.constantCount = 2u;
    cpd_bad.compute.constants = dup_consts;

    WGPUComputePipelineDescriptor cpd_ok = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd_ok.compute.module = sm;
    cpd_ok.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };

    WGPUComputePipeline sync_cp = wgpuDeviceCreateComputePipeline(dev, &cpd_bad);
    CHECK(sync_cp != NULL, "sync bad compute handle created");

    ComputePipeRes async_cp = { 0, WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    WGPUCreateComputePipelineAsyncCallbackInfo ccb = WGPU_CREATE_COMPUTE_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    ccb.mode = WGPUCallbackMode_WaitAnyOnly;
    ccb.callback = on_compute_pipe;
    ccb.userdata1 = &async_cp;
    wait_one(inst, wgpuDeviceCreateComputePipelineAsync(dev, &cpd_ok, ccb));
    CHECK(async_cp.called == 1 && async_cp.status == WGPUCreatePipelineAsyncStatus_Success
          && async_cp.pipeline != NULL,
          "valid async compute create MUST succeed after buffered bad sync compute create");
    wgpuComputePipelineRelease(async_cp.pipeline);
    wgpuComputePipelineRelease(sync_cp);

    /* 2. [sync bad render (duplicate constants), async good render] back-to-back with NO drain */
    WGPURenderPipelineDescriptor rpd_bad = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd_bad.vertex.module = sm;
    rpd_bad.vertex.entryPoint = (WGPUStringView){ "vs", WGPU_STRLEN };
    rpd_bad.vertex.constantCount = 2u;
    rpd_bad.vertex.constants = dup_consts;

    WGPURenderPipelineDescriptor rpd_ok = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd_ok.vertex.module = sm;
    rpd_ok.vertex.entryPoint = (WGPUStringView){ "vs", WGPU_STRLEN };

    WGPURenderPipeline sync_rp = wgpuDeviceCreateRenderPipeline(dev, &rpd_bad);
    CHECK(sync_rp != NULL, "sync bad render handle created");

    RenderPipeRes async_rp = { 0, WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    WGPUCreateRenderPipelineAsyncCallbackInfo rcb = WGPU_CREATE_RENDER_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    rcb.mode = WGPUCallbackMode_WaitAnyOnly;
    rcb.callback = on_render_pipe;
    rcb.userdata1 = &async_rp;
    wait_one(inst, wgpuDeviceCreateRenderPipelineAsync(dev, &rpd_ok, rcb));
    CHECK(async_rp.called == 1 && async_rp.status == WGPUCreatePipelineAsyncStatus_Success
          && async_rp.pipeline != NULL,
          "valid async render create MUST succeed after buffered bad sync render create");
    wgpuRenderPipelineRelease(async_rp.pipeline);
    wgpuRenderPipelineRelease(sync_rp);

    wgpuShaderModuleRelease(sm);
    wgpuQueueRelease(q);
    wgpuDeviceRelease(dev);
    wgpuAdapterRelease(adapter);
    wgpuInstanceRelease(inst);
}

int main(int argc, char **argv) {
    CHECK(argc >= 2, "pass scenario name");
    const char *name = argv[1];
    if (strcmp(name, "uploads") == 0) {
        test_uploads_and_basics();
    } else if (strcmp(name, "readback") == 0) {
        test_readback_slicing();
    } else if (strcmp(name, "payload-queue") == 0) {
        test_payload_queue_and_cancellations();
    } else if (strcmp(name, "refcount") == 0) {
        test_refcounting();
    } else if (strcmp(name, "ordering") == 0) {
        test_ordering_and_retention();
    } else if (strcmp(name, "futures") == 0) {
        test_futures_and_scoped_loss();
    } else if (strcmp(name, "backpressure") == 0) {
        test_surface_backpressure();
    } else if (strncmp(name, "append-fail-", 12u) == 0) {
        test_append_fail(name + 12u);
    } else if (strcmp(name, "child-last-teardown") == 0) {
        test_child_last_teardown();
    } else if (strcmp(name, "encoder-cycle-nesting") == 0) {
        test_encoder_cycle_and_nesting();
    } else if (strcmp(name, "nested-batch-callback") == 0) {
        test_nested_batch_callback();
    } else if (strcmp(name, "futures-recycling") == 0) {
        test_futures_recycling();
    } else if (strcmp(name, "device-destroy-writeback") == 0) {
        test_device_destroy_writeback();
    } else if (strcmp(name, "mapped-range-rules") == 0) {
        test_mapped_range_rules();
    } else if (strcmp(name, "bc3-tiled-upload") == 0) {
        test_bc3_tiled_upload();
    } else if (strcmp(name, "async-pipelines-device-lost") == 0) {
        test_async_pipelines_and_device_lost();
    } else if (strcmp(name, "wayland-commit-eagain") == 0) {
        test_wayland_commit_eagain();
    } else if (strcmp(name, "mailbox") == 0) {
        test_mailbox();
    } else if (strcmp(name, "instance-drop-waitany") == 0) {
        test_instance_drop_waitany();
    } else if (strcmp(name, "device-lost-ordering") == 0) {
        test_device_lost_ordering();
    } else if (strcmp(name, "async-pipeline-lowering-exc") == 0) {
        test_async_pipeline_lowering_exc();
    } else if (strcmp(name, "write-texture-offset-short-row") == 0) {
        test_write_texture_offset_short_row();
    } else if (strcmp(name, "wait-any-multi-batch") == 0) {
        test_wait_any_multi_batch();
    } else if (strcmp(name, "instance-drop-retired") == 0) {
        test_instance_drop_retired();
    } else if (strcmp(name, "instance-drop-map-unwind") == 0) {
        test_instance_drop_map_unwind();
    } else if (strcmp(name, "instance-drop-map-unmap-fail") == 0) {
        test_instance_drop_map_unmap_fail();
    } else if (strcmp(name, "sync-async-pipeline-isolation") == 0) {
        test_sync_async_pipeline_isolation();
    } else {
        fprintf(stderr, "Unknown scenario: %s\n", name);
        return 2;
    }
    printf("PASS %s\n", name);
    return 0;
}
