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
typedef unsigned char GLubyte;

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
    GL_MAX_COMPUTE_SHADER_STORAGE_BLOCKS = 0x90DBu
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

typedef struct ProbeGl {
    PFN_glGetString GetString;
    PFN_glGetStringi GetStringi;
    PFN_glGetIntegerv GetIntegerv;
    PFN_glGetError GetError;
} ProbeGl;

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

static bool load_gl(ProbeGl *gl) {
    gl->GetString = (PFN_glGetString)wink_get_proc_address("glGetString");
    gl->GetStringi = (PFN_glGetStringi)wink_get_proc_address("glGetStringi");
    gl->GetIntegerv = (PFN_glGetIntegerv)wink_get_proc_address("glGetIntegerv");
    gl->GetError = (PFN_glGetError)wink_get_proc_address("glGetError");
    return gl->GetString && gl->GetStringi && gl->GetIntegerv && gl->GetError;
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

    printf("WINK_BLENDER_CAPS {\"schema\":\"wink-blender-caps/1\",\"blender\":\"5.2.6\",");
    print_adapter(device);
    print_limits(device, &limits, &gl);
    printf(",\"offered\":{\"core\":%d,\"compat\":%d,\"es\":%d}", core, compat, es);
    print_floor_caps(device, &limits);
    print_ghost(attempts, attempt_count, ghost_created);
    print_checks(&gl, &checks, ghost_created);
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
