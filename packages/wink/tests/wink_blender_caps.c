/* SPDX-License-Identifier: MIT */
/*
 * wink-blender-caps: does Blender 5.2.6's OpenGL backend start on this Wink device?
 *
 * Blender refuses a GUI start at two points, both reproduced here without
 * copying Blender code:
 *
 *   1. GHOST_WindowWayland::newDrawingContext asks for an OpenGL core context
 *      4.6, 4.5, 4.4 and then 4.3 (flags 0) and gives up when none is created
 *      (intern/ghost/intern/GHOST_WindowWayland.cc:2299-2317).
 *   2. GLBackend::platform_init marks the platform unsupported unless
 *      epoxy_gl_version() >= 43, the smallest of the vertex, fragment and
 *      compute shader storage block limits is >= 12, and GL_ARB_shader_draw_parameters
 *      and GL_ARB_clip_control are present (source/blender/gpu/opengl/gl_backend.cc:223-315).
 *      WM_platform_support_perform_checks then exits (wm_init_exit.cc:316-317).
 *
 * epoxy_gl_version and epoxy_has_gl_extension follow libepoxy 1.5's dispatch_common.c.
 * When no 4.x context exists, the four checks run on the highest core context Wink
 * offers so the receipt still names every failing check. The receipt is one JSON
 * line prefixed with WINK_BLENDER_CAPS. It reports what the device grants and what
 * GL Wink built from it; nothing is raised or rounded.
 */
#include <ctype.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include <webgpu/webgpu.h>

#include "wink.h"
#include "wink_waffle.h"

typedef unsigned int GLenum;
typedef unsigned int GLuint;
typedef int GLint;
typedef int GLsizei;
typedef unsigned char GLubyte;
typedef char GLchar;
typedef long GLsizeiptr;
typedef long GLintptr;

enum {
    GL_NO_ERROR = 0x0000u,
    GL_VENDOR = 0x1F00u,
    GL_RENDERER = 0x1F01u,
    GL_VERSION = 0x1F02u,
    GL_EXTENSIONS = 0x1F03u,
    GL_NUM_EXTENSIONS = 0x821Du,
    GL_SHADING_LANGUAGE_VERSION = 0x8B8Cu,
    GL_MAX_SHADER_STORAGE_BLOCK_SIZE = 0x90DEu,
    GL_MAX_UNIFORM_BLOCK_SIZE = 0x8A30u,
    GL_MAX_VERTEX_SHADER_STORAGE_BLOCKS = 0x90D6u,
    GL_MAX_FRAGMENT_SHADER_STORAGE_BLOCKS = 0x90DAu,
    GL_MAX_COMPUTE_SHADER_STORAGE_BLOCKS = 0x90DBu,
    GL_MAX_TEXTURE_BUFFER_SIZE = 0x8C2Bu,
    GL_OUT_OF_MEMORY = 0x0505u,
    GL_COPY_WRITE_BUFFER = 0x8F37u,
    GL_SHADER_STORAGE_BUFFER = 0x90D2u,
    GL_TEXTURE_BUFFER = 0x8C2Au,
    GL_STATIC_DRAW = 0x88E4u,
    GL_RGBA32F = 0x8814u,
    GL_RGBA8 = 0x8058u,
    GL_RGBA = 0x1908u,
    GL_UNSIGNED_BYTE = 0x1401u,
    GL_TEXTURE_2D = 0x0DE1u,
    GL_FRAMEBUFFER = 0x8D40u,
    GL_COLOR_ATTACHMENT0 = 0x8CE0u,
    GL_FRAMEBUFFER_COMPLETE = 0x8CD5u,
    GL_VERTEX_SHADER = 0x8B31u,
    GL_FRAGMENT_SHADER = 0x8B30u,
    GL_LINK_STATUS = 0x8B82u,
    GL_TRIANGLES = 0x0004u
};

/* Buffer limit checks: a buffer of each GL maximum must allocate and draw, one
 * unit past 1 GiB must fail with GL_OUT_OF_MEMORY. RGBA32F is the widest texel. */
enum {
    RGBA32F_TEXEL_BYTES = 16,
    /* gex_wgpu_resource_create refuses a larger GL buffer. */
    GL_BUFFER_MAX = 1 << 30,
    FULL_SCREEN_TRIANGLE_VERTICES = 3,
    PIXEL_CHANNELS = 4,
    BUFFER_LIMIT_CHECKS = 2,
    SSBO_GL_VERSION = 43
};

enum {
    BLENDER_GL_VERSION_FLOOR = 43,
    BLENDER_SSBO_BINDINGS_FLOOR = 12,
    BLENDER_GHOST_MAJOR = 4,
    BLENDER_GHOST_MINOR_FIRST = 6,
    BLENDER_GHOST_MINOR_LAST = 3,
    BLENDER_GHOST_ATTEMPTS = BLENDER_GHOST_MINOR_FIRST - BLENDER_GHOST_MINOR_LAST + 1,
    EPOXY_VERSION_FACTOR = 10,
    EPOXY_GL3_VERSION = 30,
    WINK_HIGHEST_VERSION = 0
};

/* Process exit codes: the probe ran and Blender would start, the probe ran and
 * Blender would refuse, or the probe itself could not run. */
enum {
    CAPS_EXIT_BLENDER_STARTS = 0,
    CAPS_EXIT_PROBE_FAILED = 1,
    CAPS_EXIT_BLENDER_REFUSES = 3
};

typedef const GLubyte *(*PFN_glGetString)(GLenum);
typedef const GLubyte *(*PFN_glGetStringi)(GLenum, GLuint);
typedef void (*PFN_glGetIntegerv)(GLenum, GLint *);
typedef GLenum (*PFN_glGetError)(void);

typedef void (*PFN_glGenObjects)(GLsizei, GLuint *);
typedef void (*PFN_glDeleteObjects)(GLsizei, const GLuint *);
typedef void (*PFN_glBindBuffer)(GLenum, GLuint);
typedef void (*PFN_glBufferData)(GLenum, GLsizeiptr, const void *, GLenum);
typedef void (*PFN_glBindBufferRange)(GLenum, GLuint, GLuint, GLintptr, GLsizeiptr);
typedef void (*PFN_glBindObject)(GLenum, GLuint);
typedef void (*PFN_glBindVertexArray)(GLuint);
typedef void (*PFN_glTexBuffer)(GLenum, GLenum, GLuint);
typedef void (*PFN_glTexImage2D)(GLenum, GLint, GLint, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *);
typedef void (*PFN_glFramebufferTexture2D)(GLenum, GLenum, GLenum, GLuint, GLint);
typedef GLenum (*PFN_glCheckFramebufferStatus)(GLenum);
typedef GLuint (*PFN_glCreateShader)(GLenum);
typedef void (*PFN_glShaderSource)(GLuint, GLsizei, const GLchar *const *, const GLint *);
typedef void (*PFN_glUseObject)(GLuint);
typedef GLuint (*PFN_glCreateProgram)(void);
typedef void (*PFN_glAttachShader)(GLuint, GLuint);
typedef void (*PFN_glGetProgramiv)(GLuint, GLenum, GLint *);
typedef void (*PFN_glViewport)(GLint, GLint, GLsizei, GLsizei);
typedef void (*PFN_glDrawArrays)(GLenum, GLint, GLsizei);
typedef void (*PFN_glReadPixels)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *);

typedef struct ProbeGl {
    PFN_glGetString GetString;
    PFN_glGetStringi GetStringi;
    PFN_glGetIntegerv GetIntegerv;
    PFN_glGetError GetError;
    PFN_glGenObjects GenBuffers;
    PFN_glDeleteObjects DeleteBuffers;
    PFN_glBindBuffer BindBuffer;
    PFN_glBufferData BufferData;
    PFN_glBindBufferRange BindBufferRange;
    PFN_glGenObjects GenTextures;
    PFN_glDeleteObjects DeleteTextures;
    PFN_glBindObject BindTexture;
    PFN_glTexBuffer TexBuffer;
    PFN_glTexImage2D TexImage2D;
    PFN_glGenObjects GenFramebuffers;
    PFN_glDeleteObjects DeleteFramebuffers;
    PFN_glBindObject BindFramebuffer;
    PFN_glFramebufferTexture2D FramebufferTexture2D;
    PFN_glCheckFramebufferStatus CheckFramebufferStatus;
    PFN_glGenObjects GenVertexArrays;
    PFN_glDeleteObjects DeleteVertexArrays;
    PFN_glBindVertexArray BindVertexArray;
    PFN_glCreateShader CreateShader;
    PFN_glShaderSource ShaderSource;
    PFN_glUseObject CompileShader;
    PFN_glUseObject DeleteShader;
    PFN_glCreateProgram CreateProgram;
    PFN_glAttachShader AttachShader;
    PFN_glUseObject LinkProgram;
    PFN_glGetProgramiv GetProgramiv;
    PFN_glUseObject UseProgram;
    PFN_glUseObject DeleteProgram;
    PFN_glViewport Viewport;
    PFN_glDrawArrays DrawArrays;
    PFN_glReadPixels ReadPixels;
} ProbeGl;

typedef struct BufferLimitCheck {
    const char *limit;
    GLint value;
    int64_t bytes;
    GLenum at_max;
    GLenum past_max;
} BufferLimitCheck;

typedef struct BufferLimitDraw {
    bool ssbo;
    bool linked;
    GLenum error;
    unsigned char pixel[PIXEL_CHANNELS];
} BufferLimitDraw;

typedef struct GhostAttempt {
    int minor;
    int status;
} GhostAttempt;

typedef struct LimitQuery {
    GLint value;
    GLenum error;
} LimitQuery;

typedef struct BlenderChecks {
    int gl_version;
    LimitQuery ssbo_vertex;
    LimitQuery ssbo_fragment;
    LimitQuery ssbo_compute;
    GLint ssbo_min;
    bool draw_parameters;
    bool clip_control;
} BlenderChecks;

/* WebGPU capabilities that decide whether Mesa's compute_version (src/mesa/main/version.c)
 * can reach GL 4.3 on gex_wgpu. `gl` is the GL version whose requirement the cap feeds. */
typedef uint32_t (*FloorCapReader)(WGPUDevice device, const WGPULimits *limits);

typedef struct FloorCap {
    const char *name;
    FloorCapReader read;
    uint32_t required;
    int gl;
    const char *gl_requirement;
} FloorCap;

static uint32_t read_dual_source(WGPUDevice device, const WGPULimits *limits) {
    (void)limits;
    return wgpuDeviceHasFeature(device, WGPUFeatureName_DualSourceBlending) ? 1u : 0u;
}

static uint32_t read_texture_2d(WGPUDevice device, const WGPULimits *limits) {
    (void)device;
    return limits->maxTextureDimension2D;
}

static uint32_t read_array_layers(WGPUDevice device, const WGPULimits *limits) {
    (void)device;
    return limits->maxTextureArrayLayers;
}

static uint32_t read_compute_invocations(WGPUDevice device, const WGPULimits *limits) {
    (void)device;
    return limits->maxComputeInvocationsPerWorkgroup;
}

static const FloorCap k_floor_caps[] = {
    { "dual-source-blending", read_dual_source, 1u, 33, "ARB_blend_func_extended" },
    { "maxTextureDimension2D", read_texture_2d, 16384u, 41, "MaxTextureSize >= 16384" },
    { "maxTextureArrayLayers", read_array_layers, 2048u, 41, "MaxArrayTextureLayers >= 2048" },
    { "maxComputeInvocationsPerWorkgroup", read_compute_invocations, 1024u, 43, "ARB_compute_shader" },
};

enum { FLOOR_CAP_COUNT = sizeof(k_floor_caps) / sizeof(k_floor_caps[0]) };

static void json_string(const char *s) {
    putchar('"');
    for (const unsigned char *p = (const unsigned char *)(s ? s : ""); *p != '\0'; ++p) {
        if (*p == '"' || *p == '\\') {
            printf("\\%c", *p);
            continue;
        }
        if (*p < 0x20u) {
            printf("\\u%04x", *p);
            continue;
        }
        putchar(*p);
    }
    putchar('"');
}

static void json_string_view(WGPUStringView view) {
    char buf[256];
    size_t len = view.data == NULL ? 0u : view.length;
    if (view.data != NULL && len == WGPU_STRLEN) len = strlen(view.data);
    if (len >= sizeof(buf)) len = sizeof(buf) - 1u;
    if (len > 0u) memcpy(buf, view.data, len);
    buf[len] = '\0';
    json_string(buf);
}

#define LOAD_GL(gl, member, name) \
    ((gl)->member = (__typeof__((gl)->member))wink_get_proc_address(name), (gl)->member != NULL)

static bool load_gl(ProbeGl *gl) {
    return LOAD_GL(gl, GetString, "glGetString") && LOAD_GL(gl, GetStringi, "glGetStringi") &&
           LOAD_GL(gl, GetIntegerv, "glGetIntegerv") && LOAD_GL(gl, GetError, "glGetError") &&
           LOAD_GL(gl, GenBuffers, "glGenBuffers") && LOAD_GL(gl, DeleteBuffers, "glDeleteBuffers") &&
           LOAD_GL(gl, BindBuffer, "glBindBuffer") && LOAD_GL(gl, BufferData, "glBufferData") &&
           LOAD_GL(gl, BindBufferRange, "glBindBufferRange") &&
           LOAD_GL(gl, GenTextures, "glGenTextures") && LOAD_GL(gl, DeleteTextures, "glDeleteTextures") &&
           LOAD_GL(gl, BindTexture, "glBindTexture") && LOAD_GL(gl, TexBuffer, "glTexBuffer") &&
           LOAD_GL(gl, TexImage2D, "glTexImage2D") && LOAD_GL(gl, GenFramebuffers, "glGenFramebuffers") &&
           LOAD_GL(gl, DeleteFramebuffers, "glDeleteFramebuffers") &&
           LOAD_GL(gl, BindFramebuffer, "glBindFramebuffer") &&
           LOAD_GL(gl, FramebufferTexture2D, "glFramebufferTexture2D") &&
           LOAD_GL(gl, CheckFramebufferStatus, "glCheckFramebufferStatus") &&
           LOAD_GL(gl, GenVertexArrays, "glGenVertexArrays") &&
           LOAD_GL(gl, DeleteVertexArrays, "glDeleteVertexArrays") &&
           LOAD_GL(gl, BindVertexArray, "glBindVertexArray") && LOAD_GL(gl, CreateShader, "glCreateShader") &&
           LOAD_GL(gl, ShaderSource, "glShaderSource") && LOAD_GL(gl, CompileShader, "glCompileShader") &&
           LOAD_GL(gl, DeleteShader, "glDeleteShader") && LOAD_GL(gl, CreateProgram, "glCreateProgram") &&
           LOAD_GL(gl, AttachShader, "glAttachShader") && LOAD_GL(gl, LinkProgram, "glLinkProgram") &&
           LOAD_GL(gl, GetProgramiv, "glGetProgramiv") && LOAD_GL(gl, UseProgram, "glUseProgram") &&
           LOAD_GL(gl, DeleteProgram, "glDeleteProgram") && LOAD_GL(gl, Viewport, "glViewport") &&
           LOAD_GL(gl, DrawArrays, "glDrawArrays") && LOAD_GL(gl, ReadPixels, "glReadPixels");
}

static const char *gl_string(const ProbeGl *gl, GLenum name) {
    return (const char *)gl->GetString(name);
}

static void drain_gl_errors(const ProbeGl *gl) {
    while (gl->GetError() != GL_NO_ERROR) {
    }
}

/* libepoxy epoxy_gl_version(): skip to the first digit of GL_VERSION, read "%i.%i". */
static int epoxy_gl_version(const ProbeGl *gl) {
    const char *version = gl_string(gl, GL_VERSION);
    if (version == NULL) return 0;
    while (*version != '\0' && !isdigit((unsigned char)*version)) version++;
    int major = 0;
    int minor = 0;
    if (sscanf(version, "%i.%i", &major, &minor) != 2) return 0;
    return EPOXY_VERSION_FACTOR * major + minor;
}

static bool extension_in_string(const char *list, const char *ext) {
    size_t len = strlen(ext);
    for (const char *at = strstr(list, ext); at != NULL; at = strstr(at + 1, ext)) {
        bool starts = at == list || at[-1] == ' ';
        bool ends = at[len] == '\0' || at[len] == ' ';
        if (starts && ends) return true;
    }
    return false;
}

/* libepoxy epoxy_has_gl_extension(): GL_EXTENSIONS below 3.0, glGetStringi from 3.0. */
static bool epoxy_has_gl_extension(const ProbeGl *gl, const char *ext) {
    if (epoxy_gl_version(gl) < EPOXY_GL3_VERSION) {
        const char *list = gl_string(gl, GL_EXTENSIONS);
        return list != NULL && extension_in_string(list, ext);
    }
    GLint count = 0;
    gl->GetIntegerv(GL_NUM_EXTENSIONS, &count);
    for (GLint i = 0; i < count; ++i) {
        const char *name = (const char *)gl->GetStringi(GL_EXTENSIONS, (GLuint)i);
        if (name == NULL) return false;
        if (strcmp(name, ext) == 0) return true;
    }
    return false;
}

static LimitQuery query_limit(const ProbeGl *gl, GLenum pname) {
    LimitQuery q = { 0, GL_NO_ERROR };
    drain_gl_errors(gl);
    gl->GetIntegerv(pname, &q.value);
    q.error = gl->GetError();
    return q;
}

static GLint min3(GLint a, GLint b, GLint c) {
    GLint m = a < b ? a : b;
    return m < c ? m : c;
}

static void run_blender_checks(const ProbeGl *gl, BlenderChecks *out) {
    out->gl_version = epoxy_gl_version(gl);
    out->ssbo_vertex = query_limit(gl, GL_MAX_VERTEX_SHADER_STORAGE_BLOCKS);
    out->ssbo_fragment = query_limit(gl, GL_MAX_FRAGMENT_SHADER_STORAGE_BLOCKS);
    out->ssbo_compute = query_limit(gl, GL_MAX_COMPUTE_SHADER_STORAGE_BLOCKS);
    out->ssbo_min = min3(out->ssbo_vertex.value, out->ssbo_fragment.value, out->ssbo_compute.value);
    out->draw_parameters = epoxy_has_gl_extension(gl, "GL_ARB_shader_draw_parameters");
    out->clip_control = epoxy_has_gl_extension(gl, "GL_ARB_clip_control");
}

static bool checks_pass(const BlenderChecks *c) {
    return c->gl_version >= BLENDER_GL_VERSION_FLOOR && c->ssbo_min >= BLENDER_SSBO_BINDINGS_FLOOR &&
           c->draw_parameters && c->clip_control;
}

static GLenum allocate_buffer(const ProbeGl *gl, int64_t bytes) {
    GLuint buffer = 0u;
    drain_gl_errors(gl);
    gl->GenBuffers(1, &buffer);
    gl->BindBuffer(GL_COPY_WRITE_BUFFER, buffer);
    gl->BufferData(GL_COPY_WRITE_BUFFER, (GLsizeiptr)bytes, NULL, GL_STATIC_DRAW);
    GLenum error = gl->GetError();
    gl->BindBuffer(GL_COPY_WRITE_BUFFER, 0u);
    gl->DeleteBuffers(1, &buffer);
    return error;
}

/* A buffer of the limit allocates; one unit past 1 GiB is GL_OUT_OF_MEMORY. */
static BufferLimitCheck check_buffer_limit(const ProbeGl *gl, const char *limit, GLenum pname, int64_t unit) {
    BufferLimitCheck check = { limit, query_limit(gl, pname).value, 0, GL_NO_ERROR, GL_NO_ERROR };
    check.bytes = (int64_t)check.value * unit;
    check.at_max = allocate_buffer(gl, check.bytes);
    check.past_max = allocate_buffer(gl, GL_BUFFER_MAX + unit);
    return check;
}

static const char k_limit_vs_150[] =
    "#version 150 core\n"
    "void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.0-1.0,0.0,1.0);}";
static const char k_limit_fs_150[] =
    "#version 150 core\n"
    "uniform samplerBuffer texels;out vec4 color;\n"
    "void main(){vec4 t=texelFetch(texels,textureSize(texels)-1);color=vec4(t.r,1.0,t.b,1.0);}";
static const char k_limit_vs_430[] =
    "#version 430 core\n"
    "void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.0-1.0,0.0,1.0);}";
static const char k_limit_fs_430[] =
    "#version 430 core\n"
    "uniform samplerBuffer texels;layout(std430,binding=0) readonly buffer Words{uint words[];};\n"
    "out vec4 color;\n"
    "void main(){vec4 t=texelFetch(texels,textureSize(texels)-1);\n"
    "color=vec4(t.r+float(words[words.length()-1]),1.0,t.b,1.0);}";

static GLuint compile_shader(const ProbeGl *gl, GLenum stage, const char *source) {
    GLuint shader = gl->CreateShader(stage);
    gl->ShaderSource(shader, 1, &source, NULL);
    gl->CompileShader(shader);
    return shader;
}

static GLuint link_limit_program(const ProbeGl *gl, bool ssbo) {
    GLuint vs = compile_shader(gl, GL_VERTEX_SHADER, ssbo ? k_limit_vs_430 : k_limit_vs_150);
    GLuint fs = compile_shader(gl, GL_FRAGMENT_SHADER, ssbo ? k_limit_fs_430 : k_limit_fs_150);
    GLuint program = gl->CreateProgram();
    gl->AttachShader(program, vs);
    gl->AttachShader(program, fs);
    gl->LinkProgram(program);
    gl->DeleteShader(vs);
    gl->DeleteShader(fs);
    GLint linked = 0;
    gl->GetProgramiv(program, GL_LINK_STATUS, &linked);
    if (linked) return program;
    gl->DeleteProgram(program);
    return 0u;
}

/* One draw that binds a buffer of the limit whole, as a texture buffer and, from
 * GL 4.3, as a storage block, and reads its last element. The buffer is never
 * written: the device's zeroes keep it GPU-only, so no guest shadow is made. */
static BufferLimitDraw draw_limit_buffer(const ProbeGl *gl, int gl_version, int64_t bytes) {
    BufferLimitDraw draw = { gl_version >= SSBO_GL_VERSION, false, GL_NO_ERROR, { 0u } };
    GLuint buffer = 0u;
    GLuint textures[2] = { 0u, 0u };
    GLuint framebuffer = 0u;
    GLuint vao = 0u;
    drain_gl_errors(gl);
    gl->GenBuffers(1, &buffer);
    gl->BindBuffer(GL_COPY_WRITE_BUFFER, buffer);
    gl->BufferData(GL_COPY_WRITE_BUFFER, (GLsizeiptr)bytes, NULL, GL_STATIC_DRAW);
    gl->GenTextures(2, textures);
    gl->BindTexture(GL_TEXTURE_BUFFER, textures[0]);
    gl->TexBuffer(GL_TEXTURE_BUFFER, GL_RGBA32F, buffer);
    if (draw.ssbo) gl->BindBufferRange(GL_SHADER_STORAGE_BUFFER, 0u, buffer, 0, (GLsizeiptr)bytes);
    gl->BindTexture(GL_TEXTURE_2D, textures[1]);
    gl->TexImage2D(GL_TEXTURE_2D, 0, (GLint)GL_RGBA8, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
    gl->GenFramebuffers(1, &framebuffer);
    gl->BindFramebuffer(GL_FRAMEBUFFER, framebuffer);
    gl->FramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, textures[1], 0);
    gl->GenVertexArrays(1, &vao);
    gl->BindVertexArray(vao);
    GLuint program = link_limit_program(gl, draw.ssbo);
    draw.linked = program != 0u && gl->CheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE;
    if (draw.linked) {
        gl->UseProgram(program);
        gl->Viewport(0, 0, 1, 1);
        gl->DrawArrays(GL_TRIANGLES, 0, FULL_SCREEN_TRIANGLE_VERTICES);
        gl->ReadPixels(0, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, draw.pixel);
        gl->UseProgram(0u);
    }
    draw.error = gl->GetError();
    gl->DeleteProgram(program);
    gl->BindVertexArray(0u);
    gl->DeleteVertexArrays(1, &vao);
    gl->BindFramebuffer(GL_FRAMEBUFFER, 0u);
    gl->DeleteFramebuffers(1, &framebuffer);
    gl->DeleteTextures(2, textures);
    gl->DeleteBuffers(1, &buffer);
    return draw;
}

static void print_buffer_limits(const BufferLimitCheck *checks, const BufferLimitDraw *draw) {
    printf(",\"bufferLimits\":{\"checks\":[");
    for (int i = 0; i < BUFFER_LIMIT_CHECKS; ++i) {
        printf(
            "%s{\"limit\":\"%s\",\"value\":%d,\"bytes\":%" PRId64 ",\"atMax\":%u,\"pastMax\":%u}",
            i == 0 ? "" : ",",
            checks[i].limit,
            checks[i].value,
            checks[i].bytes,
            checks[i].at_max,
            checks[i].past_max
        );
    }
    printf(
        "],\"draw\":{\"ssbo\":%s,\"linked\":%s,\"glError\":%u,\"pixel\":[%u,%u,%u,%u]}}",
        draw->ssbo ? "true" : "false",
        draw->linked ? "true" : "false",
        draw->error,
        draw->pixel[0],
        draw->pixel[1],
        draw->pixel[2],
        draw->pixel[3]
    );
}

static wink_context *create_core_context(int major, int minor, int *status) {
    wink_context_attribs ca;
    wink_context_attribs_default(&ca);
    ca.api = WINK_API_OPENGL_CORE;
    ca.major = major;
    ca.minor = minor;
    ca.flags = 0u;
    *status = WINK_OK;
    return wink_context_create(&ca, status);
}

/* GHOST's loop: the first of 4.6..4.3 that Wink creates becomes Blender's context. */
static wink_context *ghost_context(GhostAttempt attempts[BLENDER_GHOST_ATTEMPTS], int *attempt_count) {
    *attempt_count = 0;
    for (int minor = BLENDER_GHOST_MINOR_FIRST; minor >= BLENDER_GHOST_MINOR_LAST; --minor) {
        int status = WINK_OK;
        wink_context *ctx = create_core_context(BLENDER_GHOST_MAJOR, minor, &status);
        attempts[(*attempt_count)++] = (GhostAttempt){ minor, ctx != NULL ? WINK_OK : status };
        if (ctx != NULL) return ctx;
    }
    return NULL;
}

static void print_adapter(WGPUDevice device) {
    WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
    bool ok = wgpuDeviceGetAdapterInfo(device, &info) == WGPUStatus_Success;
    printf("\"adapter\":{\"vendor\":");
    json_string_view(ok ? info.vendor : (WGPUStringView)WGPU_STRING_VIEW_INIT);
    printf(",\"architecture\":");
    json_string_view(ok ? info.architecture : (WGPUStringView)WGPU_STRING_VIEW_INIT);
    printf(",\"device\":");
    json_string_view(ok ? info.device : (WGPUStringView)WGPU_STRING_VIEW_INIT);
    printf(",\"description\":");
    json_string_view(ok ? info.description : (WGPUStringView)WGPU_STRING_VIEW_INIT);
    printf("}");
    if (ok) wgpuAdapterInfoFreeMembers(info);
}

static void print_limits(WGPUDevice device, const WGPULimits *l, const ProbeGl *gl) {
    LimitQuery storage = query_limit(gl, GL_MAX_SHADER_STORAGE_BLOCK_SIZE);
    LimitQuery uniform = query_limit(gl, GL_MAX_UNIFORM_BLOCK_SIZE);
    printf(
        ",\"limits\":{\"maxComputeInvocationsPerWorkgroup\":%u,\"maxTextureDimension2D\":%u,"
        "\"maxTextureArrayLayers\":%u,\"maxUniformBuffersPerShaderStage\":%u,"
        "\"maxStorageBuffersPerShaderStage\":%u,\"maxStorageTexturesPerShaderStage\":%u,"
        "\"maxSampledTexturesPerShaderStage\":%u,\"maxBufferSize\":%" PRIu64 ","
        "\"maxStorageBufferBindingSize\":%" PRIu64 ",\"maxUniformBufferBindingSize\":%" PRIu64 ","
        "\"GL_MAX_SHADER_STORAGE_BLOCK_SIZE\":%d,\"GL_MAX_UNIFORM_BLOCK_SIZE\":%d}",
        l->maxComputeInvocationsPerWorkgroup,
        l->maxTextureDimension2D,
        l->maxTextureArrayLayers,
        l->maxUniformBuffersPerShaderStage,
        l->maxStorageBuffersPerShaderStage,
        l->maxStorageTexturesPerShaderStage,
        l->maxSampledTexturesPerShaderStage,
        l->maxBufferSize,
        l->maxStorageBufferBindingSize,
        l->maxUniformBufferBindingSize,
        storage.error == GL_NO_ERROR ? storage.value : 0,
        uniform.error == GL_NO_ERROR ? uniform.value : 0
    );
    printf(
        ",\"features\":{\"dual-source-blending\":%s,\"texture-formats-tier1\":%s,"
        "\"texture-formats-tier2\":%s,\"texture-compression-bc\":%s,\"timestamp-query\":%s}",
        wgpuDeviceHasFeature(device, WGPUFeatureName_DualSourceBlending) ? "true" : "false",
        wgpuDeviceHasFeature(device, WGPUFeatureName_TextureFormatsTier1) ? "true" : "false",
        wgpuDeviceHasFeature(device, WGPUFeatureName_TextureFormatsTier2) ? "true" : "false",
        wgpuDeviceHasFeature(device, WGPUFeatureName_TextureCompressionBC) ? "true" : "false",
        wgpuDeviceHasFeature(device, WGPUFeatureName_TimestampQuery) ? "true" : "false"
    );
}

static void print_floor_caps(WGPUDevice device, const WGPULimits *limits) {
    printf(",\"floorCaps\":[");
    for (size_t i = 0u; i < FLOOR_CAP_COUNT; ++i) {
        const FloorCap *cap = &k_floor_caps[i];
        uint32_t value = cap->read(device, limits);
        printf("%s{\"cap\":", i == 0u ? "" : ",");
        json_string(cap->name);
        printf(",\"value\":%u,\"required\":%u,\"gl\":%d,\"glRequirement\":", value, cap->required, cap->gl);
        json_string(cap->gl_requirement);
        printf(",\"pass\":%s}", value >= cap->required ? "true" : "false");
    }
    printf("],\"limitingCaps\":[");
    bool first = true;
    for (size_t i = 0u; i < FLOOR_CAP_COUNT; ++i) {
        const FloorCap *cap = &k_floor_caps[i];
        if (cap->read(device, limits) >= cap->required) continue;
        printf("%s", first ? "" : ",");
        json_string(cap->name);
        first = false;
    }
    printf("]");
}

static void print_ghost(const GhostAttempt *attempts, int count, bool created) {
    printf(",\"ghostContext\":{\"created\":%s,\"attempts\":[", created ? "true" : "false");
    for (int i = 0; i < count; ++i) {
        printf(
            "%s{\"request\":\"%d.%d core\",\"status\":",
            i == 0 ? "" : ",",
            BLENDER_GHOST_MAJOR,
            attempts[i].minor
        );
        json_string(wink_status_string(attempts[i].status));
        printf("}");
    }
    printf("]}");
}

static void print_ssbo(const char *stage, LimitQuery q) {
    printf("\"%s\":{\"value\":%d,\"glError\":%u}", stage, q.value, q.error);
}

static void print_checks(const ProbeGl *gl, const BlenderChecks *c, bool ghost_created) {
    printf(",\"checksContext\":{\"source\":\"%s\",\"version\":", ghost_created ? "ghost" : "highest-core");
    json_string(gl_string(gl, GL_VERSION));
    printf(",\"vendor\":");
    json_string(gl_string(gl, GL_VENDOR));
    printf(",\"renderer\":");
    json_string(gl_string(gl, GL_RENDERER));
    printf(",\"glsl\":");
    json_string(gl_string(gl, GL_SHADING_LANGUAGE_VERSION));
    printf("}");
    printf(
        ",\"checks\":[{\"id\":\"gl_version\",\"value\":%d,\"required\":%d,\"pass\":%s}",
        c->gl_version,
        BLENDER_GL_VERSION_FLOOR,
        c->gl_version >= BLENDER_GL_VERSION_FLOOR ? "true" : "false"
    );
    printf(",{\"id\":\"ssbo_bindings\",\"value\":%d,\"required\":%d,\"pass\":%s,", c->ssbo_min,
           BLENDER_SSBO_BINDINGS_FLOOR, c->ssbo_min >= BLENDER_SSBO_BINDINGS_FLOOR ? "true" : "false");
    print_ssbo("vertex", c->ssbo_vertex);
    printf(",");
    print_ssbo("fragment", c->ssbo_fragment);
    printf(",");
    print_ssbo("compute", c->ssbo_compute);
    printf("}");
    printf(",{\"id\":\"GL_ARB_shader_draw_parameters\",\"pass\":%s}", c->draw_parameters ? "true" : "false");
    printf(",{\"id\":\"GL_ARB_clip_control\",\"pass\":%s}]", c->clip_control ? "true" : "false");
}

static int probe_fail(const char *what, int status) {
    printf("WINK_BLENDER_CAPS_ERROR %s status=%s\n", what, wink_status_string(status));
    fflush(stdout);
    return CAPS_EXIT_PROBE_FAILED;
}

int main(void) {
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();

    wink_init_attribs ia;
    wink_init_attribs_default(&ia);
    int status = wink_init(&ia);
    if (status != WINK_OK) return probe_fail("wink_init", status);

    WGPUDevice device = (WGPUDevice)wink_webgpu_device();
    WGPULimits limits = WGPU_LIMITS_INIT;
    if (device == NULL || wgpuDeviceGetLimits(device, &limits) != WGPUStatus_Success) {
        return probe_fail("wgpuDeviceGetLimits", WINK_ERROR_NO_WEBGPU);
    }

    int core = 0;
    int compat = 0;
    int es = 0;
    wink_query_versions(&core, &compat, &es);

    GhostAttempt attempts[BLENDER_GHOST_ATTEMPTS];
    int attempt_count = 0;
    wink_context *ctx = ghost_context(attempts, &attempt_count);
    bool ghost_created = ctx != NULL;
    if (!ghost_created) ctx = create_core_context(WINK_HIGHEST_VERSION, WINK_HIGHEST_VERSION, &status);
    if (ctx == NULL) return probe_fail("wink_context_create(core)", status);
    status = wink_make_current(ctx, NULL, NULL);
    if (status != WINK_OK) return probe_fail("wink_make_current", status);

    ProbeGl gl;
    if (!load_gl(&gl)) return probe_fail("wink_get_proc_address", WINK_ERROR_BAD_CONTEXT);

    BlenderChecks checks;
    run_blender_checks(&gl, &checks);
    bool starts = ghost_created && checks_pass(&checks);
    const BufferLimitCheck buffer_checks[BUFFER_LIMIT_CHECKS] = {
        check_buffer_limit(&gl, "GL_MAX_SHADER_STORAGE_BLOCK_SIZE", GL_MAX_SHADER_STORAGE_BLOCK_SIZE, 1),
        check_buffer_limit(&gl, "GL_MAX_TEXTURE_BUFFER_SIZE", GL_MAX_TEXTURE_BUFFER_SIZE, RGBA32F_TEXEL_BYTES),
    };
    BufferLimitDraw limit_draw = draw_limit_buffer(&gl, checks.gl_version, buffer_checks[1].bytes);

    printf("WINK_BLENDER_CAPS {\"schema\":\"wink-blender-caps/1\",\"blender\":\"5.2.6\",");
    print_adapter(device);
    print_limits(device, &limits, &gl);
    printf(",\"offered\":{\"core\":%d,\"compat\":%d,\"es\":%d}", core, compat, es);
    print_floor_caps(device, &limits);
    print_ghost(attempts, attempt_count, ghost_created);
    print_checks(&gl, &checks, ghost_created);
    print_buffer_limits(buffer_checks, &limit_draw);
    printf(
        ",\"blenderStarts\":%s,\"webgpuErrors\":%u,\"deviceLost\":%s}\n",
        starts ? "true" : "false",
        wink_waffle_webgpu_error_count(),
        wink_waffle_unexpected_device_lost() ? "true" : "false"
    );
    fflush(stdout);

    wink_make_current(NULL, NULL, NULL);
    wink_context_destroy(ctx);
    wink_shutdown();
    return starts ? CAPS_EXIT_BLENDER_STARTS : CAPS_EXIT_BLENDER_REFUSES;
}
