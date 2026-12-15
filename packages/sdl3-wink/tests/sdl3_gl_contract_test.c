/* SPDX-License-Identifier: MIT */
/*
 * Real wasm32-wasip1 SDL3 Wayland + Wink OpenGL contract test linked against
 * libSDL3.a + libwink.a + libwink_tint.a + libwaffle-webgpu.a and executed in
 * Chromium SwiftShader.
 *
 * Verifies:
 *  - P2 #3: Honest swap interval reporting (only 0 accepted; 1 and -1 rejected
 *           with SDL_SetError while leaving SDL_GL_GetSwapInterval() == 0).
 *  - P2 #1: Opt-in context sharing (SDL_GL_SHARE_WITH_CURRENT_CONTEXT == 0
 *           isolates GL object namespaces; == 1 shares objects and keeps them
 *           alive after the creator window/context closes).
 *  - P1 #3: Lost-device detach while a context is current -> SDL_GL_DestroyContext
 *           clears BOTH SDL_GL_GetCurrentContext() and wink_get_current_context() ->
 *           SDL_GL_UnloadLibrary -> full reinit renders and swaps cleanly.
 *  - P1 #5: Closed clipboard reader (wl_data_source.send with a pipe whose read end
 *           is closed) -> WritePipe drains SIGPIPE via real runtime_proc.sigtimedwait,
 *           process survives with zero pending SIGPIPE and exact original signal mask,
 *           and subsequent GL rendering + live clipboard transfer succeed.
 */
#define _POSIX_C_SOURCE 200809L

#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <SDL3/SDL.h>
#include <SDL3/SDL_opengl.h>
#include <webgpu/webgpu.h>
#include <wink.h>
#include <wink_waffle.h>

enum {
    TEST_WIN_W = 160,
    TEST_WIN_H = 120,
    TEST_WATCH_RESIZE_W = 224,
    TEST_WATCH_RESIZE_H = 168,
    TEST_GL_MAJOR = 3,
    TEST_GL_MINOR = 2,
    TEST_LOSS_POLL_MAX = 1000,
    TEST_LOSS_POLL_NS = 5000000L,
    TEST_EVENT_POLL_NS = 5000000L,
#ifdef _NSIG
    TEST_SIGNAL_LIMIT = _NSIG
#else
    TEST_SIGNAL_LIMIT = 32
#endif
};

static const char TEST_CLIPBOARD_PAYLOAD[] = "waffle-clipboard-payload";

#define CHECK(cond, msg)                                                                   \
    do {                                                                                   \
        if (!(cond)) {                                                                     \
            fprintf(stderr, "SDL3_CONTRACT_FAIL [%s:%d]: %s (sdl='%s')\n",                 \
                    __FILE__, __LINE__, (msg), SDL_GetError());                            \
            exit(1);                                                                       \
        }                                                                                  \
    } while (0)

typedef struct ContractGl {
    void (APIENTRY *ClearColor)(GLfloat, GLfloat, GLfloat, GLfloat);
    void (APIENTRY *Clear)(GLbitfield);
    void (APIENTRY *Viewport)(GLint, GLint, GLsizei, GLsizei);
    void (APIENTRY *GenTextures)(GLsizei, GLuint *);
    void (APIENTRY *BindTexture)(GLenum, GLuint);
    void (APIENTRY *TexImage2D)(GLenum, GLint, GLint, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *);
    void (APIENTRY *DeleteTextures)(GLsizei, const GLuint *);
    GLboolean (APIENTRY *IsTexture)(GLuint);
} ContractGl;

static ContractGl g_gl;

#define LOAD_PROC(field, sym)                                                              \
    do {                                                                                   \
        SDL_FunctionPointer fp_ = SDL_GL_GetProcAddress(sym);                              \
        CHECK(fp_ != NULL, "Missing GL proc: " sym);                                       \
        memcpy(&g_gl.field, &fp_, sizeof(fp_));                                            \
    } while (0)

static void load_contract_gl(void)
{
    LOAD_PROC(ClearColor, "glClearColor");
    LOAD_PROC(Clear, "glClear");
    LOAD_PROC(Viewport, "glViewport");
    LOAD_PROC(GenTextures, "glGenTextures");
    LOAD_PROC(BindTexture, "glBindTexture");
    LOAD_PROC(TexImage2D, "glTexImage2D");
    LOAD_PROC(DeleteTextures, "glDeleteTextures");
    LOAD_PROC(IsTexture, "glIsTexture");
}

static void configure_gl_attrs(void)
{
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_PROFILE_MASK, SDL_GL_CONTEXT_PROFILE_CORE);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MAJOR_VERSION, TEST_GL_MAJOR);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MINOR_VERSION, TEST_GL_MINOR);
    SDL_GL_SetAttribute(SDL_GL_DOUBLEBUFFER, 1);
    SDL_GL_SetAttribute(SDL_GL_ALPHA_SIZE, 8);
    SDL_GL_SetAttribute(SDL_GL_DEPTH_SIZE, 24);
    SDL_GL_SetAttribute(SDL_GL_STENCIL_SIZE, 8);
}

static void create_window_and_ctx(
    const char *title,
    bool share_current,
    SDL_Window **out_win,
    SDL_GLContext *out_ctx
)
{
    SDL_GL_SetAttribute(SDL_GL_SHARE_WITH_CURRENT_CONTEXT, share_current ? 1 : 0);
    SDL_Window *win = SDL_CreateWindow(
        title,
        TEST_WIN_W,
        TEST_WIN_H,
        SDL_WINDOW_OPENGL | SDL_WINDOW_RESIZABLE
    );
    CHECK(win != NULL, "SDL_CreateWindow failed");
    SDL_GLContext ctx = SDL_GL_CreateContext(win);
    CHECK(ctx != NULL, "SDL_GL_CreateContext failed");
    *out_win = win;
    *out_ctx = ctx;
}

static void test_honest_swap_interval(void)
{
    int interval = -99;
    CHECK(SDL_GL_GetSwapInterval(&interval), "SDL_GL_GetSwapInterval failed");
    CHECK(interval == 0, "Expected initial swap interval == 0");

    CHECK(SDL_GL_SetSwapInterval(0), "SDL_GL_SetSwapInterval(0) must succeed");
    CHECK(SDL_GL_GetSwapInterval(&interval) && interval == 0, "Expected swap interval 0 after set(0)");

    SDL_ClearError();
    CHECK(!SDL_GL_SetSwapInterval(1), "SDL_GL_SetSwapInterval(1) must be rejected");
    CHECK(SDL_GetError()[0] != '\0', "Expected SDL error message after rejecting interval 1");
    CHECK(SDL_GL_GetSwapInterval(&interval) && interval == 0, "Interval must remain 0 after rejected 1");

    SDL_ClearError();
    CHECK(!SDL_GL_SetSwapInterval(-1), "SDL_GL_SetSwapInterval(-1) must be rejected");
    CHECK(SDL_GetError()[0] != '\0', "Expected SDL error message after rejecting interval -1");
    CHECK(SDL_GL_GetSwapInterval(&interval) && interval == 0, "Interval must remain 0 after rejected -1");
}

static GLuint create_probe_texture(void)
{
    static const uint8_t px[4] = { 220u, 40u, 60u, 255u };
    GLuint tex = 0u;
    g_gl.GenTextures(1, &tex);
    CHECK(tex != 0u, "glGenTextures returned 0");
    g_gl.BindTexture(GL_TEXTURE_2D, tex);
    g_gl.TexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, px);
    g_gl.BindTexture(GL_TEXTURE_2D, 0u);
    CHECK(g_gl.IsTexture(tex) == GL_TRUE, "Probe texture must be valid in creator context");
    return tex;
}

static void trigger_real_device_loss(void)
{
    WGPUDevice dev = (WGPUDevice)wink_webgpu_device();
    WGPUInstance inst = (WGPUInstance)wink_waffle_webgpu_instance();
    CHECK(dev != NULL && inst != NULL, "Missing Wink WebGPU device/instance before loss");
    wgpuDeviceDestroy(dev);

    struct timespec pause = { 0, TEST_LOSS_POLL_NS };
    for (int i = 0; i < TEST_LOSS_POLL_MAX && wink_device_lost() == 0; ++i) {
        wgpuInstanceProcessEvents(inst);
        if (wink_device_lost() != 0) break;
        nanosleep(&pause, NULL);
    }
    CHECK(wink_device_lost() != 0, "Expected wink_device_lost() != 0 after wgpuDeviceDestroy");
}

static void pump_until_key(SDL_Window *win, SDL_Keycode key)
{
    SDL_WindowID target_id = SDL_GetWindowID(win);
    struct timespec pause = { 0, TEST_EVENT_POLL_NS };
    for (;;) {
        SDL_PumpEvents();
        SDL_Event ev;
        while (SDL_PollEvent(&ev)) {
            if (ev.type == SDL_EVENT_KEY_DOWN && ev.key.windowID == target_id && ev.key.key == key) {
                return;
            }
            CHECK(ev.type != SDL_EVENT_QUIT, "Unexpected SDL_EVENT_QUIT while waiting for key");
        }
        nanosleep(&pause, NULL);
    }
}

static void assert_sigset_equal(const sigset_t *actual, const sigset_t *expected)
{
    for (int sig = 1; sig < TEST_SIGNAL_LIMIT; ++sig) {
        int actual_member = sigismember(actual, sig);
        int expected_member = sigismember(expected, sig);
        CHECK(
            actual_member == expected_member,
            "Signal mask drifted after closed clipboard reader write"
        );
    }
}

static void test_closed_clipboard_reader(SDL_Window *win)
{
    sigset_t saved_mask;
    sigset_t initial_mask;
    sigset_t after_mask;
    sigset_t pending;

    void (*saved_sigpipe)(int) = signal(SIGPIPE, SIG_DFL);
    CHECK(saved_sigpipe != SIG_ERR, "signal(SIGPIPE, SIG_DFL) failed");

    CHECK(sigprocmask(SIG_SETMASK, NULL, &saved_mask) == 0, "sigprocmask(save) failed");
    CHECK(sigemptyset(&initial_mask) == 0, "sigemptyset(initial_mask) failed");
    CHECK(sigaddset(&initial_mask, SIGUSR1) == 0, "sigaddset(SIGUSR1) failed");
    CHECK(
        sigprocmask(SIG_SETMASK, &initial_mask, NULL) == 0,
        "sigprocmask(install initial_mask) failed"
    );

    CHECK(SDL_SetClipboardText(TEST_CLIPBOARD_PAYLOAD), "SDL_SetClipboardText failed");
    SDL_ClearError();
    pump_until_key(win, SDLK_SPACE);
    SDL_PumpEvents();

    CHECK(
        strstr(SDL_GetError(), "Pipe ") == NULL,
        "Expected closed clipboard WritePipe to reach write(EPIPE), not poll error/timeout"
    );
    CHECK(sigpending(&pending) == 0, "sigpending failed after closed clipboard write");
    CHECK(
        sigismember(&pending, SIGPIPE) == 0,
        "SIGPIPE remained pending after closed clipboard reader write"
    );

    CHECK(sigprocmask(SIG_SETMASK, NULL, &after_mask) == 0, "sigprocmask(query after) failed");
    CHECK(
        sigismember(&after_mask, SIGUSR1) == 1,
        "SIGUSR1 must remain blocked after closed clipboard reader write"
    );
    CHECK(
        sigismember(&after_mask, SIGPIPE) == 0,
        "SIGPIPE must remain unblocked after closed clipboard reader write"
    );
    assert_sigset_equal(&after_mask, &initial_mask);

    CHECK(sigprocmask(SIG_SETMASK, &saved_mask, NULL) == 0, "sigprocmask(restore) failed");
    CHECK(signal(SIGPIPE, saved_sigpipe) != SIG_ERR, "signal(SIGPIPE, restore) failed");

    g_gl.ClearColor(0.85f, 0.35f, 0.15f, 1.0f);
    g_gl.Clear(GL_COLOR_BUFFER_BIT);
    CHECK(
        SDL_GL_SwapWindow(win),
        "SDL_GL_SwapWindow(win_c) failed after closed clipboard reader write"
    );
    pump_until_key(win, SDLK_R);
}

typedef struct WatchResizeState {
    SDL_Window *window;
    SDL_GLContext ctx;
    SDL_WindowID window_id;
    int expected_w;
    int expected_h;
    bool drawn;
} WatchResizeState;

static bool SDLCALL watch_only_resize_cb(void *userdata, SDL_Event *event)
{
    WatchResizeState *state = (WatchResizeState *)userdata;
    if (state == NULL || event == NULL || state->drawn) {
        return true;
    }
    if (event->type != SDL_EVENT_WINDOW_RESIZED &&
        event->type != SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED) {
        return true;
    }
    if (event->window.windowID != state->window_id) {
        return true;
    }
    int lw = 0;
    int lh = 0;
    int pw = 0;
    int ph = 0;
    SDL_GetWindowSize(state->window, &lw, &lh);
    SDL_GetWindowSizeInPixels(state->window, &pw, &ph);
    if (lw != state->expected_w || lh != state->expected_h) {
        return true;
    }
    CHECK(
        pw == state->expected_w && ph == state->expected_h,
        "SDL_GetWindowSizeInPixels inside resize watch did not match resized dimensions"
    );
    CHECK(
        SDL_GL_MakeCurrent(state->window, state->ctx),
        "SDL_GL_MakeCurrent inside resize watch failed"
    );
    g_gl.Viewport(0, 0, pw, ph);
    /* Distinct magenta watch-only frame; main-loop rendering stays paused until browser sees it. */
    g_gl.ClearColor(0.95f, 0.10f, 0.90f, 1.0f);
    g_gl.Clear(GL_COLOR_BUFFER_BIT);
    CHECK(
        SDL_GL_SwapWindow(state->window),
        "SDL_GL_SwapWindow inside resize watch failed"
    );
    state->drawn = true;
    return true;
}

static void test_resize_watch_only_frame(SDL_Window *win, SDL_GLContext ctx)
{
    WatchResizeState state;
    memset(&state, 0, sizeof(state));
    state.window = win;
    state.ctx = ctx;
    state.window_id = SDL_GetWindowID(win);
    state.expected_w = TEST_WATCH_RESIZE_W;
    state.expected_h = TEST_WATCH_RESIZE_H;

    CHECK(SDL_AddEventWatch(watch_only_resize_cb, &state), "SDL_AddEventWatch failed");
    /* Swap one pre-resize barrier frame so the compositor knows the watch is installed
       and main-loop rendering is now paused. */
    g_gl.ClearColor(0.10f, 0.30f, 0.35f, 1.0f);
    g_gl.Clear(GL_COLOR_BUFFER_BIT);
    CHECK(SDL_GL_SwapWindow(win), "Pre-resize watch barrier swap failed");

    pump_until_key(win, SDLK_N);
    SDL_RemoveEventWatch(watch_only_resize_cb, &state);
    CHECK(state.drawn, "Resize event watch never presented the watch-only frame");
}

static void pump_until_close(SDL_Window *win)
{
    SDL_WindowID target_id = SDL_GetWindowID(win);
    SDL_Event ev;
    while (SDL_WaitEvent(&ev)) {
        if (ev.type == SDL_EVENT_QUIT) {
            return;
        }
        if (ev.type == SDL_EVENT_WINDOW_CLOSE_REQUESTED && ev.window.windowID == target_id) {
            return;
        }
    }
    CHECK(false, "SDL_WaitEvent failed while waiting for window close");
}

int main(void)
{
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();

    CHECK(SDL_Init(SDL_INIT_VIDEO), "SDL_Init failed");
    CHECK(SDL_GL_LoadLibrary(NULL), "SDL_GL_LoadLibrary failed");
    configure_gl_attrs();

    /* 1. Create Window A (group 1) and verify honest swap interval reporting. */
    SDL_Window *win_a = NULL;
    SDL_GLContext ctx_a = NULL;
    create_window_and_ctx("Contract Win A", false, &win_a, &ctx_a);
    load_contract_gl();
    test_honest_swap_interval();
    GLuint tex_a = create_probe_texture();

    /* 2. Create Window B with SHARE_WITH_CURRENT_CONTEXT == 0: must be isolated from Win A. */
    SDL_Window *win_b = NULL;
    SDL_GLContext ctx_b = NULL;
    create_window_and_ctx("Contract Win B", false, &win_b, &ctx_b);
    CHECK(
        g_gl.IsTexture(tex_a) == GL_FALSE,
        "Independent context (SHARE_WITH_CURRENT_CONTEXT=0) must not see Win A's texture"
    );
    g_gl.DeleteTextures(1, &tex_a);
    CHECK(SDL_GL_DestroyContext(ctx_b), "Destroy ctx_b failed");
    SDL_DestroyWindow(win_b);

    CHECK(SDL_GL_MakeCurrent(win_a, ctx_a), "MakeCurrent(win_a) after isolated ctx_b failed");
    CHECK(
        g_gl.IsTexture(tex_a) == GL_TRUE,
        "Win A's texture must remain valid after isolated ctx_b attempted delete"
    );

    /* 3. Create Window C with SHARE_WITH_CURRENT_CONTEXT == 1: shares tex_a and survives Win A close. */
    SDL_Window *win_c = NULL;
    SDL_GLContext ctx_c = NULL;
    create_window_and_ctx("Contract Win C", true, &win_c, &ctx_c);
    CHECK(
        g_gl.IsTexture(tex_a) == GL_TRUE,
        "Shared context (SHARE_WITH_CURRENT_CONTEXT=1) must see Win A's texture"
    );

    CHECK(SDL_GL_DestroyContext(ctx_a), "Destroy ctx_a failed");
    SDL_DestroyWindow(win_a);

    CHECK(SDL_GL_MakeCurrent(win_c, ctx_c), "MakeCurrent(win_c) after closing Win A failed");
    CHECK(
        g_gl.IsTexture(tex_a) == GL_TRUE,
        "Shared texture must survive after creator Win A/ctx_a closed"
    );
    g_gl.ClearColor(0.20f, 0.55f, 0.90f, 1.0f);
    g_gl.Clear(GL_COLOR_BUFFER_BIT);
    CHECK(SDL_GL_SwapWindow(win_c), "SwapWindow(win_c) after closing Win A failed");
    test_closed_clipboard_reader(win_c);
    test_resize_watch_only_frame(win_c, ctx_c);

    /* 4. Device loss while ctx_c is current -> DestroyContext -> UnloadLibrary -> full reinit. */
    CHECK(SDL_GL_GetCurrentContext() == ctx_c, "Expected ctx_c current before device loss");
    CHECK(wink_get_current_context() != NULL, "Expected Wink current context before device loss");
    trigger_real_device_loss();

    CHECK(SDL_GL_DestroyContext(ctx_c), "SDL_GL_DestroyContext(ctx_c) must succeed after device loss");
    CHECK(
        SDL_GL_GetCurrentContext() == NULL,
        "SDL_GL_GetCurrentContext() must be NULL after destroying lost current context"
    );
    CHECK(
        wink_get_current_context() == NULL,
        "wink_get_current_context() must be NULL after destroying lost current context"
    );
    CHECK(
        wink_get_current_surface() == NULL,
        "wink_get_current_surface() must be NULL after destroying lost current context"
    );
    SDL_DestroyWindow(win_c);
    SDL_GL_UnloadLibrary();
    CHECK(wink_device_lost() == 0, "wink_device_lost() must reset after SDL_GL_UnloadLibrary()");

    /* 5. Full reinit on replacement WebGPU device must render and present cleanly. */
    CHECK(SDL_GL_LoadLibrary(NULL), "SDL_GL_LoadLibrary reinit failed");
    configure_gl_attrs();
    SDL_Window *win_d = NULL;
    SDL_GLContext ctx_d = NULL;
    create_window_and_ctx("Contract Win D Reinit", false, &win_d, &ctx_d);
    CHECK(SDL_GL_GetCurrentContext() == ctx_d, "Expected ctx_d current after reinit");
    CHECK(wink_get_current_context() != NULL, "Expected Wink context current after reinit");
    g_gl.ClearColor(0.15f, 0.90f, 0.25f, 1.0f);
    g_gl.Clear(GL_COLOR_BUFFER_BIT);
    CHECK(SDL_GL_SwapWindow(win_d), "SDL_GL_SwapWindow(win_d) after reinit failed");

    pump_until_close(win_d);

    CHECK(SDL_GL_DestroyContext(ctx_d), "Destroy ctx_d failed");
    SDL_DestroyWindow(win_d);
    SDL_GL_UnloadLibrary();
    SDL_Quit();

    printf(
        "SDL3_CONTRACT_OK swap_interval=1 share_isolation=1 share_survival=1 clipboard_closed_reader=1 resize_watch_only_frame=1 device_loss_reinit=1\n"
    );
    fflush(stdout);
    return 0;
}
