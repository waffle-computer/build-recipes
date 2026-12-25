/* SPDX-License-Identifier: MIT */
/* wink_mip_centre.c on made-up blends, on a WebGPU that fails, and with its owner gone too early. */
#include "wink_mip_centre.h"
#include "wink_waffle.h"

#include <math.h>
#ifdef _REENTRANT
#include <pthread.h>
#endif
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <webgpu/webgpu.h>

enum {
    STEPS = WINK_MIP_CENTRE_STEPS,
    LIMITS = WINK_MIP_CENTRE_LIMITS,
    KINDS = WINK_MIP_CENTRE_KINDS,
    REPEATS = WINK_MIP_CENTRE_REPEATS,
    POINTS = WINK_MIP_CENTRE_POINTS,
    ROWS = WINK_MIP_CENTRE_ROWS,
    STRIDE = 1088 /* 1026 pixels, padded to 256 bytes */
};

#define CHECK(ok)                                                                 \
    do {                                                                          \
        checks += 1;                                                              \
        if (!(ok)) {                                                              \
            fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #ok);              \
            exit(1);                                                              \
        }                                                                         \
    } while (0)
static _Atomic int checks;

/* ---------------------------------------------------------------------- */
/* Made-up blends */

typedef struct Blend {
    double width; /* in levels; 0 is a constant */
    double shift; /* in steps */
    int bits;     /* the LOD is rounded down to 1/bits first; 0 is exact */
    double noise;
    double constant;
} Blend;

/* A limit: each kind of sample, and the second mip interval of the explicit one. */
typedef struct Limit {
    Blend explicit_lod, gradient, ordinary, second;
    bool draws_differ;
} Limit;

static float texels[ROWS * STRIDE];
static const Blend k_full = { .width = 1.0 };
static const Blend k_shifted = { .width = 0.5, .shift = -40.0 };

static double noise(int seed) {
    double x = sin(seed * 12.9898) * 43758.5453;
    return x - floor(x) - 0.5;
}

static double weight(Blend blend, int step) {
    double f = (double)step / STEPS;
    if (blend.width == 0.0) return blend.constant;
    if (blend.bits != 0) f = floor(f * blend.bits) / blend.bits;
    const double ramp = fmin(fmax((f - 0.5 - blend.shift / STEPS) / blend.width + 0.5, 0.0), 1.0);
    return f > 0.1 && f < 0.9 ? ramp + noise(step) * blend.noise : ramp;
}

static uint32_t row_index(int limit, int kind, int repeat) {
    return (uint32_t)((repeat * LIMITS + limit - 1) * KINDS + kind);
}

static void put(uint32_t row, int point, float value) { texels[(size_t)row * STRIDE + (size_t)point * 2] = value; }

static void draw_row(uint32_t row, Blend first, Blend second) {
    for (int i = 0; i < STEPS; ++i) put(row, i, (float)(1.0 - weight(first, i)));
    for (int i = 0; i <= STEPS; ++i) put(row, STEPS + i, (float)weight(second, i));
}

static void draw_limit(int limit, Limit blends) {
    for (int row = 0; row < KINDS * REPEATS; ++row) {
        const int kind = row % KINDS;
        const Blend kinds[KINDS] = { blends.explicit_lod, blends.gradient, blends.ordinary };
        const Blend first = kinds[kind];
        draw_row(row_index(limit, kind, row / KINDS), first, kind == 0 ? blends.second : first);
    }
    if (blends.draws_differ) put(row_index(limit, 0, 1), 100, (float)(1.0 - weight(blends.explicit_lod, 100)) + 1e-6f);
}

static Limit all(Blend blend) { return (Limit){ blend, blend, blend, blend, false }; }

static WinkMipCentreReading run(Limit zero, Limit limited) {
    for (size_t i = 0; i < sizeof(texels) / sizeof(texels[0]); ++i) texels[i] = NAN; /* only the first pixel of a value may be read */
    draw_limit(1, zero);
    for (int limit = 2; limit <= LIMITS; ++limit) draw_limit(limit, limited);
    return wink_mip_centre_read((WinkMipCentreRows){ texels, STRIDE });
}

static void check_all(WinkMipCentreReading out, int steps, bool refused, bool limit_refused) {
    CHECK((out.refused != NULL) == refused);
    CHECK(out.steps[0] == 0 && out.steps[1] == 0);
    for (int limit = 2; limit <= LIMITS; ++limit) {
        CHECK(out.steps[limit] == steps);
        CHECK((out.why[limit] != NULL) == limit_refused);
    }
}

static void test_reading(void) {
    static const double widths[] = { 1.0, 0.67, 0.5, 0.3 };
    for (size_t i = 0; i < 4; ++i) check_all(run(all(k_full), all((Blend){ .width = widths[i] })), 0, false, false);
    static const double shifts[] = { -64.0, -40.5, -10.5, -0.9, 0.9, 10.5, 40.5 };
    for (size_t i = 0; i < 7; ++i)
        check_all(run(all(k_full), all((Blend){ .width = 0.5, .shift = shifts[i] })), (int)shifts[i], false, false);
}

static void test_rounded_lod(void) {
    static const int bits[] = { 128, 64, 32 };
    for (size_t i = 0; i < 3; ++i) {
        const Limit rounded = all((Blend){ .width = 1.0, .bits = bits[i] });
        check_all(run(rounded, rounded), 0, false, false);
    }
    const Limit zero = all((Blend){ .width = 1.0, .bits = 128 });
    check_all(run(zero, all((Blend){ .width = 0.5, .shift = -40.5, .bits = 128 })), -40, false, false);
}

static void test_refused(void) {
    const Blend other = { .width = 0.5, .shift = -30.0 };
    const struct { const char *name; Limit blends; } bad[] = {
        { "noisy", all((Blend){ .width = 0.5, .shift = -40.0, .noise = 0.1 }) },
        { "constant", all((Blend){ .constant = 0.0 }) },
        { "empty", all((Blend){ .constant = -1.0 }) },
        { "not a number", all((Blend){ .constant = NAN }) },
        { "infinite", all((Blend){ .constant = INFINITY }) },
        { "too narrow", all((Blend){ .width = 0.1, .shift = -40.0 }) },
        { "shifted out", all((Blend){ .width = 0.5, .shift = -100.0 }) },
        { "explicit disagrees", { other, k_shifted, k_shifted, other, false } },
        { "gradient disagrees", { k_shifted, other, k_shifted, k_shifted, false } },
        { "ordinary disagrees", { k_shifted, k_shifted, other, k_shifted, false } },
        { "gradient and ordinary disagree", { k_shifted, other, other, k_shifted, false } },
        { "intervals disagree", { k_shifted, k_shifted, k_shifted, other, false } },
        { "draws differ", { k_shifted, k_shifted, k_shifted, k_shifted, true } },
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        const WinkMipCentreReading limited = run(all(k_full), bad[i].blends);
        printf("%s -> %d %s\n", bad[i].name, limited.steps[4], limited.why[4] ? limited.why[4] : "");
        check_all(limited, 0, false, true);
        check_all(run(bad[i].blends, all(k_shifted)), 0, true, false);
    }
    check_all(run(all((Blend){ .width = 0.5, .shift = -20.0 }), all(k_shifted)), 0, true, false);
    /* One bad limit does not touch the others. */
    draw_limit(1, all(k_full));
    for (int limit = 2; limit <= LIMITS; ++limit) draw_limit(limit, limit == 4 ? all((Blend){ .constant = 0.0 }) : all(k_shifted));
    const WinkMipCentreReading one = wink_mip_centre_read((WinkMipCentreRows){ texels, STRIDE });
    for (int limit = 2; limit <= LIMITS; ++limit) CHECK(one.steps[limit] == (limit == 4 ? 0 : -40));
}

/* ---------------------------------------------------------------------- */
/* A WebGPU that draws, or fails */

enum { SCOPES = 2, DRAWS = 4, SCOPE_FUTURES = SCOPES * DRAWS, MAP_FUTURE, FUTURES = MAP_FUTURE };

typedef struct Fake {
    bool scope_error, map_error, no_range, wait_error, lost, no_scope_future, no_map_future;
    int live, scopes, popped, submits, maps;
    WGPUBufferMapCallbackInfo map;
    int answered; /* scopes that a poll finds a result for */
    WGPUPopErrorScopeCallbackInfo pop[SCOPE_FUTURES];
    bool delivered[FUTURES + 1];
} Fake;
static Fake fake;
static int object; /* what every handle points to */
#define HANDLE(type) ((type)(void *)&object)
#define CREATE(type) (fake.live += 1, HANDLE(type))
#define RELEASE(name, type) void name(type it) { (void)it; fake.live -= 1; }
#define IGNORE1(name, a) void name(a x) { (void)x; }

/* The device's blend: a full one at limit 1, and above that a narrow one with an offset of its own per limit. */
static int device_steps(int limit) { return limit == 1 ? 0 : -4 * limit; }
static Blend device_blend(int limit) {
    return (Blend){ .width = limit == 1 ? 1.0 : 0.5, .shift = device_steps(limit) };
}

/* How a shader gets its LOD from the pixel: base, then up or down by one part per value. */
typedef struct Shader {
    double base;
    char sign;
    int pixels;
    double parts;
} Shader;

static float level_values[8];
static float drawn[ROWS * 2][POINTS * 2];
static Shader shaders[KINDS];
static int limits[LIMITS + 1]; /* a sampler, and a bind group with it, points to its own entry */
static struct { const Shader *shader; int limit; uint32_t line; } bound;

static double sampled(int limit, double lod) {
    const int level = (int)lod;
    const double next = weight(device_blend(limit), (int)((lod - level) * STEPS));
    return level_values[level] * (1.0 - next) + level_values[level + 1] * next;
}

/* Fills the lines that the scissor leaves with what the bound shader and sampler give. */
void wgpuRenderPassEncoderDraw(WGPURenderPassEncoder p, uint32_t v, uint32_t i, uint32_t fv, uint32_t fi) {
    (void)p; (void)i; (void)fv; (void)fi;
    CHECK(v == 3 && bound.shader != NULL);
    const Shader shader = *bound.shader;
    for (int x = 0; x < POINTS * 2; ++x) {
        const double parts = x / shader.pixels / shader.parts;
        const double lod = shader.base + (shader.sign == '-' ? -parts : parts);
        for (int y = 0; y < 2; ++y) drawn[bound.line + (uint32_t)y][x] = (float)sampled(bound.limit, lod);
    }
}

WGPUQueue wgpuDeviceGetQueue(WGPUDevice d) { (void)d; return CREATE(WGPUQueue); }
WGPUTexture wgpuDeviceCreateTexture(WGPUDevice d, WGPUTextureDescriptor const *x) { (void)d; (void)x; return CREATE(WGPUTexture); }
WGPUTextureView wgpuTextureCreateView(WGPUTexture t, WGPUTextureViewDescriptor const *x) { (void)t; (void)x; return CREATE(WGPUTextureView); }
WGPUBindGroupLayout wgpuDeviceCreateBindGroupLayout(WGPUDevice d, WGPUBindGroupLayoutDescriptor const *x) { (void)d; (void)x; return CREATE(WGPUBindGroupLayout); }
WGPUPipelineLayout wgpuDeviceCreatePipelineLayout(WGPUDevice d, WGPUPipelineLayoutDescriptor const *x) { (void)d; (void)x; return CREATE(WGPUPipelineLayout); }
WGPUBindGroup wgpuDeviceCreateBindGroup(WGPUDevice d, WGPUBindGroupDescriptor const *x) {
    (void)d;
    CHECK(x->entryCount == 2 && x->entries[1].sampler != NULL);
    fake.live += 1;
    return (WGPUBindGroup)(void *)x->entries[1].sampler;
}
WGPUSampler wgpuDeviceCreateSampler(WGPUDevice d, WGPUSamplerDescriptor const *x) {
    (void)d;
    CHECK(x->maxAnisotropy >= 1 && x->maxAnisotropy <= LIMITS && x->mipmapFilter == WGPUMipmapFilterMode_Linear);
    limits[x->maxAnisotropy] = x->maxAnisotropy;
    fake.live += 1;
    return (WGPUSampler)(void *)&limits[x->maxAnisotropy];
}
WGPUShaderModule wgpuDeviceCreateShaderModule(WGPUDevice d, WGPUShaderModuleDescriptor const *x) {
    static const char *const calls[KINDS] = { "textureSampleLevel(", "textureSampleGrad(", "textureSample(" };
    (void)d;
    const char *code = ((WGPUShaderSourceWGSL const *)(void const *)x->nextInChain)->code.data;
    int kind = 0;
    while (kind < KINDS && strstr(code, calls[kind]) == NULL) kind += 1;
    CHECK(kind < KINDS);
    Shader *shader = &shaders[kind];
    const char *lod = strstr(code, "let lod = ");
    CHECK(lod != NULL && sscanf(lod, "let lod = %lf %c f32(p.x / %d) / %lf;", &shader->base, &shader->sign, &shader->pixels, &shader->parts) == 4);
    fake.live += 1;
    return (WGPUShaderModule)(void *)shader;
}
WGPURenderPipeline wgpuDeviceCreateRenderPipeline(WGPUDevice d, WGPURenderPipelineDescriptor const *x) { (void)d; fake.live += 1; return (WGPURenderPipeline)(void *)x->fragment->module; }
WGPUCommandEncoder wgpuDeviceCreateCommandEncoder(WGPUDevice d, WGPUCommandEncoderDescriptor const *x) { (void)d; (void)x; return CREATE(WGPUCommandEncoder); }
WGPUBuffer wgpuDeviceCreateBuffer(WGPUDevice d, WGPUBufferDescriptor const *x) { (void)d; CHECK(x->size == sizeof(texels)); return CREATE(WGPUBuffer); }
WGPURenderPassEncoder wgpuCommandEncoderBeginRenderPass(WGPUCommandEncoder e, WGPURenderPassDescriptor const *x) {
    (void)e;
    const float clear = (float)x->colorAttachments[0].clearValue.r;
    for (int i = 0; i < ROWS * 2 * POINTS * 2; ++i) drawn[i / (POINTS * 2)][i % (POINTS * 2)] = clear;
    return CREATE(WGPURenderPassEncoder);
}
WGPUCommandBuffer wgpuCommandEncoderFinish(WGPUCommandEncoder e, WGPUCommandBufferDescriptor const *x) { (void)e; (void)x; return CREATE(WGPUCommandBuffer); }
RELEASE(wgpuQueueRelease, WGPUQueue)
RELEASE(wgpuTextureRelease, WGPUTexture)
RELEASE(wgpuTextureViewRelease, WGPUTextureView)
RELEASE(wgpuBindGroupLayoutRelease, WGPUBindGroupLayout)
RELEASE(wgpuPipelineLayoutRelease, WGPUPipelineLayout)
RELEASE(wgpuBindGroupRelease, WGPUBindGroup)
RELEASE(wgpuSamplerRelease, WGPUSampler)
RELEASE(wgpuShaderModuleRelease, WGPUShaderModule)
RELEASE(wgpuRenderPipelineRelease, WGPURenderPipeline)
RELEASE(wgpuCommandEncoderRelease, WGPUCommandEncoder)
RELEASE(wgpuBufferRelease, WGPUBuffer)
RELEASE(wgpuRenderPassEncoderRelease, WGPURenderPassEncoder)
RELEASE(wgpuCommandBufferRelease, WGPUCommandBuffer)
IGNORE1(wgpuTextureDestroy, WGPUTexture)
IGNORE1(wgpuBufferDestroy, WGPUBuffer)
IGNORE1(wgpuRenderPassEncoderEnd, WGPURenderPassEncoder)
void wgpuQueueWriteTexture(WGPUQueue q, WGPUTexelCopyTextureInfo const *t, void const *data, size_t size, WGPUTexelCopyBufferLayout const *l, WGPUExtent3D const *e) {
    (void)q; (void)l; (void)e;
    level_values[t->mipLevel] = ((uint8_t const *)data)[size - 1] / 255.0f;
}
void wgpuQueueSubmit(WGPUQueue q, size_t n, WGPUCommandBuffer const *b) { (void)q; (void)n; (void)b; fake.submits += 1; }
void wgpuCommandEncoderCopyTextureToBuffer(WGPUCommandEncoder e, WGPUTexelCopyTextureInfo const *from, WGPUTexelCopyBufferInfo const *to, WGPUExtent3D const *size) {
    (void)e;
    CHECK(to->layout.bytesPerRow == STRIDE * sizeof(float) && size->width == POINTS * 2);
    const size_t start = to->layout.offset / sizeof(float);
    for (uint32_t line = 0; line < size->height; ++line) {
        CHECK(start + line * STRIDE + size->width <= sizeof(texels) / sizeof(texels[0]));
        memcpy(&texels[start + line * STRIDE], drawn[from->origin.y + line], size->width * sizeof(float));
    }
}
void wgpuRenderPassEncoderSetPipeline(WGPURenderPassEncoder p, WGPURenderPipeline x) { (void)p; bound.shader = (const Shader *)(void *)x; }
void wgpuRenderPassEncoderSetBindGroup(WGPURenderPassEncoder p, uint32_t i, WGPUBindGroup b, size_t n, uint32_t const *o) { (void)p; (void)i; (void)n; (void)o; bound.limit = *(const int *)(void *)b; }
void wgpuRenderPassEncoderSetScissorRect(WGPURenderPassEncoder p, uint32_t x, uint32_t y, uint32_t w, uint32_t h) { (void)p; CHECK(x == 0 && y + h <= ROWS * 2 && w == POINTS * 2 && h == 2); bound.line = y; }
void wgpuDevicePushErrorScope(WGPUDevice d, WGPUErrorFilter f) { (void)d; (void)f; fake.scopes += 1; }
WGPUFuture wgpuDevicePopErrorScope(WGPUDevice d, WGPUPopErrorScopeCallbackInfo cb) {
    (void)d;
    fake.scopes -= 1;
    CHECK(fake.popped < SCOPE_FUTURES);
    fake.pop[fake.popped++] = cb;
    return (WGPUFuture){ fake.no_scope_future ? 0 : (uint64_t)fake.popped };
}
WGPUFuture wgpuBufferMapAsync(WGPUBuffer b, WGPUMapMode m, size_t o, size_t s, WGPUBufferMapCallbackInfo cb) {
    (void)b; (void)m; (void)o; (void)s;
    CHECK(!fake.scope_error); /* mapping a broken buffer would be an error of the application */
    fake.map = cb;
    fake.maps += 1;
    return (WGPUFuture){ fake.no_map_future ? 0 : MAP_FUTURE };
}
void const *wgpuBufferGetConstMappedRange(WGPUBuffer b, size_t o, size_t s) { (void)b; (void)o; CHECK(s == sizeof(texels)); return fake.no_range ? NULL : texels; }
static void deliver_map(WGPUMapAsyncStatus status) {
    const WGPUStringView none = { NULL, 0 };
    fake.map.callback(status, none, fake.map.userdata1, fake.map.userdata2);
}

static void deliver_scope(int future, WGPUPopErrorScopeStatus status) {
    const WGPUStringView none = { NULL, 0 };
    const WGPUPopErrorScopeCallbackInfo cb = fake.pop[future - 1];
    const bool bad = fake.scope_error && future == SCOPES;
    cb.callback(status, bad ? WGPUErrorType_Validation : WGPUErrorType_NoError, none, cb.userdata1, cb.userdata2);
}

bool wink_waffle_wait(uint64_t future_id) {
    if (future_id == 0 || fake.wait_error) return false;
    CHECK(future_id <= FUTURES && !fake.delivered[future_id]);
    nanosleep(&(struct timespec){ .tv_nsec = 1000000 }, NULL); /* other threads get here meanwhile */
    fake.delivered[future_id] = true;
    /* A lost device rejects the map and reports no error. */
    if (future_id != MAP_FUTURE) deliver_scope((int)future_id, WGPUPopErrorScopeStatus_Success);
    else if (fake.lost) deliver_map(WGPUMapAsyncStatus_Aborted);
    else deliver_map(fake.map_error ? WGPUMapAsyncStatus_Error : WGPUMapAsyncStatus_Success);
    return true;
}

bool wink_waffle_poll(uint64_t future_id) {
    if (future_id == 0 || future_id > (uint64_t)fake.answered || fake.delivered[future_id]) return false;
    return wink_waffle_wait(future_id);
}

/* What dropping the instance does to callbacks that nobody waited for. */
static void drop_instance(void) {
    for (int future = 1; future <= fake.popped && !fake.no_scope_future; ++future)
        if (!fake.delivered[future]) deliver_scope(future, WGPUPopErrorScopeStatus_CallbackCancelled);
    const bool pending = fake.maps != 0 && !fake.no_map_future && !fake.delivered[MAP_FUTURE];
    if (pending) deliver_map(WGPUMapAsyncStatus_CallbackCancelled);
}

static WinkMipCentre *begin_again(void) {
    fake.submits = 0;
    WinkMipCentre *centre = wink_mip_centre_begin(&object);
    CHECK(centre != NULL && fake.scopes == 0 && fake.submits == 1);
    CHECK(fake.live == 1 && fake.maps == 0); /* only the buffer is left */
    return centre;
}

static WinkMipCentre *begin(Fake how) {
    fake = how;
    return begin_again();
}

static void check_steps(WinkMipCentre *centre, int steps) {
    CHECK(wink_mip_centre_steps(centre, 0) == 0 && wink_mip_centre_steps(centre, 1) == 0);
    CHECK(wink_mip_centre_steps(centre, LIMITS + 1) == 0);
    for (unsigned limit = 2; limit <= LIMITS; ++limit) CHECK(wink_mip_centre_steps(centre, limit) == steps);
}

static void check_device(WinkMipCentre *centre) {
    for (int limit = 1; limit <= LIMITS; ++limit) CHECK(wink_mip_centre_steps(centre, (unsigned)limit) == device_steps(limit));
}

static void run_draw(Fake how, bool works) {
    const uint32_t before = wink_mip_centre_wait_count();
    WinkMipCentre *centre = begin(how);
    if (works) check_device(centre);
    else check_steps(centre, 0);
    CHECK(wink_mip_centre_wait_count() == before + 1);
    CHECK(fake.live == 0);
    wink_mip_centre_destroy(centre);
    drop_instance();
}

static void test_draw(void) {
    run_draw((Fake){ 0 }, true);
    run_draw((Fake){ .scope_error = true }, false);
    run_draw((Fake){ .map_error = true }, false);
    run_draw((Fake){ .no_range = true }, false);
    run_draw((Fake){ .wait_error = true }, false);
    run_draw((Fake){ .lost = true }, false);
    /* Out of memory for a future: its callback never runs. */
    run_draw((Fake){ .no_scope_future = true }, false);
    run_draw((Fake){ .no_map_future = true }, false);
    CHECK(wink_mip_centre_begin(NULL) == NULL);
    check_steps(NULL, 0);
    wink_mip_centre_destroy(NULL);
}

static void test_fixed(void) {
    WinkMipCentre *centre = wink_mip_centre_fixed(-64);
    const uint32_t before = wink_mip_centre_wait_count();
    check_steps(centre, -64);
    CHECK(wink_mip_centre_wait_count() == before);
    wink_mip_centre_destroy(centre);
}

/* A program without anisotropy: it only asks for limit 1, and leaves while the draw is pending. */
static void test_never_asked(void) {
    const uint32_t before = wink_mip_centre_wait_count();
    WinkMipCentre *centre = begin((Fake){ 0 });
    CHECK(wink_mip_centre_steps(centre, 1) == 0);
    wink_mip_centre_destroy(centre);
    CHECK(fake.live == 0 && fake.maps == 0 && wink_mip_centre_wait_count() == before);
    for (int future = 1; future <= FUTURES; ++future) CHECK(!fake.delivered[future]);
    drop_instance(); /* its callbacks outlive the owner */
}

static int delivered_scopes(void) {
    int count = 0;
    for (int future = 1; future <= SCOPE_FUTURES; ++future) count += fake.delivered[future];
    return count;
}

/* Wink starts and stops again and again on one instance. What was answered late goes at the next stop. */
static void test_restarts(void) {
    fake = (Fake){ 0 };
    for (int draw = 1; draw <= DRAWS; ++draw) {
        WinkMipCentre *centre = begin_again();
        fake.answered = draw * SCOPES - 1; /* the last scope is late */
        wink_mip_centre_destroy(centre);
        CHECK(fake.live == 0 && delivered_scopes() == fake.answered);
    }
    fake.answered = SCOPE_FUTURES;
    wink_mip_centre_destroy(wink_mip_centre_fixed(0));
    CHECK(delivered_scopes() == SCOPE_FUTURES && fake.maps == 0);
}

#ifdef _REENTRANT
enum { THREADS = 8 };
static pthread_barrier_t barrier;

static void *ask(void *centre) {
    pthread_barrier_wait(&barrier);
    check_device(centre);
    return NULL;
}

/* All ask first at once: one of them waits for the pixels, and all get what it read. */
static void test_threads(void) {
    const uint32_t before = wink_mip_centre_wait_count();
    WinkMipCentre *centre = begin((Fake){ 0 });
    pthread_t threads[THREADS];
    CHECK(pthread_barrier_init(&barrier, NULL, THREADS) == 0);
    for (int i = 0; i < THREADS; ++i) CHECK(pthread_create(&threads[i], NULL, ask, centre) == 0);
    for (int i = 0; i < THREADS; ++i) CHECK(pthread_join(threads[i], NULL) == 0);
    pthread_barrier_destroy(&barrier);
    CHECK(wink_mip_centre_wait_count() == before + 1);
    wink_mip_centre_destroy(centre);
}
#else
static void test_threads(void) {}
#endif

/* ---------------------------------------------------------------------- */

int main(void) {
    test_reading();
    test_rounded_lod();
    test_refused();
    test_draw();
    test_fixed();
    test_never_asked();
    test_restarts();
    test_threads();
    printf("WINK_MIP_CENTRE_UNIT_OK %d checks\n", checks);
    return 0;
}
