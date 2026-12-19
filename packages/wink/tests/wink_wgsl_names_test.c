/* SPDX-License-Identifier: MIT */
/*
 * wink-wgsl-names-test: a GLSL program may call things by words WGSL keeps for
 * itself. Draws with every one of them as the name of a texture, a varying, a
 * block, a block member and, from OpenGL 4.3 on, an image. A dispatch then has
 * one as the name of a shared variable.
 */
#define GL_GLEXT_PROTOTYPES 0
#include <GL/gl.h>
#include <GL/glext.h>

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "wink.h"
#include "wink_waffle.h"

/* https://www.w3.org/TR/2026/CRD-WGSL-20261128/ */
static const char *const k_words[] = {
    /* Keywords, WGSL 16.1. */
    "alias", "break", "case", "const", "const_assert", "continue", "continuing", "default", "diagnostic",
    "discard", "else", "enable", "false", "fn", "for", "if", "let", "loop", "override", "requires", "return",
    "struct", "switch", "true", "var", "while",
    /* Reserved words, WGSL 16.2. */
    "NULL", "Self", "abstract", "active", "alignas", "alignof", "as", "asm", "asm_fragment", "async",
    "attribute", "auto", "await", "become", "cast", "catch", "class", "co_await", "co_return", "co_yield",
    "coherent", "column_major", "common", "compile", "compile_fragment", "concept", "const_cast", "consteval",
    "constexpr", "constinit", "crate", "debugger", "decltype", "delete", "demote", "demote_to_helper", "do",
    "dynamic_cast", "enum", "explicit", "export", "extends", "extern", "external", "fallthrough", "filter",
    "final", "finally", "friend", "from", "fxgroup", "get", "goto", "groupshared", "highp", "impl",
    "implements", "import", "inline", "instanceof", "interface", "layout", "lowp", "macro", "macro_rules",
    "match", "mediump", "meta", "mod", "module", "move", "mut", "mutable", "namespace", "new", "nil",
    "noexcept", "noinline", "nointerpolation", "non_coherent", "noncoherent", "noperspective", "null",
    "nullptr", "of", "operator", "package", "packoffset", "partition", "pass", "patch", "pixelfragment",
    "precise", "precision", "premerge", "priv", "protected", "pub", "public", "readonly", "ref", "regardless",
    "register", "reinterpret_cast", "require", "resource", "restrict", "self", "set", "shared", "sizeof",
    "smooth", "snorm", "static", "static_assert", "static_cast", "std", "subroutine", "super", "target",
    "template", "this", "thread_local", "throw", "trait", "try", "type", "typedef", "typeid", "typename",
    "typeof", "union", "unless", "unorm", "unsafe", "unsized", "use", "using", "varying", "virtual",
    "volatile", "wgsl", "where", "with", "writeonly", "yield",
    /* Predeclared types, functions and enumerants a program's own variables would hide. */
    "f32", "i32", "vec4f", "vec4h", "mat4x4f", "ptr", "array", "atomic", "texture_2d", "texture_storage_2d",
    "function", "private", "storage", "uniform_constant", "workgroup", "read", "write", "read_write",
    "rgba8unorm", "r32float", "textureSample", "textureLoad", "select", "bitcast", "workgroupUniformLoad",
};

enum {
    WORD_COUNT = sizeof(k_words) / sizeof(k_words[0]),
    /* GLSL keeps many of them for itself too; fewer left than this is a broken test. */
    USABLE_WORDS_MIN = 100,
    STORAGE_GL_VERSION = 43,
    SOURCE_BYTES = 1024,
    TARGET_SIZE = 4,
    FULL_SCREEN_TRIANGLE_VERTICES = 3,
    LEVEL = 64,
    OPAQUE = 255,
    TOLERANCE = 1
};

/* What each name in a program is for; a program takes as many words in a row. */
typedef enum Role { ROLE_TEXTURE, ROLE_VARYING, ROLE_BLOCK, ROLE_MEMBER, ROLE_IMAGE, ROLE_COUNT } Role;

#define NAMES_GL(X)                                     \
    X(PFNGLCREATESHADERPROC, CreateShader)              \
    X(PFNGLSHADERSOURCEPROC, ShaderSource)              \
    X(PFNGLCOMPILESHADERPROC, CompileShader)            \
    X(PFNGLGETSHADERIVPROC, GetShaderiv)                \
    X(PFNGLDELETESHADERPROC, DeleteShader)              \
    X(PFNGLCREATEPROGRAMPROC, CreateProgram)            \
    X(PFNGLATTACHSHADERPROC, AttachShader)              \
    X(PFNGLLINKPROGRAMPROC, LinkProgram)                \
    X(PFNGLGETPROGRAMIVPROC, GetProgramiv)              \
    X(PFNGLUSEPROGRAMPROC, UseProgram)                  \
    X(PFNGLDELETEPROGRAMPROC, DeleteProgram)            \
    X(PFNGLGENVERTEXARRAYSPROC, GenVertexArrays)        \
    X(PFNGLBINDVERTEXARRAYPROC, BindVertexArray)        \
    X(PFNGLGENBUFFERSPROC, GenBuffers)                  \
    X(PFNGLBINDBUFFERPROC, BindBuffer)                  \
    X(PFNGLBUFFERDATAPROC, BufferData)                  \
    X(PFNGLBINDBUFFERBASEPROC, BindBufferBase)          \
    X(PFNGLGENFRAMEBUFFERSPROC, GenFramebuffers)        \
    X(PFNGLBINDFRAMEBUFFERPROC, BindFramebuffer)        \
    X(PFNGLFRAMEBUFFERTEXTURE2DPROC, FramebufferTexture2D) \
    X(PFNGLBINDIMAGETEXTUREPROC, BindImageTexture)      \
    X(PFNGLDISPATCHCOMPUTEPROC, DispatchCompute)        \
    X(PFNGLMEMORYBARRIERPROC, MemoryBarrier)            \
    X(PFNGLGETBUFFERSUBDATAPROC, GetBufferSubData)

typedef void (*GenTexturesProc)(GLsizei, GLuint *);
typedef void (*BindTextureProc)(GLenum, GLuint);
typedef void (*TexImage2DProc)(GLenum, GLint, GLint, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *);
typedef void (*TexParameteriProc)(GLenum, GLenum, GLint);
typedef void (*ViewportProc)(GLint, GLint, GLsizei, GLsizei);
typedef void (*ClearProc)(GLbitfield);
typedef void (*DrawArraysProc)(GLenum, GLint, GLsizei);
typedef void (*ReadPixelsProc)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *);
typedef void (*GetIntegervProc)(GLenum, GLint *);
typedef GLenum (*GetErrorProc)(void);

#define NAMES_GL_1(X)                  \
    X(GenTexturesProc, GenTextures)     \
    X(BindTextureProc, BindTexture)     \
    X(TexImage2DProc, TexImage2D)       \
    X(TexParameteriProc, TexParameteri) \
    X(ViewportProc, Viewport)           \
    X(ClearProc, Clear)                 \
    X(DrawArraysProc, DrawArrays)       \
    X(ReadPixelsProc, ReadPixels)       \
    X(GetIntegervProc, GetIntegerv)     \
    X(GetErrorProc, GetError)

#define DECLARE(type, name) static type gl_##name;
NAMES_GL(DECLARE)
NAMES_GL_1(DECLARE)
#undef DECLARE

static void require(bool ok, const char *what) {
    if (ok) return;
    fprintf(stderr, "WINK_WGSL_NAMES_TEST_FAIL %s\n", what);
    exit(1);
}

static void load_gl(void) {
#define LOAD(type, name)                                 \
    gl_##name = (type)wink_get_proc_address("gl" #name); \
    require(gl_##name != NULL, "gl" #name);
    NAMES_GL(LOAD)
    NAMES_GL_1(LOAD)
#undef LOAD
}

static GLuint compile(GLenum stage, const char *source) {
    GLuint shader = gl_CreateShader(stage);
    gl_ShaderSource(shader, 1, &source, NULL);
    gl_CompileShader(shader);
    GLint compiled = 0;
    gl_GetShaderiv(shader, GL_COMPILE_STATUS, &compiled);
    if (compiled) return shader;
    gl_DeleteShader(shader);
    return 0u;
}

static const char *version_line(bool storage) {
    return storage ? "#version 430 core\n" : "#version 150 core\n#extension GL_ARB_shader_bit_encoding : require\n";
}

/* Whether GLSL takes the word as the name of anything. */
static bool glsl_allows(const char *word, bool storage) {
    char source[SOURCE_BYTES];
    snprintf(
        source,
        sizeof(source),
        "%suniform sampler2D %s; out vec4 color;\n"
        "void main() { color = texelFetch(%s, ivec2(0), 0); }\n",
        version_line(storage),
        word,
        word
    );
    GLuint shader = compile(GL_FRAGMENT_SHADER, source);
    if (shader == 0u) return false;
    gl_DeleteShader(shader);
    return true;
}

/* Links and deletes the shaders; 0 where a stage was refused. */
static GLuint link_shaders(GLuint first, GLuint second) {
    GLuint program = gl_CreateProgram();
    gl_AttachShader(program, first);
    if (second != 0u) gl_AttachShader(program, second);
    gl_LinkProgram(program);
    gl_DeleteShader(first);
    if (second != 0u) gl_DeleteShader(second);
    GLint linked = 0;
    gl_GetProgramiv(program, GL_LINK_STATUS, &linked);
    if (linked) return program;
    gl_DeleteProgram(program);
    return 0u;
}

/* Every role adds its own channel, so a wrong pixel says which one failed. */
static GLuint link_names(const char *const names[ROLE_COUNT], bool storage) {
    char vs[SOURCE_BYTES];
    char fs[SOURCE_BYTES];
    snprintf(
        vs,
        sizeof(vs),
        "%sout vec4 %s;\n"
        "void main() {\n"
        "  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);\n"
        "  %s = vec4(0.0, 64.0 / 255.0, 0.0, 0.0); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);\n"
        "}\n",
        version_line(storage),
        names[ROLE_VARYING],
        names[ROLE_VARYING]
    );
    char image[SOURCE_BYTES / 4] = "";
    char load[SOURCE_BYTES / 4] = "";
    if (storage) {
        snprintf(image, sizeof(image), "layout(binding=0, r32f) readonly uniform image2D %s;\n", names[ROLE_IMAGE]);
        snprintf(load, sizeof(load), " + vec4(0.0, 0.0, imageLoad(%s, ivec2(0)).r, 0.0)", names[ROLE_IMAGE]);
    }
    snprintf(
        fs,
        sizeof(fs),
        "%suniform sampler2D %s; in vec4 %s; out vec4 drawn;\n"
        "%s %s { vec4 %s; };\n%s"
        "void main() {\n"
        "  drawn = texelFetch(%s, ivec2(0), 0) + %s + %s%s;\n"
        "  drawn.a = uintBitsToFloat(floatBitsToUint(drawn.a) | uint(gl_FragCoord.x < 0.0));\n" /* a bitcast */
        "}\n",
        version_line(storage),
        names[ROLE_TEXTURE],
        names[ROLE_VARYING],
        storage ? "layout(std430, binding=0) readonly buffer" : "layout(std140) uniform",
        names[ROLE_BLOCK],
        names[ROLE_MEMBER],
        image,
        names[ROLE_TEXTURE],
        names[ROLE_VARYING],
        names[ROLE_MEMBER],
        load
    );
    GLuint vertex = compile(GL_VERTEX_SHADER, vs);
    GLuint fragment = compile(GL_FRAGMENT_SHADER, fs);
    require(vertex != 0u && fragment != 0u, fs);
    return link_shaders(vertex, fragment);
}

/* Two barriers, the second behind a shared value: only workgroupUniformLoad
 * shows WGSL that every invocation reaches it. */
static GLuint link_shared_name(const char *name) {
    char source[SOURCE_BYTES];
    snprintf(
        source,
        sizeof(source),
        "#version 430 core\n"
        "layout(local_size_x=2) in;\n"
        "layout(std430, binding=1) buffer Result { uint result[2]; };\n"
        "shared uint %s;\n"
        "void main() {\n"
        "  if (gl_LocalInvocationIndex == 0u) %s = result[0] + 1u;\n"
        "  barrier();\n"
        "  if (%s != 0u) { barrier(); result[gl_LocalInvocationIndex] = %s + gl_LocalInvocationIndex; }\n"
        "}\n",
        name,
        name,
        name,
        name
    );
    GLuint shader = compile(GL_COMPUTE_SHADER, source);
    require(shader != 0u, source);
    return link_shaders(shader, 0u);
}

static GLuint make_texture(GLint internal, GLenum format, GLenum type, GLsizei size, const void *texels) {
    GLuint texture = 0u;
    gl_GenTextures(1, &texture);
    gl_BindTexture(GL_TEXTURE_2D, texture);
    gl_TexImage2D(GL_TEXTURE_2D, 0, internal, size, size, 0, format, type, texels);
    gl_TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    gl_TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
    return texture;
}

static void make_resources(bool storage) {
    GLuint vao = 0u;
    gl_GenVertexArrays(1, &vao);
    gl_BindVertexArray(vao);
    GLuint target = make_texture(GL_RGBA8, GL_RGBA, GL_UNSIGNED_BYTE, TARGET_SIZE, NULL);
    GLuint framebuffer = 0u;
    gl_GenFramebuffers(1, &framebuffer);
    gl_BindFramebuffer(GL_FRAMEBUFFER, framebuffer);
    gl_FramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, target, 0);
    gl_Viewport(0, 0, TARGET_SIZE, TARGET_SIZE);
    const float alpha[4] = { 0.0f, 0.0f, 0.0f, 1.0f };
    GLuint buffer = 0u;
    GLenum binding = storage ? GL_SHADER_STORAGE_BUFFER : GL_UNIFORM_BUFFER;
    gl_GenBuffers(1, &buffer);
    gl_BindBuffer(binding, buffer);
    gl_BufferData(binding, sizeof(alpha), alpha, GL_STATIC_DRAW);
    gl_BindBufferBase(binding, 0, buffer);
    if (storage) {
        const float blue = (float)LEVEL / (float)OPAQUE;
        GLuint image = make_texture(GL_R32F, GL_RED, GL_FLOAT, 1, &blue);
        gl_BindImageTexture(0, image, 0, GL_FALSE, 0, GL_READ_ONLY, GL_R32F);
    }
    const uint8_t red[4] = { LEVEL, 0u, 0u, 0u };
    make_texture(GL_RGBA8, GL_RGBA, GL_UNSIGNED_BYTE, 1, red);
}

static bool draws(const char *const names[ROLE_COUNT], bool storage) {
    const uint32_t errors_before = wink_waffle_webgpu_error_count();
    GLuint program = link_names(names, storage);
    gl_Clear(GL_COLOR_BUFFER_BIT);
    gl_UseProgram(program);
    gl_DrawArrays(GL_TRIANGLES, 0, FULL_SCREEN_TRIANGLE_VERTICES);
    uint8_t got[4] = { 0u, 0u, 0u, 0u };
    gl_ReadPixels(1, 1, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, got);
    gl_UseProgram(0u);
    gl_DeleteProgram(program);
    const int want[4] = { LEVEL, LEVEL, storage ? LEVEL : 0, OPAQUE };
    /* WebGPU refuses a batch whole, its clear too, so the pixel alone can be an earlier draw's. */
    const uint32_t errors = wink_waffle_webgpu_error_count() - errors_before;
    bool right = program != 0u && errors == 0u;
    for (int c = 0; c < 4; ++c) right = right && abs((int)got[c] - want[c]) <= TOLERANCE;
    if (!right) {
        fprintf(
            stderr,
            "WINK_WGSL_NAMES_TEST_FAIL texture %s, varying %s, block %s, member %s, image %s: %s, drew %u,%u,%u,%u "
            "with %u WebGPU errors\n",
            names[ROLE_TEXTURE],
            names[ROLE_VARYING],
            names[ROLE_BLOCK],
            names[ROLE_MEMBER],
            names[ROLE_IMAGE],
            program != 0u ? "linked" : "did not link",
            got[0],
            got[1],
            got[2],
            got[3],
            (unsigned)errors
        );
    }
    return right;
}

static bool dispatches(const char *name, GLuint result) {
    const GLuint zeros[2] = { 0u, 0u };
    const uint32_t errors_before = wink_waffle_webgpu_error_count();
    GLuint program = link_shared_name(name);
    gl_BindBufferBase(GL_SHADER_STORAGE_BUFFER, 1, result);
    gl_BufferData(GL_SHADER_STORAGE_BUFFER, sizeof(zeros), zeros, GL_DYNAMIC_COPY);
    gl_UseProgram(program);
    gl_DispatchCompute(1, 1, 1);
    gl_MemoryBarrier(GL_BUFFER_UPDATE_BARRIER_BIT);
    GLuint got[2] = { 0u, 0u };
    gl_GetBufferSubData(GL_SHADER_STORAGE_BUFFER, 0, sizeof(got), got);
    gl_UseProgram(0u);
    gl_DeleteProgram(program);
    const uint32_t errors = wink_waffle_webgpu_error_count() - errors_before;
    if (program != 0u && errors == 0u && got[0] == 1u && got[1] == 2u) return true;
    fprintf(
        stderr,
        "WINK_WGSL_NAMES_TEST_FAIL shared %s: %s, stored %u,%u with %u WebGPU errors\n",
        name,
        program != 0u ? "linked" : "did not link",
        (unsigned)got[0],
        (unsigned)got[1],
        (unsigned)errors
    );
    return false;
}

static int count_failed_dispatches(const char *const *words, int count) {
    GLuint result = 0u;
    int failed = 0;
    gl_GenBuffers(1, &result);
    for (int i = 0; i < count; ++i) failed += !dispatches(words[i], result);
    return failed;
}

int main(void) {
    wink_waffle_reset_error_count();
    wink_init_attribs ia;
    wink_init_attribs_default(&ia);
    require(wink_init(&ia) == WINK_OK, "wink_init");
    wink_context_attribs ca;
    wink_context_attribs_default(&ca);
    ca.api = WINK_API_OPENGL_CORE;
    int status = WINK_OK;
    wink_context *ctx = wink_context_create(&ca, &status);
    require(ctx != NULL, "wink_context_create");
    require(wink_make_current(ctx, NULL, NULL) == WINK_OK, "wink_make_current");
    load_gl();
    GLint major = 0;
    GLint minor = 0;
    gl_GetIntegerv(GL_MAJOR_VERSION, &major);
    gl_GetIntegerv(GL_MINOR_VERSION, &minor);
    const bool storage = major * 10 + minor >= STORAGE_GL_VERSION;

    const char *usable[WORD_COUNT];
    int count = 0;
    for (int i = 0; i < WORD_COUNT; ++i)
        if (glsl_allows(k_words[i], storage)) usable[count++] = k_words[i];
    require(count >= USABLE_WORDS_MIN, "GLSL refused most of the words");
    make_resources(storage);
    int failed = 0;
    for (int i = 0; i < count; ++i) {
        const char *names[ROLE_COUNT];
        for (int role = 0; role < ROLE_COUNT; ++role) names[role] = usable[(i + role) % count];
        failed += !draws(names, storage);
    }
    if (storage) failed += count_failed_dispatches(usable, count);
    const uint32_t errors = wink_waffle_webgpu_error_count();
    const GLenum gl_error = gl_GetError();
    printf(
        "%s words=%d gl=%d.%d failed=%d webgpu_errors=%u gl_error=0x%x\n",
        failed || errors || gl_error ? "WINK_WGSL_NAMES_TEST_FAIL" : "WINK_WGSL_NAMES_TEST_OK",
        count,
        (int)major,
        (int)minor,
        failed,
        (unsigned)errors,
        (unsigned)gl_error
    );
    wink_make_current(NULL, NULL, NULL);
    wink_context_destroy(ctx);
    wink_shutdown();
    return failed || errors || gl_error ? 1 : 0;
}
