/* SPDX-License-Identifier: MIT */
/*
 * Swaps a number of red frames and then a blue one, and draws nothing more:
 *
 *   wink-last-frame-test <swap interval> <frames>
 *
 * Whatever the interval and whether or not the page shows any frames meanwhile, each swap has
 * to return, and a window that is still there has to end up blue.
 */
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "wink.h"
#include "wink_waffle.h"
#include "../demos/wink_wayland_common.h"

enum {
    LAST_FRAME_WIN_DIM = 64u,
    LAST_FRAME_GL_MAJOR = 3,
    GL_COLOR_BUFFER_BIT_VAL = 0x00004000u
};

#define LAST_FRAME_CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "LAST_FRAME_FAIL [line %d]: %s\n", __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

typedef void (*ClearColorFn)(float, float, float, float);
typedef void (*ClearFn)(unsigned int);

static wink_surface *create_surface(const WinkWaylandWindow *win) {
    WinkWaffleSurfaceDesc desc = {
        .kind = WINK_WAFFLE_SURFACE_WAYLAND,
        .wl_display = win->display,
        .wl_surface = win->wl_surface,
    };
    wink_surface_attribs sa;
    wink_surface_attribs_default(&sa);
    sa.width = (int32_t)win->width;
    sa.height = (int32_t)win->height;
    sa.opaque = 1u;
    sa.native_layer = &desc;
    int status = WINK_OK;
    wink_surface *surface = wink_surface_create(&sa, &status);
    LAST_FRAME_CHECK(surface != NULL && status == WINK_OK, "wink_surface_create");
    return surface;
}

static wink_context *create_context(void) {
    wink_context_attribs ca;
    wink_context_attribs_default(&ca);
    ca.api = WINK_API_OPENGL_ES;
    ca.major = LAST_FRAME_GL_MAJOR;
    ca.minor = 0;
    int status = WINK_OK;
    wink_context *ctx = wink_context_create(&ca, &status);
    LAST_FRAME_CHECK(ctx != NULL && status == WINK_OK, "wink_context_create");
    return ctx;
}

int main(int argc, char **argv) {
    LAST_FRAME_CHECK(argc == 3, "usage: wink-last-frame-test <swap interval> <frames>");
    const int interval = atoi(argv[1]);
    const int frames = atoi(argv[2]);
    LAST_FRAME_CHECK(frames > 0, "frames");

    WinkWaylandWindow win;
    LAST_FRAME_CHECK(
        wink_wl_window_open(&win, "Last frame", LAST_FRAME_WIN_DIM, LAST_FRAME_WIN_DIM), "window"
    );
    wink_init_attribs ia;
    wink_init_attribs_default(&ia);
    LAST_FRAME_CHECK(wink_init(&ia) == WINK_OK, "wink_init");
    wink_surface *surface = create_surface(&win);
    wink_context *ctx = create_context();
    LAST_FRAME_CHECK(wink_make_current(ctx, surface, surface) == WINK_OK, "wink_make_current");
    LAST_FRAME_CHECK(wink_swap_interval(surface, interval) == WINK_OK, "wink_swap_interval");
    const ClearColorFn clear_color = (ClearColorFn)wink_get_proc_address("glClearColor");
    const ClearFn clear = (ClearFn)wink_get_proc_address("glClear");
    LAST_FRAME_CHECK(clear_color != NULL && clear != NULL, "GL functions");

    /* No Wayland event is handled in between: a swap may not depend on the program for that. */
    for (int frame = 1; frame < frames; ++frame) {
        clear_color(1.0f, 0.0f, 0.0f, 1.0f);
        clear(GL_COLOR_BUFFER_BIT_VAL);
        LAST_FRAME_CHECK(wink_swap_buffers(surface) == WINK_OK, "swap of a red frame");
    }
    clear_color(0.0f, 0.0f, 1.0f, 1.0f);
    clear(GL_COLOR_BUFFER_BIT_VAL);
    printf("LAST_SWAP\n");
    fflush(stdout);
    const int status = wink_swap_buffers(surface);
    printf("LAST_SWAP_RETURNED %s\n", wink_status_string(status));
    fflush(stdout);

    /* wl_display_dispatch flushes outgoing requests. Stay idle until the browser has checked
       the window, or it could mistake a later flush for a successful swap. */
    LAST_FRAME_CHECK(getchar() == '\n', "wait for display check");
    while (!win.closed) {
        LAST_FRAME_CHECK(wink_wl_window_wait_event(&win), "wl_display_dispatch");
    }
    wink_make_current(NULL, NULL, NULL);
    wink_context_destroy(ctx);
    wink_surface_destroy(surface);
    wink_shutdown();
    wink_wl_window_close(&win);
    printf("LAST_FRAME_CLOSED webgpu_errors=%" PRIu32 "\n", wink_waffle_webgpu_error_count());
    return 0;
}
