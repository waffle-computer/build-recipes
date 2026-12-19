#define _GNU_SOURCE 1
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <wayland-client.h>
#include "waffle-webgpu-v1-client-protocol.h"
#include "waffle_webgpu_wayland.h"

#define CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "WL_EAGAIN_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

/* Minimal libwayland stub to deterministically drive src/wayland/wayland_surface.c
   through EAGAIN on wl_display_flush after wl_surface_commit and verify recovery. */
enum { FLUSH_OK, FLUSH_AGAIN_ONCE, FLUSH_BROKEN, DISPLAY_FD = 17 };
static int g_flush_mode = FLUSH_OK;
static int g_flush_calls = 0;
static int g_commit_calls = 0;
static int g_abandon_calls = 0;
static int g_redeem_calls = 0;

static const struct wl_registry_listener *g_reg_listener = NULL;
static void *g_reg_data = NULL;
static const struct waffle_webgpu_surface_v1_listener *g_surf_listener = NULL;
static void *g_surf_data = NULL;
static const struct wl_buffer_listener *g_buffer_listener = NULL;
static void *g_buffer_data = NULL;
static int g_roundtrip_step = 0;
static int g_display_error = 0;
static int g_dispatch_result = 0;
static int g_release_on_dispatch = 0;
static struct timespec g_dispatch_timeout;

static int g_dummy_display = 1;
static int g_dummy_surface = 2;
static int g_dummy_queue = 3;
static int g_dummy_wrapper = 4;
static int g_dummy_registry = 5;
static int g_dummy_manager = 6;
static int g_dummy_gpu_surf = 7;
static int g_dummy_buffer = 8;

struct wl_event_queue *wl_display_create_queue(struct wl_display *d) {
    (void)d;
    return (struct wl_event_queue *)&g_dummy_queue;
}
void wl_event_queue_destroy(struct wl_event_queue *q) { (void)q; }
void *wl_proxy_create_wrapper(void *proxy) {
    (void)proxy;
    return &g_dummy_wrapper;
}
void wl_proxy_wrapper_destroy(void *wrapper) { (void)wrapper; }
void wl_proxy_set_queue(struct wl_proxy *proxy, struct wl_event_queue *queue) {
    (void)proxy; (void)queue;
}
uint32_t wl_proxy_get_version(struct wl_proxy *proxy) {
    (void)proxy;
    return 4u;
}
void wl_proxy_destroy(struct wl_proxy *proxy) { (void)proxy; }

int wl_proxy_add_listener(struct wl_proxy *proxy, void (**impl)(void), void *data) {
    if (proxy == (struct wl_proxy *)&g_dummy_registry) {
        g_reg_listener = (const struct wl_registry_listener *)impl;
        g_reg_data = data;
    } else if (proxy == (struct wl_proxy *)&g_dummy_gpu_surf) {
        g_surf_listener = (const struct waffle_webgpu_surface_v1_listener *)impl;
        g_surf_data = data;
    } else if (proxy == (struct wl_proxy *)&g_dummy_buffer) {
        g_buffer_listener = (const struct wl_buffer_listener *)impl;
        g_buffer_data = data;
    }
    return 0;
}

struct wl_proxy *wl_proxy_marshal_flags(
    struct wl_proxy *proxy,
    uint32_t opcode,
    const struct wl_interface *interface,
    uint32_t version,
    uint32_t flags,
    ...
) {
    (void)version; (void)flags;
    if (proxy == (struct wl_proxy *)&g_dummy_wrapper && interface == &wl_registry_interface) {
        return (struct wl_proxy *)&g_dummy_registry;
    }
    if (proxy == (struct wl_proxy *)&g_dummy_registry && interface == &waffle_webgpu_manager_v1_interface) {
        return (struct wl_proxy *)&g_dummy_manager;
    }
    if (proxy == (struct wl_proxy *)&g_dummy_manager && interface == &waffle_webgpu_surface_v1_interface) {
        return (struct wl_proxy *)&g_dummy_gpu_surf;
    }
    if (proxy == (struct wl_proxy *)&g_dummy_gpu_surf) {
        if (opcode == WAFFLE_WEBGPU_SURFACE_V1_REDEEM_TICKET) {
            g_redeem_calls += 1;
            return (struct wl_proxy *)&g_dummy_buffer;
        }
        if (opcode == WAFFLE_WEBGPU_SURFACE_V1_ABANDON_TICKET) {
            g_abandon_calls += 1;
            return NULL;
        }
    }
    if (proxy == (struct wl_proxy *)&g_dummy_surface && opcode == WL_SURFACE_COMMIT) {
        g_commit_calls += 1;
    }
    return NULL;
}

int wl_display_roundtrip_queue(struct wl_display *d, struct wl_event_queue *q) {
    (void)d; (void)q;
    g_roundtrip_step += 1;
    if (g_roundtrip_step == 1 && g_reg_listener != NULL) {
        g_reg_listener->global(
            g_reg_data, (struct wl_registry *)&g_dummy_registry, 1u, waffle_webgpu_manager_v1_interface.name, 1u
        );
    } else if (g_roundtrip_step == 2 && g_surf_listener != NULL) {
        g_surf_listener->bound(g_surf_data, (struct waffle_webgpu_surface_v1 *)&g_dummy_gpu_surf, 55u, 1u);
    }
    return 0;
}

int wl_display_dispatch_queue_pending(struct wl_display *d, struct wl_event_queue *q) {
    (void)d; (void)q;
    return 0;
}

int wl_display_dispatch_queue_timeout(
    struct wl_display *d,
    struct wl_event_queue *q,
    const struct timespec *timeout
) {
    (void)d; (void)q;
    g_dispatch_timeout = *timeout;
    if (g_release_on_dispatch) {
        g_release_on_dispatch = 0;
        g_buffer_listener->release(g_buffer_data, (struct wl_buffer *)&g_dummy_buffer);
    }
    return g_dispatch_result;
}

int wl_display_get_error(struct wl_display *d) {
    (void)d;
    return g_display_error;
}

int wl_display_get_fd(struct wl_display *d) {
    (void)d;
    return DISPLAY_FD;
}

int ppoll(struct pollfd *fds, nfds_t n, const struct timespec *timeout, const sigset_t *mask) {
    CHECK(n == 1 && fds->fd == DISPLAY_FD && fds->events == POLLOUT, "wait for display writable");
    CHECK(timeout != NULL && mask == NULL, "bounded wait");
    fds->revents = POLLHUP;
    return 1;
}

int wl_display_flush(struct wl_display *d) {
    (void)d;
    g_flush_calls += 1;
    if (g_flush_mode == FLUSH_AGAIN_ONCE) {
        g_flush_mode = FLUSH_OK;
        errno = EAGAIN;
        return -1;
    }
    if (g_flush_mode == FLUSH_BROKEN) {
        errno = EPIPE;
        return -1;
    }
    return 0;
}

const struct wl_interface wl_registry_interface = { "wl_registry", 1, 0, NULL, 0, NULL };
const struct wl_interface wl_surface_interface = { "wl_surface", 4, 0, NULL, 0, NULL };
const struct wl_interface wl_buffer_interface = { "wl_buffer", 1, 0, NULL, 0, NULL };

extern const WaffleWgpuWaylandBridge *waffle_wgpu_wayland_bridge_default(void);

int main(void) {
    const WaffleWgpuWaylandBridge *bridge = waffle_wgpu_wayland_bridge_default();
    CHECK(bridge != NULL, "wayland bridge default");

    uint32_t binding_id = 0u;
    uint32_t resize_gen = 0u;
    WaffleWgpuWaylandSurface *ws = bridge->bind(&g_dummy_display, &g_dummy_surface, &binding_id, &resize_gen);
    CHECK(ws != NULL && binding_id == 55u && resize_gen == 1u, "bridge bind");

    /* 1. Short flush returning EAGAIN after wl_surface_commit:
       - Must return FLUSH_PENDING (NOT abort/abandon!)
       - Must NOT mark surface revoked
       - Subsequent poll_private_queue must retry wl_display_flush non-blockingly and recover! */
    g_flush_mode = FLUSH_AGAIN_ONCE;
    int rc = bridge->redeem_and_commit(ws, 1u, 128u, 128u);
    CHECK(rc == WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING, "EAGAIN after commit returns FLUSH_PENDING");
    CHECK(g_commit_calls == 1 && g_redeem_calls == 1 && g_abandon_calls == 0, "committed once, zero abandon");
    CHECK(bridge->revoke_reason(ws) == WAFFLE_WGPU_WAYLAND_REVOKE_NONE, "connection stays alive on EAGAIN");

    int flushes_before = g_flush_calls;
    bridge->poll_private_queue(ws);
    CHECK(g_flush_calls == flushes_before + 1, "poll_private_queue retried wl_display_flush");
    CHECK(bridge->revoke_reason(ws) == WAFFLE_WGPU_WAYLAND_REVOKE_NONE, "recovered cleanly after writable flush");

    /* 2. Next frame flushes cleanly with OK */
    rc = bridge->redeem_and_commit(ws, 2u, 128u, 128u);
    CHECK(rc == WAFFLE_WGPU_WAYLAND_COMMIT_OK, "subsequent frame returns OK");
    CHECK(g_commit_calls == 2 && g_abandon_calls == 0, "second commit with zero abandon");

    /* 3. A wait hands back released buffers, and only a display error ends the surface. */
    CHECK(bridge->held_buffers(ws) == 2u, "both committed buffers are held");
    g_release_on_dispatch = 1;
    bridge->dispatch_private_queue(ws, UINT64_C(1500000000));
    CHECK(g_dispatch_timeout.tv_sec == 1 && g_dispatch_timeout.tv_nsec == 500000000, "timeout passed on");
    CHECK(bridge->held_buffers(ws) == 1u, "the released buffer is not held");
    g_dispatch_result = -1;
    bridge->dispatch_private_queue(ws, 0u);
    CHECK(bridge->revoke_reason(ws) == WAFFLE_WGPU_WAYLAND_REVOKE_NONE, "an interrupted wait is harmless");

    /* 4. Hard EPIPE after wl_surface_commit returns ERROR_AFTER_COMMIT (so surface.c never calls abandon!) */
    g_flush_mode = FLUSH_BROKEN;
    rc = bridge->redeem_and_commit(ws, 3u, 128u, 128u);
    CHECK(rc == WAFFLE_WGPU_WAYLAND_COMMIT_ERROR_AFTER_COMMIT, "EPIPE after commit returns ERROR_AFTER_COMMIT");
    CHECK(g_abandon_calls == 0, "zero abandon after commit");
    CHECK(bridge->revoke_reason(ws) == WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST, "fatal flush marks surface lost");

    g_display_error = EPIPE;
    g_roundtrip_step = 0;
    WaffleWgpuWaylandSurface *other = bridge->bind(&g_dummy_display, &g_dummy_surface, &binding_id, &resize_gen);
    CHECK(other != NULL && bridge->revoke_reason(other) == WAFFLE_WGPU_WAYLAND_REVOKE_NONE, "second bind");
    bridge->dispatch_private_queue(other, 0u);
    CHECK(
        bridge->revoke_reason(other) == WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST,
        "a display error during a wait loses the surface"
    );
    bridge->destroy(other);

    g_display_error = 0;
    g_roundtrip_step = 0;
    WaffleWgpuWaylandSurface *hung = bridge->bind(&g_dummy_display, &g_dummy_surface, &binding_id, &resize_gen);
    CHECK(hung != NULL, "bind before hangup");
    g_flush_mode = FLUSH_AGAIN_ONCE;
    CHECK(bridge->redeem_and_commit(hung, 4u, 128u, 128u) == WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING,
          "commit queued before hangup");
    CHECK(bridge->flush_commit(hung, UINT64_C(1000000000)) == WAFFLE_WGPU_WAYLAND_COMMIT_ERROR_AFTER_COMMIT,
          "hangup fails a queued commit");
    CHECK(bridge->revoke_reason(hung) == WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST, "hangup loses the surface");
    bridge->destroy(hung);

    bridge->destroy(ws);
    printf("PASS wayland-eagain-unit\n");
    return 0;
}
