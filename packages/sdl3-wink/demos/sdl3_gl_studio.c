/* SPDX-License-Identifier: MIT */
/*
 * Multi-window interactive 3D OpenGL 3.2 Core studio built strictly on public
 * SDL3 APIs (<SDL3/SDL.h> + SDL_GL_* + SDL_GL_GetProcAddress).
 * Zero direct Wayland or Wink API calls.
 */
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <SDL3/SDL.h>
#include <SDL3/SDL_opengl.h>

#ifdef __wasi__
/* Diagnostic latch hooks exported by libwink.a (zero direct Wink/Wayland headers). */
extern void wink_waffle_reset_error_count(void);
extern void wink_waffle_reset_device_lost(void);
extern uint32_t wink_waffle_webgpu_error_count(void);
extern int wink_waffle_unexpected_device_lost(void);
#endif

enum {
    STUDIO_WIN1_INIT_W = 320,
    STUDIO_WIN1_INIT_H = 240,
    STUDIO_WIN2_INIT_W = 240,
    STUDIO_WIN2_INIT_H = 240,
    STUDIO_TEX_SIZE = 64,
    STUDIO_TEX_CHECKER_SHIFT = 3,
    STUDIO_CUBE_VERTS = 36,
    STUDIO_OCTA_VERTS = 24,
    STUDIO_GRID_HALF_LINES = 4,
    STUDIO_GRID_VERTS = ((STUDIO_GRID_HALF_LINES * 2 + 1) * 2) * 2,
    STUDIO_VERTEX_FLOATS = 8,
    STUDIO_PICK_OBJ_NONE = 0u,
    STUDIO_PICK_OBJ_MESH = 1u,
    STUDIO_EVENT_WAIT_MS = 10,
    STUDIO_GL_MAJOR = 3,
    STUDIO_GL_MINOR = 2,
    STUDIO_DEPTH_BITS = 24,
    STUDIO_STENCIL_BITS = 8,
    STUDIO_ALPHA_BITS = 8
};

static const float STUDIO_DRAG_THRESHOLD_PX = 3.0f;
static const float STUDIO_ORBIT_SENSITIVITY = 0.015f;
static const float STUDIO_PITCH_LIMIT = 1.25f;
static const float STUDIO_SPIN_STEP_WIN1 = 0.055f;
static const float STUDIO_SPIN_STEP_WIN2 = 0.085f;
static const float STUDIO_DEFAULT_YAW = 0.55f;
static const float STUDIO_DEFAULT_PITCH = 0.35f;

typedef struct GlApi {
    void (APIENTRY *ClearColor)(GLfloat, GLfloat, GLfloat, GLfloat);
    void (APIENTRY *Clear)(GLbitfield);
    void (APIENTRY *Viewport)(GLint, GLint, GLsizei, GLsizei);
    void (APIENTRY *Enable)(GLenum);
    void (APIENTRY *Disable)(GLenum);
    void (APIENTRY *DepthFunc)(GLenum);
    GLenum (APIENTRY *GetError)(void);
    const GLubyte *(APIENTRY *GetString)(GLenum);
    GLuint (APIENTRY *CreateShader)(GLenum);
    void (APIENTRY *ShaderSource)(GLuint, GLsizei, const GLchar *const *, const GLint *);
    void (APIENTRY *CompileShader)(GLuint);
    void (APIENTRY *GetShaderiv)(GLuint, GLenum, GLint *);
    void (APIENTRY *GetShaderInfoLog)(GLuint, GLsizei, GLsizei *, GLchar *);
    void (APIENTRY *DeleteShader)(GLuint);
    GLuint (APIENTRY *CreateProgram)(void);
    void (APIENTRY *AttachShader)(GLuint, GLuint);
    void (APIENTRY *BindAttribLocation)(GLuint, GLuint, const GLchar *);
    void (APIENTRY *LinkProgram)(GLuint);
    void (APIENTRY *GetProgramiv)(GLuint, GLenum, GLint *);
    void (APIENTRY *GetProgramInfoLog)(GLuint, GLsizei, GLsizei *, GLchar *);
    void (APIENTRY *DeleteProgram)(GLuint);
    void (APIENTRY *UseProgram)(GLuint);
    GLint (APIENTRY *GetUniformLocation)(GLuint, const GLchar *);
    void (APIENTRY *UniformMatrix4fv)(GLint, GLsizei, GLboolean, const GLfloat *);
    void (APIENTRY *Uniform3f)(GLint, GLfloat, GLfloat, GLfloat);
    void (APIENTRY *Uniform1i)(GLint, GLint);
    void (APIENTRY *Uniform1ui)(GLint, GLuint);
    void (APIENTRY *GenVertexArrays)(GLsizei, GLuint *);
    void (APIENTRY *BindVertexArray)(GLuint);
    void (APIENTRY *DeleteVertexArrays)(GLsizei, const GLuint *);
    void (APIENTRY *GenBuffers)(GLsizei, GLuint *);
    void (APIENTRY *BindBuffer)(GLenum, GLuint);
    void (APIENTRY *BufferData)(GLenum, GLsizeiptr, const void *, GLenum);
    void (APIENTRY *DeleteBuffers)(GLsizei, const GLuint *);
    void (APIENTRY *EnableVertexAttribArray)(GLuint);
    void (APIENTRY *VertexAttribPointer)(GLuint, GLint, GLenum, GLboolean, GLsizei, const void *);
    void (APIENTRY *GenTextures)(GLsizei, GLuint *);
    void (APIENTRY *BindTexture)(GLenum, GLuint);
    void (APIENTRY *ActiveTexture)(GLenum);
    void (APIENTRY *TexImage2D)(GLenum, GLint, GLint, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *);
    void (APIENTRY *TexParameteri)(GLenum, GLenum, GLint);
    void (APIENTRY *DeleteTextures)(GLsizei, const GLuint *);
    void (APIENTRY *GenFramebuffers)(GLsizei, GLuint *);
    void (APIENTRY *BindFramebuffer)(GLenum, GLuint);
    void (APIENTRY *FramebufferTexture2D)(GLenum, GLenum, GLenum, GLuint, GLint);
    void (APIENTRY *FramebufferRenderbuffer)(GLenum, GLenum, GLenum, GLuint);
    GLenum (APIENTRY *CheckFramebufferStatus)(GLenum);
    void (APIENTRY *DeleteFramebuffers)(GLsizei, const GLuint *);
    void (APIENTRY *GenRenderbuffers)(GLsizei, GLuint *);
    void (APIENTRY *BindRenderbuffer)(GLenum, GLuint);
    void (APIENTRY *RenderbufferStorage)(GLenum, GLenum, GLsizei, GLsizei);
    void (APIENTRY *DeleteRenderbuffers)(GLsizei, const GLuint *);
    void (APIENTRY *ClearBufferuiv)(GLenum, GLint, const GLuint *);
    void (APIENTRY *ReadPixels)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *);
    void (APIENTRY *DrawArrays)(GLenum, GLint, GLsizei);
} GlApi;

static GlApi g_gl;

typedef struct SharedResources {
    GLuint lit_program;
    GLuint pick_program;
    GLuint shared_tex;
    GLuint cube_vbo;
    GLuint octa_vbo;
    GLuint grid_vbo;
    GLint loc_mvp;
    GLint loc_model;
    GLint loc_tint;
    GLint loc_tex;
    GLint loc_use_tex;
    GLint loc_pick_mvp;
    GLint loc_pick_id;
} SharedResources;

typedef struct PickTarget {
    GLuint fbo;
    GLuint color_tex;
    GLuint depth_rb;
    int width;
    int height;
} PickTarget;

typedef struct StudioWindow {
    int slot;
    SDL_Window *window;
    SDL_WindowID id;
    SDL_GLContext ctx;
    GLuint mesh_vao;
    GLuint grid_vao;
    PickTarget pick;
    int pixel_w;
    int pixel_h;
    uint32_t frame_count;
} StudioWindow;

typedef struct StudioState {
    SharedResources shared;
    StudioWindow win1;
    StudioWindow win2;
    float yaw;
    float pitch;
    float spin_win1;
    float spin_win2;
    bool spin_paused;
    bool mesh_highlighted;
    bool dragging;
    bool dragged_far;
    float press_x;
    float press_y;
    float last_x;
    float last_y;
    bool running;
    bool render_failed;
    bool in_resize_watch;
    uint32_t resize_watch_redraws;
} StudioState;

#define LOAD_GL(field, sym)                                                              \
    do {                                                                                 \
        SDL_FunctionPointer fp_ = SDL_GL_GetProcAddress(sym);                            \
        if (fp_ == NULL) {                                                               \
            fprintf(stderr, "sdl3-gl-studio: missing GL proc %s\n", sym);                \
            return false;                                                                \
        }                                                                                \
        memcpy(&g_gl.field, &fp_, sizeof(fp_));                                          \
    } while (0)

static bool load_gl_api(void)
{
    LOAD_GL(ClearColor, "glClearColor");
    LOAD_GL(Clear, "glClear");
    LOAD_GL(Viewport, "glViewport");
    LOAD_GL(Enable, "glEnable");
    LOAD_GL(Disable, "glDisable");
    LOAD_GL(DepthFunc, "glDepthFunc");
    LOAD_GL(GetError, "glGetError");
    LOAD_GL(GetString, "glGetString");
    LOAD_GL(CreateShader, "glCreateShader");
    LOAD_GL(ShaderSource, "glShaderSource");
    LOAD_GL(CompileShader, "glCompileShader");
    LOAD_GL(GetShaderiv, "glGetShaderiv");
    LOAD_GL(GetShaderInfoLog, "glGetShaderInfoLog");
    LOAD_GL(DeleteShader, "glDeleteShader");
    LOAD_GL(CreateProgram, "glCreateProgram");
    LOAD_GL(AttachShader, "glAttachShader");
    LOAD_GL(BindAttribLocation, "glBindAttribLocation");
    LOAD_GL(LinkProgram, "glLinkProgram");
    LOAD_GL(GetProgramiv, "glGetProgramiv");
    LOAD_GL(GetProgramInfoLog, "glGetProgramInfoLog");
    LOAD_GL(DeleteProgram, "glDeleteProgram");
    LOAD_GL(UseProgram, "glUseProgram");
    LOAD_GL(GetUniformLocation, "glGetUniformLocation");
    LOAD_GL(UniformMatrix4fv, "glUniformMatrix4fv");
    LOAD_GL(Uniform3f, "glUniform3f");
    LOAD_GL(Uniform1i, "glUniform1i");
    LOAD_GL(Uniform1ui, "glUniform1ui");
    LOAD_GL(GenVertexArrays, "glGenVertexArrays");
    LOAD_GL(BindVertexArray, "glBindVertexArray");
    LOAD_GL(DeleteVertexArrays, "glDeleteVertexArrays");
    LOAD_GL(GenBuffers, "glGenBuffers");
    LOAD_GL(BindBuffer, "glBindBuffer");
    LOAD_GL(BufferData, "glBufferData");
    LOAD_GL(DeleteBuffers, "glDeleteBuffers");
    LOAD_GL(EnableVertexAttribArray, "glEnableVertexAttribArray");
    LOAD_GL(VertexAttribPointer, "glVertexAttribPointer");
    LOAD_GL(GenTextures, "glGenTextures");
    LOAD_GL(BindTexture, "glBindTexture");
    LOAD_GL(ActiveTexture, "glActiveTexture");
    LOAD_GL(TexImage2D, "glTexImage2D");
    LOAD_GL(TexParameteri, "glTexParameteri");
    LOAD_GL(DeleteTextures, "glDeleteTextures");
    LOAD_GL(GenFramebuffers, "glGenFramebuffers");
    LOAD_GL(BindFramebuffer, "glBindFramebuffer");
    LOAD_GL(FramebufferTexture2D, "glFramebufferTexture2D");
    LOAD_GL(FramebufferRenderbuffer, "glFramebufferRenderbuffer");
    LOAD_GL(CheckFramebufferStatus, "glCheckFramebufferStatus");
    LOAD_GL(DeleteFramebuffers, "glDeleteFramebuffers");
    LOAD_GL(GenRenderbuffers, "glGenRenderbuffers");
    LOAD_GL(BindRenderbuffer, "glBindRenderbuffer");
    LOAD_GL(RenderbufferStorage, "glRenderbufferStorage");
    LOAD_GL(DeleteRenderbuffers, "glDeleteRenderbuffers");
    LOAD_GL(ClearBufferuiv, "glClearBufferuiv");
    LOAD_GL(ReadPixels, "glReadPixels");
    LOAD_GL(DrawArrays, "glDrawArrays");
    return true;
}

static void mat4_identity(float m[16])
{
    memset(m, 0, sizeof(float) * 16u);
    m[0] = 1.0f;
    m[5] = 1.0f;
    m[10] = 1.0f;
    m[15] = 1.0f;
}

static void mat4_mul(float out[16], const float a[16], const float b[16])
{
    float res[16];
    for (int col = 0; col < 4; ++col) {
        for (int row = 0; row < 4; ++row) {
            res[col * 4 + row] =
                a[0 * 4 + row] * b[col * 4 + 0] +
                a[1 * 4 + row] * b[col * 4 + 1] +
                a[2 * 4 + row] * b[col * 4 + 2] +
                a[3 * 4 + row] * b[col * 4 + 3];
        }
    }
    memcpy(out, res, sizeof(res));
}

static void mat4_perspective(float m[16], float fov_rad, float aspect, float near_z, float far_z)
{
    memset(m, 0, sizeof(float) * 16u);
    float f = 1.0f / tanf(fov_rad * 0.5f);
    m[0] = f / aspect;
    m[5] = f;
    m[10] = (far_z + near_z) / (near_z - far_z);
    m[11] = -1.0f;
    m[14] = (2.0f * far_z * near_z) / (near_z - far_z);
}

static void mat4_translate(float m[16], float x, float y, float z)
{
    mat4_identity(m);
    m[12] = x;
    m[13] = y;
    m[14] = z;
}

static void mat4_rotate_y(float m[16], float angle)
{
    mat4_identity(m);
    float c = cosf(angle);
    float s = sinf(angle);
    m[0] = c;
    m[2] = -s;
    m[8] = s;
    m[10] = c;
}

static void mat4_rotate_x(float m[16], float angle)
{
    mat4_identity(m);
    float c = cosf(angle);
    float s = sinf(angle);
    m[5] = c;
    m[6] = s;
    m[9] = -s;
    m[10] = c;
}

static void build_camera_mvp(
    float out_mvp[16],
    float out_model[16],
    int pixel_w,
    int pixel_h,
    float yaw,
    float pitch,
    float spin,
    float cam_dist
) {
    float aspect = (pixel_h > 0) ? ((float)pixel_w / (float)pixel_h) : 1.0f;
    float proj[16];
    float view_t[16];
    float view_rx[16];
    float view_ry[16];
    float view_tmp[16];
    float view[16];
    float rot_spin[16];
    float rot_tilt[16];
    float vp[16];

    mat4_perspective(proj, 0.85f, aspect, 0.1f, 40.0f);
    mat4_translate(view_t, 0.0f, 0.0f, -cam_dist);
    mat4_rotate_x(view_rx, pitch);
    mat4_rotate_y(view_ry, yaw);
    mat4_mul(view_tmp, view_t, view_rx);
    mat4_mul(view, view_tmp, view_ry);

    mat4_rotate_y(rot_spin, spin);
    mat4_rotate_x(rot_tilt, spin * 0.45f);
    mat4_mul(out_model, rot_spin, rot_tilt);

    mat4_mul(vp, proj, view);
    mat4_mul(out_mvp, vp, out_model);
}

static void build_grid_mvp(
    float out_mvp[16],
    int pixel_w,
    int pixel_h,
    float yaw,
    float pitch,
    float cam_dist
) {
    float aspect = (pixel_h > 0) ? ((float)pixel_w / (float)pixel_h) : 1.0f;
    float proj[16];
    float view_t[16];
    float view_rx[16];
    float view_ry[16];
    float view_tmp[16];
    float view[16];

    mat4_perspective(proj, 0.85f, aspect, 0.1f, 40.0f);
    mat4_translate(view_t, 0.0f, 0.0f, -cam_dist);
    mat4_rotate_x(view_rx, pitch);
    mat4_rotate_y(view_ry, yaw);
    mat4_mul(view_tmp, view_t, view_rx);
    mat4_mul(view, view_tmp, view_ry);
    mat4_mul(out_mvp, proj, view);
}

static GLuint compile_shader(GLenum type, const char *source)
{
    GLuint shader = g_gl.CreateShader(type);
    g_gl.ShaderSource(shader, 1, &source, NULL);
    g_gl.CompileShader(shader);
    GLint ok = 0;
    g_gl.GetShaderiv(shader, GL_COMPILE_STATUS, &ok);
    if (ok == GL_TRUE) {
        return shader;
    }
    char log[512];
    g_gl.GetShaderInfoLog(shader, (GLsizei)sizeof(log), NULL, log);
    fprintf(stderr, "sdl3-gl-studio: shader compile error: %s\n", log);
    g_gl.DeleteShader(shader);
    return 0u;
}

static GLuint link_program(const char *vs_src, const char *fs_src, bool bind_lit_attribs)
{
    GLuint vs = compile_shader(GL_VERTEX_SHADER, vs_src);
    if (vs == 0u) return 0u;
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, fs_src);
    if (fs == 0u) {
        g_gl.DeleteShader(vs);
        return 0u;
    }
    GLuint prog = g_gl.CreateProgram();
    g_gl.AttachShader(prog, vs);
    g_gl.AttachShader(prog, fs);
    g_gl.BindAttribLocation(prog, 0u, "a_pos");
    if (bind_lit_attribs) {
        g_gl.BindAttribLocation(prog, 1u, "a_normal");
        g_gl.BindAttribLocation(prog, 2u, "a_uv");
    }
    g_gl.LinkProgram(prog);
    g_gl.DeleteShader(vs);
    g_gl.DeleteShader(fs);

    GLint ok = 0;
    g_gl.GetProgramiv(prog, GL_LINK_STATUS, &ok);
    if (ok == GL_TRUE) {
        return prog;
    }
    char log[512];
    g_gl.GetProgramInfoLog(prog, (GLsizei)sizeof(log), NULL, log);
    fprintf(stderr, "sdl3-gl-studio: program link error: %s\n", log);
    g_gl.DeleteProgram(prog);
    return 0u;
}

static void push_vertex(
    float *buf,
    int *cursor,
    float px, float py, float pz,
    float nx, float ny, float nz,
    float u, float v
) {
    float *dst = buf + (*cursor) * STUDIO_VERTEX_FLOATS;
    dst[0] = px; dst[1] = py; dst[2] = pz;
    dst[3] = nx; dst[4] = ny; dst[5] = nz;
    dst[6] = u;  dst[7] = v;
    *cursor += 1;
}

static void emit_quad(
    float *buf,
    int *cursor,
    const float p0[3], const float p1[3], const float p2[3], const float p3[3],
    const float n[3]
) {
    push_vertex(buf, cursor, p0[0], p0[1], p0[2], n[0], n[1], n[2], 0.0f, 0.0f);
    push_vertex(buf, cursor, p1[0], p1[1], p1[2], n[0], n[1], n[2], 1.0f, 0.0f);
    push_vertex(buf, cursor, p2[0], p2[1], p2[2], n[0], n[1], n[2], 1.0f, 1.0f);
    push_vertex(buf, cursor, p0[0], p0[1], p0[2], n[0], n[1], n[2], 0.0f, 0.0f);
    push_vertex(buf, cursor, p2[0], p2[1], p2[2], n[0], n[1], n[2], 1.0f, 1.0f);
    push_vertex(buf, cursor, p3[0], p3[1], p3[2], n[0], n[1], n[2], 0.0f, 1.0f);
}

static GLuint create_cube_vbo(void)
{
    static const float s = 0.92f;
    static const float corners[8][3] = {
        { -s, -s,  s }, {  s, -s,  s }, {  s,  s,  s }, { -s,  s,  s },
        { -s, -s, -s }, {  s, -s, -s }, {  s,  s, -s }, { -s,  s, -s }
    };
    static const int faces[6][4] = {
        { 0, 1, 2, 3 }, { 5, 4, 7, 6 }, { 4, 0, 3, 7 },
        { 1, 5, 6, 2 }, { 3, 2, 6, 7 }, { 4, 5, 1, 0 }
    };
    static const float normals[6][3] = {
        {  0.0f,  0.0f,  1.0f }, {  0.0f,  0.0f, -1.0f }, { -1.0f,  0.0f,  0.0f },
        {  1.0f,  0.0f,  0.0f }, {  0.0f,  1.0f,  0.0f }, {  0.0f, -1.0f,  0.0f }
    };

    float verts[STUDIO_CUBE_VERTS * STUDIO_VERTEX_FLOATS];
    int cursor = 0;
    for (int f = 0; f < 6; ++f) {
        emit_quad(
            verts,
            &cursor,
            corners[faces[f][0]],
            corners[faces[f][1]],
            corners[faces[f][2]],
            corners[faces[f][3]],
            normals[f]
        );
    }

    GLuint vbo = 0u;
    g_gl.GenBuffers(1, &vbo);
    g_gl.BindBuffer(GL_ARRAY_BUFFER, vbo);
    g_gl.BufferData(GL_ARRAY_BUFFER, (GLsizeiptr)sizeof(verts), verts, GL_STATIC_DRAW);
    return vbo;
}

static void emit_octa_tri(
    float *buf,
    int *cursor,
    const float a[3], const float b[3], const float c[3]
) {
    float ab[3] = { b[0] - a[0], b[1] - a[1], b[2] - a[2] };
    float ac[3] = { c[0] - a[0], c[1] - a[1], c[2] - a[2] };
    float nx = ab[1] * ac[2] - ab[2] * ac[1];
    float ny = ab[2] * ac[0] - ab[0] * ac[2];
    float nz = ab[0] * ac[1] - ab[1] * ac[0];
    float len = sqrtf(nx * nx + ny * ny + nz * nz);
    if (len > 0.0001f) {
        nx /= len; ny /= len; nz /= len;
    }
    push_vertex(buf, cursor, a[0], a[1], a[2], nx, ny, nz, 0.5f, 1.0f);
    push_vertex(buf, cursor, b[0], b[1], b[2], nx, ny, nz, 0.0f, 0.0f);
    push_vertex(buf, cursor, c[0], c[1], c[2], nx, ny, nz, 1.0f, 0.0f);
}

static GLuint create_octa_vbo(void)
{
    static const float r = 1.15f;
    static const float top[3] = { 0.0f,  r, 0.0f };
    static const float bot[3] = { 0.0f, -r, 0.0f };
    static const float ring[4][3] = {
        {  0.0f, 0.0f,  r },
        {  r,    0.0f,  0.0f },
        {  0.0f, 0.0f, -r },
        { -r,    0.0f,  0.0f }
    };

    float verts[STUDIO_OCTA_VERTS * STUDIO_VERTEX_FLOATS];
    int cursor = 0;
    for (int i = 0; i < 4; ++i) {
        int next = (i + 1) & 3;
        emit_octa_tri(verts, &cursor, top, ring[i], ring[next]);
        emit_octa_tri(verts, &cursor, bot, ring[next], ring[i]);
    }

    GLuint vbo = 0u;
    g_gl.GenBuffers(1, &vbo);
    g_gl.BindBuffer(GL_ARRAY_BUFFER, vbo);
    g_gl.BufferData(GL_ARRAY_BUFFER, (GLsizeiptr)sizeof(verts), verts, GL_STATIC_DRAW);
    return vbo;
}

static GLuint create_grid_vbo(void)
{
    float verts[STUDIO_GRID_VERTS * STUDIO_VERTEX_FLOATS];
    int cursor = 0;
    const float extent = 2.4f;
    const float y_floor = -1.25f;
    const float step = extent / (float)STUDIO_GRID_HALF_LINES;

    for (int i = -STUDIO_GRID_HALF_LINES; i <= STUDIO_GRID_HALF_LINES; ++i) {
        float offset = (float)i * step;
        push_vertex(verts, &cursor, -extent, y_floor, offset, 0.0f, 1.0f, 0.0f, 0.0f, 0.0f);
        push_vertex(verts, &cursor,  extent, y_floor, offset, 0.0f, 1.0f, 0.0f, 1.0f, 0.0f);
        push_vertex(verts, &cursor, offset, y_floor, -extent, 0.0f, 1.0f, 0.0f, 0.0f, 0.0f);
        push_vertex(verts, &cursor, offset, y_floor,  extent, 0.0f, 1.0f, 0.0f, 0.0f, 1.0f);
    }

    GLuint vbo = 0u;
    g_gl.GenBuffers(1, &vbo);
    g_gl.BindBuffer(GL_ARRAY_BUFFER, vbo);
    g_gl.BufferData(GL_ARRAY_BUFFER, (GLsizeiptr)sizeof(verts), verts, GL_STATIC_DRAW);
    return vbo;
}

static GLuint create_shared_checker_texture(void)
{
    uint8_t pixels[STUDIO_TEX_SIZE * STUDIO_TEX_SIZE * 4];
    for (int y = 0; y < STUDIO_TEX_SIZE; ++y) {
        for (int x = 0; x < STUDIO_TEX_SIZE; ++x) {
            bool dark = (((x >> STUDIO_TEX_CHECKER_SHIFT) ^ (y >> STUDIO_TEX_CHECKER_SHIFT)) & 1) == 0;
            uint8_t *px = pixels + (y * STUDIO_TEX_SIZE + x) * 4;
            px[0] = dark ? 235u : 85u;
            px[1] = dark ? 190u : 225u;
            px[2] = dark ? 120u : 245u;
            px[3] = 255u;
        }
    }

    GLuint tex = 0u;
    g_gl.GenTextures(1, &tex);
    g_gl.BindTexture(GL_TEXTURE_2D, tex);
    g_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    g_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    g_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_REPEAT);
    g_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_REPEAT);
    g_gl.TexImage2D(
        GL_TEXTURE_2D, 0, GL_RGBA8, STUDIO_TEX_SIZE, STUDIO_TEX_SIZE, 0,
        GL_RGBA, GL_UNSIGNED_BYTE, pixels
    );
    return tex;
}

static bool init_shared_resources(SharedResources *shared)
{
    static const char *k_lit_vs =
        "#version 150 core\n"
        "in vec3 a_pos;\n"
        "in vec3 a_normal;\n"
        "in vec2 a_uv;\n"
        "uniform mat4 u_mvp;\n"
        "uniform mat4 u_model;\n"
        "out vec3 v_normal;\n"
        "out vec2 v_uv;\n"
        "void main() {\n"
        "  gl_Position = u_mvp * vec4(a_pos, 1.0);\n"
        "  v_normal = mat3(u_model) * a_normal;\n"
        "  v_uv = a_uv;\n"
        "}\n";

    static const char *k_lit_fs =
        "#version 150 core\n"
        "in vec3 v_normal;\n"
        "in vec2 v_uv;\n"
        "uniform vec3 u_tint;\n"
        "uniform sampler2D u_tex;\n"
        "uniform int u_use_tex;\n"
        "out vec4 out_color;\n"
        "void main() {\n"
        "  vec3 n = normalize(v_normal);\n"
        "  vec3 light_dir = normalize(vec3(0.55, 0.80, 0.65));\n"
        "  float ndl = max(dot(n, light_dir), 0.0);\n"
        "  float shade = 0.34 + 0.66 * ndl;\n"
        "  vec3 base = u_tint;\n"
        "  if (u_use_tex != 0) {\n"
        "    base *= texture(u_tex, v_uv).rgb;\n"
        "  }\n"
        "  out_color = vec4(base * shade, 1.0);\n"
        "}\n";

    static const char *k_pick_vs =
        "#version 150 core\n"
        "in vec3 a_pos;\n"
        "uniform mat4 u_mvp;\n"
        "void main() {\n"
        "  gl_Position = u_mvp * vec4(a_pos, 1.0);\n"
        "}\n";

    static const char *k_pick_fs =
        "#version 150 core\n"
        "uniform uint u_pick_id;\n"
        "out uint out_id;\n"
        "void main() {\n"
        "  out_id = u_pick_id;\n"
        "}\n";

    shared->lit_program = link_program(k_lit_vs, k_lit_fs, true);
    if (shared->lit_program == 0u) return false;
    shared->pick_program = link_program(k_pick_vs, k_pick_fs, false);
    if (shared->pick_program == 0u) return false;

    shared->loc_mvp = g_gl.GetUniformLocation(shared->lit_program, "u_mvp");
    shared->loc_model = g_gl.GetUniformLocation(shared->lit_program, "u_model");
    shared->loc_tint = g_gl.GetUniformLocation(shared->lit_program, "u_tint");
    shared->loc_tex = g_gl.GetUniformLocation(shared->lit_program, "u_tex");
    shared->loc_use_tex = g_gl.GetUniformLocation(shared->lit_program, "u_use_tex");
    shared->loc_pick_mvp = g_gl.GetUniformLocation(shared->pick_program, "u_mvp");
    shared->loc_pick_id = g_gl.GetUniformLocation(shared->pick_program, "u_pick_id");

    shared->shared_tex = create_shared_checker_texture();
    shared->cube_vbo = create_cube_vbo();
    shared->octa_vbo = create_octa_vbo();
    shared->grid_vbo = create_grid_vbo();
    return shared->shared_tex != 0u && shared->cube_vbo != 0u
        && shared->octa_vbo != 0u && shared->grid_vbo != 0u;
}

static GLuint create_vao_for_vbo(GLuint vbo)
{
    GLuint vao = 0u;
    g_gl.GenVertexArrays(1, &vao);
    g_gl.BindVertexArray(vao);
    g_gl.BindBuffer(GL_ARRAY_BUFFER, vbo);
    const GLsizei stride = (GLsizei)(STUDIO_VERTEX_FLOATS * sizeof(float));
    g_gl.EnableVertexAttribArray(0u);
    g_gl.VertexAttribPointer(0u, 3, GL_FLOAT, GL_FALSE, stride, (const void *)0);
    g_gl.EnableVertexAttribArray(1u);
    g_gl.VertexAttribPointer(1u, 3, GL_FLOAT, GL_FALSE, stride, (const void *)(3u * sizeof(float)));
    g_gl.EnableVertexAttribArray(2u);
    g_gl.VertexAttribPointer(2u, 2, GL_FLOAT, GL_FALSE, stride, (const void *)(6u * sizeof(float)));
    g_gl.BindVertexArray(0u);
    return vao;
}

static void destroy_pick_target(PickTarget *pick)
{
    if (pick->fbo != 0u) {
        g_gl.DeleteFramebuffers(1, &pick->fbo);
        pick->fbo = 0u;
    }
    if (pick->color_tex != 0u) {
        g_gl.DeleteTextures(1, &pick->color_tex);
        pick->color_tex = 0u;
    }
    if (pick->depth_rb != 0u) {
        g_gl.DeleteRenderbuffers(1, &pick->depth_rb);
        pick->depth_rb = 0u;
    }
    pick->width = 0;
    pick->height = 0;
}

static bool ensure_pick_target(PickTarget *pick, int width, int height)
{
    if (width <= 0 || height <= 0) return false;
    if (pick->fbo != 0u && pick->width == width && pick->height == height) {
        return true;
    }
    destroy_pick_target(pick);

    g_gl.GenFramebuffers(1, &pick->fbo);
    g_gl.BindFramebuffer(GL_FRAMEBUFFER, pick->fbo);

    g_gl.GenTextures(1, &pick->color_tex);
    g_gl.BindTexture(GL_TEXTURE_2D, pick->color_tex);
    g_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    g_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
    g_gl.TexImage2D(GL_TEXTURE_2D, 0, GL_R32UI, width, height, 0, GL_RED_INTEGER, GL_UNSIGNED_INT, NULL);
    g_gl.FramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, pick->color_tex, 0);

    g_gl.GenRenderbuffers(1, &pick->depth_rb);
    g_gl.BindRenderbuffer(GL_RENDERBUFFER, pick->depth_rb);
    g_gl.RenderbufferStorage(GL_RENDERBUFFER, GL_DEPTH_COMPONENT24, width, height);
    g_gl.FramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT, GL_RENDERBUFFER, pick->depth_rb);

    GLenum status = g_gl.CheckFramebufferStatus(GL_FRAMEBUFFER);
    g_gl.BindFramebuffer(GL_FRAMEBUFFER, 0u);
    if (status != GL_FRAMEBUFFER_COMPLETE) {
        fprintf(stderr, "sdl3-gl-studio: picking FBO incomplete (0x%x)\n", (unsigned)status);
        destroy_pick_target(pick);
        return false;
    }
    pick->width = width;
    pick->height = height;
    return true;
}

static bool open_studio_window(
    StudioWindow *sw,
    int slot,
    const char *title,
    int width,
    int height,
    bool share_current,
    const SharedResources *shared
) {
    memset(sw, 0, sizeof(*sw));
    sw->slot = slot;
    SDL_GL_SetAttribute(SDL_GL_SHARE_WITH_CURRENT_CONTEXT, share_current ? 1 : 0);

    SDL_WindowFlags flags = SDL_WINDOW_OPENGL | SDL_WINDOW_RESIZABLE | SDL_WINDOW_HIGH_PIXEL_DENSITY;
    sw->window = SDL_CreateWindow(title, width, height, flags);
    if (sw->window == NULL) {
        fprintf(stderr, "sdl3-gl-studio: SDL_CreateWindow(%s) failed: %s\n", title, SDL_GetError());
        return false;
    }
    sw->id = SDL_GetWindowID(sw->window);

    sw->ctx = SDL_GL_CreateContext(sw->window);
    if (sw->ctx == NULL) {
        fprintf(stderr, "sdl3-gl-studio: SDL_GL_CreateContext(%s) failed: %s\n", title, SDL_GetError());
        SDL_DestroyWindow(sw->window);
        sw->window = NULL;
        return false;
    }

    SDL_GL_SetSwapInterval(0);
    SDL_GetWindowSizeInPixels(sw->window, &sw->pixel_w, &sw->pixel_h);

    if (shared != NULL && shared->cube_vbo != 0u) {
        sw->mesh_vao = create_vao_for_vbo(slot == 1 ? shared->cube_vbo : shared->octa_vbo);
        if (slot == 1) {
            sw->grid_vao = create_vao_for_vbo(shared->grid_vbo);
        }
    }
    return true;
}

static void close_studio_window(StudioWindow *sw)
{
    if (sw->window == NULL) return;
    if (sw->ctx != NULL && SDL_GL_MakeCurrent(sw->window, sw->ctx)) {
        destroy_pick_target(&sw->pick);
        if (sw->mesh_vao != 0u) {
            g_gl.DeleteVertexArrays(1, &sw->mesh_vao);
            sw->mesh_vao = 0u;
        }
        if (sw->grid_vao != 0u) {
            g_gl.DeleteVertexArrays(1, &sw->grid_vao);
            sw->grid_vao = 0u;
        }
    }
    if (sw->ctx != NULL) {
        SDL_GL_DestroyContext(sw->ctx);
        sw->ctx = NULL;
    }
    SDL_DestroyWindow(sw->window);
    sw->window = NULL;
    sw->id = 0u;
    printf("SDL3_WINDOW_CLOSED window=%d\n", sw->slot);
    fflush(stdout);
}

static uint32_t perform_window1_pick(StudioState *state, float logical_x, float logical_y)
{
    StudioWindow *sw = &state->win1;
    if (sw->window == NULL || sw->ctx == NULL) return STUDIO_PICK_OBJ_NONE;
    if (!SDL_GL_MakeCurrent(sw->window, sw->ctx)) return STUDIO_PICK_OBJ_NONE;

    int lw = 1;
    int lh = 1;
    SDL_GetWindowSize(sw->window, &lw, &lh);
    SDL_GetWindowSizeInPixels(sw->window, &sw->pixel_w, &sw->pixel_h);
    if (!ensure_pick_target(&sw->pick, sw->pixel_w, sw->pixel_h)) {
        return STUDIO_PICK_OBJ_NONE;
    }

    float mvp[16];
    float model[16];
    build_camera_mvp(mvp, model, sw->pixel_w, sw->pixel_h, state->yaw, state->pitch, state->spin_win1, 3.35f);

    g_gl.BindFramebuffer(GL_FRAMEBUFFER, sw->pick.fbo);
    g_gl.Viewport(0, 0, sw->pixel_w, sw->pixel_h);
    g_gl.Enable(GL_DEPTH_TEST);
    g_gl.DepthFunc(GL_LESS);
    const GLuint clear_id[4] = { STUDIO_PICK_OBJ_NONE, 0u, 0u, 0u };
    g_gl.ClearBufferuiv(GL_COLOR, 0, clear_id);
    g_gl.Clear(GL_DEPTH_BUFFER_BIT);

    g_gl.UseProgram(state->shared.pick_program);
    g_gl.UniformMatrix4fv(state->shared.loc_pick_mvp, 1, GL_FALSE, mvp);
    g_gl.Uniform1ui(state->shared.loc_pick_id, STUDIO_PICK_OBJ_MESH);
    g_gl.BindVertexArray(sw->mesh_vao);
    g_gl.DrawArrays(GL_TRIANGLES, 0, STUDIO_CUBE_VERTS);

    int px = (int)((logical_x / (float)(lw > 0 ? lw : 1)) * (float)sw->pixel_w);
    int py_top = (int)((logical_y / (float)(lh > 0 ? lh : 1)) * (float)sw->pixel_h);
    int py = (sw->pixel_h - 1) - py_top;
    px = SDL_clamp(px, 0, sw->pixel_w - 1);
    py = SDL_clamp(py, 0, sw->pixel_h - 1);

    GLuint picked = STUDIO_PICK_OBJ_NONE;
    g_gl.ReadPixels(px, py, 1, 1, GL_RED_INTEGER, GL_UNSIGNED_INT, &picked);
    g_gl.BindFramebuffer(GL_FRAMEBUFFER, 0u);

    state->mesh_highlighted = (picked == STUDIO_PICK_OBJ_MESH);
    printf(
        "SDL3_PICK window=1 obj=%u x=%d y=%d\n",
        (unsigned)picked,
        (int)logical_x,
        (int)logical_y
    );
    fflush(stdout);
    return (uint32_t)picked;
}

static void render_window1(StudioState *state)
{
    StudioWindow *sw = &state->win1;
    if (sw->window == NULL || sw->ctx == NULL) return;
    if (!SDL_GL_MakeCurrent(sw->window, sw->ctx)) {
        fprintf(stderr, "sdl3-gl-studio: SDL_GL_MakeCurrent(win1) failed: %s\n", SDL_GetError());
        state->render_failed = true;
        state->running = false;
        return;
    }

    SDL_GetWindowSizeInPixels(sw->window, &sw->pixel_w, &sw->pixel_h);
    g_gl.BindFramebuffer(GL_FRAMEBUFFER, 0u);
    g_gl.Viewport(0, 0, sw->pixel_w, sw->pixel_h);
    g_gl.Enable(GL_DEPTH_TEST);
    g_gl.DepthFunc(GL_LESS);
    g_gl.ClearColor(0.06f, 0.08f, 0.14f, 1.0f);
    g_gl.Clear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);

    g_gl.UseProgram(state->shared.lit_program);
    g_gl.ActiveTexture(GL_TEXTURE0);
    g_gl.BindTexture(GL_TEXTURE_2D, state->shared.shared_tex);
    g_gl.Uniform1i(state->shared.loc_tex, 0);

    float identity[16];
    float grid_mvp[16];
    mat4_identity(identity);
    build_grid_mvp(grid_mvp, sw->pixel_w, sw->pixel_h, state->yaw, state->pitch, 3.35f);
    g_gl.UniformMatrix4fv(state->shared.loc_mvp, 1, GL_FALSE, grid_mvp);
    g_gl.UniformMatrix4fv(state->shared.loc_model, 1, GL_FALSE, identity);
    g_gl.Uniform3f(state->shared.loc_tint, 0.35f, 0.48f, 0.65f);
    g_gl.Uniform1i(state->shared.loc_use_tex, 0);
    g_gl.BindVertexArray(sw->grid_vao);
    g_gl.DrawArrays(GL_LINES, 0, STUDIO_GRID_VERTS);

    float mvp[16];
    float model[16];
    build_camera_mvp(mvp, model, sw->pixel_w, sw->pixel_h, state->yaw, state->pitch, state->spin_win1, 3.35f);
    g_gl.UniformMatrix4fv(state->shared.loc_mvp, 1, GL_FALSE, mvp);
    g_gl.UniformMatrix4fv(state->shared.loc_model, 1, GL_FALSE, model);
    if (state->mesh_highlighted) {
        g_gl.Uniform3f(state->shared.loc_tint, 1.00f, 0.92f, 0.35f);
    } else {
        g_gl.Uniform3f(state->shared.loc_tint, 0.96f, 0.44f, 0.24f);
    }
    g_gl.Uniform1i(state->shared.loc_use_tex, 1);
    g_gl.BindVertexArray(sw->mesh_vao);
    g_gl.DrawArrays(GL_TRIANGLES, 0, STUDIO_CUBE_VERTS);

    if (!SDL_GL_SwapWindow(sw->window)) {
        fprintf(stderr, "sdl3-gl-studio: SDL_GL_SwapWindow(win1) failed: %s\n", SDL_GetError());
        state->render_failed = true;
        state->running = false;
        return;
    }
    sw->frame_count += 1u;
    if (sw->frame_count <= 4u) {
        printf("SDL3_FRAME window=1 n=%u size=%dx%d\n", sw->frame_count, sw->pixel_w, sw->pixel_h);
        fflush(stdout);
    }
}

static void render_window2(StudioState *state)
{
    StudioWindow *sw = &state->win2;
    if (sw->window == NULL || sw->ctx == NULL) return;
    if (!SDL_GL_MakeCurrent(sw->window, sw->ctx)) {
        fprintf(stderr, "sdl3-gl-studio: SDL_GL_MakeCurrent(win2) failed: %s\n", SDL_GetError());
        state->render_failed = true;
        state->running = false;
        return;
    }

    SDL_GetWindowSizeInPixels(sw->window, &sw->pixel_w, &sw->pixel_h);
    g_gl.BindFramebuffer(GL_FRAMEBUFFER, 0u);
    g_gl.Viewport(0, 0, sw->pixel_w, sw->pixel_h);
    g_gl.Enable(GL_DEPTH_TEST);
    g_gl.DepthFunc(GL_LESS);
    g_gl.ClearColor(0.05f, 0.12f, 0.14f, 1.0f);
    g_gl.Clear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);

    float mvp[16];
    float model[16];
    build_camera_mvp(mvp, model, sw->pixel_w, sw->pixel_h, 0.35f, 0.40f, state->spin_win2, 3.20f);

    g_gl.UseProgram(state->shared.lit_program);
    g_gl.ActiveTexture(GL_TEXTURE0);
    g_gl.BindTexture(GL_TEXTURE_2D, state->shared.shared_tex);
    g_gl.Uniform1i(state->shared.loc_tex, 0);
    g_gl.UniformMatrix4fv(state->shared.loc_mvp, 1, GL_FALSE, mvp);
    g_gl.UniformMatrix4fv(state->shared.loc_model, 1, GL_FALSE, model);
    g_gl.Uniform3f(state->shared.loc_tint, 0.24f, 0.88f, 0.96f);
    g_gl.Uniform1i(state->shared.loc_use_tex, 1);
    g_gl.BindVertexArray(sw->mesh_vao);
    g_gl.DrawArrays(GL_TRIANGLES, 0, STUDIO_OCTA_VERTS);

    if (!SDL_GL_SwapWindow(sw->window)) {
        fprintf(stderr, "sdl3-gl-studio: SDL_GL_SwapWindow(win2) failed: %s\n", SDL_GetError());
        state->render_failed = true;
        state->running = false;
        return;
    }
    sw->frame_count += 1u;
    if (sw->frame_count <= 4u) {
        printf("SDL3_FRAME window=2 n=%u size=%dx%d\n", sw->frame_count, sw->pixel_w, sw->pixel_h);
        fflush(stdout);
    }
}

static bool SDLCALL resize_redraw_event_watch(void *userdata, SDL_Event *event)
{
    StudioState *state = (StudioState *)userdata;
    if (state == NULL || event == NULL || !state->running || state->in_resize_watch) {
        return true;
    }
    if (event->type != SDL_EVENT_WINDOW_RESIZED &&
        event->type != SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED) {
        return true;
    }
    if (state->win1.window == NULL || state->win1.ctx == NULL) {
        return true;
    }
    if (event->window.windowID != state->win1.id) {
        return true;
    }

    /* Exercise synchronous MakeCurrent + SwapWindow inside SDL_AddEventWatch during ConfigureWindowGeometry. */
    state->in_resize_watch = true;
    render_window1(state);
    state->in_resize_watch = false;
    state->resize_watch_redraws += 1u;
    printf("SDL3_RESIZE_WATCH_REDRAW window=1 count=%u\n", state->resize_watch_redraws);
    fflush(stdout);
    return true;
}

static void handle_reopen_window_key(StudioState *state)
{
    if (state->win2.window == NULL) {
        if (state->win1.window != NULL && state->win1.ctx != NULL) {
            (void)SDL_GL_MakeCurrent(state->win1.window, state->win1.ctx);
        }
        if (open_studio_window(
            &state->win2, 2, "Wink Shader Monitor",
            STUDIO_WIN2_INIT_W, STUDIO_WIN2_INIT_H, true, &state->shared
        )) {
            printf("SDL3_WINDOW_REOPENED slot=2\n");
            fflush(stdout);
        }
        return;
    }
    if (state->win1.window != NULL) return;
    if (state->win2.ctx != NULL) {
        (void)SDL_GL_MakeCurrent(state->win2.window, state->win2.ctx);
    }
    if (open_studio_window(
        &state->win1, 1, "Wink 3D Viewport",
        STUDIO_WIN1_INIT_W, STUDIO_WIN1_INIT_H, true, &state->shared
    )) {
        printf("SDL3_WINDOW_REOPENED slot=1\n");
        fflush(stdout);
    }
}

static void handle_key_down(StudioState *state, SDL_Keycode key)
{
    if (key == SDLK_Q || key == SDLK_ESCAPE) {
        state->running = false;
        printf("SDL3_KEY action=quit\n");
        fflush(stdout);
        return;
    }
    if (key == SDLK_SPACE) {
        state->spin_paused = !state->spin_paused;
        printf("SDL3_KEY action=toggle_spin paused=%d\n", state->spin_paused ? 1 : 0);
        fflush(stdout);
        return;
    }
    if (key == SDLK_R) {
        state->yaw = STUDIO_DEFAULT_YAW;
        state->pitch = STUDIO_DEFAULT_PITCH;
        state->mesh_highlighted = false;
        printf("SDL3_KEY action=reset_camera\n");
        fflush(stdout);
        return;
    }
    if (key == SDLK_N) {
        handle_reopen_window_key(state);
    }
}

static void handle_window_resize_event(StudioState *state, SDL_WindowID win_id)
{
    StudioWindow *sw = NULL;
    if (state->win1.window != NULL && state->win1.id == win_id) {
        sw = &state->win1;
    } else if (state->win2.window != NULL && state->win2.id == win_id) {
        sw = &state->win2;
    }
    if (sw == NULL) return;

    int lw = 0;
    int lh = 0;
    int pw = 0;
    int ph = 0;
    SDL_GetWindowSize(sw->window, &lw, &lh);
    SDL_GetWindowSizeInPixels(sw->window, &pw, &ph);
    float scale = SDL_GetWindowDisplayScale(sw->window);
    sw->pixel_w = pw;
    sw->pixel_h = ph;
    printf(
        "SDL3_RESIZE window=%d logical=%dx%d pixel=%dx%d scale=%.2f\n",
        sw->slot, lw, lh, pw, ph, (double)scale
    );
    fflush(stdout);
}

static void cleanup_shared_resources(StudioState *state);

static void handle_window_close_request(StudioState *state, SDL_WindowID win_id)
{
    bool closing_win1 = (state->win1.window != NULL && state->win1.id == win_id);
    bool closing_win2 = (state->win2.window != NULL && state->win2.id == win_id);
    if (!closing_win1 && !closing_win2) return;

    bool closing_last = (closing_win1 && state->win2.window == NULL)
        || (closing_win2 && state->win1.window == NULL);
    if (closing_last) {
        cleanup_shared_resources(state);
    }

    if (closing_win1) {
        close_studio_window(&state->win1);
    } else if (closing_win2) {
        close_studio_window(&state->win2);
    }
    if (state->win1.window == NULL && state->win2.window == NULL) {
        state->running = false;
    }
}

static void handle_mouse_motion(StudioState *state, const SDL_MouseMotionEvent *ev)
{
    if (!state->dragging || state->win1.window == NULL || ev->windowID != state->win1.id) {
        return;
    }
    float dx = ev->x - state->last_x;
    float dy = ev->y - state->last_y;
    state->last_x = ev->x;
    state->last_y = ev->y;
    state->yaw += dx * STUDIO_ORBIT_SENSITIVITY;
    state->pitch = SDL_clamp(state->pitch + dy * STUDIO_ORBIT_SENSITIVITY, -STUDIO_PITCH_LIMIT, STUDIO_PITCH_LIMIT);

    float total_dx = ev->x - state->press_x;
    float total_dy = ev->y - state->press_y;
    if (fabsf(total_dx) >= STUDIO_DRAG_THRESHOLD_PX || fabsf(total_dy) >= STUDIO_DRAG_THRESHOLD_PX) {
        state->dragged_far = true;
    }
}

static void handle_mouse_button_down(StudioState *state, const SDL_MouseButtonEvent *ev)
{
    if (state->win1.window == NULL || ev->windowID != state->win1.id) return;
    if (ev->button != SDL_BUTTON_LEFT) return;
    state->dragging = true;
    state->dragged_far = false;
    state->press_x = ev->x;
    state->press_y = ev->y;
    state->last_x = ev->x;
    state->last_y = ev->y;
}

static void handle_mouse_button_up(StudioState *state, const SDL_MouseButtonEvent *ev)
{
    if (!state->dragging || ev->button != SDL_BUTTON_LEFT) return;
    state->dragging = false;
    if (state->dragged_far) {
        printf("SDL3_ORBIT window=1 yaw=%.3f pitch=%.3f\n", (double)state->yaw, (double)state->pitch);
        fflush(stdout);
        return;
    }
    (void)perform_window1_pick(state, ev->x, ev->y);
}

static void dispatch_event(StudioState *state, const SDL_Event *ev)
{
    switch (ev->type) {
    case SDL_EVENT_QUIT:
        state->running = false;
        return;
    case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
        handle_window_close_request(state, ev->window.windowID);
        return;
    case SDL_EVENT_WINDOW_RESIZED:
    case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED:
        handle_window_resize_event(state, ev->window.windowID);
        return;
    case SDL_EVENT_KEY_DOWN:
        handle_key_down(state, ev->key.key);
        return;
    case SDL_EVENT_MOUSE_BUTTON_DOWN:
        handle_mouse_button_down(state, &ev->button);
        return;
    case SDL_EVENT_MOUSE_MOTION:
        handle_mouse_motion(state, &ev->motion);
        return;
    case SDL_EVENT_MOUSE_BUTTON_UP:
        handle_mouse_button_up(state, &ev->button);
        return;
    default:
        return;
    }
}

static void pump_studio_events(StudioState *state)
{
    SDL_Event ev;
    if (!SDL_WaitEventTimeout(&ev, STUDIO_EVENT_WAIT_MS)) return;
    dispatch_event(state, &ev);
    while (state->running && SDL_PollEvent(&ev)) {
        dispatch_event(state, &ev);
    }
}

static void cleanup_shared_resources(StudioState *state)
{
    StudioWindow *owner = (state->win1.window != NULL) ? &state->win1 : &state->win2;
    if (owner->window == NULL || owner->ctx == NULL) return;
    if (!SDL_GL_MakeCurrent(owner->window, owner->ctx)) return;
    if (state->shared.lit_program != 0u) {
        g_gl.DeleteProgram(state->shared.lit_program);
        state->shared.lit_program = 0u;
    }
    if (state->shared.pick_program != 0u) {
        g_gl.DeleteProgram(state->shared.pick_program);
        state->shared.pick_program = 0u;
    }
    if (state->shared.shared_tex != 0u) {
        g_gl.DeleteTextures(1, &state->shared.shared_tex);
        state->shared.shared_tex = 0u;
    }
    if (state->shared.cube_vbo != 0u) {
        g_gl.DeleteBuffers(1, &state->shared.cube_vbo);
        state->shared.cube_vbo = 0u;
    }
    if (state->shared.octa_vbo != 0u) {
        g_gl.DeleteBuffers(1, &state->shared.octa_vbo);
        state->shared.octa_vbo = 0u;
    }
    if (state->shared.grid_vbo != 0u) {
        g_gl.DeleteBuffers(1, &state->shared.grid_vbo);
        state->shared.grid_vbo = 0u;
    }
}

int main(void)
{
#ifdef __wasi__
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();
#endif
    if (!SDL_Init(SDL_INIT_VIDEO)) {
        fprintf(stderr, "sdl3-gl-studio: SDL_Init failed: %s\n", SDL_GetError());
        return 1;
    }

    SDL_GL_SetAttribute(SDL_GL_CONTEXT_PROFILE_MASK, SDL_GL_CONTEXT_PROFILE_CORE);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MAJOR_VERSION, STUDIO_GL_MAJOR);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MINOR_VERSION, STUDIO_GL_MINOR);
    SDL_GL_SetAttribute(SDL_GL_DOUBLEBUFFER, 1);
    SDL_GL_SetAttribute(SDL_GL_ALPHA_SIZE, STUDIO_ALPHA_BITS);
    SDL_GL_SetAttribute(SDL_GL_DEPTH_SIZE, STUDIO_DEPTH_BITS);
    SDL_GL_SetAttribute(SDL_GL_STENCIL_SIZE, STUDIO_STENCIL_BITS);

    StudioState state;
    memset(&state, 0, sizeof(state));
    state.yaw = STUDIO_DEFAULT_YAW;
    state.pitch = STUDIO_DEFAULT_PITCH;
    state.running = true;

    if (!open_studio_window(
        &state.win1, 1, "Wink 3D Viewport",
        STUDIO_WIN1_INIT_W, STUDIO_WIN1_INIT_H, false, NULL
    )) {
        SDL_Quit();
        return 1;
    }

    if (!load_gl_api() || !init_shared_resources(&state.shared)) {
        close_studio_window(&state.win1);
        SDL_Quit();
        return 1;
    }
    state.win1.mesh_vao = create_vao_for_vbo(state.shared.cube_vbo);
    state.win1.grid_vao = create_vao_for_vbo(state.shared.grid_vbo);

    if (!open_studio_window(
        &state.win2, 2, "Wink Shader Monitor",
        STUDIO_WIN2_INIT_W, STUDIO_WIN2_INIT_H, true, &state.shared
    )) {
        cleanup_shared_resources(&state);
        close_studio_window(&state.win1);
        SDL_Quit();
        return 1;
    }

    const char *gl_ver = (const char *)g_gl.GetString(GL_VERSION);
    const char *gl_ren = (const char *)g_gl.GetString(GL_RENDERER);
    printf(
        "SDL3_READY driver=%s gl=%s renderer=%s\n",
        SDL_GetCurrentVideoDriver(),
        gl_ver ? gl_ver : "unknown",
        gl_ren ? gl_ren : "unknown"
    );
    fflush(stdout);

    SDL_AddEventWatch(resize_redraw_event_watch, &state);

    while (state.running) {
        pump_studio_events(&state);
        if (!state.running) break;

        if (!state.spin_paused) {
            state.spin_win1 += STUDIO_SPIN_STEP_WIN1;
            state.spin_win2 += STUDIO_SPIN_STEP_WIN2;
        }
        render_window1(&state);
        if (!state.running) break;
        render_window2(&state);
    }

    SDL_RemoveEventWatch(resize_redraw_event_watch, &state);
    cleanup_shared_resources(&state);
    close_studio_window(&state.win1);
    close_studio_window(&state.win2);
    SDL_Quit();
#ifdef __wasi__
    const uint32_t webgpu_errors = wink_waffle_webgpu_error_count();
    const int device_lost = wink_waffle_unexpected_device_lost();
#else
    const uint32_t webgpu_errors = 0u;
    const int device_lost = 0;
#endif
#ifdef __wasm__
    size_t peak_pages = __builtin_wasm_memory_size(0);
#else
    size_t peak_pages = 0u;
#endif
    if (state.render_failed || webgpu_errors != 0u || device_lost != 0) {
        fprintf(
            stderr,
            "sdl3-gl-studio: failed (render_failed=%d webgpu_errors=%u device_lost=%d peak_pages=%zu)\n",
            state.render_failed ? 1 : 0,
            webgpu_errors,
            device_lost,
            peak_pages
        );
        return 1;
    }
    printf(
        "SDL3_STUDIO_OK webgpu_errors=%u device_lost=%d peak_pages=%zu\n",
        webgpu_errors,
        device_lost,
        peak_pages
    );
    fflush(stdout);
    return 0;
}
