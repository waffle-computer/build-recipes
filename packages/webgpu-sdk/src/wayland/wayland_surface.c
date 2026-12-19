#define _GNU_SOURCE 1
#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <wayland-client.h>
#include "waffle-webgpu-v1-client-protocol.h"
#include "waffle_webgpu_wayland.h"
#include "waffle_wgpu_internal.h"

/* Per-bridge mutex: zero atomic instructions emitted on wasm32-wasip1. */
#if defined(__wasm_atomics__) || defined(_REENTRANT)
#include <pthread.h>
typedef pthread_mutex_t waffle_wl_mutex_t;
static inline void waffle_wl_mutex_init(waffle_wl_mutex_t *m) { pthread_mutex_init(m, NULL); }
static inline void waffle_wl_mutex_destroy(waffle_wl_mutex_t *m) { pthread_mutex_destroy(m); }
static inline void waffle_wl_mutex_lock(waffle_wl_mutex_t *m) { pthread_mutex_lock(m); }
static inline void waffle_wl_mutex_unlock(waffle_wl_mutex_t *m) { pthread_mutex_unlock(m); }
#else
typedef uint32_t waffle_wl_mutex_t;
static inline void waffle_wl_mutex_init(waffle_wl_mutex_t *m) { *m = 0u; }
static inline void waffle_wl_mutex_destroy(waffle_wl_mutex_t *m) { (void)m; }
static inline void waffle_wl_mutex_lock(waffle_wl_mutex_t *m) { (void)m; }
static inline void waffle_wl_mutex_unlock(waffle_wl_mutex_t *m) { (void)m; }
#endif

enum {
    WAFFLE_WL_MIN_DAMAGE_BUFFER_VERSION = 4u,
    WAFFLE_WL_INIT_LIVE_BUFFERS = 8u,
    WAFFLE_WL_NS_PER_SECOND = 1000000000u,
    WAFFLE_WL_WRITER_BACKOFF_NS = 1000000u
};

struct WaffleWgpuWaylandSurface {
    waffle_wl_mutex_t mu;
    struct wl_display *display;
    struct wl_surface *wl_surface;
    struct wl_event_queue *queue;
    void *display_wrapper;
    struct waffle_webgpu_manager_v1 *manager;
    struct waffle_webgpu_surface_v1 *surface_proxy;
    uint32_t binding_id;
    uint32_t resize_generation;
    uint8_t bound;
    uint8_t flush_pending;
    uint8_t fatal_error;
    WaffleWgpuWaylandRevokeReason revoke_reason;
    struct wl_buffer **live_buffers;
    size_t live_count;
    size_t live_cap;
};

typedef struct RegistryProbe {
    uint32_t manager_name;
    uint8_t found;
} RegistryProbe;

static int try_flush_nonblocking(WaffleWgpuWaylandSurface *ws) {
    if (ws == NULL || ws->display == NULL) return -1;
    /* Claim pending retry BEFORE calling wl_display_flush so a concurrent EAGAIN
       from another thread's newer commit cannot be erased by an older flush succeeding. */
    waffle_wl_mutex_lock(&ws->mu);
    ws->flush_pending = 0u;
    waffle_wl_mutex_unlock(&ws->mu);
    errno = 0;
    int rc = wl_display_flush(ws->display);
    int saved_errno = errno;
    if (rc >= 0) return 0;
    waffle_wl_mutex_lock(&ws->mu);
    if (saved_errno == EAGAIN) {
        ws->flush_pending = 1u;
        waffle_wl_mutex_unlock(&ws->mu);
        return 1;
    }
    ws->fatal_error = 1u;
    waffle_wl_mutex_unlock(&ws->mu);
    return -1;
}

static void registry_global(
    void *data,
    struct wl_registry *registry,
    uint32_t name,
    const char *interface,
    uint32_t version
) {
    (void)registry;
    (void)version;
    RegistryProbe *probe = (RegistryProbe *)data;
    if (interface == NULL) return;
    if (strcmp(interface, waffle_webgpu_manager_v1_interface.name) == 0) {
        probe->manager_name = name;
        probe->found = 1u;
    }
}

static void registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
    (void)data;
    (void)registry;
    (void)name;
}

static const struct wl_registry_listener k_registry_listener = {
    .global = registry_global,
    .global_remove = registry_global_remove,
};

static WaffleWgpuWaylandRevokeReason decode_revoke_reason(uint32_t wire_reason) {
    if (wire_reason == WAFFLE_WEBGPU_SURFACE_V1_REVOKE_REASON_GRANT_REVOKED) {
        return WAFFLE_WGPU_WAYLAND_REVOKE_GRANT_REVOKED;
    }
    if (wire_reason == WAFFLE_WEBGPU_SURFACE_V1_REVOKE_REASON_RESIZED) {
        return WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED;
    }
    return WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST;
}

static void surface_handle_bound(
    void *data,
    struct waffle_webgpu_surface_v1 *proxy,
    uint32_t binding_id,
    uint32_t resize_generation
) {
    (void)proxy;
    WaffleWgpuWaylandSurface *ws = (WaffleWgpuWaylandSurface *)data;
    waffle_wl_mutex_lock(&ws->mu);
    ws->binding_id = binding_id;
    ws->resize_generation = resize_generation;
    ws->bound = 1u;
    waffle_wl_mutex_unlock(&ws->mu);
}

static void surface_handle_revoked(
    void *data,
    struct waffle_webgpu_surface_v1 *proxy,
    uint32_t reason
) {
    (void)proxy;
    WaffleWgpuWaylandSurface *ws = (WaffleWgpuWaylandSurface *)data;
    WaffleWgpuWaylandRevokeReason decoded = decode_revoke_reason(reason);
    waffle_wl_mutex_lock(&ws->mu);
    ws->revoke_reason = decoded;
    waffle_wl_mutex_unlock(&ws->mu);
}

static const struct waffle_webgpu_surface_v1_listener k_surface_listener = {
    .bound = surface_handle_bound,
    .revoked = surface_handle_revoked,
};

static void buffer_handle_release(void *data, struct wl_buffer *buffer) {
    WaffleWgpuWaylandSurface *ws = (WaffleWgpuWaylandSurface *)data;
    waffle_wl_mutex_lock(&ws->mu);
    for (size_t i = 0u; i < ws->live_count; ++i) {
        if (ws->live_buffers[i] != buffer) continue;
        ws->live_buffers[i] = ws->live_buffers[ws->live_count - 1u];
        ws->live_count -= 1u;
        break;
    }
    waffle_wl_mutex_unlock(&ws->mu);
    wl_buffer_destroy(buffer);
}

static const struct wl_buffer_listener k_buffer_listener = {
    .release = buffer_handle_release,
};

static int track_live_buffer(WaffleWgpuWaylandSurface *ws, struct wl_buffer *buffer) {
    waffle_wl_mutex_lock(&ws->mu);
    if (ws->live_count == ws->live_cap) {
        size_t next_cap = (ws->live_cap == 0u) ? WAFFLE_WL_INIT_LIVE_BUFFERS : (ws->live_cap * 2u);
        struct wl_buffer **grown = (struct wl_buffer **)realloc(
            ws->live_buffers, next_cap * sizeof(*grown)
        );
        if (grown == NULL) {
            waffle_wl_mutex_unlock(&ws->mu);
            return -1;
        }
        ws->live_buffers = grown;
        ws->live_cap = next_cap;
    }
    ws->live_buffers[ws->live_count++] = buffer;
    waffle_wl_mutex_unlock(&ws->mu);
    return 0;
}

static void wayland_bridge_destroy(WaffleWgpuWaylandSurface *ws) {
    if (ws == NULL) return;
    if (ws->display != NULL && ws->queue != NULL) {
        (void)wl_display_dispatch_queue_pending(ws->display, ws->queue);
    }
    waffle_wl_mutex_lock(&ws->mu);
    struct wl_buffer **live = ws->live_buffers;
    size_t live_count = ws->live_count;
    ws->live_buffers = NULL;
    ws->live_count = 0u;
    ws->live_cap = 0u;
    waffle_wl_mutex_unlock(&ws->mu);

    for (size_t i = 0u; i < live_count; ++i) {
        wl_buffer_destroy(live[i]);
    }
    free(live);
    if (ws->surface_proxy != NULL) {
        waffle_webgpu_surface_v1_destroy(ws->surface_proxy);
    }
    if (ws->manager != NULL) {
        waffle_webgpu_manager_v1_destroy(ws->manager);
    }
    if (ws->display != NULL) {
        (void)wl_display_flush(ws->display);
    }
    if (ws->display_wrapper != NULL) {
        wl_proxy_wrapper_destroy(ws->display_wrapper);
    }
    if (ws->queue != NULL) {
        wl_event_queue_destroy(ws->queue);
    }
    waffle_wl_mutex_destroy(&ws->mu);
    free(ws);
}

static WaffleWgpuWaylandSurface *wayland_bridge_bind(
    void *wl_display_raw,
    void *wl_surface_raw,
    uint32_t *out_binding_id,
    uint32_t *out_resize_gen
) {
    if (wl_display_raw == NULL || wl_surface_raw == NULL) return NULL;
    struct wl_display *display = (struct wl_display *)wl_display_raw;
    struct wl_surface *wl_surface = (struct wl_surface *)wl_surface_raw;

    WaffleWgpuWaylandSurface *ws = (WaffleWgpuWaylandSurface *)calloc(1u, sizeof(*ws));
    if (ws == NULL) return NULL;
    waffle_wl_mutex_init(&ws->mu);
    ws->display = display;
    ws->wl_surface = wl_surface;
    ws->revoke_reason = WAFFLE_WGPU_WAYLAND_REVOKE_NONE;

    ws->queue = wl_display_create_queue(display);
    if (ws->queue == NULL) {
        wayland_bridge_destroy(ws);
        return NULL;
    }
    ws->display_wrapper = wl_proxy_create_wrapper(display);
    if (ws->display_wrapper == NULL) {
        wayland_bridge_destroy(ws);
        return NULL;
    }
    wl_proxy_set_queue((struct wl_proxy *)ws->display_wrapper, ws->queue);

    struct wl_registry *registry = wl_display_get_registry((struct wl_display *)ws->display_wrapper);
    if (registry == NULL) {
        wayland_bridge_destroy(ws);
        return NULL;
    }
    RegistryProbe probe = { 0u, 0u };
    wl_registry_add_listener(registry, &k_registry_listener, &probe);
    if (wl_display_roundtrip_queue(display, ws->queue) < 0 || !probe.found) {
        wl_registry_destroy(registry);
        wayland_bridge_destroy(ws);
        return NULL;
    }

    ws->manager = (struct waffle_webgpu_manager_v1 *)wl_registry_bind(
        registry, probe.manager_name, &waffle_webgpu_manager_v1_interface, 1u
    );
    wl_registry_destroy(registry);
    if (ws->manager == NULL) {
        wayland_bridge_destroy(ws);
        return NULL;
    }

    ws->surface_proxy = waffle_webgpu_manager_v1_get_surface(ws->manager, wl_surface);
    if (ws->surface_proxy == NULL) {
        wayland_bridge_destroy(ws);
        return NULL;
    }
    waffle_webgpu_surface_v1_add_listener(ws->surface_proxy, &k_surface_listener, ws);
    if (wl_display_roundtrip_queue(display, ws->queue) < 0 || !ws->bound || ws->binding_id == 0u) {
        wayland_bridge_destroy(ws);
        return NULL;
    }

    if (out_binding_id != NULL) *out_binding_id = ws->binding_id;
    if (out_resize_gen != NULL) *out_resize_gen = ws->resize_generation;
    return ws;
}

static int wayland_bridge_redeem_and_commit(
    WaffleWgpuWaylandSurface *ws,
    uint32_t ticket,
    uint32_t width,
    uint32_t height
) {
    if (ws == NULL || ws->surface_proxy == NULL) {
        return WAFFLE_WGPU_WAYLAND_COMMIT_ABORTED_BEFORE_COMMIT;
    }
    waffle_wl_mutex_lock(&ws->mu);
    uint8_t fatal = ws->fatal_error;
    uint8_t flush_pending = ws->flush_pending;
    waffle_wl_mutex_unlock(&ws->mu);
    if (fatal) {
        return WAFFLE_WGPU_WAYLAND_COMMIT_ABORTED_BEFORE_COMMIT;
    }
    if (flush_pending && try_flush_nonblocking(ws) < 0) {
        return WAFFLE_WGPU_WAYLAND_COMMIT_ABORTED_BEFORE_COMMIT;
    }
    (void)wl_display_dispatch_queue_pending(ws->display, ws->queue);

    waffle_wl_mutex_lock(&ws->mu);
    int can_commit = (!ws->fatal_error
        && ws->revoke_reason == WAFFLE_WGPU_WAYLAND_REVOKE_NONE
        && ws->bound);
    uint32_t resize_gen = ws->resize_generation;
    waffle_wl_mutex_unlock(&ws->mu);
    if (!can_commit) {
        return WAFFLE_WGPU_WAYLAND_COMMIT_ABORTED_BEFORE_COMMIT;
    }

    struct wl_buffer *buffer = waffle_webgpu_surface_v1_redeem_ticket(
        ws->surface_proxy, ticket, resize_gen, width, height
    );
    if (buffer == NULL) return WAFFLE_WGPU_WAYLAND_COMMIT_ABORTED_BEFORE_COMMIT;
    wl_buffer_add_listener(buffer, &k_buffer_listener, ws);
    if (track_live_buffer(ws, buffer) != 0) {
        wl_buffer_destroy(buffer);
        return WAFFLE_WGPU_WAYLAND_COMMIT_ABORTED_BEFORE_COMMIT;
    }

    /* Commit boundary: once wl_surface_commit is queued in libwayland, the ticket
       is committed and MUST NEVER be abandoned even if wl_display_flush returns EAGAIN. */
    wl_surface_attach(ws->wl_surface, buffer, 0, 0);
    uint32_t ver = wl_proxy_get_version((struct wl_proxy *)ws->wl_surface);
    if (ver >= WAFFLE_WL_MIN_DAMAGE_BUFFER_VERSION) {
        wl_surface_damage_buffer(ws->wl_surface, 0, 0, (int32_t)width, (int32_t)height);
    } else {
        wl_surface_damage(ws->wl_surface, 0, 0, (int32_t)width, (int32_t)height);
    }
    wl_surface_commit(ws->wl_surface);

    int fl = try_flush_nonblocking(ws);
    if (fl == 0) return WAFFLE_WGPU_WAYLAND_COMMIT_OK;
    if (fl > 0) return WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING;
    return WAFFLE_WGPU_WAYLAND_COMMIT_ERROR_AFTER_COMMIT;
}

static WaffleWgpuWaylandCommitResult wayland_bridge_flush_commit(
    WaffleWgpuWaylandSurface *ws,
    uint64_t timeout_ns
) {
    struct pollfd fd = { .fd = wl_display_get_fd(ws->display), .events = POLLOUT };
    uint64_t deadline = waffle_wgpu_monotonic_now_ns() + timeout_ns;
    for (;;) {
        uint64_t now = waffle_wgpu_monotonic_now_ns();
        if (now >= deadline) return WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING;
        struct timespec left = {
            .tv_sec = (time_t)((deadline - now) / WAFFLE_WL_NS_PER_SECOND),
            .tv_nsec = (long)((deadline - now) % WAFFLE_WL_NS_PER_SECOND),
        };
        int ready = ppoll(&fd, 1, &left, NULL);
        if (ready < 0 && errno == EINTR) continue;
        if (ready == 0) return WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING;
        if (ready < 0 || (fd.revents & (POLLERR | POLLHUP | POLLNVAL))) break;
        int flushed = try_flush_nonblocking(ws);
        if (flushed == 0) return WAFFLE_WGPU_WAYLAND_COMMIT_OK;
        if (flushed < 0) return WAFFLE_WGPU_WAYLAND_COMMIT_ERROR_AFTER_COMMIT;
        /* Another writer can take the space before flush. Don't spin on stale readiness. */
        now = waffle_wgpu_monotonic_now_ns();
        if (now >= deadline) return WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING;
        uint64_t delay = deadline - now;
        if (delay > WAFFLE_WL_WRITER_BACKOFF_NS) delay = WAFFLE_WL_WRITER_BACKOFF_NS;
        struct timespec pause = { .tv_nsec = (long)delay };
        (void)nanosleep(&pause, NULL);
    }
    waffle_wl_mutex_lock(&ws->mu);
    ws->fatal_error = 1u;
    waffle_wl_mutex_unlock(&ws->mu);
    return WAFFLE_WGPU_WAYLAND_COMMIT_ERROR_AFTER_COMMIT;
}

static int wayland_bridge_abandon_ticket(WaffleWgpuWaylandSurface *ws, uint32_t ticket) {
    if (ws == NULL || ws->surface_proxy == NULL) return -1;
    waffle_wl_mutex_lock(&ws->mu);
    uint32_t resize_gen = ws->resize_generation;
    waffle_wl_mutex_unlock(&ws->mu);
    waffle_webgpu_surface_v1_abandon_ticket(ws->surface_proxy, ticket, resize_gen);
    (void)try_flush_nonblocking(ws);
    return 0;
}

static void wayland_bridge_poll_private_queue(WaffleWgpuWaylandSurface *ws) {
    if (ws == NULL || ws->display == NULL || ws->queue == NULL) return;
    waffle_wl_mutex_lock(&ws->mu);
    uint8_t flush_pending = ws->flush_pending;
    waffle_wl_mutex_unlock(&ws->mu);
    if (flush_pending) {
        (void)try_flush_nonblocking(ws);
    }
    (void)wl_display_dispatch_queue_pending(ws->display, ws->queue);
}

static void wayland_bridge_dispatch_private_queue(
    WaffleWgpuWaylandSurface *ws,
    uint64_t timeout_ns
) {
    if (ws == NULL || ws->display == NULL || ws->queue == NULL) return;
    struct timespec timeout = {
        .tv_sec = (time_t)(timeout_ns / WAFFLE_WL_NS_PER_SECOND),
        .tv_nsec = (long)(timeout_ns % WAFFLE_WL_NS_PER_SECOND),
    };
    /* Flushes first. An interrupted or timed out wait leaves the display usable. */
    if (wl_display_dispatch_queue_timeout(ws->display, ws->queue, &timeout) >= 0) return;
    if (wl_display_get_error(ws->display) == 0) return;
    waffle_wl_mutex_lock(&ws->mu);
    ws->fatal_error = 1u;
    waffle_wl_mutex_unlock(&ws->mu);
}

static size_t wayland_bridge_held_buffers(WaffleWgpuWaylandSurface *ws) {
    if (ws == NULL) return 0u;
    waffle_wl_mutex_lock(&ws->mu);
    size_t held = ws->live_count;
    waffle_wl_mutex_unlock(&ws->mu);
    return held;
}

static WaffleWgpuWaylandRevokeReason wayland_bridge_revoke_reason(WaffleWgpuWaylandSurface *ws) {
    if (ws == NULL) return WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST;
    waffle_wl_mutex_lock(&ws->mu);
    WaffleWgpuWaylandRevokeReason reason = ws->fatal_error
        ? WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST
        : ws->revoke_reason;
    waffle_wl_mutex_unlock(&ws->mu);
    return reason;
}

static const WaffleWgpuWaylandBridge k_wayland_bridge = {
    .bind = wayland_bridge_bind,
    .redeem_and_commit = wayland_bridge_redeem_and_commit,
    .flush_commit = wayland_bridge_flush_commit,
    .abandon_ticket = wayland_bridge_abandon_ticket,
    .poll_private_queue = wayland_bridge_poll_private_queue,
    .dispatch_private_queue = wayland_bridge_dispatch_private_queue,
    .held_buffers = wayland_bridge_held_buffers,
    .revoke_reason = wayland_bridge_revoke_reason,
    .destroy = wayland_bridge_destroy,
};

const WaffleWgpuWaylandBridge *waffle_wgpu_wayland_bridge_default(void) {
    return &k_wayland_bridge;
}

void waffle_wgpu_wayland_init(void) {
    waffle_wgpu_register_wayland_bridge(&k_wayland_bridge);
}
