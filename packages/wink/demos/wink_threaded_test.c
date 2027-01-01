/* SPDX-License-Identifier: MIT */
/*
 * W3-B Threaded Wink OpenGL 3.2 Core E2E Qualification Guest:
 *   1. Pre-arrival completion before WaitAny sleeps (sole-reader dispatcher).
 *   2. Cross-thread wink_make_current exclusion & handoff + shared GL resources
 *      (shared texture, VBO, shader program) verified via exact glReadPixels.
 *   3. Sibling pthreads exit cleanly while main thread continues rendering and
 *      presenting Wayland frames.
 *   4. A shader's write still pending in one thread's context when another's
 *      flush reads the mapping back: the mapping holds it after its own flush.
 *   5. A context that stops drawing with a batch open does not hold the memory
 *      another thread's context lets go of, and keeps what it drew, also when
 *      that context only dispatches.
 *   6. A texture too large for the GPU is one GL_OUT_OF_MEMORY in every context.
 *   7. A context that is made current for the first time after another one was
 *      destroyed draws where glReadPixels reads.
 *   8. Clean teardown while an in-flight GPU readback/submission is active,
 *      reporting exact peak Wasm memory pages.
 */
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
#include "wink.h"
#include "wink_threaded_map_test.h"
#include "wink_waffle.h"
#include "wink_wayland_common.h"

#define W3_CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "WINK_THREADED_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

enum {
    W3_WIN_DIM = 128u,
    W3_ALPHA_BITS = 8u,
    W3_DEPTH_BITS = 24u,
    W3_TEX_DIM = 4u,
    W3_TEX_R = 200u,
    W3_TEX_G = 160u,
    W3_TEX_B = 240u,
    W3_TEX_A = 255u,
    W3_PIXEL_TOLERANCE = 6u,
    W3_PRE_ARRIVAL_BYTES = 256u,
    W3_TEARDOWN_READBACK_BYTES = 1048576u,
    W3_IDLE_TEX_DIM = 1024u,
    W3_IDLE_SMALL_TEX_DIM = 64u,
    W3_IDLE_TURNS = 40,
    W3_IDLE_TEXEL_BYTES = 4u,
    /* 64 MiB let an idle batch be submitted, and 16 encoders closed since. */
    W3_IDLE_HELD_MAX_BYTES = 72u << 20,
    W3_COMPUTE_GL_MAJOR = 4,
    W3_COMPUTE_GL_MINOR = 3,
    W3_HUGE_TEX_DIM = 8192u,
    W3_HUGE_TEX_LAYERS = 256u,
    W3_HUGE_TEX_POLL_RETRIES = 10000,
    W3_SLEEP_NS = 1000000,
    W3_PRE_ARRIVAL_POLL_RETRIES = 500
};

typedef unsigned int GLenum;
typedef unsigned int GLuint;
typedef int GLint;
typedef int GLsizei;
typedef float GLfloat;
typedef unsigned char GLboolean;
typedef unsigned int GLbitfield;
typedef ptrdiff_t GLsizeiptr;

enum {
    GL_NO_ERROR_VAL = 0u,
    GL_OUT_OF_MEMORY_VAL = 0x0505u,
    GL_FALSE_VAL = 0u,
    GL_TRIANGLES_VAL = 0x0004u,
    GL_UNSIGNED_BYTE_VAL = 0x1401u,
    GL_FLOAT_VAL = 0x1406u,
    GL_RGBA_VAL = 0x1908u,
    GL_RGBA8_VAL = 0x8058u,
    GL_TEXTURE_2D_VAL = 0x0DE1u,
    GL_TEXTURE0_VAL = 0x84C0u,
    GL_TEXTURE_MAG_FILTER_VAL = 0x2800u,
    GL_TEXTURE_MIN_FILTER_VAL = 0x2801u,
    GL_TEXTURE_WRAP_S_VAL = 0x2802u,
    GL_TEXTURE_WRAP_T_VAL = 0x2803u,
    GL_NEAREST_VAL = 0x2600u,
    GL_CLAMP_TO_EDGE_VAL = 0x812Fu,
    GL_COLOR_BUFFER_BIT_VAL = 0x00004000u,
    GL_ARRAY_BUFFER_VAL = 0x8892u,
    GL_STATIC_DRAW_VAL = 0x88E4u,
    GL_COMPUTE_SHADER_VAL = 0x91B9u,
    GL_FRAGMENT_SHADER_VAL = 0x8B30u,
    GL_VERTEX_SHADER_VAL = 0x8B31u,
    GL_COMPILE_STATUS_VAL = 0x8B81u,
    GL_LINK_STATUS_VAL = 0x8B82u,
    GL_MAP_READ_BIT_VAL = 0x0001u,
    GL_MAP_PERSISTENT_BIT_VAL = 0x0040u,
    GL_MAP_COHERENT_BIT_VAL = 0x0080u,
    GL_MAJOR_VERSION_VAL = 0x821Bu,
    GL_MINOR_VERSION_VAL = 0x821Cu,
    GL_SHADER_STORAGE_BUFFER_VAL = 0x90D2u
};

typedef struct ThreadedGl {
    GLenum (*GetError)(void);
    void (*Viewport)(GLint, GLint, GLsizei, GLsizei);
    void (*ClearColor)(GLfloat, GLfloat, GLfloat, GLfloat);
    void (*Clear)(GLbitfield);
    void (*Flush)(void);
    void (*Finish)(void);
    void (*ReadPixels)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *);
    GLuint (*CreateShader)(GLenum);
    void (*ShaderSource)(GLuint, GLsizei, const char *const *, const GLint *);
    void (*CompileShader)(GLuint);
    void (*GetShaderiv)(GLuint, GLenum, GLint *);
    void (*DeleteShader)(GLuint);
    GLuint (*CreateProgram)(void);
    void (*AttachShader)(GLuint, GLuint);
    void (*LinkProgram)(GLuint);
    void (*GetProgramiv)(GLuint, GLenum, GLint *);
    void (*DeleteProgram)(GLuint);
    void (*UseProgram)(GLuint);
    GLint (*GetUniformLocation)(GLuint, const char *);
    void (*Uniform4f)(GLint, GLfloat, GLfloat, GLfloat, GLfloat);
    void (*Uniform1i)(GLint, GLint);
    void (*GenVertexArrays)(GLsizei, GLuint *);
    void (*BindVertexArray)(GLuint);
    void (*DeleteVertexArrays)(GLsizei, const GLuint *);
    void (*GenBuffers)(GLsizei, GLuint *);
    void (*BindBuffer)(GLenum, GLuint);
    void (*BufferData)(GLenum, GLsizeiptr, const void *, GLenum);
    void (*DeleteBuffers)(GLsizei, const GLuint *);
    void (*EnableVertexAttribArray)(GLuint);
    void (*VertexAttribPointer)(GLuint, GLint, GLenum, GLboolean, GLsizei, const void *);
    void (*DrawArrays)(GLenum, GLint, GLsizei);
    void (*GenTextures)(GLsizei, GLuint *);
    void (*BindTexture)(GLenum, GLuint);
    void (*ActiveTexture)(GLenum);
    void (*TexParameteri)(GLenum, GLenum, GLint);
    void (*TexImage2D)(GLenum, GLint, GLint, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *);
    void (*DeleteTextures)(GLsizei, const GLuint *);
    void (*GetIntegerv)(GLenum, GLint *);
    void (*BufferStorage)(GLenum, GLsizeiptr, const void *, GLbitfield);
    void *(*MapBufferRange)(GLenum, ptrdiff_t, GLsizeiptr, GLbitfield);
    void (*BindBufferBase)(GLenum, GLuint, GLuint);
    void (*Uniform1ui)(GLint, GLuint);
    GLboolean (*IsQuery)(GLuint);
    void (*DispatchCompute)(GLuint, GLuint, GLuint);
} ThreadedGl;

#define LOAD_GL(api, field, sym_name) do { \
    void *fn = wink_get_proc_address(sym_name); \
    W3_CHECK(fn != NULL, "Missing GL proc: " sym_name); \
    memcpy(&(api)->field, &fn, sizeof(fn)); \
} while (0)

static void load_gl(ThreadedGl *gl) {
    memset(gl, 0, sizeof(*gl));
    LOAD_GL(gl, GetError, "glGetError");
    LOAD_GL(gl, Viewport, "glViewport");
    LOAD_GL(gl, ClearColor, "glClearColor");
    LOAD_GL(gl, Clear, "glClear");
    LOAD_GL(gl, Flush, "glFlush");
    LOAD_GL(gl, Finish, "glFinish");
    LOAD_GL(gl, ReadPixels, "glReadPixels");
    LOAD_GL(gl, CreateShader, "glCreateShader");
    LOAD_GL(gl, ShaderSource, "glShaderSource");
    LOAD_GL(gl, CompileShader, "glCompileShader");
    LOAD_GL(gl, GetShaderiv, "glGetShaderiv");
    LOAD_GL(gl, DeleteShader, "glDeleteShader");
    LOAD_GL(gl, CreateProgram, "glCreateProgram");
    LOAD_GL(gl, AttachShader, "glAttachShader");
    LOAD_GL(gl, LinkProgram, "glLinkProgram");
    LOAD_GL(gl, GetProgramiv, "glGetProgramiv");
    LOAD_GL(gl, DeleteProgram, "glDeleteProgram");
    LOAD_GL(gl, UseProgram, "glUseProgram");
    LOAD_GL(gl, GetUniformLocation, "glGetUniformLocation");
    LOAD_GL(gl, Uniform4f, "glUniform4f");
    LOAD_GL(gl, Uniform1i, "glUniform1i");
    LOAD_GL(gl, GenVertexArrays, "glGenVertexArrays");
    LOAD_GL(gl, BindVertexArray, "glBindVertexArray");
    LOAD_GL(gl, DeleteVertexArrays, "glDeleteVertexArrays");
    LOAD_GL(gl, GenBuffers, "glGenBuffers");
    LOAD_GL(gl, BindBuffer, "glBindBuffer");
    LOAD_GL(gl, BufferData, "glBufferData");
    LOAD_GL(gl, DeleteBuffers, "glDeleteBuffers");
    LOAD_GL(gl, EnableVertexAttribArray, "glEnableVertexAttribArray");
    LOAD_GL(gl, VertexAttribPointer, "glVertexAttribPointer");
    LOAD_GL(gl, DrawArrays, "glDrawArrays");
    LOAD_GL(gl, GenTextures, "glGenTextures");
    LOAD_GL(gl, BindTexture, "glBindTexture");
    LOAD_GL(gl, ActiveTexture, "glActiveTexture");
    LOAD_GL(gl, TexParameteri, "glTexParameteri");
    LOAD_GL(gl, TexImage2D, "glTexImage2D");
    LOAD_GL(gl, DeleteTextures, "glDeleteTextures");
    LOAD_GL(gl, GetIntegerv, "glGetIntegerv");
    LOAD_GL(gl, BufferStorage, "glBufferStorage");
    LOAD_GL(gl, MapBufferRange, "glMapBufferRange");
    LOAD_GL(gl, BindBufferBase, "glBindBufferBase");
    LOAD_GL(gl, Uniform1ui, "glUniform1ui");
    LOAD_GL(gl, IsQuery, "glIsQuery");
    LOAD_GL(gl, DispatchCompute, "glDispatchCompute");
}

static const char k_vert_src[] =
    "#version 150 core\n"
    "in vec2 a_pos;\n"
    "out vec2 v_uv;\n"
    "void main() {\n"
    "  v_uv = a_pos * 0.5 + 0.5;\n"
    "  gl_Position = vec4(a_pos, 0.0, 1.0);\n"
    "}\n";

static const char k_frag_src[] =
    "#version 150 core\n"
    "uniform sampler2D u_tex;\n"
    "uniform vec4 u_tint;\n"
    "in vec2 v_uv;\n"
    "out vec4 o_color;\n"
    "void main() {\n"
    "  o_color = vec4(texture(u_tex, v_uv).rgb * u_tint.rgb, 1.0);\n"
    "}\n";

static const char k_compute_src[] =
    "#version 430 core\n"
    "layout(local_size_x = 64) in;\n"
    "layout(std430, binding = 0) buffer Out { uint words[]; };\n"
    "void main() {\n"
    "  words[gl_GlobalInvocationID.x] = gl_GlobalInvocationID.x;\n"
    "}\n";

static const float k_quad_verts[12] = {
    -1.0f, -1.0f,
     1.0f, -1.0f,
     1.0f,  1.0f,
    -1.0f, -1.0f,
     1.0f,  1.0f,
    -1.0f,  1.0f,
};

static GLuint compile_shader(const ThreadedGl *gl, GLenum stage, const char *src) {
    GLuint sh = gl->CreateShader(stage);
    W3_CHECK(sh != 0u, "glCreateShader");
    gl->ShaderSource(sh, 1, &src, NULL);
    gl->CompileShader(sh);
    GLint ok = 0;
    gl->GetShaderiv(sh, GL_COMPILE_STATUS_VAL, &ok);
    W3_CHECK(ok != 0, "glCompileShader");
    return sh;
}

static GLuint create_program(const ThreadedGl *gl, const char *vert_src, const char *frag_src) {
    GLuint vs = compile_shader(gl, GL_VERTEX_SHADER_VAL, vert_src);
    GLuint fs = compile_shader(gl, GL_FRAGMENT_SHADER_VAL, frag_src);
    GLuint prog = gl->CreateProgram();
    W3_CHECK(prog != 0u, "glCreateProgram");
    gl->AttachShader(prog, vs);
    gl->AttachShader(prog, fs);
    gl->LinkProgram(prog);
    GLint ok = 0;
    gl->GetProgramiv(prog, GL_LINK_STATUS_VAL, &ok);
    W3_CHECK(ok != 0, "glLinkProgram");
    gl->DeleteShader(vs);
    gl->DeleteShader(fs);
    return prog;
}

static GLuint create_compute_program(const ThreadedGl *gl) {
    GLuint cs = compile_shader(gl, GL_COMPUTE_SHADER_VAL, k_compute_src);
    GLuint prog = gl->CreateProgram();
    W3_CHECK(prog != 0u, "glCreateProgram compute");
    gl->AttachShader(prog, cs);
    gl->LinkProgram(prog);
    GLint ok = 0;
    gl->GetProgramiv(prog, GL_LINK_STATUS_VAL, &ok);
    W3_CHECK(ok != 0, "glLinkProgram compute");
    gl->DeleteShader(cs);
    return prog;
}

static int abs_diff_u8(uint8_t a, uint8_t b) {
    return (a > b) ? (int)(a - b) : (int)(b - a);
}

static void assert_pixel(
    const ThreadedGl *gl,
    GLint x,
    uint8_t exp_r,
    uint8_t exp_g,
    uint8_t exp_b,
    const char *label
) {
    uint8_t px[4] = { 0u, 0u, 0u, 0u };
    gl->ReadPixels(
        x,
        (GLint)(W3_WIN_DIM / 2u),
        1,
        1,
        GL_RGBA_VAL,
        GL_UNSIGNED_BYTE_VAL,
        px
    );
    if (abs_diff_u8(px[0], exp_r) > (int)W3_PIXEL_TOLERANCE
        || abs_diff_u8(px[1], exp_g) > (int)W3_PIXEL_TOLERANCE
        || abs_diff_u8(px[2], exp_b) > (int)W3_PIXEL_TOLERANCE
        || px[3] != W3_TEX_A) {
        fprintf(
            stderr,
            "WINK_THREADED_PIXEL_MISMATCH (%s): got [%u,%u,%u,%u], expected [%u,%u,%u,%u]\n",
            label, px[0], px[1], px[2], px[3], exp_r, exp_g, exp_b, W3_TEX_A
        );
        exit(1);
    }
}

static void assert_center_pixel(
    const ThreadedGl *gl,
    uint8_t exp_r,
    uint8_t exp_g,
    uint8_t exp_b,
    const char *label
) {
    assert_pixel(gl, (GLint)(W3_WIN_DIM / 2u), exp_r, exp_g, exp_b, label);
}

static void clear_window(const ThreadedGl *gl) {
    gl->ClearColor(0.0f, 0.0f, 0.0f, 1.0f);
    gl->Clear(GL_COLOR_BUFFER_BIT_VAL);
}

/* From column x on, `width` columns wide. */
static void draw_textured_columns(
    const ThreadedGl *gl,
    GLint x,
    GLsizei width,
    GLuint program,
    GLuint vbo,
    GLuint tex,
    float tr,
    float tg,
    float tb
) {
    GLuint vao = 0u;
    gl->GenVertexArrays(1, &vao);
    W3_CHECK(vao != 0u, "glGenVertexArrays");
    gl->BindVertexArray(vao);
    gl->BindBuffer(GL_ARRAY_BUFFER_VAL, vbo);
    gl->EnableVertexAttribArray(0u);
    gl->VertexAttribPointer(0u, 2, GL_FLOAT_VAL, GL_FALSE_VAL, 2 * (GLsizei)sizeof(float), NULL);

    gl->Viewport(x, 0, width, (GLsizei)W3_WIN_DIM);
    gl->UseProgram(program);
    gl->ActiveTexture(GL_TEXTURE0_VAL);
    gl->BindTexture(GL_TEXTURE_2D_VAL, tex);
    gl->Uniform1i(gl->GetUniformLocation(program, "u_tex"), 0);
    gl->Uniform4f(gl->GetUniformLocation(program, "u_tint"), tr, tg, tb, 1.0f);
    gl->DrawArrays(GL_TRIANGLES_VAL, 0, 6);

    gl->BindVertexArray(0u);
    gl->DeleteVertexArrays(1, &vao);
    W3_CHECK(gl->GetError() == GL_NO_ERROR_VAL, "draw_textured_columns glGetError");
}

static void draw_textured_quad(
    const ThreadedGl *gl,
    GLuint program,
    GLuint vbo,
    GLuint tex,
    float tr,
    float tg,
    float tb
) {
    clear_window(gl);
    draw_textured_columns(gl, 0, (GLsizei)W3_WIN_DIM, program, vbo, tex, tr, tg, tb);
}

/* ------------------------------------------------------------------------- */
/* Gate 1: Pre-arrival completion before WaitAny sleeps                      */
/* ------------------------------------------------------------------------- */
typedef struct PreArrivalMapOut {
    _Atomic int called;
    WGPUMapAsyncStatus status;
} PreArrivalMapOut;

typedef struct PreArrivalWorkOut {
    _Atomic int done;
    WGPUQueueWorkDoneStatus status;
} PreArrivalWorkOut;

static void on_pre_map(WGPUMapAsyncStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg;
    (void)u2;
    PreArrivalMapOut *o = (PreArrivalMapOut *)u1;
    o->status = st;
    atomic_fetch_add_explicit(&o->called, 1, memory_order_release);
}

static void on_pre_work(WGPUQueueWorkDoneStatus st, WGPUStringView msg, void *u1, void *u2) {
    (void)msg;
    (void)u2;
    PreArrivalWorkOut *o = (PreArrivalWorkOut *)u1;
    o->status = st;
    atomic_store_explicit(&o->done, 1, memory_order_release);
}

static void run_pre_arrival_gate(void) {
    WGPUInstance inst = (WGPUInstance)wink_waffle_webgpu_instance();
    WGPUDevice dev = (WGPUDevice)wink_webgpu_device();
    W3_CHECK(inst != NULL && dev != NULL, "wink instance/device available");
    WGPUQueue queue = wgpuDeviceGetQueue(dev);
    W3_CHECK(queue != NULL, "wgpuDeviceGetQueue");

    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = W3_PRE_ARRIVAL_BYTES;
    bd.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
    WGPUBuffer buf = wgpuDeviceCreateBuffer(dev, &bd);
    W3_CHECK(buf != NULL, "create pre-arrival buffer");

    uint8_t pattern[W3_PRE_ARRIVAL_BYTES];
    for (size_t i = 0u; i < W3_PRE_ARRIVAL_BYTES; ++i) {
        pattern[i] = (uint8_t)((i * 7u + 13u) & 0xFFu);
    }
    wgpuQueueWriteBuffer(queue, buf, 0u, pattern, sizeof(pattern));

    PreArrivalMapOut mout = { 0, WGPUMapAsyncStatus_Error };
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_pre_map;
    mcb.userdata1 = &mout;
    WGPUFuture map_fut = wgpuBufferMapAsync(buf, WGPUMapMode_Read, 0u, sizeof(pattern), mcb);

    PreArrivalWorkOut wout = { 0, WGPUQueueWorkDoneStatus_Error };
    WGPUQueueWorkDoneCallbackInfo wcb = WGPU_QUEUE_WORK_DONE_CALLBACK_INFO_INIT;
    wcb.mode = WGPUCallbackMode_AllowSpontaneous;
    wcb.callback = on_pre_work;
    wcb.userdata1 = &wout;
    (void)wgpuQueueOnSubmittedWorkDone(queue, wcb);

    struct timespec nap = { 0, W3_SLEEP_NS };
    while (atomic_load_explicit(&wout.done, memory_order_acquire) == 0) {
        nanosleep(&nap, NULL);
    }
    W3_CHECK(wout.status == WGPUQueueWorkDoneStatus_Success, "pre-arrival sentinel ok");

    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = map_fut;
    WGPUWaitStatus ws = WGPUWaitStatus_TimedOut;
    for (int retry = 0; retry < W3_PRE_ARRIVAL_POLL_RETRIES; ++retry) {
        W3_CHECK(atomic_load_explicit(&mout.called, memory_order_acquire) == 0,
                 "WaitAnyOnly must not run spontaneously");
        ws = wgpuInstanceWaitAny(inst, 1u, &wi, 0u);
        if (ws == WGPUWaitStatus_Success) break;
        nanosleep(&nap, NULL);
    }
    W3_CHECK(ws == WGPUWaitStatus_Success && wi.completed != 0u, "zero-timeout WaitAny succeeded");
    W3_CHECK(atomic_load_explicit(&mout.called, memory_order_acquire) == 1
             && mout.status == WGPUMapAsyncStatus_Success, "pre-arrival map succeeded");
    const uint8_t *mapped = (const uint8_t *)wgpuBufferGetConstMappedRange(buf, 0u, sizeof(pattern));
    W3_CHECK(mapped != NULL && memcmp(mapped, pattern, sizeof(pattern)) == 0,
             "pre-arrival mapped bytes match");
    wgpuBufferUnmap(buf);

    wgpuBufferRelease(buf);
    wgpuQueueRelease(queue);
    printf("WINK_PRE_ARRIVAL_OK bytes=%u\n", (unsigned)W3_PRE_ARRIVAL_BYTES);
    fflush(stdout);
}

/* ------------------------------------------------------------------------- */
/* Gates 2 & 3: Cross-thread context exclusion, handoff, shared GL resources */
/* ------------------------------------------------------------------------- */
enum SharedStage {
    STAGE_INIT = 0,
    STAGE_A_HELD = 1,
    STAGE_B_EXCLUSION_VERIFIED = 2,
    STAGE_A_HANDED_OFF = 3,
    STAGE_MAIN_ACK_FRAME1 = 4
};

typedef struct ThreadSharedState {
    const ThreadedGl *gl;
    wink_surface *wayland_surf;
    wink_surface *offscreen_surf;
    wink_context *ctx_a;
    wink_context *ctx_b;
    GLuint shared_tex;
    GLuint shared_vbo;
    GLuint shared_prog;
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int stage;
} ThreadSharedState;

static void wait_stage(ThreadSharedState *st, int target) {
    pthread_mutex_lock(&st->mu);
    while (st->stage < target) {
        pthread_cond_wait(&st->cv, &st->mu);
    }
    pthread_mutex_unlock(&st->mu);
}

static void advance_stage(ThreadSharedState *st, int next_stage) {
    pthread_mutex_lock(&st->mu);
    st->stage = next_stage;
    pthread_cond_broadcast(&st->cv);
    pthread_mutex_unlock(&st->mu);
}

static void *thread_a_fn(void *arg) {
    ThreadSharedState *st = (ThreadSharedState *)arg;
    const ThreadedGl *gl = st->gl;

    W3_CHECK(wink_make_current(st->ctx_a, st->wayland_surf, st->wayland_surf) == WINK_OK,
             "Thread A make_current(ctx_a)");
    advance_stage(st, STAGE_A_HELD);
    wait_stage(st, STAGE_B_EXCLUSION_VERIFIED);

    /* Create shared texture, shared VBO, and shared shader program on ctx_a. */
    uint8_t texels[W3_TEX_DIM * W3_TEX_DIM * 4u];
    for (size_t i = 0u; i < W3_TEX_DIM * W3_TEX_DIM; ++i) {
        texels[i * 4u + 0u] = W3_TEX_R;
        texels[i * 4u + 1u] = W3_TEX_G;
        texels[i * 4u + 2u] = W3_TEX_B;
        texels[i * 4u + 3u] = W3_TEX_A;
    }
    gl->GenTextures(1, &st->shared_tex);
    W3_CHECK(st->shared_tex != 0u, "glGenTextures");
    gl->BindTexture(GL_TEXTURE_2D_VAL, st->shared_tex);
    gl->TexParameteri(GL_TEXTURE_2D_VAL, GL_TEXTURE_MIN_FILTER_VAL, GL_NEAREST_VAL);
    gl->TexParameteri(GL_TEXTURE_2D_VAL, GL_TEXTURE_MAG_FILTER_VAL, GL_NEAREST_VAL);
    gl->TexParameteri(GL_TEXTURE_2D_VAL, GL_TEXTURE_WRAP_S_VAL, GL_CLAMP_TO_EDGE_VAL);
    gl->TexParameteri(GL_TEXTURE_2D_VAL, GL_TEXTURE_WRAP_T_VAL, GL_CLAMP_TO_EDGE_VAL);
    gl->TexImage2D(
        GL_TEXTURE_2D_VAL, 0, GL_RGBA8_VAL, W3_TEX_DIM, W3_TEX_DIM, 0,
        GL_RGBA_VAL, GL_UNSIGNED_BYTE_VAL, texels
    );

    gl->GenBuffers(1, &st->shared_vbo);
    W3_CHECK(st->shared_vbo != 0u, "glGenBuffers");
    gl->BindBuffer(GL_ARRAY_BUFFER_VAL, st->shared_vbo);
    gl->BufferData(GL_ARRAY_BUFFER_VAL, (GLsizeiptr)sizeof(k_quad_verts), k_quad_verts, GL_STATIC_DRAW_VAL);
    st->shared_prog = create_program(gl, k_vert_src, k_frag_src);

    /* Frame 1: Full-tint lavender [200, 160, 240, 255] on Wayland surface. */
    draw_textured_quad(gl, st->shared_prog, st->shared_vbo, st->shared_tex, 1.0f, 1.0f, 1.0f);
    assert_center_pixel(gl, W3_TEX_R, W3_TEX_G, W3_TEX_B, "Thread A Frame 1");
    W3_CHECK(wink_swap_buffers(st->wayland_surf) == WINK_OK, "Thread A swap Frame 1");
    gl->Finish();

    /* Release ctx_a cleanly so Thread B can acquire it. */
    W3_CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "Thread A release ctx_a");
    printf("WINK_THREAD_A_FRAME1_OK\n");
    fflush(stdout);
    advance_stage(st, STAGE_A_HANDED_OFF);
    return NULL;
}

static void *thread_b_fn(void *arg) {
    ThreadSharedState *st = (ThreadSharedState *)arg;
    const ThreadedGl *gl = st->gl;

    wait_stage(st, STAGE_A_HELD);
    /* Exclusion gate: ctx_a is currently bound on Thread A, so Thread B MUST be rejected. */
    int excl_status = wink_make_current(st->ctx_a, st->wayland_surf, st->wayland_surf);
    W3_CHECK(excl_status == WINK_ERROR_BAD_CONTEXT, "ctx_a exclusion rejected Thread B");
    printf("WINK_CONTEXT_EXCLUSION_OK\n");
    fflush(stdout);
    advance_stage(st, STAGE_B_EXCLUSION_VERIFIED);

    wait_stage(st, STAGE_MAIN_ACK_FRAME1);

    /* Shared-resource gate: ctx_b (shared with ctx_a) renders Thread A's texture+VBO+program
       with red tint [200, 0, 0, 255] into offscreen surface and verifies glReadPixels. */
    W3_CHECK(wink_make_current(st->ctx_b, st->offscreen_surf, st->offscreen_surf) == WINK_OK,
             "Thread B make_current(ctx_b)");
    draw_textured_quad(gl, st->shared_prog, st->shared_vbo, st->shared_tex, 1.0f, 0.0f, 0.0f);
    assert_center_pixel(gl, W3_TEX_R, 0u, 0u, "Thread B ctx_b shared resource");
    W3_CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "Thread B release ctx_b");
    printf("WINK_SHARED_RESOURCE_OK r=%u g=0 b=0\n", (unsigned)W3_TEX_R);
    fflush(stdout);

    /* Context-handoff gate: Thread B acquires ctx_a handed off by Thread A, renders Frame 2
       with green tint [0, 160, 0, 255], verifies glReadPixels, and swaps Wayland frame. */
    W3_CHECK(wink_make_current(st->ctx_a, st->wayland_surf, st->wayland_surf) == WINK_OK,
             "Thread B acquire handed-off ctx_a");
    draw_textured_quad(gl, st->shared_prog, st->shared_vbo, st->shared_tex, 0.0f, 1.0f, 0.0f);
    assert_center_pixel(gl, 0u, W3_TEX_G, 0u, "Thread B ctx_a handoff Frame 2");
    W3_CHECK(wink_swap_buffers(st->wayland_surf) == WINK_OK, "Thread B swap Frame 2");
    gl->Finish();
    W3_CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "Thread B release ctx_a");
    printf("WINK_CONTEXT_HANDOFF_OK r=0 g=%u b=0\n", (unsigned)W3_TEX_G);
    fflush(stdout);
    return NULL;
}

static void wait_compositor_ping(WinkWaylandWindow *win) {
    win->pinged = false;
    while (!win->pinged && !win->closed) {
        W3_CHECK(wink_wl_window_wait_event(win), "wait compositor ping");
    }
    W3_CHECK(!win->closed, "window closed unexpectedly before ping");
}
/* ------------------------------------------------------------------------- */
/* Gate 4: A pending shader write, and another context's flush before it     */
/* ------------------------------------------------------------------------- */
static const char k_fill_vert_src[] =
    "#version 430 core\n"
    "void main() {\n"
    "  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);\n"
    "  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);\n"
    "}\n";

static const char k_store_frag_src[] =
    "#version 430 core\n"
    "layout(std430, binding=0) buffer Data { uint stored; };\n"
    "layout(location=0) uniform uint u_value;\n"
    "out vec4 o_color;\n"
    "void main() { stored = u_value; o_color = vec4(1.0); }\n";

enum {
    W3_STORED_BYTES = 4096u,
    W3_STORED_BY_MAIN = 1u,
    W3_STORED_BY_THREAD = 2u
};

enum PendingStage {
    PENDING_START = 0,
    PENDING_RECORDED = 1,
    PENDING_MAIN_FLUSHED = 2
};

typedef struct PendingWrite {
    ThreadSharedState sync;
    GLuint program;
    GLuint buffer;
    const volatile uint32_t *mapped;
} PendingWrite;

static void store_by_draw(const PendingWrite *pending, GLuint value) {
    const ThreadedGl *gl = pending->sync.gl;
    GLuint vao = 0u;
    gl->GenVertexArrays(1, &vao);
    gl->BindVertexArray(vao);
    gl->BindBufferBase(GL_SHADER_STORAGE_BUFFER_VAL, 0u, pending->buffer);
    gl->UseProgram(pending->program);
    gl->Uniform1ui(0, value);
    gl->DrawArrays(GL_TRIANGLES_VAL, 0, 3);
    gl->BindVertexArray(0u);
    gl->DeleteVertexArrays(1, &vao);
}

static void *pending_write_fn(void *arg) {
    PendingWrite *pending = (PendingWrite *)arg;
    const ThreadedGl *gl = pending->sync.gl;
    wink_surface *surf = pending->sync.offscreen_surf;
    W3_CHECK(wink_make_current(pending->sync.ctx_b, surf, surf) == WINK_OK,
             "pending write make_current(ctx_b)");
    store_by_draw(pending, W3_STORED_BY_THREAD);
    /* An answer from the driver thread: the draw is recorded, not submitted. */
    GLint linked = 0;
    gl->GetProgramiv(pending->program, GL_LINK_STATUS_VAL, &linked);
    advance_stage(&pending->sync, PENDING_RECORDED);
    wait_stage(&pending->sync, PENDING_MAIN_FLUSHED);
    gl->Finish();
    W3_CHECK(pending->mapped[0] == W3_STORED_BY_THREAD, "pending write reaches the mapping");
    W3_CHECK(gl->GetError() == GL_NO_ERROR_VAL, "pending write glGetError");
    W3_CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "pending write release ctx_b");
    return NULL;
}

/* With ctx_a current on the calling thread. */
static void run_pending_write_gate(const ThreadSharedState *shared) {
    const ThreadedGl *gl = shared->gl;
    GLint major = 0;
    GLint minor = 0;
    gl->GetIntegerv(GL_MAJOR_VERSION_VAL, &major);
    gl->GetIntegerv(GL_MINOR_VERSION_VAL, &minor);
    if (major * 10 + minor < 43) {
        printf("WINK_PENDING_WRITE_SKIPPED gl=%d.%d\n", major, minor);
        return;
    }
    const GLbitfield flags =
        GL_MAP_READ_BIT_VAL | GL_MAP_PERSISTENT_BIT_VAL | GL_MAP_COHERENT_BIT_VAL;
    PendingWrite pending = { .sync = *shared };
    pending.sync.stage = PENDING_START;
    pthread_mutex_init(&pending.sync.mu, NULL);
    pthread_cond_init(&pending.sync.cv, NULL);
    pending.program = create_program(gl, k_fill_vert_src, k_store_frag_src);
    gl->GenBuffers(1, &pending.buffer);
    gl->BindBuffer(GL_SHADER_STORAGE_BUFFER_VAL, pending.buffer);
    gl->BufferStorage(GL_SHADER_STORAGE_BUFFER_VAL, W3_STORED_BYTES, NULL, flags);
    pending.mapped = gl->MapBufferRange(GL_SHADER_STORAGE_BUFFER_VAL, 0, W3_STORED_BYTES, flags);
    W3_CHECK(pending.mapped != NULL, "pending write map");
    gl->Finish();

    pthread_t thread;
    W3_CHECK(pthread_create(&thread, NULL, pending_write_fn, &pending) == 0,
             "pthread_create pending write");
    wait_stage(&pending.sync, PENDING_RECORDED);
    store_by_draw(&pending, W3_STORED_BY_MAIN);
    gl->Finish();
    W3_CHECK(pending.mapped[0] == W3_STORED_BY_MAIN, "the flushed write reaches the mapping");
    advance_stage(&pending.sync, PENDING_MAIN_FLUSHED);
    W3_CHECK(pthread_join(thread, NULL) == 0, "pthread_join pending write");
    gl->UseProgram(0u);
    gl->DeleteProgram(pending.program);
    gl->DeleteBuffers(1, &pending.buffer);
    W3_CHECK(gl->GetError() == GL_NO_ERROR_VAL, "pending write gate glGetError");
    pthread_cond_destroy(&pending.sync.cv);
    pthread_mutex_destroy(&pending.sync.mu);
    printf("WINK_PENDING_WRITE_OK held=%u\n", (unsigned)W3_STORED_BY_THREAD);
    fflush(stdout);
    W3_CHECK(run_threaded_map_model(shared->ctx_a, shared->ctx_b, shared->offscreen_surf),
             "random map sequences on two threads");
    printf("WINK_THREADED_MAP_MODEL_OK\n");
    fflush(stdout);
}

/* ------------------------------------------------------------------------- */
/* Gate 5: A context that went quiet, beside one that lets go of memory      */
/* ------------------------------------------------------------------------- */

/* gex_wgpu_screen.c: what was let go of and an open batch may still use. */
extern volatile uint64_t gex_wgpu_doomed_bytes;

typedef struct ChurnJob ChurnJob;

struct ChurnJob {
    const ThreadSharedState *st;
    wink_context *ctx;
    /* One turn: uses `bytes` of GPU memory, which it then lets go of. */
    void (*turn)(const ChurnJob *job);
    const char *label;
    GLsizei tex_dim;
    uint64_t bytes;
    uint64_t held_bytes;
    GLuint compute_prog;
    /* Passed once the thread's context is current, and once it may draw. */
    pthread_barrier_t gate;
};

static void churn_draw(const ChurnJob *job) {
    const ThreadSharedState *st = job->st;
    const ThreadedGl *gl = st->gl;
    GLuint tex = 0u;
    gl->GenTextures(1, &tex);
    gl->BindTexture(GL_TEXTURE_2D_VAL, tex);
    gl->TexParameteri(GL_TEXTURE_2D_VAL, GL_TEXTURE_MIN_FILTER_VAL, GL_NEAREST_VAL);
    gl->TexImage2D(
        GL_TEXTURE_2D_VAL, 0, GL_RGBA8_VAL, job->tex_dim, job->tex_dim, 0,
        GL_RGBA_VAL, GL_UNSIGNED_BYTE_VAL, NULL
    );
    draw_textured_quad(gl, st->shared_prog, st->shared_vbo, tex, 1.0f, 1.0f, 1.0f);
    gl->DeleteTextures(1, &tex);
    gl->Flush();
}

/* Does not flush: a dispatch is submitted as it is made. */
static void churn_dispatch(const ChurnJob *job) {
    const ThreadedGl *gl = job->st->gl;
    GLuint buf = 0u;
    gl->GenBuffers(1, &buf);
    gl->BindBufferBase(GL_SHADER_STORAGE_BUFFER_VAL, 0u, buf);
    gl->BufferData(GL_SHADER_STORAGE_BUFFER_VAL, (GLsizeiptr)job->bytes, NULL, GL_STATIC_DRAW_VAL);
    gl->UseProgram(job->compute_prog);
    gl->DispatchCompute(1u, 1u, 1u);
    gl->DeleteBuffers(1, &buf);
}

/* The thread's context is current before the idle one draws: making one current
 * flushes the context that Mesa's GL thread ran last. */
static void *churn_fn(void *arg) {
    ChurnJob *job = (ChurnJob *)arg;
    const ThreadSharedState *st = job->st;
    const ThreadedGl *gl = st->gl;
    W3_CHECK(wink_make_current(job->ctx, st->offscreen_surf, st->offscreen_surf) == WINK_OK,
             "churn make_current");
    if (job->turn == churn_dispatch) job->compute_prog = create_compute_program(gl);
    pthread_barrier_wait(&job->gate);
    pthread_barrier_wait(&job->gate);
    for (int turn = 0; turn < W3_IDLE_TURNS; ++turn) job->turn(job);
    /* Mesa's GL thread has run all of it, and submits nothing for the answer. */
    W3_CHECK(gl->GetError() == GL_NO_ERROR_VAL, "churn glGetError");
    job->held_bytes = gex_wgpu_doomed_bytes;
    if (job->compute_prog != 0u) gl->DeleteProgram(job->compute_prog);
    job->compute_prog = 0u;
    W3_CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "churn release");
    return NULL;
}

/* Returns with the thread's context current and nothing drawn. */
static pthread_t start_churn(ChurnJob *job) {
    pthread_t thread;
    W3_CHECK(pthread_barrier_init(&job->gate, NULL, 2) == 0, "pthread_barrier_init churn");
    W3_CHECK(pthread_create(&thread, NULL, churn_fn, job) == 0, "pthread_create churn");
    pthread_barrier_wait(&job->gate);
    return thread;
}

static void release_churn(ChurnJob *job) {
    pthread_barrier_wait(&job->gate);
}

static void join_churn(ChurnJob *job, pthread_t thread) {
    W3_CHECK(pthread_join(thread, NULL) == 0, "pthread_join churn");
    pthread_barrier_destroy(&job->gate);
}

static void draw_half(const ThreadSharedState *st, bool right, float r, float g, float b) {
    const GLsizei half = (GLsizei)(W3_WIN_DIM / 2u);
    draw_textured_columns(
        st->gl, right ? half : 0, half, st->shared_prog, st->shared_vbo, st->shared_tex, r, g, b
    );
}

static void assert_halves(const ThreadedGl *gl, const char *label) {
    const GLint quarter = (GLint)(W3_WIN_DIM / 4u);
    assert_pixel(gl, quarter, W3_TEX_R, 0u, 0u, label);
    assert_pixel(gl, quarter * 3, 0u, 0u, W3_TEX_B, label);
}

/* With ctx_a on this thread and its draws recorded: what is held once another
 * context has let go of W3_IDLE_TURNS textures. `thread` has its context
 * current already. */
static uint64_t churn_beside(ChurnJob *job, pthread_t thread) {
    release_churn(job);
    join_churn(job, thread);
    printf("WINK_IDLE_CONTEXT %s held=%llu\n", job->label, (unsigned long long)job->held_bytes);
    fflush(stdout);
    return job->held_bytes;
}

/* With ctx_a current and its window cleared: draws one half, lets `job` run
 * beside that open batch, then draws the other half. */
static void assert_idle_batch_holds_little(const ThreadSharedState *st, ChurnJob *job) {
    const ThreadedGl *gl = st->gl;
    pthread_t thread = start_churn(job);
    clear_window(gl);
    draw_half(st, false, 1.0f, 0.0f, 0.0f);
    /* Mesa's GL thread answers once it has run the draw, and submits nothing. */
    W3_CHECK(gl->IsQuery(1u) == GL_FALSE_VAL, "glIsQuery of no query");
    W3_CHECK(churn_beside(job, thread) <= W3_IDLE_HELD_MAX_BYTES,
             "an idle batch held what another context let go of");
    draw_half(st, true, 0.0f, 0.0f, 1.0f);
    assert_halves(gl, "idle context after its batch was submitted");
}

/* NULL where the GPU has too few limits for compute shaders. */
static wink_context *create_compute_context(const ThreadSharedState *st) {
    wink_context_attribs attribs;
    wink_context_attribs_default(&attribs);
    attribs.api = WINK_API_OPENGL_CORE;
    attribs.major = W3_COMPUTE_GL_MAJOR;
    attribs.minor = W3_COMPUTE_GL_MINOR;
    attribs.share = st->ctx_a;
    int status = WINK_OK;
    return wink_context_create(&attribs, &status);
}

static void run_idle_context_gate(const ThreadSharedState *st) {
    const ThreadedGl *gl = st->gl;
    const uint64_t small_bytes =
        (uint64_t)W3_IDLE_SMALL_TEX_DIM * W3_IDLE_SMALL_TEX_DIM * W3_IDLE_TEXEL_BYTES;
    const uint64_t large_bytes = (uint64_t)W3_IDLE_TEX_DIM * W3_IDLE_TEX_DIM * W3_IDLE_TEXEL_BYTES;
    ChurnJob small = {
        .st = st, .ctx = st->ctx_b, .turn = churn_draw, .label = "small",
        .tex_dim = W3_IDLE_SMALL_TEX_DIM, .bytes = small_bytes
    };
    ChurnJob large = {
        .st = st, .ctx = st->ctx_b, .turn = churn_draw, .label = "large",
        .tex_dim = W3_IDLE_TEX_DIM, .bytes = large_bytes
    };
    ChurnJob dispatches = {
        .st = st, .ctx = create_compute_context(st), .turn = churn_dispatch,
        .label = "dispatches", .bytes = large_bytes
    };
    pthread_t thread = start_churn(&small);
    W3_CHECK(wink_make_current(st->ctx_a, st->wayland_surf, st->wayland_surf) == WINK_OK,
             "idle gate make_current(ctx_a)");
    clear_window(gl);
    draw_half(st, false, 1.0f, 0.0f, 0.0f);
    W3_CHECK(gl->IsQuery(1u) == GL_FALSE_VAL, "glIsQuery of no query");

    /* This context's batch stays open. Too little waits for it to cost a submit:
       all but what the other context still has bound. */
    W3_CHECK(churn_beside(&small, thread) >= small_bytes * (W3_IDLE_TURNS / 2),
             "an idle batch was submitted for little");
    draw_half(st, true, 0.0f, 0.0f, 1.0f);
    assert_halves(gl, "idle context whose batch stayed open");

    assert_idle_batch_holds_little(st, &large);
    if (dispatches.ctx != NULL) {
        assert_idle_batch_holds_little(st, &dispatches);
        wink_context_destroy(dispatches.ctx);
    }

    /* And while both threads record at once. */
    thread = start_churn(&large);
    release_churn(&large);
    for (int turn = 0; turn < W3_IDLE_TURNS; ++turn) {
        clear_window(gl);
        draw_half(st, false, 1.0f, 0.0f, 0.0f);
        draw_half(st, true, 0.0f, 0.0f, 1.0f);
        assert_halves(gl, "two contexts recording at once");
    }
    join_churn(&large, thread);
    W3_CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "idle gate release ctx_a");
    printf("WINK_IDLE_CONTEXT_OK\n");
    fflush(stdout);
}

/* ------------------------------------------------------------------------- */
/* Gate 6: The GPU runs out of memory                                        */
/* ------------------------------------------------------------------------- */
static void assert_out_of_memory_once(const ThreadedGl *gl, const char *label) {
    const GLenum first = gl->GetError();
    const GLenum second = gl->GetError();
    printf("WINK_OUT_OF_MEMORY %s first=0x%x second=0x%x\n", label, first, second);
    fflush(stdout);
    W3_CHECK(first == GL_OUT_OF_MEMORY_VAL, label);
    W3_CHECK(second == GL_NO_ERROR_VAL, label);
}

/* WebGPU names no context, so each one gets the error, and gets it once. */
static void run_out_of_memory_gate(const ThreadSharedState *st) {
    const ThreadedGl *gl = st->gl;
    W3_CHECK(wink_make_current(st->ctx_a, st->wayland_surf, st->wayland_surf) == WINK_OK,
             "out of memory gate make_current(ctx_a)");
    W3_CHECK(gl->GetError() == GL_NO_ERROR_VAL, "glGetError before the GPU runs out of memory");
    const uint32_t errors_before = wink_waffle_webgpu_error_count();

    /* 64 GiB, through the device: Mesa refuses a GL texture of this size itself. */
    WGPUDevice dev = (WGPUDevice)wink_webgpu_device();
    WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
    desc.size = (WGPUExtent3D){ W3_HUGE_TEX_DIM, W3_HUGE_TEX_DIM, W3_HUGE_TEX_LAYERS };
    desc.format = WGPUTextureFormat_RGBA8Unorm;
    desc.usage = WGPUTextureUsage_RenderAttachment;
    WGPUTexture huge = wgpuDeviceCreateTexture(dev, &desc);
    for (int i = 0; i < W3_HUGE_TEX_POLL_RETRIES && wink_waffle_webgpu_error_count() == errors_before; ++i) {
        /* Waits for the GPU without presenting: the window keeps its last frame. */
        clear_window(gl);
        assert_center_pixel(gl, 0u, 0u, 0u, "clear while the GPU runs out of memory");
    }
    W3_CHECK(wink_waffle_webgpu_error_count() == errors_before + 1u, "the huge texture is one WebGPU error");
    if (huge != NULL) wgpuTextureRelease(huge);

    assert_out_of_memory_once(gl, "current context");
    W3_CHECK(wink_make_current(st->ctx_b, st->offscreen_surf, st->offscreen_surf) == WINK_OK,
             "out of memory gate make_current(ctx_b)");
    assert_out_of_memory_once(gl, "shared context");

    /* Both go on drawing. */
    draw_textured_quad(gl, st->shared_prog, st->shared_vbo, st->shared_tex, 1.0f, 1.0f, 1.0f);
    assert_center_pixel(gl, W3_TEX_R, W3_TEX_G, W3_TEX_B, "draw after the GPU ran out of memory");
    W3_CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "out of memory gate release ctx_b");
    wink_waffle_reset_error_count();
    printf("WINK_OUT_OF_MEMORY_OK\n");
    fflush(stdout);
}

/* ------------------------------------------------------------------------- */
/* Gate 7: A context is destroyed while a newer one waits for its first bind */
/* ------------------------------------------------------------------------- */
static wink_context *create_core_context(void) {
    wink_context_attribs attribs;
    wink_context_attribs_default(&attribs);
    attribs.api = WINK_API_OPENGL_CORE;
    attribs.major = 3;
    attribs.minor = 2;
    int status = WINK_OK;
    wink_context *ctx = wink_context_create(&attribs, &status);
    W3_CHECK(ctx != NULL && status == WINK_OK, "create context for its first bind");
    return ctx;
}

/* As when a program tries out a context before it takes one. The driver thread
   serves both, and destroying one must not count as the other's first bind. */
static void run_first_bind_gate(const ThreadSharedState *st) {
    const ThreadedGl *gl = st->gl;
    wink_context *older = create_core_context();
    wink_context *newer = create_core_context();
    wink_context_destroy(older);

    W3_CHECK(wink_make_current(newer, st->offscreen_surf, st->offscreen_surf) == WINK_OK,
             "first bind gate make_current");
    gl->ClearColor(1.0f, 0.0f, 1.0f, 1.0f);
    gl->Clear(GL_COLOR_BUFFER_BIT_VAL);
    assert_center_pixel(gl, UINT8_MAX, 0u, UINT8_MAX, "first bind after another context was destroyed");
    W3_CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "first bind gate release");
    wink_context_destroy(newer);
    printf("WINK_FIRST_BIND_OK\n");
    fflush(stdout);
}

/* ------------------------------------------------------------------------- */
/* Gate 8: Clean shutdown with an in-flight multi-slice GPU readback         */
/* ------------------------------------------------------------------------- */
static void launch_inflight_readback_before_shutdown(WGPUBuffer *out_buf, PreArrivalMapOut *out_map) {
    WGPUDevice dev = (WGPUDevice)wink_webgpu_device();
    W3_CHECK(dev != NULL, "device live before teardown");
    WGPUQueue queue = wgpuDeviceGetQueue(dev);
    W3_CHECK(queue != NULL, "queue live before teardown");

    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = W3_TEARDOWN_READBACK_BYTES;
    bd.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
    WGPUBuffer buf = wgpuDeviceCreateBuffer(dev, &bd);
    W3_CHECK(buf != NULL, "create teardown readback buffer");

    uint8_t *zeros = (uint8_t *)calloc(1u, W3_TEARDOWN_READBACK_BYTES);
    W3_CHECK(zeros != NULL, "calloc teardown payload");
    wgpuQueueWriteBuffer(queue, buf, 0u, zeros, W3_TEARDOWN_READBACK_BYTES);
    free(zeros);

    out_map->called = 0;
    out_map->status = WGPUMapAsyncStatus_Error;
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_WaitAnyOnly;
    mcb.callback = on_pre_map;
    mcb.userdata1 = out_map;
    (void)wgpuBufferMapAsync(buf, WGPUMapMode_Read, 0u, W3_TEARDOWN_READBACK_BYTES, mcb);
    wgpuQueueRelease(queue);
    *out_buf = buf;
}

int main(void) {
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();

    WinkWaylandWindow win;
    W3_CHECK(wink_wl_window_open(&win, "wink-threaded-test", W3_WIN_DIM, W3_WIN_DIM),
             "wink_wl_window_open");

    wink_init_attribs init_a;
    wink_init_attribs_default(&init_a);
    init_a.flags = WINK_INIT_GL_ON_MAIN_THREAD;
    W3_CHECK(wink_init(&init_a) == WINK_OK, "wink_init");

    run_pre_arrival_gate();

    WinkWaffleSurfaceDesc wl_desc;
    memset(&wl_desc, 0, sizeof(wl_desc));
    wl_desc.kind = WINK_WAFFLE_SURFACE_WAYLAND;
    wl_desc.wl_display = win.display;
    wl_desc.wl_surface = win.wl_surface;

    wink_surface_attribs surf_a;
    wink_surface_attribs_default(&surf_a);
    surf_a.width = (int32_t)win.width;
    surf_a.height = (int32_t)win.height;
    surf_a.alpha_bits = W3_ALPHA_BITS;
    surf_a.depth_bits = W3_DEPTH_BITS;
    surf_a.native_layer = &wl_desc;
    int status = WINK_OK;
    wink_surface *wayland_surf = wink_surface_create(&surf_a, &status);
    W3_CHECK(wayland_surf != NULL && status == WINK_OK, "create wayland surface");

    wink_surface_attribs off_a;
    wink_surface_attribs_default(&off_a);
    off_a.width = (int32_t)W3_WIN_DIM;
    off_a.height = (int32_t)W3_WIN_DIM;
    off_a.alpha_bits = W3_ALPHA_BITS;
    off_a.depth_bits = W3_DEPTH_BITS;
    off_a.offscreen = 1u;
    wink_surface *offscreen_surf = wink_surface_create(&off_a, &status);
    W3_CHECK(offscreen_surf != NULL && status == WINK_OK, "create offscreen surface");

    wink_context_attribs ctx_a_att;
    wink_context_attribs_default(&ctx_a_att);
    ctx_a_att.api = WINK_API_OPENGL_CORE;
    ctx_a_att.major = 3;
    ctx_a_att.minor = 2;
    wink_context *ctx_a = wink_context_create(&ctx_a_att, &status);
    W3_CHECK(ctx_a != NULL && status == WINK_OK, "create ctx_a");

    wink_context_attribs ctx_b_att = ctx_a_att;
    ctx_b_att.share = ctx_a;
    wink_context *ctx_b = wink_context_create(&ctx_b_att, &status);
    W3_CHECK(ctx_b != NULL && status == WINK_OK, "create shared ctx_b");

    ThreadedGl gl;
    load_gl(&gl);

    ThreadSharedState shared;
    memset(&shared, 0, sizeof(shared));
    shared.gl = &gl;
    shared.wayland_surf = wayland_surf;
    shared.offscreen_surf = offscreen_surf;
    shared.ctx_a = ctx_a;
    shared.ctx_b = ctx_b;
    pthread_mutex_init(&shared.mu, NULL);
    pthread_cond_init(&shared.cv, NULL);

    pthread_t ta;
    pthread_t tb;
    W3_CHECK(pthread_create(&ta, NULL, thread_a_fn, &shared) == 0, "pthread_create Thread A");
    W3_CHECK(pthread_create(&tb, NULL, thread_b_fn, &shared) == 0, "pthread_create Thread B");

    /* Wait for Thread A to present Frame 1 and compositor to acknowledge it before Frame 2. */
    wait_stage(&shared, STAGE_A_HANDED_OFF);
    wait_compositor_ping(&win);
    advance_stage(&shared, STAGE_MAIN_ACK_FRAME1);

    W3_CHECK(pthread_join(ta, NULL) == 0, "pthread_join Thread A");
    W3_CHECK(pthread_join(tb, NULL) == 0, "pthread_join Thread B");
    pthread_cond_destroy(&shared.cv);
    pthread_mutex_destroy(&shared.mu);

    /* Wait for compositor to observe Thread B's Frame 2 before Main renders Frame 3. */
    wait_compositor_ping(&win);

    run_idle_context_gate(&shared);
    run_out_of_memory_gate(&shared);
    run_first_bind_gate(&shared);

    /* Gate 3: Both sibling pthreads have exited cleanly; main thread acquires ctx_a,
       renders Frame 3 with blue tint [0, 0, 240, 255], verifies glReadPixels, and presents. */
    W3_CHECK(wink_make_current(ctx_a, wayland_surf, wayland_surf) == WINK_OK,
             "Main make_current(ctx_a) after sibling exit");
    draw_textured_quad(&gl, shared.shared_prog, shared.shared_vbo, shared.shared_tex, 0.0f, 0.0f, 1.0f);
    assert_center_pixel(&gl, 0u, 0u, W3_TEX_B, "Main Frame 3 after sibling exit");
    W3_CHECK(wink_swap_buffers(wayland_surf) == WINK_OK, "Main swap Frame 3");
    printf("WINK_MAIN_AFTER_SIBLING_EXIT_OK r=0 g=0 b=%u\n", (unsigned)W3_TEX_B);
    fflush(stdout);

    run_pending_write_gate(&shared);

    /* Wait for compositor close event so browser E2E can verify all 3 presented frames. */
    while (!win.closed) {
        W3_CHECK(wink_wl_window_wait_event(&win), "wait compositor close");
    }

    /* Gate 8: Leave a 1 MiB multi-slice GPU readback + GL flush in flight across teardown! */
    gl.DeleteProgram(shared.shared_prog);
    gl.DeleteBuffers(1, &shared.shared_vbo);
    gl.DeleteTextures(1, &shared.shared_tex);
    gl.Flush();

    WGPUBuffer inflight_buf = NULL;
    PreArrivalMapOut inflight_map = { 0, WGPUMapAsyncStatus_Error };
    launch_inflight_readback_before_shutdown(&inflight_buf, &inflight_map);

    size_t peak_pages = __builtin_wasm_memory_size(0);
    W3_CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "Main release ctx_a");
    wink_context_destroy(ctx_b);
    wink_context_destroy(ctx_a);
    wink_surface_destroy(offscreen_surf);
    wink_surface_destroy(wayland_surf);
    wgpuBufferRelease(inflight_buf);
    wink_shutdown();
    wink_wl_window_close(&win);

    uint32_t gpu_errs = wink_waffle_webgpu_error_count();
    int dev_lost = wink_waffle_unexpected_device_lost();
    printf(
        "WINK_THREADED_OK webgpu_errors=%u device_lost=%d peak_pages=%zu\n",
        gpu_errs, dev_lost, peak_pages
    );
    fflush(stdout);
    W3_CHECK(gpu_errs == 0u, "zero WebGPU errors");
    W3_CHECK(dev_lost == 0, "zero device lost");
    return 0;
}
