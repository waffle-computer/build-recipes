/* SPDX-License-Identifier: MIT */
#include "wink_mip_centre.h"

#include <math.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include <webgpu/webgpu.h>

#include "wink_waffle.h"

#if defined(__wasm_atomics__) || defined(_REENTRANT)
#include <pthread.h>
typedef pthread_mutex_t Mutex;
static bool mutex_init(Mutex *mutex) { return pthread_mutex_init(mutex, NULL) == 0; }
static void mutex_destroy(Mutex *mutex) { pthread_mutex_destroy(mutex); }
static void mutex_lock(Mutex *mutex) { pthread_mutex_lock(mutex); }
static void mutex_unlock(Mutex *mutex) { pthread_mutex_unlock(mutex); }
#else
typedef char Mutex;
static bool mutex_init(Mutex *mutex) { *mutex = 0; return true; }
static void mutex_destroy(Mutex *mutex) { (void)mutex; }
static void mutex_lock(Mutex *mutex) { (void)mutex; }
static void mutex_unlock(Mutex *mutex) { (void)mutex; }
#endif

enum {
    STEPS = WINK_MIP_CENTRE_STEPS,
    LIMITS = WINK_MIP_CENTRE_LIMITS,
    KINDS = WINK_MIP_CENTRE_KINDS,
    REPEATS = WINK_MIP_CENTRE_REPEATS,
    INTERVALS = WINK_MIP_CENTRE_INTERVALS,
    POINTS = WINK_MIP_CENTRE_POINTS,
    ROWS = WINK_MIP_CENTRE_ROWS,
    QUAD = 2,
    TEXTURE_SIZE = 64,
    TEXTURE_LEVELS = 7,
    TEXEL_BYTES = 4,
    TARGET_WIDTH = POINTS * QUAD,
    TARGET_HEIGHT = ROWS * QUAD,
    COPY_ROW_ALIGNMENT = 256,
    TARGET_ROW_BYTES =
        (TARGET_WIDTH * (int)sizeof(float) + COPY_ROW_ALIGNMENT - 1) / COPY_ROW_ALIGNMENT * COPY_ROW_ALIGNMENT,
    PIXEL_BYTES = TARGET_ROW_BYTES * ROWS,
    ERROR_SCOPES = 2
};

/* The first kind gives the offset, the others must agree with it. */
enum Kind { KIND_EXPLICIT, KIND_GRADIENT, KIND_ORDINARY };

/* The checks, in steps. */
static const double k_flat = 1.0;        /* a whole level may differ from its own value by this much */
static const double k_rise = 1.0;        /* the blend may fall back by this much */
static const double k_intervals = 0.5;   /* both mip intervals agree */
static const double k_kinds = 2.0;       /* all kinds of sample agree */
static const int k_narrowest = STEPS / 4; /* points between the levels */
/* A driver may round the LOD down before it blends, which moves the middle at every limit alike. Vulkan asks for at
 * least 4 fractional bits, so blocks of 16 steps, and that is 7.5 steps at most. */
static const double k_rounding = 8.0;

typedef struct Reading {
    double middle[KINDS];
    const char *why;
} Reading;

static uint32_t row_index(int limit, int kind, int repeat) {
    return (uint32_t)((repeat * LIMITS + limit - 1) * KINDS + kind);
}

static float value_at(WinkMipCentreRows rows, uint32_t row, int point) {
    return rows.texels[(size_t)row * rows.stride + (size_t)point * QUAD];
}

/* The weight of the next level. Levels 1 and 3 hold 1, level 2 holds 0. Double, so that a sum is exact. */
static double weight_at(WinkMipCentreRows rows, uint32_t row, int interval, int step) {
    const double value = value_at(rows, row, interval * STEPS + step);
    return interval == 0 ? 1.0 - value : value;
}

static bool draws_differ(WinkMipCentreRows rows, int limit, int kind) {
    for (int point = 0; point < POINTS; ++point) {
        const float first = value_at(rows, row_index(limit, kind, 0), point);
        const float again = value_at(rows, row_index(limit, kind, 1), point);
        if (memcmp(&first, &again, sizeof(first)) != 0) return true;
    }
    return false;
}

static const char *refuse_blend(WinkMipCentreRows rows, uint32_t row, int interval) {
    int between = 0;
    double before = 0.0;
    bool falls = false;
    for (int step = 0; step <= STEPS; ++step) {
        const double weight = weight_at(rows, row, interval, step);
        if (!isfinite(weight)) return "not a number";
        falls |= step > 0 && (before - weight) * STEPS > k_rise;
        between += weight * STEPS > k_flat && (1.0 - weight) * STEPS > k_flat;
        before = weight;
    }
    const double first = weight_at(rows, row, interval, 0);
    if (fabs(first) * STEPS > k_flat || fabs(1.0 - before) * STEPS > k_flat) return "a whole level is not flat";
    if (falls) return "not rising";
    return between < k_narrowest ? "too narrow" : NULL;
}

/* The area under a centred blend is exactly half. */
static double middle_of(WinkMipCentreRows rows, uint32_t row, int interval) {
    double area = (weight_at(rows, row, interval, 0) + weight_at(rows, row, interval, STEPS)) / 2.0;
    for (int step = 1; step < STEPS; ++step) area += weight_at(rows, row, interval, step);
    return STEPS / 2.0 - area;
}

static const char *read_kind(WinkMipCentreRows rows, int limit, int kind, double *middle) {
    if (draws_differ(rows, limit, kind)) return "two draws differ";
    const uint32_t row = row_index(limit, kind, 0);
    for (int interval = 0; interval < INTERVALS; ++interval) {
        const char *why = refuse_blend(rows, row, interval);
        if (why != NULL) return why;
    }
    *middle = middle_of(rows, row, 0);
    return fabs(*middle - middle_of(rows, row, 1)) > k_intervals ? "mip intervals disagree" : NULL;
}

/* `zero` holds the middles at limit 1. */
static Reading read_limit(WinkMipCentreRows rows, int limit, const double zero[KINDS]) {
    Reading reading = { { 0.0 }, NULL };
    for (int kind = 0; kind < KINDS; ++kind) {
        reading.why = read_kind(rows, limit, kind, &reading.middle[kind]);
        if (reading.why != NULL) return reading;
        reading.middle[kind] -= zero[kind];
        if (fabs(reading.middle[kind] - reading.middle[KIND_EXPLICIT]) <= k_kinds) continue;
        reading.why = "sample kinds disagree";
        return reading;
    }
    return reading;
}

static bool far_from_centre(const double middle[KINDS]) {
    for (int kind = 0; kind < KINDS; ++kind)
        if (fabs(middle[kind]) > k_rounding) return true;
    return false;
}

static WinkMipCentreReading refused(const char *why) {
    WinkMipCentreReading none = { { 0 }, why, { NULL } };
    return none;
}

WinkMipCentreReading wink_mip_centre_read(WinkMipCentreRows rows) {
    static const double k_centred[KINDS] = { 0.0 };
    const Reading zero = read_limit(rows, 1, k_centred);
    if (zero.why != NULL) return refused(zero.why);
    if (far_from_centre(zero.middle)) return refused("limit 1 is not centred");
    WinkMipCentreReading out = refused(NULL);
    for (int limit = 2; limit <= LIMITS; ++limit) {
        const Reading reading = read_limit(rows, limit, zero.middle);
        out.why[limit] = reading.why;
        if (reading.why == NULL) out.steps[limit] = (int16_t)reading.middle[KIND_EXPLICIT]; /* toward zero */
    }
    return out;
}

/* ---------------------------------------------------------------------- */
/* The draw */

#define WGSL_HEAD \
    "@group(0) @binding(0) var tex: texture_2d<f32>;\n" \
    "@group(0) @binding(1) var smp: sampler;\n" \
    "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n" \
    "  return vec4f(f32((i << 1) & 2) * 2 - 1, f32(i & 2) * 2 - 1, 0, 1);\n" \
    "}\n" \
    "@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) f32 {\n" \
    "  let p = vec2u(at.xy);\n" \
    "  let lod = 1.0 + f32(p.x / 2) / 256.0;\n" \
    "  let width = exp2(lod) / 64.0;\n" \
    "  let uv = vec2f(0.5); let dx = vec2f(width, 0); let dy = vec2f(0, width);\n" \
    "  return "
#define WGSL_TAIL ".r;\n}\n"

static const char *const k_shaders[KINDS] = {
    [KIND_EXPLICIT] = WGSL_HEAD "textureSampleLevel(tex, smp, uv, lod)" WGSL_TAIL,
    [KIND_GRADIENT] = WGSL_HEAD "textureSampleGrad(tex, smp, uv, dx, dy)" WGSL_TAIL,
    [KIND_ORDINARY] =
        WGSL_HEAD "textureSample(tex, smp, uv + dx * f32(p.x & 1) + dy * f32(p.y & 1))" WGSL_TAIL,
};
_Static_assert(STEPS == 256 && TEXTURE_SIZE == 64, "the shaders spell these out");

/* Its callbacks name it, so it lives until the last of them ran and the owner let go. */
typedef struct Draw {
    WGPUBuffer pixels;
    WGPUFuture scopes[ERROR_SCOPES];
    bool mapped;
    bool failed;
    _Atomic int refs;
    struct Draw *next; /* in `unread` */
} Draw;

struct WinkMipCentre {
    Mutex mutex;
    Draw *draw; /* until the pixels are read */
    int16_t steps[LIMITS + 1];
};

static _Atomic uint32_t waits;
/* Draws whose owner left before their scopes were answered. */
static _Atomic(Draw *) unread;

static void draw_unref(Draw *draw) {
    if (atomic_fetch_sub(&draw->refs, 1) == 1) free(draw);
}

/* Also cancels a map that is still pending. */
static void release_pixels(Draw *draw) {
    wgpuBufferDestroy(draw->pixels);
    wgpuBufferRelease(draw->pixels);
}

static void leave_unread(Draw *draw) {
    draw->next = atomic_load(&unread);
    while (!atomic_compare_exchange_weak(&unread, &draw->next, draw)) {}
}

/* Once both callbacks ran, only the owner's reference is left. Their futures mean nothing after that: a new
 * instance counts from the start again. */
static bool scopes_answered(Draw *draw) {
    for (int i = 0; i < ERROR_SCOPES && atomic_load(&draw->refs) > 1; ++i) (void)wink_waffle_poll(draw->scopes[i].id);
    return atomic_load(&draw->refs) == 1;
}

/* Never waits: what has no answer yet is left for the next call. */
static void free_unread(void) {
    Draw *next = NULL;
    for (Draw *draw = atomic_exchange(&unread, NULL); draw != NULL; draw = next) {
        next = draw->next;
        if (scopes_answered(draw)) draw_unref(draw);
        else leave_unread(draw);
    }
}

static void on_mapped(WGPUMapAsyncStatus status, WGPUStringView message, void *userdata1, void *userdata2) {
    (void)message;
    (void)userdata2;
    Draw *draw = userdata1;
    draw->mapped = status == WGPUMapAsyncStatus_Success;
    draw_unref(draw);
}

static void on_scope(
    WGPUPopErrorScopeStatus status, WGPUErrorType type, WGPUStringView message, void *userdata1, void *userdata2
) {
    (void)message;
    (void)userdata2;
    Draw *draw = userdata1;
    draw->failed |= status != WGPUPopErrorScopeStatus_Success || type != WGPUErrorType_NoError;
    draw_unref(draw);
}

/* Each level is flat: odd levels are 1, even levels 0. */
static WGPUTexture create_levels(WGPUDevice device, WGPUQueue queue) {
    WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    desc.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
    desc.size = (WGPUExtent3D){ TEXTURE_SIZE, TEXTURE_SIZE, 1 };
    desc.format = WGPUTextureFormat_RGBA8Unorm;
    desc.mipLevelCount = TEXTURE_LEVELS;
    WGPUTexture texture = wgpuDeviceCreateTexture(device, &desc);
    uint8_t texels[TEXTURE_SIZE * TEXTURE_SIZE * TEXEL_BYTES];
    for (uint32_t level = 0; level < TEXTURE_LEVELS; ++level) {
        const uint32_t side = (uint32_t)TEXTURE_SIZE >> level;
        const size_t bytes = (size_t)side * side * TEXEL_BYTES;
        memset(texels, level % 2 == 1 ? 0xff : 0, bytes);
        WGPUTexelCopyTextureInfo to = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
        to.texture = texture;
        to.mipLevel = level;
        WGPUTexelCopyBufferLayout layout = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
        layout.bytesPerRow = side * TEXEL_BYTES;
        layout.rowsPerImage = side;
        const WGPUExtent3D size = { side, side, 1 };
        wgpuQueueWriteTexture(queue, &to, texels, bytes, &layout, &size);
    }
    return texture;
}

static WGPUBindGroupLayout create_layout(WGPUDevice device) {
    WGPUBindGroupLayoutEntry entries[] = { WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT, WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT };
    entries[0].binding = 0;
    entries[0].visibility = WGPUShaderStage_Fragment;
    entries[0].texture.sampleType = WGPUTextureSampleType_Float;
    entries[0].texture.viewDimension = WGPUTextureViewDimension_2D;
    entries[1].binding = 1;
    entries[1].visibility = WGPUShaderStage_Fragment;
    entries[1].sampler.type = WGPUSamplerBindingType_Filtering;
    WGPUBindGroupLayoutDescriptor desc = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    desc.entryCount = sizeof(entries) / sizeof(entries[0]);
    desc.entries = entries;
    return wgpuDeviceCreateBindGroupLayout(device, &desc);
}

static WGPURenderPipeline create_pipeline(WGPUDevice device, WGPUPipelineLayout layout, const char *code) {
    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ code, WGPU_STRLEN };
    WGPUShaderModuleDescriptor module_desc = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    module_desc.nextInChain = &wgsl.chain;
    WGPUShaderModule module = wgpuDeviceCreateShaderModule(device, &module_desc);
    WGPUColorTargetState target = WGPU_COLOR_TARGET_STATE_INIT;
    target.format = WGPUTextureFormat_R32Float;
    WGPUFragmentState fragment = WGPU_FRAGMENT_STATE_INIT;
    fragment.module = module;
    fragment.targetCount = 1;
    fragment.targets = &target;
    WGPURenderPipelineDescriptor desc = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    desc.layout = layout;
    desc.vertex.module = module;
    desc.fragment = &fragment;
    desc.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    WGPURenderPipeline pipeline = wgpuDeviceCreateRenderPipeline(device, &desc);
    wgpuShaderModuleRelease(module);
    return pipeline;
}

static WGPUBindGroup create_bindings(WGPUDevice device, WGPUBindGroupLayout layout, WGPUTextureView view, int limit) {
    WGPUSamplerDescriptor sampler_desc = WGPU_SAMPLER_DESCRIPTOR_INIT;
    sampler_desc.addressModeU = WGPUAddressMode_Repeat;
    sampler_desc.addressModeV = WGPUAddressMode_Repeat;
    sampler_desc.magFilter = WGPUFilterMode_Linear;
    sampler_desc.minFilter = WGPUFilterMode_Linear;
    sampler_desc.mipmapFilter = WGPUMipmapFilterMode_Linear;
    sampler_desc.maxAnisotropy = (uint16_t)limit;
    WGPUSampler sampler = wgpuDeviceCreateSampler(device, &sampler_desc);
    WGPUBindGroupEntry entries[] = { WGPU_BIND_GROUP_ENTRY_INIT, WGPU_BIND_GROUP_ENTRY_INIT };
    entries[0].binding = 0;
    entries[0].textureView = view;
    entries[1].binding = 1;
    entries[1].sampler = sampler;
    WGPUBindGroupDescriptor desc = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    desc.layout = layout;
    desc.entryCount = sizeof(entries) / sizeof(entries[0]);
    desc.entries = entries;
    WGPUBindGroup bindings = wgpuDeviceCreateBindGroup(device, &desc);
    wgpuSamplerRelease(sampler);
    return bindings;
}

static void draw_kind(WGPURenderPassEncoder pass, WGPURenderPipeline pipeline, WGPUBindGroup const bindings[LIMITS], int kind) {
    wgpuRenderPassEncoderSetPipeline(pass, pipeline);
    for (int row = 0; row < LIMITS * REPEATS; ++row) {
        const int limit = row % LIMITS + 1;
        wgpuRenderPassEncoderSetBindGroup(pass, 0, bindings[limit - 1], 0, NULL);
        wgpuRenderPassEncoderSetScissorRect(pass, 0, row_index(limit, kind, row / LIMITS) * QUAD, TARGET_WIDTH, QUAD);
        wgpuRenderPassEncoderDraw(pass, 3, 1, 0, 0);
    }
}

static WGPURenderPassEncoder begin_pass(WGPUCommandEncoder encoder, WGPUTextureView view) {
    WGPURenderPassColorAttachment colour = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    colour.view = view;
    colour.loadOp = WGPULoadOp_Clear;
    colour.storeOp = WGPUStoreOp_Store;
    colour.clearValue = (WGPUColor){ -1.0, 0.0, 0.0, 0.0 }; /* no weight: a row that was not drawn is refused */
    WGPURenderPassDescriptor desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    desc.colorAttachmentCount = 1;
    desc.colorAttachments = &colour;
    return wgpuCommandEncoderBeginRenderPass(encoder, &desc);
}

static WGPUTexture create_target(WGPUDevice device) {
    WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    desc.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc;
    desc.size = (WGPUExtent3D){ TARGET_WIDTH, TARGET_HEIGHT, 1 };
    desc.format = WGPUTextureFormat_R32Float;
    return wgpuDeviceCreateTexture(device, &desc);
}

/* The upper line of each row of quads. The lower one is only there for the derivatives. */
static void copy_target(WGPUCommandEncoder encoder, WGPUTexture target, WGPUBuffer pixels) {
    WGPUTexelCopyTextureInfo from = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    from.texture = target;
    WGPUTexelCopyBufferInfo to = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    to.buffer = pixels;
    to.layout.bytesPerRow = TARGET_ROW_BYTES;
    to.layout.rowsPerImage = 1;
    const WGPUExtent3D size = { TARGET_WIDTH, 1, 1 };
    for (uint32_t row = 0; row < ROWS; ++row) {
        from.origin.y = row * QUAD;
        to.layout.offset = (uint64_t)row * TARGET_ROW_BYTES;
        wgpuCommandEncoderCopyTextureToBuffer(encoder, &from, &to, &size);
    }
}

static void submit_draw(WGPUDevice device, WGPUQueue queue, WGPUBuffer pixels) {
    WGPUTexture levels = create_levels(device, queue);
    WGPUTextureView levels_view = wgpuTextureCreateView(levels, NULL);
    WGPUTexture target = create_target(device);
    WGPUTextureView target_view = wgpuTextureCreateView(target, NULL);
    WGPUBindGroupLayout group_layout = create_layout(device);
    WGPUPipelineLayoutDescriptor layout_desc = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
    layout_desc.bindGroupLayoutCount = 1;
    layout_desc.bindGroupLayouts = &group_layout;
    WGPUPipelineLayout layout = wgpuDeviceCreatePipelineLayout(device, &layout_desc);
    WGPUBindGroup bindings[LIMITS];
    for (int i = 0; i < LIMITS; ++i) bindings[i] = create_bindings(device, group_layout, levels_view, i + 1);

    WGPUCommandEncoder encoder = wgpuDeviceCreateCommandEncoder(device, NULL);
    WGPURenderPassEncoder pass = begin_pass(encoder, target_view);
    for (int kind = 0; kind < KINDS; ++kind) {
        WGPURenderPipeline pipeline = create_pipeline(device, layout, k_shaders[kind]);
        draw_kind(pass, pipeline, bindings, kind);
        wgpuRenderPipelineRelease(pipeline);
    }
    wgpuRenderPassEncoderEnd(pass);
    wgpuRenderPassEncoderRelease(pass);
    copy_target(encoder, target, pixels);
    WGPUCommandBuffer commands = wgpuCommandEncoderFinish(encoder, NULL);
    wgpuCommandEncoderRelease(encoder);
    wgpuQueueSubmit(queue, 1, &commands);
    wgpuCommandBufferRelease(commands);

    for (int i = 0; i < LIMITS; ++i) wgpuBindGroupRelease(bindings[i]);
    wgpuPipelineLayoutRelease(layout);
    wgpuBindGroupLayoutRelease(group_layout);
    wgpuTextureViewRelease(target_view);
    wgpuTextureViewRelease(levels_view);
    /* Destroyed, not only released: in a browser a release leaves the memory to the garbage collector. */
    wgpuTextureDestroy(target);
    wgpuTextureRelease(target);
    wgpuTextureDestroy(levels);
    wgpuTextureRelease(levels);
}

/* Only a wait or a poll delivers these callbacks, so `free_unread` polls for a draw that nobody waits for.
 * Without a future the callback never runs, and its reference goes at once. */
static WGPUFuture expect_callback(Draw *draw, WGPUFuture future) {
    if (future.id == 0) draw_unref(draw);
    return future;
}

static WGPUFuture map_pixels(Draw *draw) {
    WGPUBufferMapCallbackInfo mapped = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mapped.mode = WGPUCallbackMode_WaitAnyOnly;
    mapped.callback = on_mapped;
    mapped.userdata1 = draw;
    atomic_fetch_add(&draw->refs, 1);
    return expect_callback(draw, wgpuBufferMapAsync(draw->pixels, WGPUMapMode_Read, 0, PIXEL_BYTES, mapped));
}

static WGPUFuture pop_scope(WGPUDevice device, Draw *draw) {
    WGPUPopErrorScopeCallbackInfo popped = WGPU_POP_ERROR_SCOPE_CALLBACK_INFO_INIT;
    popped.mode = WGPUCallbackMode_WaitAnyOnly;
    popped.callback = on_scope;
    popped.userdata1 = draw;
    atomic_fetch_add(&draw->refs, 1);
    return expect_callback(draw, wgpuDevicePopErrorScope(device, popped));
}

/* The error scopes keep a failure out of the application's own errors. */
static Draw *begin_draw(WGPUDevice device, WGPUQueue queue) {
    Draw *draw = calloc(1, sizeof(*draw));
    if (draw == NULL) return NULL;
    atomic_init(&draw->refs, 1);
    wgpuDevicePushErrorScope(device, WGPUErrorFilter_Validation);
    wgpuDevicePushErrorScope(device, WGPUErrorFilter_OutOfMemory);
    WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    desc.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
    desc.size = PIXEL_BYTES;
    draw->pixels = wgpuDeviceCreateBuffer(device, &desc);
    submit_draw(device, queue, draw->pixels);
    for (int i = 0; i < ERROR_SCOPES; ++i) draw->scopes[i] = pop_scope(device, draw);
    return draw;
}

static bool wait_for_scopes(const Draw *draw) {
    bool waited = true;
    for (int i = 0; i < ERROR_SCOPES; ++i) waited &= wink_waffle_wait(draw->scopes[i].id);
    return waited && !draw->failed;
}

/* Maps only now: a pending map holds a copy in this program's memory, and other maps and queries wait behind it.
 * Not after an error, because mapping a broken buffer is an error outside the scopes. */
static WinkMipCentreReading read_draw(Draw *draw) {
    if (!wait_for_scopes(draw)) return refused("WebGPU error");
    if (!wink_waffle_wait(map_pixels(draw).id) || !draw->mapped) return refused("no pixels");
    const float *texels = wgpuBufferGetConstMappedRange(draw->pixels, 0, PIXEL_BYTES);
    if (texels == NULL) return refused("no pixels");
    return wink_mip_centre_read((WinkMipCentreRows){ texels, TARGET_ROW_BYTES / sizeof(float) });
}

static WinkMipCentre *create_centre(void) {
    WinkMipCentre *centre = calloc(1, sizeof(*centre));
    if (centre == NULL) return NULL;
    if (mutex_init(&centre->mutex)) return centre;
    free(centre);
    return NULL;
}

WinkMipCentre *wink_mip_centre_begin(void *device) {
    WGPUQueue queue = device != NULL ? wgpuDeviceGetQueue(device) : NULL;
    if (queue == NULL) return NULL;
    WinkMipCentre *centre = create_centre();
    if (centre != NULL) centre->draw = begin_draw(device, queue);
    wgpuQueueRelease(queue);
    return centre;
}

WinkMipCentre *wink_mip_centre_fixed(int steps) {
    WinkMipCentre *centre = create_centre();
    if (centre == NULL) return NULL;
    for (int limit = 2; limit <= LIMITS; ++limit) centre->steps[limit] = (int16_t)steps;
    return centre;
}

int wink_mip_centre_steps(WinkMipCentre *centre, unsigned limit) {
    if (centre == NULL || limit < 2 || limit > LIMITS) return 0;
    mutex_lock(&centre->mutex);
    if (centre->draw != NULL) {
        atomic_fetch_add(&waits, 1);
        const WinkMipCentreReading reading = read_draw(centre->draw);
        memcpy(centre->steps, reading.steps, sizeof(centre->steps));
        release_pixels(centre->draw);
        draw_unref(centre->draw);
        centre->draw = NULL;
    }
    const int steps = centre->steps[limit];
    mutex_unlock(&centre->mutex);
    return steps;
}

void wink_mip_centre_destroy(WinkMipCentre *centre) {
    if (centre == NULL) return;
    if (centre->draw != NULL) {
        release_pixels(centre->draw);
        leave_unread(centre->draw);
    }
    free_unread();
    mutex_destroy(&centre->mutex);
    free(centre);
}

uint32_t wink_mip_centre_wait_count(void) { return atomic_load(&waits); }
