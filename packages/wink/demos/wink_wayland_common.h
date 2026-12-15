/* SPDX-License-Identifier: MIT */
#ifndef WINK_WAYLAND_COMMON_H
#define WINK_WAYLAND_COMMON_H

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
    WINK_WL_XDG_WM_BASE_VERSION = 1u
};

typedef struct WinkWaylandWindow {
    struct wl_display *display;
    struct wl_registry *registry;
    struct wl_compositor *compositor;
    struct xdg_wm_base *wm_base;
    struct wl_surface *wl_surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *xdg_toplevel;
    uint32_t width;
    uint32_t height;
    uint32_t pending_width;
    uint32_t pending_height;
    bool configured;
    bool resized;
    bool pinged;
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

static void wink_wl_window_close(WinkWaylandWindow *win) {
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

#endif /* WINK_WAYLAND_COMMON_H */
