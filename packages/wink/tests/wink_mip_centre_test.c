/* SPDX-License-Identifier: MIT */
/*
 * wink-mip-centre-test: halfway between two mip levels OpenGL blends them half and half, also with
 * anisotropic filtering. Reads such samples with the measured correction, with none and with a made-up
 * one, and checks when Wink waits for the measurement: never without an anisotropic sampler, once
 * however many contexts or threads create one, and not forever when the device is lost.
 */
#define _POSIX_C_SOURCE 200809L
#define GL_GLEXT_PROTOTYPES 0
#include <GL/gl.h>
#include <GL/glext.h>

#ifdef _REENTRANT
#include <pthread.h>
#endif
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <webgpu/webgpu.h>

#include "wink.h"
#include "wink_mip_centre.h"
#include "wink_waffle.h"

enum {
    TARGET_SIZE = 16,
    TEXTURE_SIZE = 64,
    TEXTURE_LEVELS = 7,
    TEXTURE_LAYERS = 2,
    SOURCE_BYTES = 2048,
    FULL_SCREEN_TRIANGLE_VERTICES = 3,
    MADE_UP_STEPS = -64, /* a quarter level */
    BLACK = 0,
    WHITE = 255,
    COLUMNS = 16,
    HALF = 128,          /* halfway from a white to a black level */
    QUARTER = 191,       /* a quarter of the way */
    TOLERANCE = 2,
    LOST_POLLS = 1000,
    LOST_POLL_NS = 5000000
};
static const char k_variable[] = "GEX_WGPU_MIP_CENTRE";

#define TEST_GL(X)                                \
    X(PFNGLCREATESHADERPROC, CreateShader)        \
    X(PFNGLSHADERSOURCEPROC, ShaderSource)        \
    X(PFNGLCOMPILESHADERPROC, CompileShader)      \
    X(PFNGLGETSHADERIVPROC, GetShaderiv)          \
    X(PFNGLGETSHADERINFOLOGPROC, GetShaderInfoLog) \
    X(PFNGLCREATEPROGRAMPROC, CreateProgram)      \
    X(PFNGLATTACHSHADERPROC, AttachShader)        \
    X(PFNGLLINKPROGRAMPROC, LinkProgram)          \
    X(PFNGLGETPROGRAMIVPROC, GetProgramiv)        \
    X(PFNGLUSEPROGRAMPROC, UseProgram)            \
    X(PFNGLDELETEPROGRAMPROC, DeleteProgram)      \
    X(PFNGLGENVERTEXARRAYSPROC, GenVertexArrays)  \
    X(PFNGLBINDVERTEXARRAYPROC, BindVertexArray)  \
    X(PFNGLTEXIMAGE3DPROC, TexImage3D)            \
    X(PFNGLGENBUFFERSPROC, GenBuffers)            \
    X(PFNGLDELETEBUFFERSPROC, DeleteBuffers)      \
    X(PFNGLBINDBUFFERBASEPROC, BindBufferBase)    \
    X(PFNGLBUFFERDATAPROC, BufferData)            \
    X(PFNGLGETBUFFERSUBDATAPROC, GetBufferSubData) \
    X(PFNGLDISPATCHCOMPUTEPROC, DispatchCompute)  \
    X(PFNGLMEMORYBARRIERPROC, MemoryBarrier)

typedef void (*GenTexturesProc)(GLsizei, GLuint *);
typedef void (*DeleteTexturesProc)(GLsizei, const GLuint *);
typedef void (*BindTextureProc)(GLenum, GLuint);
typedef void (*TexImage2DProc)(GLenum, GLint, GLint, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *);
typedef void (*TexParameteriProc)(GLenum, GLenum, GLint);
typedef void (*TexParameterfProc)(GLenum, GLenum, GLfloat);
typedef void (*ClearColorProc)(GLfloat, GLfloat, GLfloat, GLfloat);
typedef void (*ClearProc)(GLbitfield);
typedef void (*DrawArraysProc)(GLenum, GLint, GLsizei);
typedef void (*ReadPixelsProc)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *);
typedef GLenum (*GetErrorProc)(void);

#define TEST_GL_1(X)                        \
    X(GenTexturesProc, GenTextures)         \
    X(DeleteTexturesProc, DeleteTextures)   \
    X(BindTextureProc, BindTexture)         \
    X(TexImage2DProc, TexImage2D)           \
    X(TexParameteriProc, TexParameteri)     \
    X(TexParameterfProc, TexParameterf)     \
    X(ClearColorProc, ClearColor)           \
    X(ClearProc, Clear)                     \
    X(DrawArraysProc, DrawArrays)           \
    X(ReadPixelsProc, ReadPixels)           \
    X(GetErrorProc, GetError)

#define DECLARE(type, name) static type gl_##name;
TEST_GL(DECLARE)
TEST_GL_1(DECLARE)
#undef DECLARE

static void require(bool ok, const char *what) {
    if (ok) return;
    fprintf(stderr, "WINK_MIP_CENTRE_TEST_FAIL %s\n", what);
    exit(1);
}

static void load_gl(void) {
#define LOAD(type, name)                                 \
    gl_##name = (type)wink_get_proc_address("gl" #name); \
    require(gl_##name != NULL, "gl" #name);
    TEST_GL(LOAD)
    TEST_GL_1(LOAD)
#undef LOAD
}

/* ---------------------------------------------------------------------- */
/* Samples */

typedef enum Texture { TEXTURE_COLOUR, TEXTURE_ARRAY, TEXTURE_DEPTH, TEXTURE_COMPARED } Texture;
typedef enum Stage {
    STAGE_FRAGMENT,
    STAGE_VERTEX,
    STAGE_GEOMETRY,
    STAGES_GL32,
    STAGE_CONTROL = STAGES_GL32,
    STAGE_EVALUATION,
    STAGE_COMPUTE,
    STAGES
} Stage;
typedef enum Edge { EDGE_REPEAT, EDGE_BORDER, EDGE_BORDER_UNUSED } Edge;
/* What a correction of a quarter level does to a sample. */
typedef enum Rule { RULE_MOVES, RULE_MOVES_AT_2, RULE_STAYS } Rule;

typedef struct Sample {
    const char *name;
    Texture texture;
    const char *call;  /* `at` is the coordinate, `dx` and `dy` its derivatives for level 1.5 */
    float state_bias;
    Edge edge;
    int want;
    Rule rule;
    Stage stage;
} Sample;

/* Level 1 is white, level 2 black. */
static const Sample k_samples[] = {
    { "ordinary", TEXTURE_COLOUR, "texture(image, at)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_FRAGMENT },
    { "shader bias", TEXTURE_COLOUR, "texture(image, vec2(0.5) + (at - vec2(0.5)) * 0.5, 1.0)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_FRAGMENT },
    { "state bias", TEXTURE_COLOUR, "texture(image, vec2(0.5) + (at - vec2(0.5)) * 0.5)", 1.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_FRAGMENT },
    { "explicit", TEXTURE_COLOUR, "textureLod(image, at, 1.5)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_FRAGMENT },
    { "gradient", TEXTURE_COLOUR, "textureGrad(image, at, dx, dy)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES_AT_2, STAGE_FRAGMENT },
    { "border", TEXTURE_COLOUR, "textureLod(image, at, 1.5)", 0.0f, EDGE_BORDER, HALF, RULE_STAYS, STAGE_FRAGMENT },
    { "ordinary border", TEXTURE_COLOUR, "texture(image, at)", 0.0f, EDGE_BORDER, HALF, RULE_STAYS, STAGE_FRAGMENT },
    { "gradient border", TEXTURE_COLOUR, "textureGrad(image, at, dx, dy)", 0.0f, EDGE_BORDER, HALF, RULE_STAYS, STAGE_FRAGMENT },
    { "biased border", TEXTURE_COLOUR, "texture(image, vec2(0.5) + (at - vec2(0.5)) * 0.5)", 1.0f, EDGE_BORDER, HALF, RULE_STAYS, STAGE_FRAGMENT },
    /* A 2D texture has no third axis, so this one is filtered like any other. */
    { "unused border", TEXTURE_COLOUR, "textureLod(image, at, 1.5)", 0.0f, EDGE_BORDER_UNUSED, HALF, RULE_MOVES, STAGE_FRAGMENT },
    /* Depth as colour takes the nearest level: 1.6 is black, and would be white if it moved. */
    { "depth", TEXTURE_DEPTH, "vec4(textureLod(image, at, 1.6).r)", 0.0f, EDGE_REPEAT, BLACK, RULE_STAYS, STAGE_FRAGMENT },
    { "shadow", TEXTURE_COMPARED, "vec4(texture(image, vec3(at, 0.5)))", 0.0f, EDGE_REPEAT, WHITE, RULE_STAYS, STAGE_FRAGMENT },
    { "projective", TEXTURE_COLOUR, "textureProj(image, vec3(at * 2.0, 2.0))", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_FRAGMENT },
    { "array", TEXTURE_ARRAY, "textureLod(image, vec3(at, 1.0), 1.5)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_FRAGMENT },
    { "vertex", TEXTURE_COLOUR, "textureLod(image, at, 1.5)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_VERTEX },
    { "geometry", TEXTURE_COLOUR, "textureLod(image, at, 1.5)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_GEOMETRY },
    { "control", TEXTURE_COLOUR, "textureLod(image, at, 1.5)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_CONTROL },
    { "evaluation", TEXTURE_COLOUR, "textureLod(image, at, 1.5)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_EVALUATION },
    { "compute", TEXTURE_COLOUR, "textureLod(image, at, 1.5)", 0.0f, EDGE_REPEAT, HALF, RULE_MOVES, STAGE_COMPUTE },
};
enum { SAMPLES = sizeof(k_samples) / sizeof(k_samples[0]) };
static const Sample *const k_explicit = &k_samples[3];
static const int k_limits[] = { 1, 2, 3, 4, 16 };
enum { LIMITS = sizeof(k_limits) / sizeof(k_limits[0]) };

static const char *const k_types[] = {
    [TEXTURE_COLOUR] = "sampler2D",
    [TEXTURE_ARRAY] = "sampler2DArray",
    [TEXTURE_DEPTH] = "sampler2D",
    [TEXTURE_COMPARED] = "sampler2DShadow",
};

/* Around the sampling, whose result is `red_green`: what comes before main, the pixel, and what comes after. */
typedef struct Source {
    GLenum stage;
    int version;
    const char *declare, *pixel, *finish;
} Source;

#define POSITION                                                          \
    "  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);\n"         \
    "  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);\n"
#define CENTRE "vec2(8.5)"
#define PATCH_POSITION "  gl_Position = vec4(gl_TessCoord.yz * 4.0 - 1.0, 0.0, 1.0);\n"
#define TESS_LEVELS "  for (int i = 0; i < 3; ++i) gl_TessLevelOuter[i] = 1.0;\n  gl_TessLevelInner[0] = 1.0;\n"

static const Source k_sources[STAGES] = {
    [STAGE_FRAGMENT] = { GL_FRAGMENT_SHADER, 150, "out vec4 colour;\n", "gl_FragCoord.xy", "colour = vec4(red_green, MARK, 1.0);\n" },
    [STAGE_VERTEX] = { GL_VERTEX_SHADER, 150, "flat out vec4 value;\n", CENTRE, POSITION "  value = vec4(red_green, MARK, 1.0);\n" },
    [STAGE_GEOMETRY] = {
        GL_GEOMETRY_SHADER, 150,
        "layout(triangles) in;\nlayout(triangle_strip, max_vertices = 3) out;\nflat out vec4 value;\n", CENTRE,
        "for (int i = 0; i < 3; ++i) {\n"
        "    gl_Position = gl_in[i].gl_Position;\n"
        "    value = vec4(red_green, MARK, 1.0);\n"
        "    EmitVertex();\n"
        "  }\n"
    },
    [STAGE_CONTROL] = {
        GL_TESS_CONTROL_SHADER, 400, "layout(vertices = 3) out;\npatch out vec4 patch_value;\n", CENTRE,
        TESS_LEVELS "  patch_value = vec4(red_green, MARK, 1.0);\n"
    },
    [STAGE_EVALUATION] = {
        GL_TESS_EVALUATION_SHADER, 400, "layout(triangles) in;\nflat out vec4 value;\n", CENTRE,
        PATCH_POSITION "  value = vec4(red_green, MARK, 1.0);\n"
    },
    [STAGE_COMPUTE] = {
        GL_COMPUTE_SHADER, 430, "layout(local_size_x = 1) in;\nlayout(std430, binding = 0) buffer Out { vec4 colour; };\n",
        CENTRE, "colour = vec4(red_green, MARK, 1.0);\n"
    },
};
_Static_assert(TARGET_SIZE == 16, "CENTRE is the middle pixel");

static const char k_vertex[] = "#version 150 core\nvoid main() {\n" POSITION "}\n";
static const char k_fragment[] =
    "#version 150 core\nflat in vec4 value;\nout vec4 colour;\nvoid main() { colour = value; }\n";
static const char k_control[] =
    "#version 400 core\nlayout(vertices = 3) out;\nvoid main() {\n" TESS_LEVELS "}\n";
static const char k_evaluation[] =
    "#version 400 core\nlayout(triangles) in;\npatch in vec4 patch_value;\nflat out vec4 value;\n"
    "void main() {\n" PATCH_POSITION "  value = patch_value;\n}\n";

/* The other shaders of a program that samples in this stage, up to the first without a source. */
typedef struct Companion {
    GLenum stage;
    const char *source;
} Companion;
enum { COMPANIONS = 4 };
static const Companion k_companions[STAGES][COMPANIONS] = {
    [STAGE_FRAGMENT] = { { GL_VERTEX_SHADER, k_vertex } },
    [STAGE_VERTEX] = { { GL_FRAGMENT_SHADER, k_fragment } },
    [STAGE_GEOMETRY] = { { GL_VERTEX_SHADER, k_vertex }, { GL_FRAGMENT_SHADER, k_fragment } },
    [STAGE_CONTROL] = {
        { GL_VERTEX_SHADER, k_vertex }, { GL_TESS_EVALUATION_SHADER, k_evaluation }, { GL_FRAGMENT_SHADER, k_fragment }
    },
    [STAGE_EVALUATION] = {
        { GL_VERTEX_SHADER, k_vertex }, { GL_TESS_CONTROL_SHADER, k_control }, { GL_FRAGMENT_SHADER, k_fragment }
    },
};

static GLuint compile(GLenum stage, const char *source) {
    GLuint shader = gl_CreateShader(stage);
    gl_ShaderSource(shader, 1, &source, NULL);
    gl_CompileShader(shader);
    GLint compiled = 0;
    gl_GetShaderiv(shader, GL_COMPILE_STATUS, &compiled);
    char log[SOURCE_BYTES] = "";
    if (!compiled) gl_GetShaderInfoLog(shader, sizeof(log), NULL, log);
    require(compiled, log);
    return shader;
}

/* `mark` goes to the blue channel, and gives a program no other test translated. */
static GLuint compile_sample(const Sample *sample, int mark) {
    const Source *source = &k_sources[sample->stage];
    char text[SOURCE_BYTES];
    snprintf(
        text, sizeof(text),
        "#version %d core\n"
        "#define MARK (%d.0 / 255.0)\n"
        "uniform %s image;\n"
        "%s"
        "void main() {\n"
        "  float width = exp2(1.5) / %d.0;\n"
        "  vec2 dx = vec2(width, 0.0), dy = vec2(0.0, width);\n"
        "  vec2 at = vec2(0.5) + (%s - " CENTRE ") * width;\n"
        "  vec2 red_green = (%s).rg;\n"
        "  %s"
        "}\n",
        source->version, mark, k_types[sample->texture], source->declare, TEXTURE_SIZE, source->pixel, sample->call, source->finish
    );
    return compile(source->stage, text);
}

static GLuint link_sample(const Sample *sample, int mark) {
    GLuint program = gl_CreateProgram();
    gl_AttachShader(program, compile_sample(sample, mark));
    for (const Companion *other = k_companions[sample->stage]; other->source != NULL; ++other)
        gl_AttachShader(program, compile(other->stage, other->source));
    gl_LinkProgram(program);
    GLint linked = 0;
    gl_GetProgramiv(program, GL_LINK_STATUS, &linked);
    require(linked, "link");
    return program;
}

static GLenum target_of(const Sample *sample) {
    return sample->texture == TEXTURE_ARRAY ? GL_TEXTURE_2D_ARRAY : GL_TEXTURE_2D;
}

/* `texels` has room for the largest level. */
static void upload_level(const Sample *sample, int level, float *texels) {
    const bool depth = sample->texture == TEXTURE_DEPTH || sample->texture == TEXTURE_COMPARED;
    const bool white = level % 2 == 1 || sample->texture == TEXTURE_COMPARED;
    const int size = TEXTURE_SIZE >> level;
    for (int i = 0; i < TEXTURE_LAYERS * size * size; ++i) texels[i] = white ? 1.0f : 0.0f;
    if (sample->texture == TEXTURE_ARRAY) {
        gl_TexImage3D(GL_TEXTURE_2D_ARRAY, level, GL_R8, size, size, TEXTURE_LAYERS, 0, GL_RED, GL_FLOAT, texels);
        return;
    }
    gl_TexImage2D(
        GL_TEXTURE_2D, level, depth ? GL_DEPTH_COMPONENT32F : GL_R8, size, size, 0,
        depth ? GL_DEPTH_COMPONENT : GL_RED, GL_FLOAT, texels
    );
}

/* For the texture that is bound. */
static void set_sampling(const Sample *sample, int limit) {
    const GLenum target = target_of(sample);
    gl_TexParameteri(target, GL_TEXTURE_MIN_FILTER, GL_LINEAR_MIPMAP_LINEAR);
    gl_TexParameteri(target, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    const GLint wrap = sample->edge == EDGE_BORDER ? GL_CLAMP_TO_BORDER : GL_REPEAT;
    gl_TexParameteri(target, GL_TEXTURE_WRAP_S, wrap);
    gl_TexParameteri(target, GL_TEXTURE_WRAP_T, wrap);
    if (sample->edge != EDGE_REPEAT) gl_TexParameteri(target, GL_TEXTURE_WRAP_R, GL_CLAMP_TO_BORDER);
    gl_TexParameterf(target, GL_TEXTURE_LOD_BIAS, sample->state_bias);
    gl_TexParameterf(target, GL_TEXTURE_MAX_ANISOTROPY_EXT, (float)limit);
    if (sample->texture == TEXTURE_COMPARED)
        gl_TexParameteri(target, GL_TEXTURE_COMPARE_MODE, GL_COMPARE_REF_TO_TEXTURE);
}

/* Each level is flat: odd ones are white, even ones black. The compared texture is white throughout. */
static GLuint create_texture(const Sample *sample, int limit) {
    GLuint texture = 0;
    gl_GenTextures(1, &texture);
    gl_BindTexture(target_of(sample), texture);
    /* Not static: two threads may fill it at once. */
    float *texels = malloc(TEXTURE_LAYERS * TEXTURE_SIZE * TEXTURE_SIZE * sizeof(*texels));
    require(texels != NULL, "texels");
    for (int level = 0; level < TEXTURE_LEVELS; ++level) upload_level(sample, level, texels);
    free(texels);
    set_sampling(sample, limit);
    return texture;
}

/* One level with columns that are black and white in turn. */
static GLuint create_columns(const Sample *sample, int limit) {
    static uint8_t texels[COLUMNS][COLUMNS];
    for (int y = 0; y < COLUMNS; ++y)
        for (int x = 0; x < COLUMNS; ++x) texels[y][x] = x % 2 == 0 ? BLACK : WHITE;
    GLuint texture = 0;
    gl_GenTextures(1, &texture);
    gl_BindTexture(GL_TEXTURE_2D, texture);
    gl_TexImage2D(GL_TEXTURE_2D, 0, GL_R8, COLUMNS, COLUMNS, 0, GL_RED, GL_UNSIGNED_BYTE, texels);
    gl_TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAX_LEVEL, 0);
    set_sampling(sample, limit);
    return texture;
}

/* Not every GPU has the limits for a context with tessellation and compute shaders. */
static _Atomic bool has_gl43;
static int stage_count(void) { return has_gl43 ? STAGES : STAGES_GL32; }
static bool covers(const Sample *sample) { return (int)sample->stage < stage_count(); }

static int to_byte(float value) { return (int)(value * 255.0f + 0.5f); }

/* The red channel, or -1 when the program wrote nothing. */
static int run_compute(int mark) {
    GLuint buffer = 0;
    float colour[4] = { 0.0f };
    gl_GenBuffers(1, &buffer);
    gl_BindBufferBase(GL_SHADER_STORAGE_BUFFER, 0, buffer);
    gl_BufferData(GL_SHADER_STORAGE_BUFFER, sizeof(colour), colour, GL_STATIC_READ);
    gl_DispatchCompute(1, 1, 1);
    gl_MemoryBarrier(GL_BUFFER_UPDATE_BARRIER_BIT);
    gl_GetBufferSubData(GL_SHADER_STORAGE_BUFFER, 0, sizeof(colour), colour);
    gl_DeleteBuffers(1, &buffer);
    return to_byte(colour[2]) == mark ? to_byte(colour[0]) : -1;
}

static int run_draw(GLenum mode, int mark) {
    gl_ClearColor(0.0f, 0.0f, 0.0f, 0.0f);
    gl_Clear(GL_COLOR_BUFFER_BIT);
    gl_DrawArrays(mode, 0, FULL_SCREEN_TRIANGLE_VERTICES);
    uint8_t pixel[4] = { 0 };
    gl_ReadPixels(TARGET_SIZE / 2, TARGET_SIZE / 2, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, pixel);
    return pixel[2] == mark ? pixel[0] : -1;
}

static int run_program(const Sample *sample, GLuint program, GLuint texture, int mark) {
    gl_UseProgram(program);
    gl_BindTexture(target_of(sample), texture);
    if (sample->stage == STAGE_COMPUTE) return run_compute(mark);
    const bool patches = sample->stage == STAGE_CONTROL || sample->stage == STAGE_EVALUATION;
    return run_draw(patches ? GL_PATCHES : GL_TRIANGLES, mark);
}

static int draw_sample(const Sample *sample, int limit, int mark) {
    const GLuint program = link_sample(sample, mark);
    const GLuint texture = create_texture(sample, limit);
    const int red = run_program(sample, program, texture, mark);
    gl_DeleteTextures(1, &texture);
    gl_DeleteProgram(program);
    return red;
}

/* ---------------------------------------------------------------------- */
/* Contexts */

typedef struct Context {
    wink_context *gl;
    wink_surface *surface;
} Context;

static wink_context *create_context(int major, int minor) {
    int status = WINK_OK;
    wink_context_attribs attribs;
    wink_context_attribs_default(&attribs);
    attribs.api = WINK_API_OPENGL_CORE;
    attribs.major = major;
    attribs.minor = minor;
    return wink_context_create(&attribs, &status);
}

static Context open_context(void) {
    int status = WINK_OK;
    wink_surface_attribs attribs;
    wink_surface_attribs_default(&attribs);
    attribs.width = TARGET_SIZE;
    attribs.height = TARGET_SIZE;
    attribs.offscreen = 1;
    attribs.alpha_bits = 8;
    Context context = { .gl = create_context(4, 3), .surface = wink_surface_create(&attribs, &status) };
    const bool gl43 = context.gl != NULL;
    if (!gl43) context.gl = create_context(3, 2);
    require(context.gl != NULL && context.surface != NULL, "context");
    require(wink_make_current(context.gl, context.surface, context.surface) == WINK_OK, "make current");
    has_gl43 = gl43;
    GLuint vertex_array = 0;
    gl_GenVertexArrays(1, &vertex_array);
    gl_BindVertexArray(vertex_array);
    return context;
}

static void close_context(Context context) {
    require(wink_make_current(NULL, NULL, NULL) == WINK_OK, "detach");
    wink_context_destroy(context.gl);
    wink_surface_destroy(context.surface);
}

/* `steps` NULL measures. */
static void start(const char *steps) {
    if (steps != NULL) setenv(k_variable, steps, 1);
    else unsetenv(k_variable);
    wink_init_attribs attribs;
    wink_init_attribs_default(&attribs);
    require(wink_init(&attribs) == WINK_OK, "wink_init");
    load_gl();
}

static void require_waits(uint32_t before, uint32_t count, const char *what) {
    const uint32_t waited = wink_mip_centre_wait_count() - before;
    if (waited == count) return;
    fprintf(stderr, "WINK_MIP_CENTRE_TEST_FAIL %s: waited %u times, want %u\n", what, waited, count);
    exit(1);
}

/* ---------------------------------------------------------------------- */
/* Tests */

typedef struct Readings {
    int red[SAMPLES][LIMITS];
} Readings;

static Readings read_all(const char *steps) {
    Readings out;
    start(steps);
    const Context context = open_context();
    for (int i = 0; i < SAMPLES; ++i)
        for (int j = 0; j < LIMITS && covers(&k_samples[i]); ++j) out.red[i][j] = draw_sample(&k_samples[i], k_limits[j], WHITE);
    require(gl_GetError() == GL_NO_ERROR, "GL error");
    close_context(context);
    wink_shutdown();
    return out;
}

static bool near(int got, int want) { return abs(got - want) <= TOLERANCE; }

static bool moves(const Sample *sample, int limit) {
    if (limit < 2 || sample->rule == RULE_STAYS) return false;
    return sample->rule == RULE_MOVES || limit <= 3;
}

static void print(const char *name, const Readings *readings) {
    printf("%s\n", name);
    for (int i = 0; i < SAMPLES; ++i) {
        if (!covers(&k_samples[i])) continue;
        printf("  %-16s", k_samples[i].name);
        for (int j = 0; j < LIMITS; ++j) printf(" %4d", readings->red[i][j]);
        printf("\n");
    }
}

static int count_wrong(const Readings *readings, bool moved) {
    int wrong = 0;
    for (int i = 0; i < SAMPLES; ++i) {
        if (!covers(&k_samples[i])) continue;
        for (int j = 0; j < LIMITS; ++j) {
            const Sample *sample = &k_samples[i];
            /* A gradient sample above the limits that move stays as the driver blends it. */
            if (!moved && sample->rule == RULE_MOVES_AT_2 && !moves(sample, k_limits[j]) && k_limits[j] > 1) continue;
            const int want = moved && moves(sample, k_limits[j]) ? QUARTER : sample->want;
            wrong += !near(readings->red[i][j], want);
        }
    }
    return wrong;
}

static void test_samples(void) {
    char steps[16];
    snprintf(steps, sizeof(steps), "%d", MADE_UP_STEPS);
    const Readings measured = read_all(NULL), off = read_all("0"), made_up = read_all(steps);
    print("measured", &measured);
    print("off", &off);
    print("made up", &made_up);
    require(count_wrong(&measured, false) == 0, "a sample halfway between two levels is not in the middle");
    /* Where the driver blends in the middle by itself, a made-up offset shows which samples it moves. */
    const bool centred = count_wrong(&off, false) == 0;
    printf("centred=%d gl43=%d\n", centred, (bool)has_gl43);
    if (centred) require(count_wrong(&made_up, true) == 0, "the made-up offset moved the wrong samples");
}

/* One program reads a colour and a depth texture in turn, which have the same sampler state and swizzle. Each
 * read must give what a program of its own gives. */
static void test_one_program(Stage stage, bool depth_first) {
    enum { OWN_MARK = 3, SHARED_MARK = 4, LIMIT = 16, TURNS = 2 };
    Sample samples[TURNS];
    for (int i = 0; i < TURNS; ++i) {
        samples[i] = (Sample){ .name = "in turn", .call = "vec4(textureLod(image, at, 1.6).r)", .edge = EDGE_REPEAT, .stage = stage };
        samples[i].texture = depth_first == (i == 0) ? TEXTURE_DEPTH : TEXTURE_COLOUR;
    }
    const GLuint program = link_sample(&samples[0], SHARED_MARK);
    for (int i = 0; i < TURNS; ++i) {
        const int want = draw_sample(&samples[i], LIMIT, OWN_MARK);
        const GLuint texture = create_texture(&samples[i], LIMIT);
        const int got = run_program(&samples[i], program, texture, SHARED_MARK);
        gl_DeleteTextures(1, &texture);
        printf("one program, stage %d, %s: %d, own program %d\n", stage, samples[i].texture == TEXTURE_DEPTH ? "depth" : "colour", got, want);
        require(want >= 0 && near(got, want), "a program that reads colour and depth in turn");
    }
    gl_DeleteProgram(program);
}

static void test_one_program_everywhere(void) {
    char steps[16];
    snprintf(steps, sizeof(steps), "%d", MADE_UP_STEPS);
    start(steps);
    const Context context = open_context();
    for (int turn = 0; turn < 2 * stage_count(); ++turn) test_one_program((Stage)(turn / 2), turn % 2 == 1);
    require(gl_GetError() == GL_NO_ERROR, "GL error");
    close_context(context);
    wink_shutdown();
}

/* One program reads a texture with one level and a full chain in turn, with gradients that cover two columns of
 * the first around the middle of a black one. That gives gray. An offset of minus one level would halve them, and
 * the sample would be darker. On the chain it changes the level from black to white. */
typedef struct Pair { int one_level, chain; } Pair;

_Static_assert(COLUMNS == 16, "the gradients of read_pair");

static Pair read_pair(Stage stage, bool chain_first) {
    enum { MARK = 5, LIMIT = 2, TURNS = 2 };
    const Sample sample = {
        .name = "levels in turn", .call = "textureGrad(image, vec2(8.5 / 16.0), vec2(2.0 / 16.0, 0.0), vec2(0.0, 1.0 / 16.0))",
        .edge = EDGE_REPEAT, .stage = stage
    };
    const GLuint program = link_sample(&sample, MARK);
    Pair out;
    for (int i = 0; i < TURNS; ++i) {
        const bool chain = chain_first == (i == 0);
        const GLuint texture = chain ? create_texture(&sample, LIMIT) : create_columns(&sample, LIMIT);
        *(chain ? &out.chain : &out.one_level) = run_program(&sample, program, texture, MARK);
        gl_DeleteTextures(1, &texture);
    }
    gl_DeleteProgram(program);
    return out;
}

enum { ORDERS = 2 };
typedef struct Pairs { Pair at[STAGES][ORDERS]; } Pairs;

static Pairs read_pairs(const char *steps) {
    Pairs out;
    start(steps);
    const Context context = open_context();
    for (int i = 0; i < ORDERS * stage_count(); ++i) out.at[i / ORDERS][i % ORDERS] = read_pair((Stage)(i / ORDERS), i % ORDERS == 1);
    require(gl_GetError() == GL_NO_ERROR, "GL error");
    close_context(context);
    wink_shutdown();
    return out;
}

static void test_one_level(void) {
    const Pairs off = read_pairs("0"), moved = read_pairs("-256");
    for (int i = 0; i < ORDERS * stage_count(); ++i) {
        const Pair without = off.at[i / ORDERS][i % ORDERS], with = moved.at[i / ORDERS][i % ORDERS];
        printf(
            "one level %d -> %d, chain %d -> %d, stage %d, %s first\n", without.one_level, with.one_level,
            without.chain, with.chain, i / ORDERS, i % ORDERS == 1 ? "chain" : "one level"
        );
        require(without.one_level >= 0 && with.one_level == without.one_level, "an offset changed a texture with one level");
        require(without.chain >= 0 && with.chain >= 0 && !near(with.chain, without.chain), "the offset did not change the chain");
    }
}

static uint32_t translations(void) {
    uint32_t stats[WINK_WAFFLE_WGSL_STAT_COUNT];
    gex_wgsl_cache_stats(stats);
    return stats[WINK_WAFFLE_WGSL_STAT_MISSES];
}

/* Without an offset an anisotropic sampler gets the shader that an ordinary one has. */
static void test_shader_text(const char *steps, int mark, uint32_t more) {
    start(steps);
    const Context context = open_context();
    require(draw_sample(k_explicit, 1, mark) >= 0, "ordinary sampler");
    const uint32_t before = translations();
    require(draw_sample(k_explicit, 2, mark) >= 0, "sampler at 2x");
    require(draw_sample(k_explicit, 16, mark) >= 0, "sampler at 16x");
    require(translations() - before == more, "shaders translated for anisotropic samplers");
    close_context(context);
    wink_shutdown();
}

static void test_never_anisotropic(void) {
    const uint32_t before = wink_mip_centre_wait_count();
    for (int i = 0; i < 3; ++i) {
        start(NULL);
        wink_shutdown(); /* the draw is still pending */
    }
    start(NULL);
    const Context context = open_context();
    require(near(draw_sample(k_explicit, 1, WHITE), HALF), "ordinary sampler");
    close_context(context);
    wink_shutdown();
    require_waits(before, 0, "without an anisotropic sampler");
}

static void test_two_contexts(void) {
    start(NULL);
    const uint32_t before = wink_mip_centre_wait_count();
    const Context first = open_context(), second = open_context();
    require(near(draw_sample(k_explicit, 16, WHITE), HALF), "second context");
    require(wink_make_current(first.gl, first.surface, first.surface) == WINK_OK, "first context");
    require(near(draw_sample(k_explicit, 2, WHITE), HALF), "first context");
    close_context(first);
    close_context(second);
    wink_shutdown();
    require_waits(before, 1, "two contexts");
}

/* The loss reaches Wink later than the call that causes it, so a sampler can come before or after. */
static void test_lost(bool noticed) {
    start(NULL);
    const uint32_t before = wink_mip_centre_wait_count();
    const Context context = open_context();
    wgpuDeviceDestroy((WGPUDevice)wink_webgpu_device());
    const struct timespec pause = { 0, LOST_POLL_NS };
    for (int i = 0; noticed && i < LOST_POLLS && !wink_device_lost(); ++i) {
        wgpuInstanceProcessEvents((WGPUInstance)wink_waffle_webgpu_instance());
        nanosleep(&pause, NULL);
    }
    require(!noticed || wink_device_lost(), "device loss not reported");
    (void)draw_sample(k_explicit, 2, WHITE); /* any result, but it returns */
    close_context(context);
    wink_shutdown();
    require_waits(before, 1, "lost device");
}

#ifdef _REENTRANT
enum { THREADS = 2 };
static pthread_barrier_t barrier;

static void *draw_on_thread(void *out) {
    const Context context = open_context();
    pthread_barrier_wait(&barrier);
    *(int *)out = draw_sample(k_explicit, 2, WHITE);
    close_context(context);
    return NULL;
}

static void test_two_threads(void) {
    start(NULL);
    const uint32_t before = wink_mip_centre_wait_count();
    pthread_t threads[THREADS];
    int red[THREADS] = { 0 };
    require(pthread_barrier_init(&barrier, NULL, THREADS) == 0, "barrier");
    for (int i = 0; i < THREADS; ++i)
        require(pthread_create(&threads[i], NULL, draw_on_thread, &red[i]) == 0, "thread");
    for (int i = 0; i < THREADS; ++i) require(pthread_join(threads[i], NULL) == 0, "join");
    for (int i = 0; i < THREADS; ++i) require(near(red[i], HALF), "sample on a thread");
    pthread_barrier_destroy(&barrier);
    wink_shutdown();
    require_waits(before, 1, "two threads");
}
#else
static void test_two_threads(void) {}
#endif

int main(void) {
    test_never_anisotropic();
    test_samples();
    test_one_program_everywhere();
    test_one_level();
    test_shader_text("0", 1, 0);
    test_shader_text("-64", 2, 1); /* one text for 2x and 16x */
    test_two_contexts();
    test_two_threads();
    const uint32_t errors = wink_waffle_webgpu_error_count();
    test_lost(false);
    test_lost(true);
    /* The next device measures again. */
    const uint32_t before = wink_mip_centre_wait_count(), errors_before = wink_waffle_webgpu_error_count();
    const Readings after = read_all(NULL);
    require(count_wrong(&after, false) == 0, "samples on the device after a lost one");
    require(wink_waffle_webgpu_error_count() == errors_before, "WebGPU errors on the device after a lost one");
    require_waits(before, 1, "after a lost device");
    printf("WINK_MIP_CENTRE_TEST_OK webgpu_errors=%u\n", errors);
    return 0;
}
