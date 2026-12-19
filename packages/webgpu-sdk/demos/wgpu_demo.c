#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"

#define DEMO_CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "DEMO_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

enum {
    DEMO_TEX_SIZE = 64u,
    DEMO_BYTES_PER_ROW = 256u,
    DEMO_COMPUTE_COUNT = 256u,
    DEMO_BIG_READBACK_BYTES = 1100000u,
    DEMO_HELD_SAMPLERS = 8000u
};

static const char k_triangle_wgsl[] =
    "@vertex fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {\n"
    "  var pos = array<vec2f, 3>(\n"
    "    vec2f(0.0, 0.75),\n"
    "    vec2f(-0.75, -0.75),\n"
    "    vec2f(0.75, -0.75)\n"
    "  );\n"
    "  return vec4f(pos[vid], 0.0, 1.0);\n"
    "}\n"
    "@fragment fn fs() -> @location(0) vec4f {\n"
    "  return vec4f(1.0, 0.0, 1.0, 1.0);\n"
    "}\n";

static const char k_compute_wgsl[] =
    "@group(0) @binding(0) var<storage, read> src_buf: array<u32>;\n"
    "@group(0) @binding(1) var<storage, read_write> dst_buf: array<u32>;\n"
    "@compute @workgroup_size(64)\n"
    "fn main(@builtin(global_invocation_id) gid: vec3u) {\n"
    "  let i = gid.x;\n"
    "  if (i < arrayLength(&dst_buf)) {\n"
    "    dst_buf[i] = src_buf[i] * 2u + 1u;\n"
    "  }\n"
    "}\n";

typedef struct { WGPURequestAdapterStatus status; WGPUAdapter adapter; } AdapterOut;
typedef struct { WGPURequestDeviceStatus status; WGPUDevice device; } DeviceOut;
typedef struct { WGPUMapAsyncStatus status; } MapOut;
typedef struct { WGPUCreatePipelineAsyncStatus status; WGPUComputePipeline pipeline; } ComputePipeOut;
typedef struct { WGPUCreatePipelineAsyncStatus status; WGPURenderPipeline pipeline; } RenderPipeOut;

static void on_adapter(WGPURequestAdapterStatus st, WGPUAdapter a, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    AdapterOut *out = (AdapterOut *)u1;
    out->status = st;
    out->adapter = a;
}

static void on_device(WGPURequestDeviceStatus st, WGPUDevice d, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    DeviceOut *out = (DeviceOut *)u1;
    out->status = st;
    out->device = d;
}

static void on_map(WGPUMapAsyncStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    MapOut *out = (MapOut *)u1;
    out->status = st;
}

static void on_compute_pipe_async(
    WGPUCreatePipelineAsyncStatus st,
    WGPUComputePipeline p,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)msg; (void)u2;
    ComputePipeOut *out = (ComputePipeOut *)u1;
    out->status = st;
    out->pipeline = p;
}

static void on_render_pipe_async(
    WGPUCreatePipelineAsyncStatus st,
    WGPURenderPipeline p,
    WGPUStringView msg,
    void *u1,
    void *u2
) {
    (void)msg; (void)u2;
    RenderPipeOut *out = (RenderPipeOut *)u1;
    out->status = st;
    out->pipeline = p;
}

static void wait_future(WGPUInstance inst, WGPUFuture f) {
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = f;
    WGPUWaitStatus ws = wgpuInstanceWaitAny(inst, 1u, &wi, UINT64_MAX);
    DEMO_CHECK(ws == WGPUWaitStatus_Success && wi.completed, "wgpuInstanceWaitAny failed");
}

static WGPUShaderModule make_shader(WGPUDevice dev, const char *code) {
    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ code, WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUShaderModule sm = wgpuDeviceCreateShaderModule(dev, &smd);
    DEMO_CHECK(sm != NULL, "createShaderModule failed");
    return sm;
}

static void run_triangle_readback(WGPUInstance inst, WGPUDevice dev, WGPUQueue queue) {
    WGPUShaderModule sm = make_shader(dev, k_triangle_wgsl);
    WGPUColorTargetState color_target = WGPU_COLOR_TARGET_STATE_INIT;
    color_target.format = WGPUTextureFormat_RGBA8Unorm;
    color_target.writeMask = WGPUColorWriteMask_All;

    WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
    frag.module = sm;
    frag.entryPoint = (WGPUStringView){ "fs", WGPU_STRLEN };
    frag.targetCount = 1u;
    frag.targets = &color_target;

    WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd.vertex.module = sm;
    rpd.vertex.entryPoint = (WGPUStringView){ "vs", WGPU_STRLEN };
    rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    rpd.multisample.count = 1u;
    rpd.multisample.mask = 0xFFFFFFFFu;
    rpd.fragment = &frag;
    WGPURenderPipeline pipe = wgpuDeviceCreateRenderPipeline(dev, &rpd);
    DEMO_CHECK(pipe != NULL, "createRenderPipeline failed");

    WGPUTextureDescriptor tdesc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    tdesc.size.width = DEMO_TEX_SIZE;
    tdesc.size.height = DEMO_TEX_SIZE;
    tdesc.size.depthOrArrayLayers = 1u;
    tdesc.mipLevelCount = 1u;
    tdesc.sampleCount = 1u;
    tdesc.dimension = WGPUTextureDimension_2D;
    tdesc.format = WGPUTextureFormat_RGBA8Unorm;
    tdesc.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc;
    WGPUTexture tex = wgpuDeviceCreateTexture(dev, &tdesc);
    WGPUTextureView view = wgpuTextureCreateView(tex, NULL);

    WGPUBufferDescriptor bdesc = WGPU_BUFFER_DESCRIPTOR_INIT;
    bdesc.size = (uint64_t)DEMO_BYTES_PER_ROW * DEMO_TEX_SIZE;
    bdesc.usage = WGPUBufferUsage_CopyDst | WGPUBufferUsage_MapRead;
    WGPUBuffer readback = wgpuDeviceCreateBuffer(dev, &bdesc);

    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPURenderPassColorAttachment att = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    att.view = view;
    att.loadOp = WGPULoadOp_Clear;
    att.storeOp = WGPUStoreOp_Store;
    att.clearValue = (WGPUColor){ 16.0 / 255.0, 32.0 / 255.0, 96.0 / 255.0, 1.0 };
    WGPURenderPassDescriptor pass_desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    pass_desc.colorAttachmentCount = 1u;
    pass_desc.colorAttachments = &att;

    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &pass_desc);
    wgpuRenderPassEncoderSetPipeline(rp, pipe);
    wgpuRenderPassEncoderDraw(rp, 3u, 1u, 0u, 0u);
    wgpuRenderPassEncoderEnd(rp);
    wgpuRenderPassEncoderRelease(rp);

    WGPUTexelCopyTextureInfo src_tex = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    src_tex.texture = tex;
    WGPUTexelCopyBufferInfo dst_buf = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    dst_buf.buffer = readback;
    dst_buf.layout.bytesPerRow = DEMO_BYTES_PER_ROW;
    dst_buf.layout.rowsPerImage = DEMO_TEX_SIZE;
    WGPUExtent3D extent = { DEMO_TEX_SIZE, DEMO_TEX_SIZE, 1u };
    wgpuCommandEncoderCopyTextureToBuffer(enc, &src_tex, &dst_buf, &extent);

    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    wgpuQueueSubmit(queue, 1u, &cb);

    MapOut mout = { WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mout;
    wait_future(inst, wgpuBufferMapAsync(readback, WGPUMapMode_Read, 0u, (size_t)bdesc.size, mcb));
    DEMO_CHECK(mout.status == WGPUMapAsyncStatus_Success, "triangle readback map failed");

    uint8_t *pixels = (uint8_t *)malloc((size_t)bdesc.size);
    DEMO_CHECK(pixels != NULL, "malloc pixels");
    DEMO_CHECK(wgpuBufferReadMappedRange(readback, 0u, pixels, (size_t)bdesc.size) == WGPUStatus_Success, "readMappedRange");

    const uint8_t *center = pixels + 32u * DEMO_BYTES_PER_ROW + 32u * 4u;
    const uint8_t *corner = pixels + 2u * DEMO_BYTES_PER_ROW + 2u * 4u;
    printf("TRIANGLE_CENTER=%u,%u,%u,%u\n", center[0], center[1], center[2], center[3]);
    printf("TRIANGLE_CORNER=%u,%u,%u,%u\n", corner[0], corner[1], corner[2], corner[3]);
    DEMO_CHECK(center[0] >= 245u && center[1] <= 10u && center[2] >= 245u && center[3] == 255u, "center pixel not magenta");
    DEMO_CHECK(corner[0] >= 14u && corner[0] <= 18u && corner[1] >= 30u && corner[1] <= 34u && corner[2] >= 94u && corner[2] <= 98u && corner[3] == 255u, "corner pixel not clear blue");

    wgpuBufferUnmap(readback);
    free(pixels);
    wgpuCommandBufferRelease(cb);
    wgpuCommandEncoderRelease(enc);
    wgpuBufferRelease(readback);
    wgpuTextureViewRelease(view);
    wgpuTextureRelease(tex);
    wgpuRenderPipelineRelease(pipe);
    wgpuShaderModuleRelease(sm);
}

static void run_compute_readback(WGPUInstance inst, WGPUDevice dev, WGPUQueue queue) {
    const size_t byte_size = DEMO_COMPUTE_COUNT * sizeof(uint32_t);
    WGPUShaderModule sm = make_shader(dev, k_compute_wgsl);

    WGPUBufferDescriptor in_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    in_desc.size = byte_size;
    in_desc.usage = WGPUBufferUsage_Storage;
    in_desc.mappedAtCreation = WGPU_TRUE;
    WGPUBuffer in_buf = wgpuDeviceCreateBuffer(dev, &in_desc);
    uint32_t *mapped = (uint32_t *)wgpuBufferGetMappedRange(in_buf, 0u, byte_size);
    DEMO_CHECK(mapped != NULL, "compute mappedAtCreation");
    for (uint32_t i = 0u; i < DEMO_COMPUTE_COUNT; ++i) {
        mapped[i] = i * 3u + 7u;
    }
    wgpuBufferUnmap(in_buf);

    WGPUBufferDescriptor out_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    out_desc.size = byte_size;
    out_desc.usage = WGPUBufferUsage_Storage | WGPUBufferUsage_CopySrc;
    WGPUBuffer out_buf = wgpuDeviceCreateBuffer(dev, &out_desc);

    WGPUBufferDescriptor rb_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    rb_desc.size = byte_size;
    rb_desc.usage = WGPUBufferUsage_CopyDst | WGPUBufferUsage_MapRead;
    WGPUBuffer rb_buf = wgpuDeviceCreateBuffer(dev, &rb_desc);

    WGPUComputePipelineDescriptor cpd = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd.compute.module = sm;
    cpd.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    WGPUComputePipeline cp = wgpuDeviceCreateComputePipeline(dev, &cpd);
    WGPUBindGroupLayout bgl = wgpuComputePipelineGetBindGroupLayout(cp, 0u);

    WGPUBindGroupEntry entries[2] = { WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT };
    entries[0].binding = 0u;
    entries[0].buffer = in_buf;
    entries[0].size = byte_size;
    entries[1].binding = 1u;
    entries[1].buffer = out_buf;
    entries[1].size = byte_size;
    WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    bgd.layout = bgl;
    bgd.entryCount = 2u;
    bgd.entries = entries;
    WGPUBindGroup bg = wgpuDeviceCreateBindGroup(dev, &bgd);

    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPUComputePassEncoder pass = wgpuCommandEncoderBeginComputePass(enc, NULL);
    wgpuComputePassEncoderSetPipeline(pass, cp);
    wgpuComputePassEncoderSetBindGroup(pass, 0u, bg, 0u, NULL);
    wgpuComputePassEncoderDispatchWorkgroups(pass, 4u, 1u, 1u);
    wgpuComputePassEncoderEnd(pass);
    wgpuComputePassEncoderRelease(pass);
    wgpuCommandEncoderCopyBufferToBuffer(enc, out_buf, 0u, rb_buf, 0u, byte_size);
    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    wgpuQueueSubmit(queue, 1u, &cb);

    MapOut mout = { WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mout;
    wait_future(inst, wgpuBufferMapAsync(rb_buf, WGPUMapMode_Read, 0u, byte_size, mcb));
    DEMO_CHECK(mout.status == WGPUMapAsyncStatus_Success, "compute readback map failed");

    uint32_t result[DEMO_COMPUTE_COUNT];
    DEMO_CHECK(wgpuBufferReadMappedRange(rb_buf, 0u, result, byte_size) == WGPUStatus_Success, "compute readMappedRange");
    for (uint32_t i = 0u; i < DEMO_COMPUTE_COUNT; ++i) {
        uint32_t expected = (i * 3u + 7u) * 2u + 1u;
        DEMO_CHECK(result[i] == expected, "compute result mismatch");
    }
    printf("COMPUTE_OK count=%u first=%u last=%u\n", DEMO_COMPUTE_COUNT, result[0], result[DEMO_COMPUTE_COUNT - 1u]);

    wgpuBufferUnmap(rb_buf);
    wgpuCommandBufferRelease(cb);
    wgpuCommandEncoderRelease(enc);
    wgpuBindGroupRelease(bg);
    wgpuBindGroupLayoutRelease(bgl);
    wgpuComputePipelineRelease(cp);
    wgpuBufferRelease(rb_buf);
    wgpuBufferRelease(out_buf);
    wgpuBufferRelease(in_buf);
    wgpuShaderModuleRelease(sm);
}

static void run_multislice_readback(WGPUInstance inst, WGPUDevice dev, WGPUQueue queue) {
    WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    desc.size = DEMO_BIG_READBACK_BYTES;
    desc.usage = WGPUBufferUsage_CopyDst | WGPUBufferUsage_MapRead;
    WGPUBuffer buf = wgpuDeviceCreateBuffer(dev, &desc);
    uint8_t *src = (uint8_t *)malloc(DEMO_BIG_READBACK_BYTES);
    uint8_t *dst = (uint8_t *)malloc(DEMO_BIG_READBACK_BYTES);
    DEMO_CHECK(src != NULL && dst != NULL, "malloc big readback");
    for (size_t i = 0u; i < DEMO_BIG_READBACK_BYTES; ++i) {
        src[i] = (uint8_t)((i * 17u + (i >> 9)) & 0xFFu);
    }
    wgpuQueueWriteBuffer(queue, buf, 0u, src, DEMO_BIG_READBACK_BYTES);

    MapOut mout = { WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_map;
    mcb.userdata1 = &mout;
    wait_future(inst, wgpuBufferMapAsync(buf, WGPUMapMode_Read, 0u, DEMO_BIG_READBACK_BYTES, mcb));
    DEMO_CHECK(mout.status == WGPUMapAsyncStatus_Success, "multislice readback map failed");
    DEMO_CHECK(wgpuBufferReadMappedRange(buf, 0u, dst, DEMO_BIG_READBACK_BYTES) == WGPUStatus_Success, "multislice read");
    DEMO_CHECK(memcmp(src, dst, DEMO_BIG_READBACK_BYTES) == 0, "multislice byte mismatch");
    printf("MULTISLICE_OK bytes=%u\n", DEMO_BIG_READBACK_BYTES);

    wgpuBufferUnmap(buf);
    free(dst);
    free(src);
    wgpuBufferRelease(buf);
}

static void run_async_pipeline_validation(WGPUInstance inst, WGPUDevice dev) {
    WGPUShaderModule cs_mod = make_shader(dev, k_compute_wgsl);
    WGPUShaderModule rs_mod = make_shader(dev, k_triangle_wgsl);

    /* 1. Valid compute pipeline async -> Success + non-NULL pipeline */
    WGPUComputePipelineDescriptor cpd = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd.compute.module = cs_mod;
    cpd.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    ComputePipeOut cp_ok = { WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    WGPUCreateComputePipelineAsyncCallbackInfo ccb = WGPU_CREATE_COMPUTE_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    ccb.mode = WGPUCallbackMode_WaitAnyOnly;
    ccb.callback = on_compute_pipe_async;
    ccb.userdata1 = &cp_ok;
    wait_future(inst, wgpuDeviceCreateComputePipelineAsync(dev, &cpd, ccb));
    DEMO_CHECK(
        cp_ok.status == WGPUCreatePipelineAsyncStatus_Success && cp_ok.pipeline != NULL,
        "valid async compute pipeline must succeed"
    );
    wgpuComputePipelineRelease(cp_ok.pipeline);

    /* 2. Invalid compute entry point -> ValidationError + NULL pipeline */
    cpd.compute.entryPoint = (WGPUStringView){ "nonexistent_compute_entry", WGPU_STRLEN };
    ComputePipeOut cp_bad = { WGPUCreatePipelineAsyncStatus_Success, (WGPUComputePipeline)(uintptr_t)0x1 };
    ccb.userdata1 = &cp_bad;
    wait_future(inst, wgpuDeviceCreateComputePipelineAsync(dev, &cpd, ccb));
    DEMO_CHECK(
        cp_bad.status != WGPUCreatePipelineAsyncStatus_Success && cp_bad.pipeline == NULL,
        "invalid compute entry point async pipeline must fail with NULL"
    );

    /* 3. Invalid render entry point -> ValidationError + NULL pipeline */
    WGPUColorTargetState color_target = WGPU_COLOR_TARGET_STATE_INIT;
    color_target.format = WGPUTextureFormat_RGBA8Unorm;
    color_target.writeMask = WGPUColorWriteMask_All;
    WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
    frag.module = rs_mod;
    frag.entryPoint = (WGPUStringView){ "fs", WGPU_STRLEN };
    frag.targetCount = 1u;
    frag.targets = &color_target;
    WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd.vertex.module = rs_mod;
    rpd.vertex.entryPoint = (WGPUStringView){ "nonexistent_vertex_entry", WGPU_STRLEN };
    rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    rpd.multisample.count = 1u;
    rpd.multisample.mask = 0xFFFFFFFFu;
    rpd.fragment = &frag;
    RenderPipeOut rp_bad = { WGPUCreatePipelineAsyncStatus_Success, (WGPURenderPipeline)(uintptr_t)0x1 };
    WGPUCreateRenderPipelineAsyncCallbackInfo rcb = WGPU_CREATE_RENDER_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
    rcb.mode = WGPUCallbackMode_WaitAnyOnly;
    rcb.callback = on_render_pipe_async;
    rcb.userdata1 = &rp_bad;
    wait_future(inst, wgpuDeviceCreateRenderPipelineAsync(dev, &rpd, rcb));
    DEMO_CHECK(
        rp_bad.status != WGPUCreatePipelineAsyncStatus_Success && rp_bad.pipeline == NULL,
        "invalid render entry point async pipeline must fail with NULL"
    );

    /* 4. Duplicate specialization constant keys on compute + render async pipelines (hits browser/gpu/lowering.ts)
          followed by valid async pipeline creates (verifying zero error misattribution). */
    WGPUConstantEntry dup_consts[2] = { WGPU_CONSTANT_ENTRY_INIT, WGPU_CONSTANT_ENTRY_INIT };
    dup_consts[0].key = (WGPUStringView){ "dup_const", WGPU_STRLEN };
    dup_consts[0].value = 1.0;
    dup_consts[1].key = (WGPUStringView){ "dup_const", WGPU_STRLEN };
    dup_consts[1].value = 2.0;

    WGPUComputePipelineDescriptor cpd_dup = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd_dup.compute.module = cs_mod;
    cpd_dup.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };
    cpd_dup.compute.constantCount = 2u;
    cpd_dup.compute.constants = dup_consts;

    WGPUComputePipelineDescriptor cpd_after = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
    cpd_after.compute.module = cs_mod;
    cpd_after.compute.entryPoint = (WGPUStringView){ "main", WGPU_STRLEN };

    ComputePipeOut cp_dup = { WGPUCreatePipelineAsyncStatus_Success, (WGPUComputePipeline)(uintptr_t)0x1 };
    ComputePipeOut cp_after = { WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    WGPUCreateComputePipelineAsyncCallbackInfo ccb_dup = ccb;
    ccb_dup.userdata1 = &cp_dup;
    WGPUCreateComputePipelineAsyncCallbackInfo ccb_after = ccb;
    ccb_after.userdata1 = &cp_after;
    WGPUFuture f_cp_dup = wgpuDeviceCreateComputePipelineAsync(dev, &cpd_dup, ccb_dup);
    WGPUFuture f_cp_after = wgpuDeviceCreateComputePipelineAsync(dev, &cpd_after, ccb_after);
    wait_future(inst, f_cp_dup);
    wait_future(inst, f_cp_after);
    DEMO_CHECK(
        cp_dup.status != WGPUCreatePipelineAsyncStatus_Success && cp_dup.pipeline == NULL,
        "duplicate constant keys compute async pipeline must fail with NULL"
    );
    DEMO_CHECK(
        cp_after.status == WGPUCreatePipelineAsyncStatus_Success && cp_after.pipeline != NULL,
        "valid async compute pipeline after duplicate-key create must succeed"
    );
    wgpuComputePipelineRelease(cp_after.pipeline);

    rpd.vertex.entryPoint = (WGPUStringView){ "vs", WGPU_STRLEN };
    rpd.vertex.constantCount = 2u;
    rpd.vertex.constants = dup_consts;
    WGPURenderPipelineDescriptor rpd_after = rpd;
    rpd_after.vertex.constantCount = 0u;
    rpd_after.vertex.constants = NULL;

    RenderPipeOut rp_dup = { WGPUCreatePipelineAsyncStatus_Success, (WGPURenderPipeline)(uintptr_t)0x1 };
    RenderPipeOut rp_after = { WGPUCreatePipelineAsyncStatus_InternalError, NULL };
    WGPUCreateRenderPipelineAsyncCallbackInfo rcb_dup = rcb;
    rcb_dup.userdata1 = &rp_dup;
    WGPUCreateRenderPipelineAsyncCallbackInfo rcb_after = rcb;
    rcb_after.userdata1 = &rp_after;
    WGPUFuture f_rp_dup = wgpuDeviceCreateRenderPipelineAsync(dev, &rpd, rcb_dup);
    WGPUFuture f_rp_after = wgpuDeviceCreateRenderPipelineAsync(dev, &rpd_after, rcb_after);
    wait_future(inst, f_rp_dup);
    wait_future(inst, f_rp_after);
    DEMO_CHECK(
        rp_dup.status != WGPUCreatePipelineAsyncStatus_Success && rp_dup.pipeline == NULL,
        "duplicate constant keys render async pipeline must fail with NULL"
    );
    DEMO_CHECK(
        rp_after.status == WGPUCreatePipelineAsyncStatus_Success && rp_after.pipeline != NULL,
        "valid async render pipeline after duplicate-key create must succeed"
    );
    wgpuRenderPipelineRelease(rp_after.pipeline);

    printf("ASYNC_PIPELINE_DUP_CONST_OK\n");
    printf("ASYNC_PIPELINE_CHECK_OK\n");
    wgpuShaderModuleRelease(rs_mod);
    wgpuShaderModuleRelease(cs_mod);
}

/* The browser refuses a handle past its own limit by closing the connection, so
 * the readback that follows fails if it accepts fewer live objects than this. */
static WGPUSampler s_held[DEMO_HELD_SAMPLERS];
static void run_many_live_objects(WGPUInstance inst, WGPUDevice dev, WGPUQueue queue) {
    for (uint32_t i = 0u; i < DEMO_HELD_SAMPLERS; ++i) {
        s_held[i] = wgpuDeviceCreateSampler(dev, NULL);
        DEMO_CHECK(s_held[i] != NULL, "createSampler with many live objects");
    }
    run_compute_readback(inst, dev, queue);
    printf("MANY_LIVE_OBJECTS_OK count=%u\n", DEMO_HELD_SAMPLERS);
    for (uint32_t i = 0u; i < DEMO_HELD_SAMPLERS; ++i) wgpuSamplerRelease(s_held[i]);
}

int main(void) {
    WGPUInstanceFeatureName feat = WGPUInstanceFeatureName_TimedWaitAny;
    WGPUInstanceLimits ilim = WGPU_INSTANCE_LIMITS_INIT;
    ilim.timedWaitAnyMaxCount = 16u;
    WGPUInstanceDescriptor idesc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    idesc.requiredFeatureCount = 1u;
    idesc.requiredFeatures = &feat;
    idesc.requiredLimits = &ilim;
    WGPUInstance inst = wgpuCreateInstance(&idesc);
    DEMO_CHECK(inst != NULL, "createInstance");

    AdapterOut aout = { WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &aout;
    wait_future(inst, wgpuInstanceRequestAdapter(inst, NULL, acb));
    DEMO_CHECK(aout.status == WGPURequestAdapterStatus_Success && aout.adapter != NULL, "requestAdapter");

    WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
    DEMO_CHECK(wgpuAdapterGetInfo(aout.adapter, &info) == WGPUStatus_Success, "adapterGetInfo");
    printf("ADAPTER vendor=%.*s arch=%.*s\n", (int)info.vendor.length, info.vendor.data ? info.vendor.data : "",
           (int)info.architecture.length, info.architecture.data ? info.architecture.data : "");
    wgpuAdapterInfoFreeMembers(info);

    DeviceOut dout = { WGPURequestDeviceStatus_Error, NULL };
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dout;
    wait_future(inst, wgpuAdapterRequestDevice(aout.adapter, NULL, dcb));
    DEMO_CHECK(dout.status == WGPURequestDeviceStatus_Success && dout.device != NULL, "requestDevice");

    WGPUQueue queue = wgpuDeviceGetQueue(dout.device);
    DEMO_CHECK(queue != NULL, "getQueue");

    run_triangle_readback(inst, dout.device, queue);
    run_compute_readback(inst, dout.device, queue);
    run_multislice_readback(inst, dout.device, queue);
    run_async_pipeline_validation(inst, dout.device);
    run_many_live_objects(inst, dout.device, queue);

    wgpuQueueRelease(queue);
    wgpuDeviceRelease(dout.device);
    wgpuAdapterRelease(aout.adapter);
    wgpuInstanceRelease(inst);
    printf("DEMO_OK\n");
    return 0;
}
