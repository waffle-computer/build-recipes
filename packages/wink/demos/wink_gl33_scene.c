/* SPDX-License-Identifier: MIT */
/*
 * OpenGL 3.2 Core (#version 150 core) 3D lit scene + offscreen FBO render-to-texture
 * + integer GL_R32UI object-ID picking via glReadPixels + Wayland xdg_toplevel present.
 */
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "wink.h"
#include "wink_waffle.h"
#include "wink_wayland_common.h"

#define SCENE_PI 3.14159265358979323846f

enum {
    SCENE_WIDTH = 256u,
    SCENE_HEIGHT = 256u,
    SCENE_ALPHA_BITS = 8u,
    SCENE_DEPTH_BITS = 24u,
    SCENE_OBJ1_ID = 101u,
    SCENE_OBJ2_ID = 202u,
    SCENE_BG_ID = 0u,
    SCENE_UNSET_ID = 0xFFFFFFFFu,
    SCENE_CUBE_VERTS = 36u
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
    GL_NO_ERROR = 0u,
    GL_FALSE_VAL = 0u,
    GL_TRIANGLES = 0x0004u,
    GL_DEPTH_TEST = 0x0B71u,
    GL_UNSIGNED_BYTE = 0x1401u,
    GL_UNSIGNED_INT = 0x1405u,
    GL_FLOAT = 0x1406u,
    GL_RGBA = 0x1908u,
    GL_RED_INTEGER = 0x8D94u,
    GL_RGBA8 = 0x8058u,
    GL_R32UI = 0x8236u,
    GL_DEPTH_COMPONENT24 = 0x81A6u,
    GL_TEXTURE_2D = 0x0DE1u,
    GL_TEXTURE0 = 0x84C0u,
    GL_TEXTURE_MAG_FILTER = 0x2800u,
    GL_TEXTURE_MIN_FILTER = 0x2801u,
    GL_TEXTURE_WRAP_S = 0x2802u,
    GL_TEXTURE_WRAP_T = 0x2803u,
    GL_NEAREST = 0x2600u,
    GL_LINEAR = 0x2601u,
    GL_CLAMP_TO_EDGE = 0x812Fu,
    GL_COLOR = 0x1800u,
    GL_COLOR_BUFFER_BIT = 0x00004000u,
    GL_DEPTH_BUFFER_BIT = 0x00000100u,
    GL_ARRAY_BUFFER = 0x8892u,
    GL_STATIC_DRAW = 0x88E4u,
    GL_FRAGMENT_SHADER = 0x8B30u,
    GL_VERTEX_SHADER = 0x8B31u,
    GL_COMPILE_STATUS = 0x8B81u,
    GL_LINK_STATUS = 0x8B82u,
    GL_FRAMEBUFFER = 0x8D40u,
    GL_RENDERBUFFER = 0x8D41u,
    GL_COLOR_ATTACHMENT0 = 0x8CE0u,
    GL_DEPTH_ATTACHMENT = 0x8D00u,
    GL_FRAMEBUFFER_COMPLETE = 0x8CD5u,
    GL_VERSION = 0x1F02u,
    GL_RENDERER = 0x1F01u
};

typedef struct SceneGl {
    GLenum (*GetError)(void);
    const unsigned char *(*GetString)(GLenum);
    void (*Viewport)(GLint, GLint, GLsizei, GLsizei);
    void (*Enable)(GLenum);
    void (*Disable)(GLenum);
    void (*ClearColor)(GLfloat, GLfloat, GLfloat, GLfloat);
    void (*Clear)(GLbitfield);
    void (*ClearBufferuiv)(GLenum, GLint, const GLuint *);
    void (*ReadPixels)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *);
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
    void (*Uniform1ui)(GLint, GLuint);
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
    void (*GenFramebuffers)(GLsizei, GLuint *);
    void (*BindFramebuffer)(GLenum, GLuint);
    void (*FramebufferTexture2D)(GLenum, GLenum, GLenum, GLuint, GLint);
    void (*FramebufferRenderbuffer)(GLenum, GLenum, GLenum, GLuint);
    GLenum (*CheckFramebufferStatus)(GLenum);
    void (*DeleteFramebuffers)(GLsizei, const GLuint *);
    void (*GenRenderbuffers)(GLsizei, GLuint *);
    void (*BindRenderbuffer)(GLenum, GLuint);
    void (*RenderbufferStorage)(GLenum, GLenum, GLsizei, GLsizei);
    void (*DeleteRenderbuffers)(GLsizei, const GLuint *);
} SceneGl;

typedef struct SceneVertex {
    float pos[3];
    float normal[3];
} SceneVertex;

#define SCENE_FAIL(msg) do { \
    fprintf(stderr, "SCENE_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
    exit(1); \
} while (0)

#define SCENE_LOAD_GL(api, field, name) do { \
    void *sym = wink_get_proc_address(name); \
    if (sym == NULL) SCENE_FAIL("Missing GL function: " name); \
    memcpy(&(api)->field, &sym, sizeof(sym)); \
} while (0)

static void load_scene_gl(SceneGl *gl) {
    memset(gl, 0, sizeof(*gl));
    SCENE_LOAD_GL(gl, GetError, "glGetError");
    SCENE_LOAD_GL(gl, GetString, "glGetString");
    SCENE_LOAD_GL(gl, Viewport, "glViewport");
    SCENE_LOAD_GL(gl, Enable, "glEnable");
    SCENE_LOAD_GL(gl, Disable, "glDisable");
    SCENE_LOAD_GL(gl, ClearColor, "glClearColor");
    SCENE_LOAD_GL(gl, Clear, "glClear");
    SCENE_LOAD_GL(gl, ClearBufferuiv, "glClearBufferuiv");
    SCENE_LOAD_GL(gl, ReadPixels, "glReadPixels");
    SCENE_LOAD_GL(gl, CreateShader, "glCreateShader");
    SCENE_LOAD_GL(gl, ShaderSource, "glShaderSource");
    SCENE_LOAD_GL(gl, CompileShader, "glCompileShader");
    SCENE_LOAD_GL(gl, GetShaderiv, "glGetShaderiv");
    SCENE_LOAD_GL(gl, GetShaderInfoLog, "glGetShaderInfoLog");
    SCENE_LOAD_GL(gl, DeleteShader, "glDeleteShader");
    SCENE_LOAD_GL(gl, CreateProgram, "glCreateProgram");
    SCENE_LOAD_GL(gl, AttachShader, "glAttachShader");
    SCENE_LOAD_GL(gl, LinkProgram, "glLinkProgram");
    SCENE_LOAD_GL(gl, GetProgramiv, "glGetProgramiv");
    SCENE_LOAD_GL(gl, GetProgramInfoLog, "glGetProgramInfoLog");
    SCENE_LOAD_GL(gl, DeleteProgram, "glDeleteProgram");
    SCENE_LOAD_GL(gl, UseProgram, "glUseProgram");
    SCENE_LOAD_GL(gl, GetUniformLocation, "glGetUniformLocation");
    SCENE_LOAD_GL(gl, UniformMatrix4fv, "glUniformMatrix4fv");
    SCENE_LOAD_GL(gl, Uniform3fv, "glUniform3fv");
    SCENE_LOAD_GL(gl, Uniform1ui, "glUniform1ui");
    SCENE_LOAD_GL(gl, Uniform1i, "glUniform1i");
    SCENE_LOAD_GL(gl, GenVertexArrays, "glGenVertexArrays");
    SCENE_LOAD_GL(gl, BindVertexArray, "glBindVertexArray");
    SCENE_LOAD_GL(gl, DeleteVertexArrays, "glDeleteVertexArrays");
    SCENE_LOAD_GL(gl, GenBuffers, "glGenBuffers");
    SCENE_LOAD_GL(gl, BindBuffer, "glBindBuffer");
    SCENE_LOAD_GL(gl, BufferData, "glBufferData");
    SCENE_LOAD_GL(gl, DeleteBuffers, "glDeleteBuffers");
    SCENE_LOAD_GL(gl, EnableVertexAttribArray, "glEnableVertexAttribArray");
    SCENE_LOAD_GL(gl, VertexAttribPointer, "glVertexAttribPointer");
    SCENE_LOAD_GL(gl, DrawArrays, "glDrawArrays");
    SCENE_LOAD_GL(gl, GenTextures, "glGenTextures");
    SCENE_LOAD_GL(gl, BindTexture, "glBindTexture");
    SCENE_LOAD_GL(gl, ActiveTexture, "glActiveTexture");
    SCENE_LOAD_GL(gl, TexParameteri, "glTexParameteri");
    SCENE_LOAD_GL(gl, TexImage2D, "glTexImage2D");
    SCENE_LOAD_GL(gl, DeleteTextures, "glDeleteTextures");
    SCENE_LOAD_GL(gl, GenFramebuffers, "glGenFramebuffers");
    SCENE_LOAD_GL(gl, BindFramebuffer, "glBindFramebuffer");
    SCENE_LOAD_GL(gl, FramebufferTexture2D, "glFramebufferTexture2D");
    SCENE_LOAD_GL(gl, FramebufferRenderbuffer, "glFramebufferRenderbuffer");
    SCENE_LOAD_GL(gl, CheckFramebufferStatus, "glCheckFramebufferStatus");
    SCENE_LOAD_GL(gl, DeleteFramebuffers, "glDeleteFramebuffers");
    SCENE_LOAD_GL(gl, GenRenderbuffers, "glGenRenderbuffers");
    SCENE_LOAD_GL(gl, BindRenderbuffer, "glBindRenderbuffer");
    SCENE_LOAD_GL(gl, RenderbufferStorage, "glRenderbufferStorage");
    SCENE_LOAD_GL(gl, DeleteRenderbuffers, "glDeleteRenderbuffers");
}

static const char k_lit_vs[] =
    "#version 150 core\n"
    "in vec3 a_pos;\n"
    "in vec3 a_normal;\n"
    "uniform mat4 u_mvp;\n"
    "uniform mat4 u_model;\n"
    "out vec3 v_normal;\n"
    "void main() {\n"
    "  v_normal = normalize(mat3(u_model) * a_normal);\n"
    "  gl_Position = u_mvp * vec4(a_pos, 1.0);\n"
    "}\n";

static const char k_lit_fs[] =
    "#version 150 core\n"
    "in vec3 v_normal;\n"
    "uniform vec3 u_color;\n"
    "out vec4 o_color;\n"
    "void main() {\n"
    "  vec3 light_dir = normalize(vec3(0.4, 0.7, 0.6));\n"
    "  vec3 n = normalize(v_normal);\n"
    "  float diff = max(dot(n, light_dir), 0.0);\n"
    "  vec3 h = normalize(light_dir + vec3(0.0, 0.0, 1.0));\n"
    "  float spec = pow(max(dot(n, h), 0.0), 24.0) * 0.25;\n"
    "  vec3 lit = u_color * (0.25 + 0.75 * diff) + vec3(spec);\n"
    "  o_color = vec4(clamp(lit, 0.0, 1.0), 1.0);\n"
    "}\n";

static const char k_pick_vs[] =
    "#version 150 core\n"
    "in vec3 a_pos;\n"
    "uniform mat4 u_mvp;\n"
    "void main() {\n"
    "  gl_Position = u_mvp * vec4(a_pos, 1.0);\n"
    "}\n";

static const char k_pick_fs[] =
    "#version 150 core\n"
    "uniform uint u_object_id;\n"
    "out uint o_id;\n"
    "void main() {\n"
    "  o_id = u_object_id;\n"
    "}\n";

static const char k_present_vs[] =
    "#version 150 core\n"
    "out vec2 v_uv;\n"
    "void main() {\n"
    "  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));\n"
    "  v_uv = p;\n"
    "  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);\n"
    "}\n";

static const char k_present_fs[] =
    "#version 150 core\n"
    "in vec2 v_uv;\n"
    "uniform sampler2D u_tex;\n"
    "out vec4 o_color;\n"
    "void main() {\n"
    "  o_color = texture(u_tex, v_uv);\n"
    "}\n";

static const SceneVertex k_unit_cube[SCENE_CUBE_VERTS] = {
    /* +Z front */
    {{-1,-1, 1},{0,0,1}}, {{ 1,-1, 1},{0,0,1}}, {{ 1, 1, 1},{0,0,1}},
    {{-1,-1, 1},{0,0,1}}, {{ 1, 1, 1},{0,0,1}}, {{-1, 1, 1},{0,0,1}},
    /* -Z back */
    {{ 1,-1,-1},{0,0,-1}}, {{-1,-1,-1},{0,0,-1}}, {{-1, 1,-1},{0,0,-1}},
    {{ 1,-1,-1},{0,0,-1}}, {{-1, 1,-1},{0,0,-1}}, {{ 1, 1,-1},{0,0,-1}},
    /* +X right */
    {{ 1,-1, 1},{1,0,0}}, {{ 1,-1,-1},{1,0,0}}, {{ 1, 1,-1},{1,0,0}},
    {{ 1,-1, 1},{1,0,0}}, {{ 1, 1,-1},{1,0,0}}, {{ 1, 1, 1},{1,0,0}},
    /* -X left */
    {{-1,-1,-1},{-1,0,0}}, {{-1,-1, 1},{-1,0,0}}, {{-1, 1, 1},{-1,0,0}},
    {{-1,-1,-1},{-1,0,0}}, {{-1, 1, 1},{-1,0,0}}, {{-1, 1,-1},{-1,0,0}},
    /* +Y top */
    {{-1, 1, 1},{0,1,0}}, {{ 1, 1, 1},{0,1,0}}, {{ 1, 1,-1},{0,1,0}},
    {{-1, 1, 1},{0,1,0}}, {{ 1, 1,-1},{0,1,0}}, {{-1, 1,-1},{0,1,0}},
    /* -Y bottom */
    {{-1,-1,-1},{0,-1,0}}, {{ 1,-1,-1},{0,-1,0}}, {{ 1,-1, 1},{0,-1,0}},
    {{-1,-1,-1},{0,-1,0}}, {{ 1,-1, 1},{0,-1,0}}, {{-1,-1, 1},{0,-1,0}},
};

static void m4_identity(float m[16]) {
    memset(m, 0, sizeof(float) * 16u);
    m[0] = 1.0f;
    m[5] = 1.0f;
    m[10] = 1.0f;
    m[15] = 1.0f;
}

static void m4_mul(float out[16], const float a[16], const float b[16]) {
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

static void m4_perspective(float out[16], float fovy_rad, float aspect, float zn, float zf) {
    float f = 1.0f / tanf(fovy_rad * 0.5f);
    memset(out, 0, sizeof(float) * 16u);
    out[0] = f / aspect;
    out[5] = f;
    out[10] = (zf + zn) / (zn - zf);
    out[11] = -1.0f;
    out[14] = (2.0f * zf * zn) / (zn - zf);
}

static void m4_translate(float out[16], float x, float y, float z) {
    m4_identity(out);
    out[12] = x;
    out[13] = y;
    out[14] = z;
}

static void m4_rotate_x(float out[16], float rad) {
    m4_identity(out);
    float c = cosf(rad), s = sinf(rad);
    out[5] = c; out[6] = s; out[9] = -s; out[10] = c;
}

static void m4_rotate_y(float out[16], float rad) {
    m4_identity(out);
    float c = cosf(rad), s = sinf(rad);
    out[0] = c; out[2] = -s; out[8] = s; out[10] = c;
}

static GLuint compile_stage(const SceneGl *gl, GLenum type, const char *src) {
    GLuint sh = gl->CreateShader(type);
    gl->ShaderSource(sh, 1, &src, NULL);
    gl->CompileShader(sh);
    GLint ok = 0;
    gl->GetShaderiv(sh, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[512];
        gl->GetShaderInfoLog(sh, (GLsizei)sizeof(log), NULL, log);
        fprintf(stderr, "SCENE shader error: %s\n", log);
        SCENE_FAIL("Shader compile failed");
    }
    return sh;
}

static GLuint build_program(const SceneGl *gl, const char *vs_src, const char *fs_src) {
    GLuint vs = compile_stage(gl, GL_VERTEX_SHADER, vs_src);
    GLuint fs = compile_stage(gl, GL_FRAGMENT_SHADER, fs_src);
    GLuint prog = gl->CreateProgram();
    gl->AttachShader(prog, vs);
    gl->AttachShader(prog, fs);
    gl->LinkProgram(prog);
    GLint ok = 0;
    gl->GetProgramiv(prog, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512];
        gl->GetProgramInfoLog(prog, (GLsizei)sizeof(log), NULL, log);
        fprintf(stderr, "SCENE link error: %s\n", log);
        SCENE_FAIL("Program link failed");
    }
    gl->DeleteShader(vs);
    gl->DeleteShader(fs);
    return prog;
}

static void build_object_transforms(
    float tx,
    float rx_deg,
    float ry_deg,
    const float vp[16],
    float out_model[16],
    float out_mvp[16]
) {
    float tr[16], rx[16], ry[16], rot[16];
    m4_translate(tr, tx, 0.0f, 0.0f);
    m4_rotate_x(rx, rx_deg * SCENE_PI / 180.0f);
    m4_rotate_y(ry, ry_deg * SCENE_PI / 180.0f);
    m4_mul(rot, rx, ry);
    m4_mul(out_model, tr, rot);
    m4_mul(out_mvp, vp, out_model);
}

static void create_fbo_targets(
    const SceneGl *gl,
    GLint internal_fmt,
    GLenum format,
    GLenum type,
    GLint filter,
    GLuint *out_fbo,
    GLuint *out_tex,
    GLuint *out_depth
) {
    gl->GenTextures(1, out_tex);
    gl->BindTexture(GL_TEXTURE_2D, *out_tex);
    gl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, filter);
    gl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, filter);
    gl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    gl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    gl->TexImage2D(GL_TEXTURE_2D, 0, internal_fmt, SCENE_WIDTH, SCENE_HEIGHT, 0, format, type, NULL);

    gl->GenRenderbuffers(1, out_depth);
    gl->BindRenderbuffer(GL_RENDERBUFFER, *out_depth);
    gl->RenderbufferStorage(GL_RENDERBUFFER, GL_DEPTH_COMPONENT24, SCENE_WIDTH, SCENE_HEIGHT);

    gl->GenFramebuffers(1, out_fbo);
    gl->BindFramebuffer(GL_FRAMEBUFFER, *out_fbo);
    gl->FramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, *out_tex, 0);
    gl->FramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT, GL_RENDERBUFFER, *out_depth);
    if (gl->CheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
        SCENE_FAIL("Offscreen FBO incomplete");
    }
    gl->BindFramebuffer(GL_FRAMEBUFFER, 0u);
}

int main(void) {
    size_t mem_init_pages = __builtin_wasm_memory_size(0);
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();

    WinkWaylandWindow win;
    if (!wink_wl_window_open(&win, "Waffle Wink GL 3.2 Core Scene + Picking", SCENE_WIDTH, SCENE_HEIGHT)) {
        SCENE_FAIL("Failed to open Wayland window");
    }

    wink_init_attribs ia;
    wink_init_attribs_default(&ia);
    if (wink_init(&ia) != WINK_OK) SCENE_FAIL("wink_init failed");

    WinkWaffleSurfaceDesc surf_desc;
    memset(&surf_desc, 0, sizeof(surf_desc));
    surf_desc.kind = WINK_WAFFLE_SURFACE_WAYLAND;
    surf_desc.wl_display = win.display;
    surf_desc.wl_surface = win.wl_surface;

    wink_surface_attribs sa;
    wink_surface_attribs_default(&sa);
    sa.width = (int32_t)win.width;
    sa.height = (int32_t)win.height;
    sa.alpha_bits = SCENE_ALPHA_BITS;
    sa.depth_bits = SCENE_DEPTH_BITS;
    sa.stencil_bits = 0u;
    sa.opaque = 1u;
    sa.native_layer = &surf_desc;

    int status = WINK_OK;
    wink_surface *surface = wink_surface_create(&sa, &status);
    if (surface == NULL || status != WINK_OK) SCENE_FAIL("wink_surface_create failed");

    wink_context_attribs ca;
    wink_context_attribs_default(&ca);
    ca.api = WINK_API_OPENGL_CORE;
    ca.major = 3;
    ca.minor = 2;
    wink_context *ctx = wink_context_create(&ca, &status);
    if (ctx == NULL || status != WINK_OK) SCENE_FAIL("wink_context_create(GL 3.2 Core) failed");
    if (wink_make_current(ctx, surface, surface) != WINK_OK) SCENE_FAIL("wink_make_current failed");

    SceneGl gl;
    load_scene_gl(&gl);
    printf("SCENE_GL %s | %s\n", (const char *)gl.GetString(GL_VERSION), (const char *)gl.GetString(GL_RENDERER));
    fflush(stdout);

    GLuint lit_prog = build_program(&gl, k_lit_vs, k_lit_fs);
    GLuint pick_prog = build_program(&gl, k_pick_vs, k_pick_fs);
    GLuint present_prog = build_program(&gl, k_present_vs, k_present_fs);

    GLuint cube_vao = 0u, cube_vbo = 0u, quad_vao = 0u;
    gl.GenVertexArrays(1, &cube_vao);
    gl.BindVertexArray(cube_vao);
    gl.GenBuffers(1, &cube_vbo);
    gl.BindBuffer(GL_ARRAY_BUFFER, cube_vbo);
    gl.BufferData(GL_ARRAY_BUFFER, (GLsizeiptr)sizeof(k_unit_cube), k_unit_cube, GL_STATIC_DRAW);
    gl.EnableVertexAttribArray(0u);
    gl.VertexAttribPointer(0u, 3, GL_FLOAT, GL_FALSE_VAL, (GLsizei)sizeof(SceneVertex), (const void *)0);
    gl.EnableVertexAttribArray(1u);
    gl.VertexAttribPointer(
        1u, 3, GL_FLOAT, GL_FALSE_VAL, (GLsizei)sizeof(SceneVertex), (const void *)(sizeof(float) * 3u)
    );
    gl.GenVertexArrays(1, &quad_vao);

    GLuint color_fbo = 0u, color_tex = 0u, color_depth = 0u;
    create_fbo_targets(
        &gl, GL_RGBA8, GL_RGBA, GL_UNSIGNED_BYTE, GL_LINEAR, &color_fbo, &color_tex, &color_depth
    );
    GLuint pick_fbo = 0u, pick_tex = 0u, pick_depth = 0u;
    create_fbo_targets(
        &gl, GL_R32UI, GL_RED_INTEGER, GL_UNSIGNED_INT, GL_NEAREST, &pick_fbo, &pick_tex, &pick_depth
    );

    float proj[16], cam[16], vp[16];
    m4_perspective(proj, 45.0f * SCENE_PI / 180.0f, 1.0f, 0.5f, 30.0f);
    m4_translate(cam, 0.0f, 0.0f, -6.5f);
    m4_mul(vp, proj, cam);

    float model1[16], mvp1[16], model2[16], mvp2[16];
    build_object_transforms(-1.45f, 22.0f, 30.0f, vp, model1, mvp1);
    build_object_transforms(1.45f, 22.0f, 24.0f, vp, model2, mvp2);

    /* Pass A: Render 3D lit shaded meshes into offscreen RGBA8 FBO. */
    gl.BindFramebuffer(GL_FRAMEBUFFER, color_fbo);
    gl.Viewport(0, 0, SCENE_WIDTH, SCENE_HEIGHT);
    gl.Enable(GL_DEPTH_TEST);
    gl.ClearColor(0.05f, 0.07f, 0.12f, 1.0f);
    gl.Clear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
    gl.UseProgram(lit_prog);
    gl.BindVertexArray(cube_vao);

    const float obj1_color[3] = { 0.95f, 0.25f, 0.15f };
    const float obj2_color[3] = { 0.10f, 0.85f, 0.90f };
    gl.UniformMatrix4fv(gl.GetUniformLocation(lit_prog, "u_mvp"), 1, GL_FALSE_VAL, mvp1);
    gl.UniformMatrix4fv(gl.GetUniformLocation(lit_prog, "u_model"), 1, GL_FALSE_VAL, model1);
    gl.Uniform3fv(gl.GetUniformLocation(lit_prog, "u_color"), 1, obj1_color);
    gl.DrawArrays(GL_TRIANGLES, 0, SCENE_CUBE_VERTS);

    gl.UniformMatrix4fv(gl.GetUniformLocation(lit_prog, "u_mvp"), 1, GL_FALSE_VAL, mvp2);
    gl.UniformMatrix4fv(gl.GetUniformLocation(lit_prog, "u_model"), 1, GL_FALSE_VAL, model2);
    gl.Uniform3fv(gl.GetUniformLocation(lit_prog, "u_color"), 1, obj2_color);
    gl.DrawArrays(GL_TRIANGLES, 0, SCENE_CUBE_VERTS);

    /* Pass B: Render integer object-IDs into GL_R32UI picking FBO & verify glReadPixels. */
    gl.BindFramebuffer(GL_FRAMEBUFFER, pick_fbo);
    gl.Viewport(0, 0, SCENE_WIDTH, SCENE_HEIGHT);
    gl.Enable(GL_DEPTH_TEST);
    const GLuint zero_id[4] = { SCENE_BG_ID, 0u, 0u, 0u };
    gl.ClearBufferuiv(GL_COLOR, 0, zero_id);
    gl.Clear(GL_DEPTH_BUFFER_BIT);
    gl.UseProgram(pick_prog);
    gl.BindVertexArray(cube_vao);

    gl.UniformMatrix4fv(gl.GetUniformLocation(pick_prog, "u_mvp"), 1, GL_FALSE_VAL, mvp1);
    gl.Uniform1ui(gl.GetUniformLocation(pick_prog, "u_object_id"), SCENE_OBJ1_ID);
    gl.DrawArrays(GL_TRIANGLES, 0, SCENE_CUBE_VERTS);

    gl.UniformMatrix4fv(gl.GetUniformLocation(pick_prog, "u_mvp"), 1, GL_FALSE_VAL, mvp2);
    gl.Uniform1ui(gl.GetUniformLocation(pick_prog, "u_object_id"), SCENE_OBJ2_ID);
    gl.DrawArrays(GL_TRIANGLES, 0, SCENE_CUBE_VERTS);

    uint32_t picked_left = SCENE_UNSET_ID;
    uint32_t picked_right = SCENE_UNSET_ID;
    uint32_t picked_bg = SCENE_UNSET_ID;
    gl.ReadPixels(SCENE_WIDTH / 4, SCENE_HEIGHT / 2, 1, 1, GL_RED_INTEGER, GL_UNSIGNED_INT, &picked_left);
    gl.ReadPixels((SCENE_WIDTH * 3) / 4, SCENE_HEIGHT / 2, 1, 1, GL_RED_INTEGER, GL_UNSIGNED_INT, &picked_right);
    gl.ReadPixels(4, 4, 1, 1, GL_RED_INTEGER, GL_UNSIGNED_INT, &picked_bg);

    if (picked_left != SCENE_OBJ1_ID || picked_right != SCENE_OBJ2_ID || picked_bg != SCENE_BG_ID) {
        fprintf(
            stderr,
            "SCENE_PICK_MISMATCH left=%u right=%u bg=%u (expected %u, %u, %u)\n",
            picked_left, picked_right, picked_bg, SCENE_OBJ1_ID, SCENE_OBJ2_ID, SCENE_BG_ID
        );
        SCENE_FAIL("Integer picking glReadPixels mismatch");
    }
    printf("SCENE_PICK_OK obj1=%u obj2=%u bg=%u\n", picked_left, picked_right, picked_bg);
    fflush(stdout);

    /* Pass C: Present offscreen lit FBO color texture to Wayland default framebuffer. */
    gl.BindFramebuffer(GL_FRAMEBUFFER, 0u);
    gl.Viewport(0, 0, (GLsizei)win.width, (GLsizei)win.height);
    gl.Disable(GL_DEPTH_TEST);
    gl.ClearColor(0.0f, 0.0f, 0.0f, 1.0f);
    gl.Clear(GL_COLOR_BUFFER_BIT);
    gl.UseProgram(present_prog);
    gl.ActiveTexture(GL_TEXTURE0);
    gl.BindTexture(GL_TEXTURE_2D, color_tex);
    gl.Uniform1i(gl.GetUniformLocation(present_prog, "u_tex"), 0);
    gl.BindVertexArray(quad_vao);
    gl.DrawArrays(GL_TRIANGLES, 0, 3);

    if (gl.GetError() != GL_NO_ERROR) SCENE_FAIL("GL error during scene present");
    if (wink_swap_buffers(surface) != WINK_OK) SCENE_FAIL("wink_swap_buffers failed");
    printf("SCENE_FRAME 1 %ux%u\n", win.width, win.height);
    fflush(stdout);

    while (!win.closed) {
        if (!wink_wl_window_wait_event(&win)) SCENE_FAIL("wl_display_dispatch failed");
    }

    gl.DeleteFramebuffers(1, &color_fbo);
    gl.DeleteTextures(1, &color_tex);
    gl.DeleteRenderbuffers(1, &color_depth);
    gl.DeleteFramebuffers(1, &pick_fbo);
    gl.DeleteTextures(1, &pick_tex);
    gl.DeleteRenderbuffers(1, &pick_depth);
    gl.DeleteBuffers(1, &cube_vbo);
    gl.DeleteVertexArrays(1, &cube_vao);
    gl.DeleteVertexArrays(1, &quad_vao);
    gl.DeleteProgram(lit_prog);
    gl.DeleteProgram(pick_prog);
    gl.DeleteProgram(present_prog);
    wink_make_current(NULL, NULL, NULL);
    wink_context_destroy(ctx);
    wink_surface_destroy(surface);
    wink_shutdown();
    wink_wl_window_close(&win);

    size_t mem_peak_pages = __builtin_wasm_memory_size(0);
    printf(
        "SCENE_OK webgpu_errors=%u device_lost=%d mem_init_pages=%zu mem_peak_pages=%zu\n",
        wink_waffle_webgpu_error_count(),
        wink_waffle_unexpected_device_lost(),
        mem_init_pages,
        mem_peak_pages
    );
    fflush(stdout);
    return 0;
}
