#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"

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

static void configure_surface(WGPUSurface s, WGPUDevice dev, uint32_t w, uint32_t h) {
    WGPUSurfaceConfiguration cfg = WGPU_SURFACE_CONFIGURATION_INIT;
    cfg.device = dev;
    cfg.format = WGPUTextureFormat_RGBA8Unorm;
    cfg.usage = WGPUTextureUsage_RenderAttachment;
    cfg.width = w;
    cfg.height = h;
    cfg.alphaMode = WGPUCompositeAlphaMode_Opaque;
    cfg.presentMode = WGPUPresentMode_Fifo;
    wgpuSurfaceConfigure(s, &cfg);
}

static void test_surface_backpressure(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* SurfaceCapabilities deferred check */
    WGPUSurface surf_a = create_direct_surface(inst, 101u);
    WGPUSurface surf_b = create_direct_surface(inst, 102u);
    WGPUSurfaceCapabilities caps = WGPU_SURFACE_CAPABILITIES_INIT;
    CHECK(wgpuSurfaceGetCapabilities(surf_a, adapter, &caps) == WGPUStatus_Error, "getCapabilities deferred");
    CHECK(caps.formatCount == 0u, "getCapabilities zero counts");
    wgpuSurfaceCapabilitiesFreeMembers(caps);

    configure_surface(surf_a, dev, 128u, 128u);
    configure_surface(surf_b, dev, 128u, 128u);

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
    configure_surface(surf_a, dev, 256u, 192u);
    CHECK(waffle_wgpu_surface_is_awaiting_credit(surf_a) == WGPU_FALSE, "reconfigure clears awaiting_credit");
    wgpuSurfaceUnconfigure(surf_a);
    configure_surface(surf_a, dev, 256u, 192u);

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

/* Scenario 10: Encoder/pass cycle abandonment >4096 rotations + active_pass nesting validation (P1 #3 + Gap b) */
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

    /* Exceed WAFFLE_WGPU_MAX_HANDLES (4096) with unfinished encoders + passes in multiple release orders! */
    for (uint32_t i = 0u; i < 4200u; ++i) {
        WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(dev, NULL);
        CHECK(enc != NULL, "encoder alloc must not exhaust handle table");
        if ((i & 1u) == 0u) {
            WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
            CHECK(rp != NULL, "render pass alloc must reuse unpublished slots");
            wgpuRenderPassEncoderDraw(rp, 3u, 1u, 0u, 0u);
            wgpuRenderPassEncoderEnd(rp);
            if ((i % 3u) == 0u) {
                /* Release encoder BEFORE pass to test reverse-order cycle teardown! */
                wgpuCommandEncoderRelease(enc);
                wgpuRenderPassEncoderRelease(rp);
            } else {
                wgpuRenderPassEncoderRelease(rp);
                wgpuCommandEncoderRelease(enc);
            }
        } else {
            WGPUComputePassEncoder cp = wgpuCommandEncoderBeginComputePass(enc, NULL);
            CHECK(cp != NULL, "compute pass alloc must reuse unpublished slots");
            wgpuComputePassEncoderEnd(cp);
            wgpuComputePassEncoderRelease(cp);
            wgpuCommandEncoderRelease(enc);
        }
    }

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
    int first_calls = 0;

    for (uint32_t i = 0u; i < 5000u; ++i) {
        if ((i & 1u) == 0u) {
            WorkRes wr = { 0, WGPUQueueWorkDoneStatus_Error };
            WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
            wcb.mode = WGPUCallbackMode_WaitAnyOnly;
            wcb.callback = on_work;
            wcb.userdata1 = &wr;
            WGPUFuture f = wgpuQueueOnSubmittedWorkDone(q, wcb);
            wait_one(inst, f);
            CHECK(wr.called == 1 && wr.status == WGPUQueueWorkDoneStatus_Success, "seq workDone");
            if (i == 0u) { first_f = f; first_calls = wr.called; }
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
    CHECK(first_calls == 1, "first call count");

    /* Repeated WaitAny on already-delivered/recycled IDs returns Success cleanly without double delivery */
    wait_one(inst, first_f);
    wait_one(inst, mid_f);
    wait_one(inst, last_f);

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

    /* 64-bit buffer size > SIZE_MAX with WGPU_WHOLE_MAP_SIZE must fail cleanly before calloc! */
    uint64_t huge_size = ((uint64_t)SIZE_MAX) + UINT64_C(4096);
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
    (void)ws;
    return WAFFLE_WGPU_WAYLAND_REVOKE_NONE;
}

static void mock_wl_destroy(WaffleWgpuWaylandSurface *ws) {
    (void)ws;
}

static const WaffleWgpuWaylandBridge k_mock_wl_bridge = {
    .bind = mock_wl_bind,
    .redeem_and_commit = mock_wl_redeem_and_commit,
    .abandon_ticket = mock_wl_abandon,
    .poll_private_queue = mock_wl_poll,
    .revoke_reason = mock_wl_revoke,
    .destroy = mock_wl_destroy,
};

static WGPUSurface create_mock_wayland_surface(WGPUInstance inst, WGPUDevice dev, int mode) {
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
    configure_surface(surf, dev, 64u, 64u);
    return surf;
}

static void test_wayland_commit_eagain(void) {
    WGPUInstance inst = NULL;
    WGPUAdapter adapter = NULL;
    WGPUDevice dev = NULL;
    WGPUQueue q = NULL;
    setup_basic(&inst, &adapter, &dev, &q, NULL, NULL);

    /* Case 1: EAGAIN flush pending after commit -> NO abandon, present succeeds, ProcessEvents retries flush */
    WGPUSurface s1 = create_mock_wayland_surface(inst, dev, 1);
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
    WGPUSurface s2 = create_mock_wayland_surface(inst, dev, 2);
    wgpuSurfaceGetCurrentTexture(s2, &st);
    wgpuTextureRelease(st.texture);
    CHECK(wgpuSurfacePresent(s2) == WGPUStatus_Error, "error after commit fails present");
    CHECK(g_mock_wl.abandon_calls == 0, "MUST NOT abandon ticket after commit on hard error");
    CHECK(waffle_wgpu_surface_is_present_failed(s2) == WGPU_TRUE, "present_failed set on hard error");
    wgpuSurfaceRelease(s2);

    /* Case 3: Abort BEFORE commit -> abandon_ticket called ONCE */
    WGPUSurface s3 = create_mock_wayland_surface(inst, dev, 3);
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
    } else {
        fprintf(stderr, "Unknown scenario: %s\n", name);
        return 2;
    }
    printf("PASS %s\n", name);
    return 0;
}
