/* SPDX-License-Identifier: MIT */
#ifndef WINK_WAYLAND_COMMON_H
#define WINK_WAYLAND_COMMON_H

#include <errno.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"
#include "waffle_webgpu_wayland.h"

enum {
    WINK_WL_COMPOSITOR_MAX_VERSION = 4u,
    WINK_WL_XDG_WM_BASE_VERSION = 1u,
    WINK_WL_MAX_DRAIN_ITERS = 64u
};

typedef struct WinkWaylandWindow {
    struct wl_display *display;
    struct wl_registry *registry;
    struct wl_compositor *compositor;
    struct xdg_wm_base *wm_base;
    struct wl_surface *wl_surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *xdg_toplevel;
    struct wl_callback *frame_cb;
    uint32_t width;
    uint32_t height;
    uint32_t pending_width;
    uint32_t pending_height;
    bool configured;
    bool resized;
    bool pinged;
    bool frame_ready;
    bool closed;
} WinkWaylandWindow;

static void wink_wl_registry_global(
    void *data,
    struct wl_registry *registry,
    uint32_t name,
    const char *interface,
    uint32_t version
) {
    WinkWaylandWindow *win = (WinkWaylandWindow *)data;
    if (strcmp(interface, wl_compositor_interface.name) == 0) {
        uint32_t bind_ver = (version >= WINK_WL_COMPOSITOR_MAX_VERSION)
            ? WINK_WL_COMPOSITOR_MAX_VERSION
            : version;
        win->compositor = (struct wl_compositor *)wl_registry_bind(
            registry, name, &wl_compositor_interface, bind_ver
        );
        return;
    }
    if (strcmp(interface, xdg_wm_base_interface.name) == 0) {
        win->wm_base = (struct xdg_wm_base *)wl_registry_bind(
            registry, name, &xdg_wm_base_interface, WINK_WL_XDG_WM_BASE_VERSION
        );
    }
}

static void wink_wl_registry_remove(void *data, struct wl_registry *registry, uint32_t name) {
    (void)data;
    (void)registry;
    (void)name;
}

static const struct wl_registry_listener k_wink_wl_registry_listener = {
    .global = wink_wl_registry_global,
    .global_remove = wink_wl_registry_remove,
};

static void wink_wl_wm_base_ping(void *data, struct xdg_wm_base *wm_base, uint32_t serial) {
    WinkWaylandWindow *win = (WinkWaylandWindow *)data;
    xdg_wm_base_pong(wm_base, serial);
    win->pinged = true;
}

static const struct xdg_wm_base_listener k_wink_wl_wm_base_listener = {
    .ping = wink_wl_wm_base_ping,
};

static void wink_wl_toplevel_configure(
    void *data,
    struct xdg_toplevel *toplevel,
    int32_t width,
    int32_t height,
    struct wl_array *states
) {
    (void)toplevel;
    (void)states;
    WinkWaylandWindow *win = (WinkWaylandWindow *)data;
    win->pending_width = (width > 0) ? (uint32_t)width : 0u;
    win->pending_height = (height > 0) ? (uint32_t)height : 0u;
}

static void wink_wl_toplevel_close(void *data, struct xdg_toplevel *toplevel) {
    (void)toplevel;
    ((WinkWaylandWindow *)data)->closed = true;
}

static const struct xdg_toplevel_listener k_wink_wl_toplevel_listener = {
    .configure = wink_wl_toplevel_configure,
    .close = wink_wl_toplevel_close,
};

static void wink_wl_xdg_surface_configure(
    void *data,
    struct xdg_surface *xdg_surface,
    uint32_t serial
) {
    WinkWaylandWindow *win = (WinkWaylandWindow *)data;
    xdg_surface_ack_configure(xdg_surface, serial);
    /* Initial 0x0 configure retains the client's requested positive dimensions. */
    uint32_t next_w = (win->pending_width > 0u) ? win->pending_width : win->width;
    uint32_t next_h = (win->pending_height > 0u) ? win->pending_height : win->height;
    if (win->configured && (next_w != win->width || next_h != win->height)) {
        win->resized = true;
    }
    win->width = next_w;
    win->height = next_h;
    win->configured = true;
}

static const struct xdg_surface_listener k_wink_wl_xdg_surface_listener = {
    .configure = wink_wl_xdg_surface_configure,
};

static inline void wink_wl_window_cancel_frame(WinkWaylandWindow *win) {
    if (win->frame_cb == NULL) return;
    wl_callback_destroy(win->frame_cb);
    win->frame_cb = NULL;
}

static inline void wink_wl_frame_done(void *data, struct wl_callback *cb, uint32_t callback_time) {
    (void)callback_time;
    WinkWaylandWindow *win = (WinkWaylandWindow *)data;
    if (win->frame_cb == cb) {
        win->frame_cb = NULL;
        win->frame_ready = true;
    }
    wl_callback_destroy(cb);
}

static inline bool wink_wl_window_request_frame(WinkWaylandWindow *win) {
    static const struct wl_callback_listener k_frame_listener = {
        .done = wink_wl_frame_done,
    };
    if (win->wl_surface == NULL) return false;
    wink_wl_window_cancel_frame(win);
    win->frame_cb = wl_surface_frame(win->wl_surface);
    if (win->frame_cb == NULL) return false;
    wl_callback_add_listener(win->frame_cb, &k_frame_listener, win);
    return true;
}

static void wink_wl_window_close(WinkWaylandWindow *win) {
    if (win->frame_cb != NULL) wl_callback_destroy(win->frame_cb);
    if (win->xdg_toplevel != NULL) xdg_toplevel_destroy(win->xdg_toplevel);
    if (win->xdg_surface != NULL) xdg_surface_destroy(win->xdg_surface);
    if (win->wl_surface != NULL) wl_surface_destroy(win->wl_surface);
    if (win->wm_base != NULL) xdg_wm_base_destroy(win->wm_base);
    if (win->compositor != NULL) wl_compositor_destroy(win->compositor);
    if (win->registry != NULL) wl_registry_destroy(win->registry);
    if (win->display != NULL) wl_display_disconnect(win->display);
    memset(win, 0, sizeof(*win));
}

static bool wink_wl_window_fail(WinkWaylandWindow *win) {
    wink_wl_window_close(win);
    return false;
}

static bool wink_wl_window_open(
    WinkWaylandWindow *win,
    const char *title,
    uint32_t initial_width,
    uint32_t initial_height
) {
    memset(win, 0, sizeof(*win));
    if (initial_width == 0u || initial_height == 0u) return false;
    win->width = initial_width;
    win->height = initial_height;
    waffle_wgpu_wayland_init();

    win->display = wl_display_connect(NULL);
    if (win->display == NULL) return false;
    win->registry = wl_display_get_registry(win->display);
    if (win->registry == NULL) return wink_wl_window_fail(win);
    wl_registry_add_listener(win->registry, &k_wink_wl_registry_listener, win);
    if (wl_display_roundtrip(win->display) < 0) return wink_wl_window_fail(win);
    if (win->compositor == NULL || win->wm_base == NULL) return wink_wl_window_fail(win);

    xdg_wm_base_add_listener(win->wm_base, &k_wink_wl_wm_base_listener, win);
    win->wl_surface = wl_compositor_create_surface(win->compositor);
    if (win->wl_surface == NULL) return wink_wl_window_fail(win);
    win->xdg_surface = xdg_wm_base_get_xdg_surface(win->wm_base, win->wl_surface);
    if (win->xdg_surface == NULL) return wink_wl_window_fail(win);
    xdg_surface_add_listener(win->xdg_surface, &k_wink_wl_xdg_surface_listener, win);
    win->xdg_toplevel = xdg_surface_get_toplevel(win->xdg_surface);
    if (win->xdg_toplevel == NULL) return wink_wl_window_fail(win);
    xdg_toplevel_add_listener(win->xdg_toplevel, &k_wink_wl_toplevel_listener, win);
    xdg_toplevel_set_title(win->xdg_toplevel, title);
    wl_surface_commit(win->wl_surface);

    while (!win->configured && !win->closed) {
        if (wl_display_dispatch(win->display) < 0) return wink_wl_window_fail(win);
    }
    if (!win->configured || win->closed) return wink_wl_window_fail(win);
    return true;
}

static bool wink_wl_window_wait_event(WinkWaylandWindow *win) {
    return wl_display_dispatch(win->display) >= 0;
}

static inline int wink_wl_drain_one_batch(WinkWaylandWindow *win, int fd) {
    while (wl_display_prepare_read(win->display) != 0) {
        if (wl_display_dispatch_pending(win->display) < 0) return -1;
    }
    if (wl_display_flush(win->display) < 0 && errno != EAGAIN) {
        wl_display_cancel_read(win->display);
        return -1;
    }
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int ready = poll(&pfd, 1, 0);
    if (ready < 0) {
        wl_display_cancel_read(win->display);
        return (errno == EINTR) ? 1 : -1;
    }
    if (ready == 0 || (pfd.revents & POLLIN) == 0) {
        wl_display_cancel_read(win->display);
        return 0;
    }
    if (wl_display_read_events(win->display) < 0) return -1;
    if (wl_display_dispatch_pending(win->display) < 0) return -1;
    return 1;
}

static inline bool wink_wl_window_drain_events(WinkWaylandWindow *win) {
    if (wl_display_dispatch_pending(win->display) < 0) return false;
    int fd = wl_display_get_fd(win->display);
    if (fd < 0) return true;
    for (uint32_t iter = 0u; iter < WINK_WL_MAX_DRAIN_ITERS && !win->closed; ++iter) {
        int rc = wink_wl_drain_one_batch(win, fd);
        if (rc < 0) return false;
        if (rc == 0) return true;
    }
    return true;
}

#endif /* WINK_WAYLAND_COMMON_H */
