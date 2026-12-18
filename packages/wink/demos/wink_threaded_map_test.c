// SPDX-License-Identifier: MIT
/* The random sequences of wink_map_model.h with a thread for each of the two
 * contexts, which take turns: a map or a write is made by one thread while the
 * driver still has the other's calls to run. */

#include <GL/gl.h>
#include <GL/glext.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "wink.h"
#include "wink_threaded_map_test.h"

/* What the driver has read back of any buffer (gex_wgpu_screen.c). */
extern uint64_t gex_wgpu_readbacks;

static unsigned failures;

static void note(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
}

#define CHECK(cond, ...) do { \
    if (!(cond)) { \
        ++failures; \
        note("FAIL " __VA_ARGS__); \
    } \
} while (0)

#define MAP_GL(X) \
    X(void, AttachShader, (GLuint, GLuint)) \
    X(void, BeginTransformFeedback, (GLenum)) \
    X(void, BindBuffer, (GLenum, GLuint)) \
    X(void, BindBufferBase, (GLenum, GLuint, GLuint)) \
    X(void, BindBufferRange, (GLenum, GLuint, GLuint, GLintptr, GLsizeiptr)) \
    X(void, BindFramebuffer, (GLenum, GLuint)) \
    X(void, BindTexture, (GLenum, GLuint)) \
    X(void, BindVertexArray, (GLuint)) \
    X(void, BufferData, (GLenum, GLsizeiptr, const void *, GLenum)) \
    X(void, BufferStorage, (GLenum, GLsizeiptr, const void *, GLbitfield)) \
    X(void, BufferSubData, (GLenum, GLintptr, GLsizeiptr, const void *)) \
    X(void, Clear, (GLbitfield)) \
    X(void, ClearBufferSubData, \
      (GLenum, GLenum, GLintptr, GLsizeiptr, GLenum, GLenum, const void *)) \
    X(void, ClearBufferuiv, (GLenum, GLint, const GLuint *)) \
    X(GLenum, ClientWaitSync, (GLsync, GLbitfield, GLuint64)) \
    X(void, CompileShader, (GLuint)) \
    X(void, CopyBufferSubData, (GLenum, GLenum, GLintptr, GLintptr, GLsizeiptr)) \
    X(GLuint, CreateProgram, (void)) \
    X(GLuint, CreateShader, (GLenum)) \
    X(void, DeleteBuffers, (GLsizei, const GLuint *)) \
    X(void, DeleteFramebuffers, (GLsizei, const GLuint *)) \
    X(void, DeleteProgram, (GLuint)) \
    X(void, DeleteShader, (GLuint)) \
    X(void, DeleteSync, (GLsync)) \
    X(void, DeleteTextures, (GLsizei, const GLuint *)) \
    X(void, DeleteVertexArrays, (GLsizei, const GLuint *)) \
    X(void, Disable, (GLenum)) \
    X(void, DisableVertexAttribArray, (GLuint)) \
    X(void, DispatchCompute, (GLuint, GLuint, GLuint)) \
    X(void, DrawArrays, (GLenum, GLint, GLsizei)) \
    X(void, DrawElements, (GLenum, GLsizei, GLenum, const void *)) \
    X(void, Enable, (GLenum)) \
    X(void, EnableVertexAttribArray, (GLuint)) \
    X(void, EndTransformFeedback, (void)) \
    X(GLsync, FenceSync, (GLenum, GLbitfield)) \
    X(void, Finish, (void)) \
    X(void, Flush, (void)) \
    X(void, FlushMappedBufferRange, (GLenum, GLintptr, GLsizeiptr)) \
    X(void, FramebufferTexture2D, (GLenum, GLenum, GLenum, GLuint, GLint)) \
    X(void, GenBuffers, (GLsizei, GLuint *)) \
    X(void, GenFramebuffers, (GLsizei, GLuint *)) \
    X(void, GenTextures, (GLsizei, GLuint *)) \
    X(void, GenVertexArrays, (GLsizei, GLuint *)) \
    X(void, GetBufferSubData, (GLenum, GLintptr, GLsizeiptr, void *)) \
    X(GLenum, GetError, (void)) \
    X(void, GetIntegerv, (GLenum, GLint *)) \
    X(void, GetProgramiv, (GLuint, GLenum, GLint *)) \
    X(GLint, GetUniformLocation, (GLuint, const GLchar *)) \
    X(void, InvalidateBufferData, (GLuint)) \
    X(void, LinkProgram, (GLuint)) \
    X(void *, MapBufferRange, (GLenum, GLintptr, GLsizeiptr, GLbitfield)) \
    X(void, MemoryBarrier, (GLbitfield)) \
    X(void, ReadPixels, (GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *)) \
    X(void, ShaderSource, (GLuint, GLsizei, const GLchar *const *, const GLint *)) \
    X(void, TexStorage2D, (GLenum, GLsizei, GLenum, GLsizei, GLsizei)) \
    X(void, TransformFeedbackVaryings, (GLuint, GLsizei, const GLchar *const *, GLenum)) \
    X(void, Uniform4ui, (GLint, GLuint, GLuint, GLuint, GLuint)) \
    X(GLboolean, UnmapBuffer, (GLenum)) \
    X(void, UseProgram, (GLuint)) \
    X(void, VertexAttribIPointer, (GLuint, GLint, GLenum, GLsizei, const void *))

#define DECLARE(ret, name, args) static ret (*p_gl##name) args;
MAP_GL(DECLARE)
#undef DECLARE

static GLuint compile(GLenum type, const char *source) {
    const GLuint shader = p_glCreateShader(type);
    p_glShaderSource(shader, 1, &source, NULL);
    p_glCompileShader(shader);
    return shader;
}

static GLuint link_program(const char *vertex, const char *fragment, const char *label) {
    const GLuint shaders[] = { compile(GL_VERTEX_SHADER, vertex),
                               compile(GL_FRAGMENT_SHADER, fragment) };
    const GLuint program = p_glCreateProgram();
    for (unsigned i = 0u; i < 2u; ++i) {
        p_glAttachShader(program, shaders[i]);
        p_glDeleteShader(shaders[i]);
    }
    p_glLinkProgram(program);
    GLint linked = 0;
    p_glGetProgramiv(program, GL_LINK_STATUS, &linked);
    CHECK(linked, "%s: link", label);
    return program;
}

/* Not the sequences the smoke test runs on one thread. */
#define MAP_MODEL_FIRST_SEED 1001
#define MAP_MODEL_SEEDS 20
#include "wink_map_model.h"

/* The thread the second context is current on, and the operation it is given.
 * The first thread waits for each to be done. */
typedef struct OtherThread {
    struct model_run run;
    wink_surface *surface;
    pthread_mutex_t mu;
    pthread_cond_t cv;
    const struct model_op *op;
    bool ran;
    bool ready;
    bool quits;
} OtherThread;

/* The operation the other thread was given. The model asks its own thread alone
 * about errors. */
static bool run_handed_over(OtherThread *other) {
    const bool ran = model_step_here(&other->run, other->op);
    if (other->op->kind != MODEL_FINISH) {
        return ran;
    }
    struct model *m = &other->run.m;
    const GLenum error = p_glGetError();
    if (error != GL_NO_ERROR && !m->failure[0]) {
        snprintf(m->failure, sizeof(m->failure), "GL error 0x%x in the other context", error);
    }
    return ran;
}

static void *other_thread_fn(void *arg) {
    OtherThread *other = (OtherThread *)arg;
    struct model_context *context = &other->run.contexts[1];
    CHECK(wink_make_current(context->ctx, other->surface, other->surface) == WINK_OK,
          "threaded map model: make the other context current");
    *context = model_context(context->ctx);
    p_glFinish();
    CHECK(p_glGetError() == GL_NO_ERROR, "threaded map model: an error before the first sequence");
    pthread_mutex_lock(&other->mu);
    other->ready = true;
    pthread_cond_broadcast(&other->cv);
    while (!other->quits) {
        if (!other->op) {
            pthread_cond_wait(&other->cv, &other->mu);
            continue;
        }
        other->ran = run_handed_over(other);
        other->op = NULL;
        pthread_cond_broadcast(&other->cv);
    }
    pthread_mutex_unlock(&other->mu);
    model_context_end(context);
    wink_make_current(NULL, NULL, NULL);
    return NULL;
}

static bool hand_over(struct model_run *run, const struct model_op *op) {
    OtherThread *other = (OtherThread *)((char *)run - offsetof(OtherThread, run));
    pthread_mutex_lock(&other->mu);
    other->op = op;
    pthread_cond_broadcast(&other->cv);
    while (other->op) {
        pthread_cond_wait(&other->cv, &other->mu);
    }
    const bool ran = other->ran;
    pthread_mutex_unlock(&other->mu);
    return ran;
}

bool run_threaded_map_model(wink_context *mine, wink_context *others, wink_surface *offscreen) {
#define LOAD(ret, name, args) \
    p_gl##name = (ret (*) args)wink_get_proc_address("gl" #name); \
    CHECK(p_gl##name, "no gl" #name);
    MAP_GL(LOAD)
#undef LOAD
    if (failures) {
        return false;
    }
    static OtherThread other = { .mu = PTHREAD_MUTEX_INITIALIZER, .cv = PTHREAD_COND_INITIALIZER };
    other.surface = offscreen;
    other.run.hand_over = hand_over;
    other.run.contexts[1].ctx = others;
    pthread_t thread;
    if (pthread_create(&thread, NULL, other_thread_fn, &other) != 0) {
        note("FAIL threaded map model: pthread_create");
        return false;
    }
    pthread_mutex_lock(&other.mu);
    while (!other.ready) {
        pthread_cond_wait(&other.cv, &other.mu);
    }
    pthread_mutex_unlock(&other.mu);
    other.run.contexts[0] = model_context(mine);
    model_seeds(&other.run);
    pthread_mutex_lock(&other.mu);
    other.quits = true;
    pthread_cond_broadcast(&other.cv);
    pthread_mutex_unlock(&other.mu);
    pthread_join(thread, NULL);
    model_context_end(&other.run.contexts[0]);
    return failures == 0u;
}
