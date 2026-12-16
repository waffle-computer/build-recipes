/* SPDX-License-Identifier: MIT */
/*
 * Classic 3D animated Mesa/glxgears on OpenGL ES 3.0 (#version 300 es) over
 * Wink + WebGPU + Wayland xdg_toplevel. Proves initial 0x0 configure, real
 * animated 3D lit gear rotation across consecutive frames, and live resize
 * shrink + regrow with clean Wayland surface rebinding.
 */
#define _POSIX_C_SOURCE 200809L
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "wink.h"
#include "wink_waffle.h"
#include "wink_wayland_common.h"

#define GEARS_PI 3.14159265358979323846f
#define GEARS_DEG_PER_SEC 70.0f
#define GEARS_MAX_DT_SEC 0.1f
#define GEARS_FULL_CIRCLE_DEG 360.0f
#define GEARS_NS_PER_SEC 1e-9

enum {
    GEARS_INIT_WIDTH = 256u,
    GEARS_INIT_HEIGHT = 256u,
    GEARS_DEPTH_BITS = 24u,
    GEARS_ALPHA_BITS = 8u,
    GEARS_ANGLE_INIT_DEG = 20u,
    GEARS_INITIAL_LOG_FRAMES = 5u,
    GEARS_MAX_EVENT_LOG_LINES = 10u,
    GEARS_MAX_VERTS = 4096u
};

/* Minimal GL constants (avoiding external GL header dependency). */
typedef unsigned int GLenum;
typedef unsigned int GLuint;
typedef int GLint;
typedef int GLsizei;
typedef float GLfloat;
typedef unsigned char GLboolean;
typedef unsigned int GLbitfield;
typedef ptrdiff_t GLsizeiptr;

enum {
    GL_NO_ERROR = 0u,
    GL_FALSE_VAL = 0u,
    GL_TRUE_VAL = 1u,
    GL_TRIANGLES = 0x0004u,
    GL_DEPTH_TEST = 0x0B71u,
    GL_FLOAT = 0x1406u,
    GL_COLOR_BUFFER_BIT = 0x00004000u,
    GL_DEPTH_BUFFER_BIT = 0x00000100u,
    GL_ARRAY_BUFFER = 0x8892u,
    GL_STATIC_DRAW = 0x88E4u,
    GL_FRAGMENT_SHADER = 0x8B30u,
    GL_VERTEX_SHADER = 0x8B31u,
    GL_COMPILE_STATUS = 0x8B81u,
    GL_LINK_STATUS = 0x8B82u,
    GL_VENDOR = 0x1F00u,
    GL_RENDERER = 0x1F01u,
    GL_VERSION = 0x1F02u
};

typedef struct GlApi {
    GLenum (*GetError)(void);
    const unsigned char *(*GetString)(GLenum);
    void (*Viewport)(GLint, GLint, GLsizei, GLsizei);
    void (*Enable)(GLenum);
    void (*ClearColor)(GLfloat, GLfloat, GLfloat, GLfloat);
    void (*Clear)(GLbitfield);
    GLuint (*CreateShader)(GLenum);
    void (*ShaderSource)(GLuint, GLsizei, const char *const *, const GLint *);
    void (*CompileShader)(GLuint);
    void (*GetShaderiv)(GLuint, GLenum, GLint *);
    void (*GetShaderInfoLog)(GLuint, GLsizei, GLsizei *, char *);
    void (*DeleteShader)(GLuint);
    GLuint (*CreateProgram)(void);
    void (*AttachShader)(GLuint, GLuint);
    void (*LinkProgram)(GLuint);
    void (*GetProgramiv)(GLuint, GLenum, GLint *);
    void (*GetProgramInfoLog)(GLuint, GLsizei, GLsizei *, char *);
    void (*DeleteProgram)(GLuint);
    void (*UseProgram)(GLuint);
    GLint (*GetUniformLocation)(GLuint, const char *);
    void (*UniformMatrix4fv)(GLint, GLsizei, GLboolean, const GLfloat *);
    void (*Uniform3fv)(GLint, GLsizei, const GLfloat *);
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
} GlApi;

typedef struct GearVertex {
    float pos[3];
    float normal[3];
} GearVertex;

typedef struct GearMesh {
    GLuint vao;
    GLuint vbo;
    GLsizei vertex_count;
} GearMesh;

typedef struct GearBuilder {
    GearVertex *verts;
    uint32_t count;
    uint32_t cap;
} GearBuilder;

#define GEARS_FAIL(msg) do { \
    fprintf(stderr, "GEARS_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
    exit(1); \
} while (0)

#define LOAD_GL_FN(api, field, name) do { \
    void *sym = wink_get_proc_address(name); \
    if (sym == NULL) GEARS_FAIL("Missing GL function: " name); \
    memcpy(&(api)->field, &sym, sizeof(sym)); \
} while (0)

static void load_gl_api(GlApi *gl) {
    memset(gl, 0, sizeof(*gl));
    LOAD_GL_FN(gl, GetError, "glGetError");
    LOAD_GL_FN(gl, GetString, "glGetString");
    LOAD_GL_FN(gl, Viewport, "glViewport");
    LOAD_GL_FN(gl, Enable, "glEnable");
    LOAD_GL_FN(gl, ClearColor, "glClearColor");
    LOAD_GL_FN(gl, Clear, "glClear");
    LOAD_GL_FN(gl, CreateShader, "glCreateShader");
    LOAD_GL_FN(gl, ShaderSource, "glShaderSource");
    LOAD_GL_FN(gl, CompileShader, "glCompileShader");
    LOAD_GL_FN(gl, GetShaderiv, "glGetShaderiv");
    LOAD_GL_FN(gl, GetShaderInfoLog, "glGetShaderInfoLog");
    LOAD_GL_FN(gl, DeleteShader, "glDeleteShader");
    LOAD_GL_FN(gl, CreateProgram, "glCreateProgram");
    LOAD_GL_FN(gl, AttachShader, "glAttachShader");
    LOAD_GL_FN(gl, LinkProgram, "glLinkProgram");
    LOAD_GL_FN(gl, GetProgramiv, "glGetProgramiv");
    LOAD_GL_FN(gl, GetProgramInfoLog, "glGetProgramInfoLog");
    LOAD_GL_FN(gl, DeleteProgram, "glDeleteProgram");
    LOAD_GL_FN(gl, UseProgram, "glUseProgram");
    LOAD_GL_FN(gl, GetUniformLocation, "glGetUniformLocation");
    LOAD_GL_FN(gl, UniformMatrix4fv, "glUniformMatrix4fv");
    LOAD_GL_FN(gl, Uniform3fv, "glUniform3fv");
    LOAD_GL_FN(gl, GenVertexArrays, "glGenVertexArrays");
    LOAD_GL_FN(gl, BindVertexArray, "glBindVertexArray");
    LOAD_GL_FN(gl, DeleteVertexArrays, "glDeleteVertexArrays");
    LOAD_GL_FN(gl, GenBuffers, "glGenBuffers");
    LOAD_GL_FN(gl, BindBuffer, "glBindBuffer");
    LOAD_GL_FN(gl, BufferData, "glBufferData");
    LOAD_GL_FN(gl, DeleteBuffers, "glDeleteBuffers");
    LOAD_GL_FN(gl, EnableVertexAttribArray, "glEnableVertexAttribArray");
    LOAD_GL_FN(gl, VertexAttribPointer, "glVertexAttribPointer");
    LOAD_GL_FN(gl, DrawArrays, "glDrawArrays");
}

static const char k_gears_vs[] =
    "#version 300 es\n"
    "layout(location = 0) in vec3 a_pos;\n"
    "layout(location = 1) in vec3 a_normal;\n"
    "uniform mat4 u_mvp;\n"
    "uniform mat4 u_model;\n"
    "out vec3 v_normal;\n"
    "void main() {\n"
    "  v_normal = normalize(mat3(u_model) * a_normal);\n"
    "  gl_Position = u_mvp * vec4(a_pos, 1.0);\n"
    "}\n";

static const char k_gears_fs[] =
    "#version 300 es\n"
    "precision highp float;\n"
    "in vec3 v_normal;\n"
    "uniform vec3 u_color;\n"
    "out vec4 o_color;\n"
    "void main() {\n"
    "  vec3 light_dir = normalize(vec3(0.45, 0.55, 0.70));\n"
    "  float ndotl = max(dot(normalize(v_normal), light_dir), 0.0);\n"
    "  vec3 lit = u_color * (0.28 + 0.72 * ndotl);\n"
    "  o_color = vec4(lit, 1.0);\n"
    "}\n";

static void mat4_identity(float m[16]) {
    memset(m, 0, sizeof(float) * 16u);
    m[0] = 1.0f;
    m[5] = 1.0f;
    m[10] = 1.0f;
    m[15] = 1.0f;
}

static void mat4_mul(float out[16], const float a[16], const float b[16]) {
    float r[16];
    for (int col = 0; col < 4; ++col) {
        for (int row = 0; row < 4; ++row) {
            r[col * 4 + row] =
                a[0 * 4 + row] * b[col * 4 + 0] +
                a[1 * 4 + row] * b[col * 4 + 1] +
                a[2 * 4 + row] * b[col * 4 + 2] +
                a[3 * 4 + row] * b[col * 4 + 3];
        }
    }
    memcpy(out, r, sizeof(r));
}

static void mat4_perspective(float out[16], float fovy_rad, float aspect, float znear, float zfar) {
    float f = 1.0f / tanf(fovy_rad * 0.5f);
    memset(out, 0, sizeof(float) * 16u);
    out[0] = f / aspect;
    out[5] = f;
    out[10] = (zfar + znear) / (znear - zfar);
    out[11] = -1.0f;
    out[14] = (2.0f * zfar * znear) / (znear - zfar);
}

static void mat4_translate(float out[16], float x, float y, float z) {
    mat4_identity(out);
    out[12] = x;
    out[13] = y;
    out[14] = z;
}

static void mat4_rotate_x(float out[16], float rad) {
    mat4_identity(out);
    float c = cosf(rad);
    float s = sinf(rad);
    out[5] = c;
    out[6] = s;
    out[9] = -s;
    out[10] = c;
}

static void mat4_rotate_y(float out[16], float rad) {
    mat4_identity(out);
    float c = cosf(rad);
    float s = sinf(rad);
    out[0] = c;
    out[2] = -s;
    out[8] = s;
    out[10] = c;
}

static void mat4_rotate_z(float out[16], float rad) {
    mat4_identity(out);
    float c = cosf(rad);
    float s = sinf(rad);
    out[0] = c;
    out[1] = s;
    out[4] = -s;
    out[5] = c;
}

static void push_vert(GearBuilder *b, float x, float y, float z, float nx, float ny, float nz) {
    if (b->count >= b->cap) GEARS_FAIL("Gear vertex buffer overflow");
    GearVertex *v = &b->verts[b->count++];
    v->pos[0] = x;
    v->pos[1] = y;
    v->pos[2] = z;
    v->normal[0] = nx;
    v->normal[1] = ny;
    v->normal[2] = nz;
}

static void push_quad(
    GearBuilder *b,
    const float p0[3],
    const float p1[3],
    const float p2[3],
    const float p3[3],
    float nx,
    float ny,
    float nz
) {
    push_vert(b, p0[0], p0[1], p0[2], nx, ny, nz);
    push_vert(b, p1[0], p1[1], p1[2], nx, ny, nz);
    push_vert(b, p2[0], p2[1], p2[2], nx, ny, nz);
    push_vert(b, p0[0], p0[1], p0[2], nx, ny, nz);
    push_vert(b, p2[0], p2[1], p2[2], nx, ny, nz);
    push_vert(b, p3[0], p3[1], p3[2], nx, ny, nz);
}

static void push_side_quad(
    GearBuilder *b,
    float x0,
    float y0,
    float x1,
    float y1,
    float half_w
) {
    float dx = x1 - x0;
    float dy = y1 - y0;
    float len = sqrtf(dx * dx + dy * dy);
    float nx = (len > 1e-6f) ? (dy / len) : 0.0f;
    float ny = (len > 1e-6f) ? (-dx / len) : 1.0f;
    float p0[3] = { x0, y0, half_w };
    float p1[3] = { x0, y0, -half_w };
    float p2[3] = { x1, y1, -half_w };
    float p3[3] = { x1, y1, half_w };
    push_quad(b, p0, p1, p2, p3, nx, ny, 0.0f);
}

static void add_gear_tooth_segment(
    GearBuilder *b,
    float r0,
    float r1,
    float r2,
    float half_w,
    float a0,
    float da
) {
    float a1 = a0 + da;
    float a2 = a0 + 2.0f * da;
    float a3 = a0 + 3.0f * da;
    float a4 = a0 + 4.0f * da;

    float c0 = cosf(a0), s0 = sinf(a0);
    float c1 = cosf(a1), s1 = sinf(a1);
    float c2 = cosf(a2), s2 = sinf(a2);
    float c3 = cosf(a3), s3 = sinf(a3);
    float c4 = cosf(a4), s4 = sinf(a4);

    /* Front & back body ring between r0 and r1. */
    float fi0[3] = { r0 * c0, r0 * s0, half_w };
    float fo0[3] = { r1 * c0, r1 * s0, half_w };
    float fo4[3] = { r1 * c4, r1 * s4, half_w };
    float fi4[3] = { r0 * c4, r0 * s4, half_w };
    push_quad(b, fi0, fo0, fo4, fi4, 0.0f, 0.0f, 1.0f);

    float bi0[3] = { r0 * c0, r0 * s0, -half_w };
    float bo0[3] = { r1 * c0, r1 * s0, -half_w };
    float bo4[3] = { r1 * c4, r1 * s4, -half_w };
    float bi4[3] = { r0 * c4, r0 * s4, -half_w };
    push_quad(b, bi0, bi4, bo4, bo0, 0.0f, 0.0f, -1.0f);

    /* Front & back tooth cap. */
    float ft0[3] = { r1 * c0, r1 * s0, half_w };
    float ft1[3] = { r2 * c1, r2 * s1, half_w };
    float ft2[3] = { r2 * c2, r2 * s2, half_w };
    float ft3[3] = { r1 * c3, r1 * s3, half_w };
    push_quad(b, ft0, ft1, ft2, ft3, 0.0f, 0.0f, 1.0f);

    float bt0[3] = { r1 * c0, r1 * s0, -half_w };
    float bt1[3] = { r2 * c1, r2 * s1, -half_w };
    float bt2[3] = { r2 * c2, r2 * s2, -half_w };
    float bt3[3] = { r1 * c3, r1 * s3, -half_w };
    push_quad(b, bt0, bt3, bt2, bt1, 0.0f, 0.0f, -1.0f);

    /* Outer tooth walls and valley. */
    push_side_quad(b, r1 * c0, r1 * s0, r2 * c1, r2 * s1, half_w);
    push_side_quad(b, r2 * c1, r2 * s1, r2 * c2, r2 * s2, half_w);
    push_side_quad(b, r2 * c2, r2 * s2, r1 * c3, r1 * s3, half_w);
    push_side_quad(b, r1 * c3, r1 * s3, r1 * c4, r1 * s4, half_w);

    /* Inner bore wall. */
    push_side_quad(b, r0 * c4, r0 * s4, r0 * c0, r0 * s0, half_w);
}

static GearMesh build_gear_mesh(
    const GlApi *gl,
    float inner_r,
    float outer_r,
    float width,
    int teeth,
    float tooth_depth
) {
    GearVertex *buf = (GearVertex *)malloc(sizeof(GearVertex) * GEARS_MAX_VERTS);
    if (buf == NULL) GEARS_FAIL("Out of memory allocating gear mesh");
    GearBuilder builder = { buf, 0u, GEARS_MAX_VERTS };
    float r1 = outer_r - tooth_depth * 0.5f;
    float r2 = outer_r + tooth_depth * 0.5f;
    float half_w = width * 0.5f;
    float da = 2.0f * GEARS_PI / (float)teeth / 4.0f;

    for (int i = 0; i < teeth; ++i) {
        float angle = (float)i * 2.0f * GEARS_PI / (float)teeth;
        add_gear_tooth_segment(&builder, inner_r, r1, r2, half_w, angle, da);
    }

    GearMesh mesh = { 0u, 0u, (GLsizei)builder.count };
    gl->GenVertexArrays(1, &mesh.vao);
    gl->BindVertexArray(mesh.vao);
    gl->GenBuffers(1, &mesh.vbo);
    gl->BindBuffer(GL_ARRAY_BUFFER, mesh.vbo);
    gl->BufferData(
        GL_ARRAY_BUFFER,
        (GLsizeiptr)(builder.count * sizeof(GearVertex)),
        builder.verts,
        GL_STATIC_DRAW
    );
    gl->EnableVertexAttribArray(0u);
    gl->VertexAttribPointer(0u, 3, GL_FLOAT, GL_FALSE_VAL, (GLsizei)sizeof(GearVertex), (const void *)0);
    gl->EnableVertexAttribArray(1u);
    gl->VertexAttribPointer(
        1u, 3, GL_FLOAT, GL_FALSE_VAL, (GLsizei)sizeof(GearVertex), (const void *)(sizeof(float) * 3u)
    );
    gl->BindVertexArray(0u);
    free(buf);
    return mesh;
}

static GLuint compile_shader(const GlApi *gl, GLenum type, const char *src) {
    GLuint shader = gl->CreateShader(type);
    gl->ShaderSource(shader, 1, &src, NULL);
    gl->CompileShader(shader);
    GLint ok = 0;
    gl->GetShaderiv(shader, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[512];
        gl->GetShaderInfoLog(shader, (GLsizei)sizeof(log), NULL, log);
        fprintf(stderr, "GEARS shader compile error: %s\n", log);
        GEARS_FAIL("Shader compile failed");
    }
    return shader;
}

static GLuint create_gears_program(const GlApi *gl) {
    GLuint vs = compile_shader(gl, GL_VERTEX_SHADER, k_gears_vs);
    GLuint fs = compile_shader(gl, GL_FRAGMENT_SHADER, k_gears_fs);
    GLuint prog = gl->CreateProgram();
    gl->AttachShader(prog, vs);
    gl->AttachShader(prog, fs);
    gl->LinkProgram(prog);
    GLint ok = 0;
    gl->GetProgramiv(prog, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512];
        gl->GetProgramInfoLog(prog, (GLsizei)sizeof(log), NULL, log);
        fprintf(stderr, "GEARS link error: %s\n", log);
        GEARS_FAIL("Program link failed");
    }
    gl->DeleteShader(vs);
    gl->DeleteShader(fs);
    return prog;
}

static void draw_one_gear(
    const GlApi *gl,
    GLint u_mvp,
    GLint u_model,
    GLint u_color,
    const float view_proj[16],
    const float world_rot[16],
    const GearMesh *mesh,
    float tx,
    float ty,
    float angle_deg,
    const float rgb[3]
) {
    float tr[16], rz[16], local[16], model[16], mvp[16];
    mat4_translate(tr, tx, ty, 0.0f);
    mat4_rotate_z(rz, angle_deg * GEARS_PI / 180.0f);
    mat4_mul(local, tr, rz);
    mat4_mul(model, world_rot, local);
    mat4_mul(mvp, view_proj, model);

    gl->UniformMatrix4fv(u_mvp, 1, GL_FALSE_VAL, mvp);
    gl->UniformMatrix4fv(u_model, 1, GL_FALSE_VAL, model);
    gl->Uniform3fv(u_color, 1, rgb);
    gl->BindVertexArray(mesh->vao);
    gl->DrawArrays(GL_TRIANGLES, 0, mesh->vertex_count);
}

typedef struct GearsAnimState {
    uint32_t frame;
    uint32_t event_log_count;
    float angle_deg;
    double last_time_sec;
} GearsAnimState;

static double gears_monotonic_sec(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0.0;
    return (double)ts.tv_sec + (double)ts.tv_nsec * GEARS_NS_PER_SEC;
}

static void advance_gears_angle(GearsAnimState *anim) {
    double now = gears_monotonic_sec();
    double dt = now - anim->last_time_sec;
    anim->last_time_sec = now;
    if (dt < 0.0) dt = 0.0;
    if (dt > (double)GEARS_MAX_DT_SEC) dt = (double)GEARS_MAX_DT_SEC;
    float next = anim->angle_deg + (float)(dt * (double)GEARS_DEG_PER_SEC);
    next = fmodf(next, GEARS_FULL_CIRCLE_DEG);
    if (next < 0.0f) next += GEARS_FULL_CIRCLE_DEG;
    anim->angle_deg = next;
}

static bool should_log_gears_frame(
    uint32_t frame_index,
    bool is_explicit_event,
    uint32_t *event_log_count
) {
    if (frame_index <= GEARS_INITIAL_LOG_FRAMES) return true;
    if (!is_explicit_event || *event_log_count >= GEARS_MAX_EVENT_LOG_LINES) return false;
    *event_log_count += 1u;
    return true;
}

static void render_gears_frame(
    WinkWaylandWindow *win,
    const GlApi *gl,
    GLuint prog,
    GLint u_mvp,
    GLint u_model,
    GLint u_color,
    const GearMesh gears[3],
    uint32_t width,
    uint32_t height,
    float angle_deg,
    wink_surface *surface,
    uint32_t frame_index,
    bool log_frame,
    bool commit_frame_after_swap
) {
    gl->Viewport(0, 0, (GLsizei)width, (GLsizei)height);
    gl->Enable(GL_DEPTH_TEST);
    gl->ClearColor(0.06f, 0.08f, 0.14f, 1.0f);
    gl->Clear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);

    float proj[16], cam[16], vp[16], rx[16], ry[16], world_rot[16];
    float aspect = (height > 0u) ? ((float)width / (float)height) : 1.0f;
    mat4_perspective(proj, 40.0f * GEARS_PI / 180.0f, aspect, 1.0f, 60.0f);
    mat4_translate(cam, 0.0f, 0.0f, -15.5f);
    mat4_mul(vp, proj, cam);
    mat4_rotate_x(rx, 20.0f * GEARS_PI / 180.0f);
    mat4_rotate_y(ry, 26.0f * GEARS_PI / 180.0f);
    mat4_mul(world_rot, rx, ry);

    const float red[3] = { 0.92f, 0.16f, 0.12f };
    const float green[3] = { 0.14f, 0.86f, 0.24f };
    const float blue[3] = { 0.18f, 0.42f, 0.96f };

    gl->UseProgram(prog);
    draw_one_gear(gl, u_mvp, u_model, u_color, vp, world_rot, &gears[0], -2.6f, -1.6f, angle_deg, red);
    draw_one_gear(
        gl, u_mvp, u_model, u_color, vp, world_rot, &gears[1], 3.1f, -1.6f, -2.0f * angle_deg - 9.0f, green
    );
    draw_one_gear(
        gl, u_mvp, u_model, u_color, vp, world_rot, &gears[2], -2.6f, 3.6f, -2.0f * angle_deg - 25.0f, blue
    );

    if (gl->GetError() != GL_NO_ERROR) GEARS_FAIL("GL error during gears draw");
    if (!commit_frame_after_swap) {
        if (!wink_wl_window_request_frame(win)) GEARS_FAIL("wl_surface_frame failed");
    }
    if (wink_swap_buffers(surface) != WINK_OK) GEARS_FAIL("wink_swap_buffers failed");
    if (commit_frame_after_swap) {
        if (!wink_wl_window_request_frame(win)) GEARS_FAIL("wl_surface_frame failed");
        wl_surface_commit(win->wl_surface);
        wl_display_flush(win->display);
    }
    if (!log_frame) return;
    printf("GEARS_FRAME %u %ux%u angle=%.0f\n", frame_index, width, height, (double)angle_deg);
    fflush(stdout);
}

static void step_gears_event(
    WinkWaylandWindow *win,
    const GlApi *gl,
    GLuint prog,
    GLint u_mvp,
    GLint u_model,
    GLint u_color,
    const GearMesh gears[3],
    wink_surface *surface,
    GearsAnimState *anim
) {
    bool resized = win->resized;
    bool pinged = win->pinged;
    bool frame_ready = win->frame_ready;
    if (!resized && !pinged && !frame_ready) return;

    win->resized = false;
    win->pinged = false;
    win->frame_ready = false;

    if (resized && wink_surface_resize(surface, (int)win->width, (int)win->height) != WINK_OK) {
        GEARS_FAIL("wink_surface_resize failed");
    }

    anim->frame += 1u;
    advance_gears_angle(anim);
    bool log_frame = should_log_gears_frame(
        anim->frame, resized || pinged, &anim->event_log_count
    );
    bool commit_frame_after_swap = pinged && !resized && !frame_ready;
    render_gears_frame(
        win,
        gl,
        prog,
        u_mvp,
        u_model,
        u_color,
        gears,
        win->width,
        win->height,
        anim->angle_deg,
        surface,
        anim->frame,
        log_frame,
        commit_frame_after_swap
    );
}

int main(void) {
    size_t mem_init_pages = __builtin_wasm_memory_size(0);
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();

    WinkWaylandWindow win;
    if (!wink_wl_window_open(&win, "Waffle Wink Gears (GLES 3.0)", GEARS_INIT_WIDTH, GEARS_INIT_HEIGHT)) {
        GEARS_FAIL("Failed to open Wayland xdg_toplevel window");
    }

    wink_init_attribs ia;
    wink_init_attribs_default(&ia);
    if (wink_init(&ia) != WINK_OK) GEARS_FAIL("wink_init failed");

    WinkWaffleSurfaceDesc surf_desc;
    memset(&surf_desc, 0, sizeof(surf_desc));
    surf_desc.kind = WINK_WAFFLE_SURFACE_WAYLAND;
    surf_desc.wl_display = win.display;
    surf_desc.wl_surface = win.wl_surface;

    wink_surface_attribs sa;
    wink_surface_attribs_default(&sa);
    sa.width = (int32_t)win.width;
    sa.height = (int32_t)win.height;
    sa.alpha_bits = GEARS_ALPHA_BITS;
    sa.depth_bits = GEARS_DEPTH_BITS;
    sa.stencil_bits = 0u;
    sa.opaque = 1u;
    sa.native_layer = &surf_desc;

    int status = WINK_OK;
    wink_surface *surface = wink_surface_create(&sa, &status);
    if (surface == NULL || status != WINK_OK) GEARS_FAIL("wink_surface_create failed");

    wink_context_attribs ca;
    wink_context_attribs_default(&ca);
    ca.api = WINK_API_OPENGL_ES;
    ca.major = 3;
    ca.minor = 0;
    wink_context *ctx = wink_context_create(&ca, &status);
    if (ctx == NULL || status != WINK_OK) GEARS_FAIL("wink_context_create(GLES 3.0) failed");
    if (wink_make_current(ctx, surface, surface) != WINK_OK) GEARS_FAIL("wink_make_current failed");

    GlApi gl;
    load_gl_api(&gl);
    printf("GEARS_GL %s | %s\n", (const char *)gl.GetString(GL_VERSION), (const char *)gl.GetString(GL_RENDERER));
    fflush(stdout);

    GLuint prog = create_gears_program(&gl);
    GLint u_mvp = gl.GetUniformLocation(prog, "u_mvp");
    GLint u_model = gl.GetUniformLocation(prog, "u_model");
    GLint u_color = gl.GetUniformLocation(prog, "u_color");

    GearMesh gears[3];
    gears[0] = build_gear_mesh(&gl, 1.0f, 3.6f, 1.0f, 20, 0.7f);
    gears[1] = build_gear_mesh(&gl, 0.5f, 2.0f, 1.6f, 10, 0.7f);
    gears[2] = build_gear_mesh(&gl, 1.1f, 2.0f, 0.6f, 10, 0.7f);

    GearsAnimState anim = {
        .frame = 1u,
        .event_log_count = 0u,
        .angle_deg = (float)GEARS_ANGLE_INIT_DEG,
        .last_time_sec = gears_monotonic_sec(),
    };
    render_gears_frame(
        &win,
        &gl,
        prog,
        u_mvp,
        u_model,
        u_color,
        gears,
        win.width,
        win.height,
        anim.angle_deg,
        surface,
        anim.frame,
        true,
        false
    );

    while (!win.closed) {
        if (!wink_wl_window_wait_event(&win)) GEARS_FAIL("wl_display_dispatch failed");
        if (win.closed) break;
        if (!wink_wl_window_drain_events(&win)) GEARS_FAIL("wl_display_drain_events failed");
        if (win.closed) break;
        step_gears_event(&win, &gl, prog, u_mvp, u_model, u_color, gears, surface, &anim);
    }

    for (int i = 0; i < 3; ++i) {
        gl.DeleteBuffers(1, &gears[i].vbo);
        gl.DeleteVertexArrays(1, &gears[i].vao);
    }
    gl.DeleteProgram(prog);
    wink_make_current(NULL, NULL, NULL);
    wink_context_destroy(ctx);
    wink_surface_destroy(surface);
    wink_shutdown();
    wink_wl_window_close(&win);

    uint32_t wgsl[WINK_WAFFLE_WGSL_STAT_COUNT];
    gex_wgsl_cache_stats(wgsl);
    printf(
        "GEARS_WGSL_CACHE hits=%u misses=%u loaded=%u held=%u\n",
        wgsl[WINK_WAFFLE_WGSL_STAT_HITS],
        wgsl[WINK_WAFFLE_WGSL_STAT_MISSES],
        wgsl[WINK_WAFFLE_WGSL_STAT_LOADED],
        wgsl[WINK_WAFFLE_WGSL_STAT_HELD]
    );

    size_t mem_peak_pages = __builtin_wasm_memory_size(0);
    printf(
        "GEARS_OK frames=%u webgpu_errors=%u device_lost=%d mem_init_pages=%zu mem_peak_pages=%zu\n",
        anim.frame,
        wink_waffle_webgpu_error_count(),
        wink_waffle_unexpected_device_lost(),
        mem_init_pages,
        mem_peak_pages
    );
    fflush(stdout);
    return 0;
}
