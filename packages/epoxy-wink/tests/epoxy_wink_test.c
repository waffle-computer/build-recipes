/* SPDX-License-Identifier: MIT */
/*
 * libepoxy over Wink, used the way Blender's OpenGL backend uses it: GL comes
 * only through epoxy's dispatch (every gl* call below is an epoxy pointer that
 * resolves through wink_get_proc_address). The program
 *
 *   1. creates the highest core context Wink offers and reports
 *      epoxy_gl_version(), epoxy_glsl_version() and epoxy_is_desktop_gl();
 *   2. checks epoxy_has_gl_extension() against the context's own
 *      GL_NUM_EXTENSIONS / glGetStringi list, plus names that must be absent
 *      (unknown, truncated prefix, suffixed) and Blender's required extensions;
 *   3. draws a triangle into an RGBA8 framebuffer object and reads it back;
 *   4. repeats version and extension checks in an OpenGL ES context, so the
 *      GLES resolvers are exercised too.
 *
 * Output lines start with EPOXY_; the browser test parses them.
 */
#include <epoxy/gl.h>

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "wink.h"
#include "wink_waffle.h"

enum {
    FB_DIM = 64,
    CENTER = FB_DIM / 2,
    CORNER = 1,
    INFO_LOG_BYTES = 1024,
    BYTES_PER_PIXEL = 4,
    PIXEL_TOLERANCE = 2
};

static const uint8_t CLEAR_RGBA[BYTES_PER_PIXEL] = { 16, 32, 64, 255 };
static const uint8_t DRAW_RGBA[BYTES_PER_PIXEL] = { 230, 120, 10, 255 };

/* Names epoxy must report absent: unknown, a strict prefix of a real
 * extension, and a real extension with a suffix (epoxy compares whole names). */
static const char *const ABSENT_EXTENSIONS[] = {
    "GL_WAFFLE_epoxy_absent_extension",
    "GL_ARB_clip_contro",
    "GL_ARB_clip_control_suffix",
};

/* Blender 5.2's gl_backend.cc refuses to start without these. */
static const char *const BLENDER_EXTENSIONS[] = {
    "GL_ARB_clip_control",
    "GL_ARB_shader_draw_parameters",
};

static int failures;

#define CHECK(cond, ...)                                     \
    do {                                                     \
        if (!(cond)) {                                       \
            ++failures;                                      \
            printf("EPOXY_FAIL " __VA_ARGS__);               \
            printf("\n");                                    \
        }                                                    \
    } while (0)

static const char *VERTEX_SRC =
    "#version 150 core\n"
    "in vec2 a_pos;\n"
    "void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }\n";

static const char *FRAGMENT_SRC =
    "#version 150 core\n"
    "uniform vec4 u_color;\n"
    "out vec4 o_color;\n"
    "void main() { o_color = u_color; }\n";

static GLuint compile_shader(GLenum stage, const char *source) {
    GLuint shader = glCreateShader(stage);
    glShaderSource(shader, 1, &source, NULL);
    glCompileShader(shader);
    GLint ok = GL_FALSE;
    glGetShaderiv(shader, GL_COMPILE_STATUS, &ok);
    if (ok == GL_TRUE) return shader;
    char log[INFO_LOG_BYTES];
    glGetShaderInfoLog(shader, sizeof(log), NULL, log);
    CHECK(false, "shader compile: %s", log);
    return shader;
}

static GLuint link_program(void) {
    GLuint vs = compile_shader(GL_VERTEX_SHADER, VERTEX_SRC);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, FRAGMENT_SRC);
    GLuint prog = glCreateProgram();
    glAttachShader(prog, vs);
    glAttachShader(prog, fs);
    glBindAttribLocation(prog, 0, "a_pos");
    glLinkProgram(prog);
    glDeleteShader(vs);
    glDeleteShader(fs);
    GLint ok = GL_FALSE;
    glGetProgramiv(prog, GL_LINK_STATUS, &ok);
    if (ok == GL_TRUE) return prog;
    char log[INFO_LOG_BYTES];
    glGetProgramInfoLog(prog, sizeof(log), NULL, log);
    CHECK(false, "program link: %s", log);
    return prog;
}

static bool pixel_matches(const uint8_t *actual, const uint8_t *expected) {
    for (int i = 0; i < BYTES_PER_PIXEL; ++i) {
        int delta = (int)actual[i] - (int)expected[i];
        if (delta < -PIXEL_TOLERANCE || delta > PIXEL_TOLERANCE) return false;
    }
    return true;
}

static void read_pixel(int x, int y, uint8_t *out) {
    glReadPixels(x, y, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, out);
}

/* Every extension the context lists must be reported by epoxy, and the
 * absent names must not be. Returns the number of listed extensions. */
static int check_extension_answers(const char *api_label) {
    GLint count = 0;
    glGetIntegerv(GL_NUM_EXTENSIONS, &count);
    CHECK(count > 0, "%s GL_NUM_EXTENSIONS=%d", api_label, count);
    int mismatches = 0;
    for (GLint i = 0; i < count; ++i) {
        const char *name = (const char *)glGetStringi(GL_EXTENSIONS, (GLuint)i);
        if (name != NULL && epoxy_has_gl_extension(name)) continue;
        ++mismatches;
        CHECK(false, "%s listed extension %d (%s) not reported by epoxy", api_label, i, name ? name : "(null)");
    }
    size_t absent_count = sizeof(ABSENT_EXTENSIONS) / sizeof(ABSENT_EXTENSIONS[0]);
    for (size_t i = 0; i < absent_count; ++i) {
        CHECK(!epoxy_has_gl_extension(ABSENT_EXTENSIONS[i]), "%s epoxy reports absent %s", api_label, ABSENT_EXTENSIONS[i]);
    }
    printf("EPOXY_EXTENSIONS api=%s listed=%d mismatches=%d absent_checked=%zu\n", api_label, count, mismatches,
           absent_count);
    return count;
}

static void report_blender_extensions(void) {
    size_t count = sizeof(BLENDER_EXTENSIONS) / sizeof(BLENDER_EXTENSIONS[0]);
    for (size_t i = 0; i < count; ++i) {
        printf("EPOXY_BLENDER_EXTENSION name=%s present=%d\n", BLENDER_EXTENSIONS[i],
               epoxy_has_gl_extension(BLENDER_EXTENSIONS[i]) ? 1 : 0);
    }
}

static void draw_and_read_back(void) {
    GLuint tex = 0, fbo = 0, vao = 0, vbo = 0;
    glGenTextures(1, &tex);
    glBindTexture(GL_TEXTURE_2D, tex);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, FB_DIM, FB_DIM, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
    glGenFramebuffers(1, &fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);
    GLenum fb_status = glCheckFramebufferStatus(GL_FRAMEBUFFER);
    CHECK(fb_status == GL_FRAMEBUFFER_COMPLETE, "framebuffer status 0x%x", fb_status);

    static const float TRIANGLE[] = { -0.75f, -0.75f, 0.75f, -0.75f, 0.0f, 0.75f };
    glGenVertexArrays(1, &vao);
    glBindVertexArray(vao);
    glGenBuffers(1, &vbo);
    glBindBuffer(GL_ARRAY_BUFFER, vbo);
    glBufferData(GL_ARRAY_BUFFER, sizeof(TRIANGLE), TRIANGLE, GL_STATIC_DRAW);
    glEnableVertexAttribArray(0);
    glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 0, NULL);

    GLuint prog = link_program();
    glUseProgram(prog);
    glUniform4f(glGetUniformLocation(prog, "u_color"), DRAW_RGBA[0] / 255.0f, DRAW_RGBA[1] / 255.0f,
                DRAW_RGBA[2] / 255.0f, DRAW_RGBA[3] / 255.0f);

    glViewport(0, 0, FB_DIM, FB_DIM);
    glClearColor(CLEAR_RGBA[0] / 255.0f, CLEAR_RGBA[1] / 255.0f, CLEAR_RGBA[2] / 255.0f, CLEAR_RGBA[3] / 255.0f);
    glClear(GL_COLOR_BUFFER_BIT);
    glDrawArrays(GL_TRIANGLES, 0, 3);

    uint8_t center[BYTES_PER_PIXEL] = { 0 };
    uint8_t corner[BYTES_PER_PIXEL] = { 0 };
    read_pixel(CENTER, CENTER, center);
    read_pixel(CORNER, FB_DIM - 1 - CORNER, corner);
    GLenum err = glGetError();
    CHECK(err == GL_NO_ERROR, "draw glGetError=0x%x", err);
    CHECK(pixel_matches(center, DRAW_RGBA), "center pixel %u,%u,%u,%u", center[0], center[1], center[2], center[3]);
    CHECK(pixel_matches(corner, CLEAR_RGBA), "corner pixel %u,%u,%u,%u", corner[0], corner[1], corner[2], corner[3]);
    printf("EPOXY_DRAW center=%u,%u,%u,%u corner=%u,%u,%u,%u\n", center[0], center[1], center[2], center[3], corner[0],
           corner[1], corner[2], corner[3]);

    glDeleteProgram(prog);
    glDeleteBuffers(1, &vbo);
    glDeleteVertexArrays(1, &vao);
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glDeleteFramebuffers(1, &fbo);
    glDeleteTextures(1, &tex);
}

static wink_context *create_context(int api) {
    wink_context_attribs attribs;
    wink_context_attribs_default(&attribs);
    attribs.api = api;
    int status = WINK_OK;
    wink_context *ctx = wink_context_create(&attribs, &status);
    CHECK(ctx != NULL && status == WINK_OK, "wink_context_create api=%d status=%s", api, wink_status_string(status));
    return ctx;
}

static void run_core_context(wink_surface *surface) {
    wink_context *ctx = create_context(WINK_API_OPENGL_CORE);
    if (ctx == NULL) return;
    CHECK(wink_make_current(ctx, surface, surface) == WINK_OK, "make core context current");
    int wink_major = 0, wink_minor = 0, wink_api = 0;
    wink_context_get_version(ctx, &wink_api, &wink_major, &wink_minor);
    int version = epoxy_gl_version();
    CHECK(version == wink_major * 10 + wink_minor, "epoxy_gl_version %d != wink context %d.%d", version, wink_major,
          wink_minor);
    CHECK(epoxy_is_desktop_gl(), "core context must be desktop GL");
    printf("EPOXY_CORE gl_version=%d glsl_version=%d desktop=%d wink_version=%d.%d\n", version, epoxy_glsl_version(),
           epoxy_is_desktop_gl() ? 1 : 0, wink_major, wink_minor);
    printf("EPOXY_STRINGS version=\"%s\" renderer=\"%s\"\n", (const char *)glGetString(GL_VERSION),
           (const char *)glGetString(GL_RENDERER));
    check_extension_answers("core");
    report_blender_extensions();
    draw_and_read_back();
    CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "release core context");
    wink_context_destroy(ctx);
}

static void run_es_context(wink_surface *surface) {
    wink_context *ctx = create_context(WINK_API_OPENGL_ES);
    if (ctx == NULL) return;
    CHECK(wink_make_current(ctx, surface, surface) == WINK_OK, "make ES context current");
    int version = epoxy_gl_version();
    CHECK(version >= 30, "ES epoxy_gl_version %d", version);
    CHECK(!epoxy_is_desktop_gl(), "ES context must not be desktop GL");
    printf("EPOXY_ES gl_version=%d desktop=%d\n", version, epoxy_is_desktop_gl() ? 1 : 0);
    check_extension_answers("es");
    CHECK(wink_make_current(NULL, NULL, NULL) == WINK_OK, "release ES context");
    wink_context_destroy(ctx);
}

int main(void) {
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();

    wink_init_attribs init;
    wink_init_attribs_default(&init);
    init.flags = WINK_INIT_GL_ON_MAIN_THREAD;
    int status = wink_init(&init);
    CHECK(status == WINK_OK, "wink_init: %s", wink_status_string(status));
    if (status != WINK_OK) return 1;

    int core = 0, compat = 0, es = 0;
    wink_query_versions(&core, &compat, &es);
    printf("EPOXY_WINK_VERSIONS core=%d compat=%d es=%d\n", core, compat, es);

    wink_surface_attribs surface_attribs;
    wink_surface_attribs_default(&surface_attribs);
    surface_attribs.width = FB_DIM;
    surface_attribs.height = FB_DIM;
    surface_attribs.alpha_bits = 8;
    surface_attribs.offscreen = 1u;
    wink_surface *surface = wink_surface_create(&surface_attribs, &status);
    CHECK(surface != NULL && status == WINK_OK, "offscreen surface: %s", wink_status_string(status));

    run_core_context(surface);
    run_es_context(surface);

    wink_surface_destroy(surface);
    wink_shutdown();

    uint32_t webgpu_errors = wink_waffle_webgpu_error_count();
    int device_lost = wink_waffle_unexpected_device_lost();
    CHECK(webgpu_errors == 0u, "webgpu_errors=%u", webgpu_errors);
    CHECK(device_lost == 0, "device_lost=%d", device_lost);
    printf("EPOXY_WINK_DONE failures=%d webgpu_errors=%u device_lost=%d\n", failures, webgpu_errors, device_lost);
    fflush(stdout);
    return failures == 0 ? 0 : 1;
}
