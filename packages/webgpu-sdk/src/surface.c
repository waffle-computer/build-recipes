#include "waffle_wgpu_internal.h"

/* Only the lookup is weak. The optional Wayland library supplies the definition. */
__attribute__((weak)) extern const WaffleWgpuWaylandBridge *waffle_wgpu_wayland_bridge_default(void);

static const WaffleWgpuWaylandBridge *g_registered_wayland_bridge = NULL;

void waffle_wgpu_register_wayland_bridge(const WaffleWgpuWaylandBridge *bridge) {
    g_registered_wayland_bridge = bridge;
}

static const WaffleWgpuWaylandBridge *resolve_wayland_bridge(void) {
    if (g_registered_wayland_bridge != NULL) return g_registered_wayland_bridge;
    if (waffle_wgpu_wayland_bridge_default != NULL) {
        return waffle_wgpu_wayland_bridge_default();
    }
    return NULL;
}

static void register_surface(WaffleWgpuConnection *conn, struct WGPUSurfaceImpl *surf) {
    surf->next_surface = conn->surfaces;
    conn->surfaces = surf;
}

static void unregister_surface(WaffleWgpuConnection *conn, struct WGPUSurfaceImpl *surf) {
    if (conn == NULL || surf == NULL) return;
    struct WGPUSurfaceImpl **cur = &conn->surfaces;
    while (*cur != NULL) {
        if (*cur == surf) {
            *cur = surf->next_surface;
            surf->next_surface = NULL;
            return;
        }
        cur = &(*cur)->next_surface;
    }
}

static struct WGPUSurfaceImpl *find_surface(WaffleWgpuConnection *conn, WaffleGpuHandle h) {
    if (conn == NULL) return NULL;
    struct WGPUSurfaceImpl *cur = conn->surfaces;
    while (cur != NULL) {
        if (cur->header.handle.id == h.id && cur->header.handle.generation == h.generation) {
            return cur;
        }
        cur = cur->next_surface;
    }
    return NULL;
}

void waffle_wgpu_surface_on_frame_credit(WaffleWgpuConnection *conn, WaffleGpuHandle surface_handle) {
    struct WGPUSurfaceImpl *surf = find_surface(conn, surface_handle);
    if (surf == NULL) return;
    if (surf->unshown_frames > 0u) surf->unshown_frames -= 1u;
    surf->awaiting_credit = 0u;
    surf->frame_credit_pending = 1u;
}

void waffle_wgpu_surface_on_presented(struct WGPUSurfaceImpl *surf) {
    surf->unshown_frames += 1u;
}

void waffle_wgpu_surface_on_lost(WaffleWgpuConnection *conn, WaffleGpuHandle surface_handle) {
    struct WGPUSurfaceImpl *surf = find_surface(conn, surface_handle);
    if (surf == NULL) return;
    surf->surface_lost = 1u;
}

void waffle_wgpu_surface_on_present_failed(WaffleWgpuConnection *conn, WaffleGpuHandle surface_handle) {
    struct WGPUSurfaceImpl *surf = find_surface(conn, surface_handle);
    if (surf == NULL) return;
    surf->present_failed = 1u;
}

void waffle_wgpu_surfaces_mark_all_lost(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    struct WGPUSurfaceImpl *cur = conn->surfaces;
    while (cur != NULL) {
        cur->surface_lost = 1u;
        cur = cur->next_surface;
    }
}

enum {
    WAFFLE_WL_POLL_STACK_CAP = 16u,
    /* Slow down at four buffers. After the wait we still try to acquire. */
    WAFFLE_WL_HELD_BUFFER_THRESHOLD = 4u
};

/* How long a wait for one source of events leaves the other unread. */
#define WAFFLE_SURFACE_WAIT_SLICE_NS UINT64_C(50000000)
#define WAFFLE_SURFACE_WAIT_NS UINT64_C(1000000000)

typedef struct WaffleWaylandPollTarget {
    struct WGPUSurfaceImpl *surf;
    WaffleWgpuWaylandSurface *wl_surface;
    void (*poll_fn)(WaffleWgpuWaylandSurface *);
} WaffleWaylandPollTarget;

static void poll_single_surface_wayland_from_locked(
    WaffleWgpuConnection *conn,
    struct WGPUSurfaceImpl *surf
) {
    if (conn == NULL || surf == NULL || surf->wl_surface == NULL || surf->wl_bridge == NULL) return;
    void (*poll_fn)(WaffleWgpuWaylandSurface *) = surf->wl_bridge->poll_private_queue;
    if (poll_fn == NULL) return;
    WaffleWgpuWaylandSurface *wl_surf = surf->wl_surface;
    waffle_wgpu_obj_retain_internal(&surf->header);
    waffle_mutex_unlock(&conn->mutex);
    poll_fn(wl_surf);
    waffle_mutex_lock(&conn->mutex);
    waffle_wgpu_obj_release_internal_locked(&surf->header);
}

void waffle_wgpu_surfaces_poll_wayland_from_locked(WaffleWgpuConnection *conn) {
    if (conn == NULL || conn->surfaces == NULL) return;
    size_t total = 0u;
    for (struct WGPUSurfaceImpl *cur = conn->surfaces; cur != NULL; cur = cur->next_surface) {
        if (cur->wl_surface != NULL && cur->wl_bridge != NULL
            && cur->wl_bridge->poll_private_queue != NULL) {
            total += 1u;
        }
    }
    if (total == 0u) return;

    WaffleWaylandPollTarget stack_buf[WAFFLE_WL_POLL_STACK_CAP];
    WaffleWaylandPollTarget *heap_buf = NULL;
    WaffleWaylandPollTarget *targets = stack_buf;
    size_t cap = WAFFLE_WL_POLL_STACK_CAP;
    if (total > cap) {
        heap_buf = (WaffleWaylandPollTarget *)malloc(total * sizeof(*heap_buf));
        if (heap_buf != NULL) {
            targets = heap_buf;
            cap = total;
        }
    }

    size_t count = 0u;
    for (struct WGPUSurfaceImpl *cur = conn->surfaces; cur != NULL && count < cap; cur = cur->next_surface) {
        if (cur->wl_surface == NULL || cur->wl_bridge == NULL
            || cur->wl_bridge->poll_private_queue == NULL) {
            continue;
        }
        waffle_wgpu_obj_retain_internal(&cur->header);
        targets[count].surf = cur;
        targets[count].wl_surface = cur->wl_surface;
        targets[count].poll_fn = cur->wl_bridge->poll_private_queue;
        count += 1u;
    }

    waffle_mutex_unlock(&conn->mutex);
    for (size_t i = 0u; i < count; ++i) {
        targets[i].poll_fn(targets[i].wl_surface);
    }
    waffle_mutex_lock(&conn->mutex);
    for (size_t i = 0u; i < count; ++i) {
        waffle_wgpu_obj_release_internal_locked(&targets[i].surf->header);
    }
    free(heap_buf);
}

static void release_current_texture_ref(struct WGPUSurfaceImpl *surf) {
    if (surf->current_texture != NULL) {
        struct WGPUTextureImpl *tex = surf->current_texture;
        surf->current_texture = NULL;
        waffle_wgpu_obj_release_internal_locked(&tex->header);
    }
    surf->has_current_texture = 0u;
}

static void surface_destroy_obj(WaffleWgpuObjectHeader *hdr) {
    struct WGPUSurfaceImpl *surf = (struct WGPUSurfaceImpl *)hdr;
    release_current_texture_ref(surf);
    unregister_surface(hdr->conn, surf);
    if (surf->wl_surface != NULL && surf->wl_bridge != NULL && surf->wl_bridge->destroy != NULL) {
        surf->wl_bridge->destroy(surf->wl_surface);
        surf->wl_surface = NULL;
    }
}

WGPUSurface wgpuInstanceCreateSurface(WGPUInstance instance, WGPUSurfaceDescriptor const *descriptor) {
    if (instance == NULL || descriptor == NULL || descriptor->nextInChain == NULL) return NULL;
    WaffleWgpuConnection *conn = instance->header.conn;

    uint32_t surface_id = 0u;
    const WaffleWgpuWaylandBridge *wl_bridge = NULL;
    WaffleWgpuWaylandSurface *wl_surface = NULL;
    uint32_t stype = (uint32_t)descriptor->nextInChain->sType;

    if (stype == WAFFLE_GPU_SURFACE_SOURCE_WAFFLE) {
        const WGPUSurfaceSourceWaffle *src = (const WGPUSurfaceSourceWaffle *)descriptor->nextInChain;
        surface_id = src->surfaceId;
    } else if (stype == (uint32_t)WGPUSType_SurfaceSourceWaylandSurface) {
        const WGPUSurfaceSourceWaylandSurface *wl_src =
            (const WGPUSurfaceSourceWaylandSurface *)descriptor->nextInChain;
        wl_bridge = resolve_wayland_bridge();
        if (wl_bridge == NULL || wl_bridge->bind == NULL) return NULL;
        uint32_t resize_gen = 0u;
        wl_surface = wl_bridge->bind(wl_src->display, wl_src->surface, &surface_id, &resize_gen);
        if (wl_surface == NULL || surface_id == 0u) return NULL;
    } else {
        return NULL;
    }

    waffle_wgpu_conn_lock(conn);
    if (waffle_wgpu_conn_ensure_open(conn) != 0) {
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        if (wl_surface != NULL && wl_bridge != NULL && wl_bridge->destroy != NULL) {
            wl_bridge->destroy(wl_surface);
        }
        return NULL;
    }

    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        if (wl_surface != NULL && wl_bridge != NULL && wl_bridge->destroy != NULL) {
            wl_bridge->destroy(wl_surface);
        }
        return NULL;
    }
    struct WGPUSurfaceImpl *surf = (struct WGPUSurfaceImpl *)calloc(1u, sizeof(*surf));
    if (surf == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        if (wl_surface != NULL && wl_bridge != NULL && wl_bridge->destroy != NULL) {
            wl_bridge->destroy(wl_surface);
        }
        return NULL;
    }
    waffle_wgpu_obj_init(&surf->header, conn, h, WAFFLE_GPU_OBJECT_SURFACE, 1u, NULL, surface_destroy_obj);
    surf->wl_bridge = wl_bridge;
    surf->wl_surface = wl_surface;
    register_surface(conn, surf);

    WGPUSurfaceSourceWaffle wire_src;
    wire_src.chain.next = NULL;
    wire_src.chain.sType = (WGPUSType)WAFFLE_GPU_SURFACE_SOURCE_WAFFLE;
    wire_src.surfaceId = surface_id;
    WGPUSurfaceDescriptor wire_desc = WGPU_SURFACE_DESCRIPTOR_INIT;
    wire_desc.nextInChain = &wire_src.chain;
    wire_desc.label = descriptor->label;

    size_t reserve = waffle_wgpu_string_len(descriptor->label) + 128u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, reserve, &writer) != 0) {
        surf->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&surf->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_instance_create_surface(&ctx, h, instance->header.handle, &wire_desc);
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) {
        surf->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&surf->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return surf;
}

void wgpuSurfaceConfigure(WGPUSurface surface, WGPUSurfaceConfiguration const *config) {
    if (surface == NULL || config == NULL) return;
    WaffleWgpuConnection *conn = surface->header.conn;
    waffle_wgpu_conn_lock(conn);
    size_t reserve = config->viewFormatCount * 4u + 160u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, reserve, &writer) != 0) {
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_surface_configure(&ctx, surface->header.handle, config);
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) {
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return;
    }

    surface->width = config->width;
    surface->height = config->height;
    surface->format = config->format;
    surface->usage = config->usage;
    surface->present_mode = config->presentMode;
    surface->unshown_frames = 0u;
    surface->configured = 1u;
    surface->awaiting_credit = 0u;
    surface->frame_credit_pending = 0u;
    release_current_texture_ref(surface);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuSurfaceUnconfigure(WGPUSurface surface) {
    if (surface == NULL) return;
    WaffleWgpuConnection *conn = surface->header.conn;
    waffle_wgpu_conn_lock(conn);
    surface->configured = 0u;
    surface->unshown_frames = 0u;
    surface->awaiting_credit = 0u;
    surface->frame_credit_pending = 0u;
    release_current_texture_ref(surface);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_surface_unconfigure(&ctx, surface->header.handle);
        (void)waffle_wgpu_pub_commit(conn, &writer, 1);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

static int surface_is_lost_or_revoked(WaffleWgpuConnection *conn, struct WGPUSurfaceImpl *surf) {
    if (surf->surface_lost || surf->present_failed || conn->closed) return 1;
    poll_single_surface_wayland_from_locked(conn, surf);
    if (surf->surface_lost || surf->present_failed || conn->closed) return 1;
    if (surf->wl_surface != NULL && surf->wl_bridge != NULL
        && surf->wl_bridge->revoke_reason != NULL
        && surf->wl_bridge->revoke_reason(surf->wl_surface) != WAFFLE_WGPU_WAYLAND_REVOKE_NONE) {
        return 1;
    }
    return 0;
}

static void dispatch_surface_wayland_from_locked(
    WaffleWgpuConnection *conn,
    struct WGPUSurfaceImpl *surf,
    uint64_t timeout_ns
) {
    if (surf->wl_surface == NULL || surf->wl_bridge->dispatch_private_queue == NULL) return;
    waffle_wgpu_obj_retain_internal(&surf->header);
    waffle_mutex_unlock(&conn->mutex);
    surf->wl_bridge->dispatch_private_queue(surf->wl_surface, timeout_ns);
    waffle_mutex_lock(&conn->mutex);
    waffle_wgpu_obj_release_internal_locked(&surf->header);
}

/* The length of the next step of a wait, or 0 once the deadline passed. */
static uint64_t next_wait_slice_ns(uint64_t deadline_ns) {
    uint64_t now = waffle_wgpu_monotonic_now_ns();
    if (now >= deadline_ns) return 0u;
    uint64_t left = deadline_ns - now;
    return left < WAFFLE_SURFACE_WAIT_SLICE_NS ? left : WAFFLE_SURFACE_WAIT_SLICE_NS;
}

static WaffleWgpuSurfaceWait surface_wait_shown_locked(
    WaffleWgpuConnection *conn,
    struct WGPUSurfaceImpl *surface,
    uint64_t timeout_ns
) {
    uint64_t deadline = waffle_wgpu_monotonic_now_ns() + timeout_ns;
    while (!surface_is_lost_or_revoked(conn, surface)) {
        if (surface->unshown_frames == 0u) return WAFFLE_WGPU_SURFACE_WAIT_SHOWN;
        uint64_t slice = next_wait_slice_ns(deadline);
        if (slice == 0u) return WAFFLE_WGPU_SURFACE_WAIT_TIMED_OUT;
        /* Sends a commit that is still queued, and learns of a window that went away. */
        dispatch_surface_wayland_from_locked(conn, surface, 0u);
        if (waffle_wgpu_drain_completions(conn, (int64_t)slice) < 0) break;
    }
    return WAFFLE_WGPU_SURFACE_WAIT_LOST;
}

WaffleWgpuSurfaceWait waffle_wgpu_surface_wait_shown(WGPUSurface surface, uint64_t timeout_ns) {
    if (surface == NULL) return WAFFLE_WGPU_SURFACE_WAIT_LOST;
    WaffleWgpuConnection *conn = surface->header.conn;
    waffle_wgpu_conn_lock(conn);
    waffle_wgpu_obj_retain_internal(&surface->header);
    WaffleWgpuSurfaceWait result = surface_wait_shown_locked(conn, surface, timeout_ns);
    waffle_wgpu_obj_release_internal_locked(&surface->header);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return result;
}

/* A mailbox surface refuses a frame only after many others, so this is what slows down a program
   that never waits: without it, its unreleased buffers would grow until the compositor ends the
   client. A compositor that is stuck only delays the frame, it does not lose it. */
static void wait_for_released_buffer_locked(
    WaffleWgpuConnection *conn,
    struct WGPUSurfaceImpl *surface,
    uint64_t deadline_ns
) {
    if (surface->present_mode != WGPUPresentMode_Mailbox) return;
    if (surface->wl_surface == NULL || surface->wl_bridge->held_buffers == NULL) return;
    while (surface->wl_bridge->held_buffers(surface->wl_surface) >= WAFFLE_WL_HELD_BUFFER_THRESHOLD) {
        uint64_t slice = next_wait_slice_ns(deadline_ns);
        if (slice == 0u || surface_is_lost_or_revoked(conn, surface)) return;
        dispatch_surface_wayland_from_locked(conn, surface, slice);
    }
}

static WGPUTexture create_acquired_texture(struct WGPUSurfaceImpl *surf, WaffleGpuHandle tex_handle) {
    struct WGPUTextureImpl *tex = (struct WGPUTextureImpl *)calloc(1u, sizeof(*tex));
    if (tex == NULL) {
        waffle_wgpu_handle_release_published(surf->header.conn, WAFFLE_GPU_OBJECT_TEXTURE, tex_handle);
        return NULL;
    }
    waffle_wgpu_obj_init(&tex->header, surf->header.conn, tex_handle, WAFFLE_GPU_OBJECT_TEXTURE, 1u, NULL, NULL);
    tex->width = surf->width;
    tex->height = surf->height;
    tex->depth_or_array_layers = 1u;
    tex->mip_level_count = 1u;
    tex->sample_count = 1u;
    tex->dimension = WGPUTextureDimension_2D;
    tex->format = surf->format;
    tex->usage = surf->usage;
    tex->binding_view_dimension = WGPUTextureViewDimension_2D;
    return tex;
}

/* Takes the credit a refused surface waits for, or says why there is none. A FIFO surface does not
   wait: its program skips the frame and tries again. A mailbox surface only refuses while many
   earlier frames are unfinished, and the frame its program hands over next must not be lost. */
static WGPUSurfaceGetCurrentTextureStatus take_frame_credit_locked(
    WaffleWgpuConnection *conn,
    struct WGPUSurfaceImpl *surface,
    uint64_t deadline_ns
) {
    while (surface->awaiting_credit && !surface->frame_credit_pending) {
        if (surface->present_mode != WGPUPresentMode_Mailbox) {
            return WGPUSurfaceGetCurrentTextureStatus_Timeout;
        }
        uint64_t slice = next_wait_slice_ns(deadline_ns);
        if (slice == 0u) return WGPUSurfaceGetCurrentTextureStatus_Timeout;
        /* The credit may depend on a commit that is still queued. */
        dispatch_surface_wayland_from_locked(conn, surface, 0u);
        if (waffle_wgpu_drain_completions(conn, (int64_t)slice) < 0
            || surface_is_lost_or_revoked(conn, surface)) {
            return WGPUSurfaceGetCurrentTextureStatus_Lost;
        }
    }
    surface->awaiting_credit = 0u;
    return WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal;
}

static void request_current_texture_locked(
    WaffleWgpuConnection *conn,
    struct WGPUSurfaceImpl *surface,
    WGPUSurfaceTexture *surfaceTexture
) {
    WaffleGpuHandle tex_h = waffle_wgpu_handle_alloc(conn);
    if (tex_h.id == 0u) {
        surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Error;
        return;
    }
    uint32_t token = waffle_wgpu_wire_alloc_token(conn);
    if (token == 0u) {
        waffle_wgpu_handle_reclaim_unpublished(conn, tex_h);
        surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Lost;
        return;
    }
    surface->frame_credit_pending = 0u;

    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) != 0) {
        waffle_wgpu_handle_reclaim_unpublished(conn, tex_h);
        surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Lost;
        return;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_surface_get_current_texture(&ctx, tex_h, token, surface->header.handle);
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) {
        waffle_wgpu_handle_reclaim_unpublished(conn, tex_h);
        surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Lost;
        return;
    }

    WaffleWgpuSyncReply reply;
    memset(&reply, 0, sizeof(reply));
    if (waffle_wgpu_wire_register(conn, token, WAFFLE_WIRE_OP_SURFACE_ACQUIRE, 0u, NULL, NULL, &reply) == NULL) {
        waffle_wgpu_handle_release_published(conn, WAFFLE_GPU_OBJECT_TEXTURE, tex_h);
        surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Error;
        return;
    }

    waffle_wgpu_wait_sync_reply(conn, &reply);
    WGPUSurfaceGetCurrentTextureStatus st = (WGPUSurfaceGetCurrentTextureStatus)reply.status_u32;
    WaffleGpuHandle wire_tex = (reply.handle.id != 0u && reply.handle.generation != 0u)
        ? reply.handle
        : tex_h;

    if (surface_is_lost_or_revoked(conn, surface)) {
        waffle_wgpu_handle_release_published(conn, WAFFLE_GPU_OBJECT_TEXTURE, wire_tex);
        surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Lost;
        return;
    }
    if (st == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal
        || st == WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
        WGPUTexture tex = create_acquired_texture(surface, wire_tex);
        if (tex == NULL) {
            surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Error;
            return;
        }
        release_current_texture_ref(surface);
        surface->current_texture = tex;
        waffle_wgpu_obj_retain_internal(&tex->header);
        surface->has_current_texture = 1u;
        surfaceTexture->texture = tex;
        surfaceTexture->status = st;
        return;
    }

    /* Immediately release the reserved/exception handle returned on non-success acquire. */
    waffle_wgpu_handle_release_published(conn, WAFFLE_GPU_OBJECT_TEXTURE, wire_tex);
    if (st == WGPUSurfaceGetCurrentTextureStatus_Timeout) {
        surface->awaiting_credit = 1u;
    }
    surfaceTexture->status = st;
}

static void surface_get_current_texture_locked(
    WaffleWgpuConnection *conn,
    struct WGPUSurfaceImpl *surface,
    WGPUSurfaceTexture *surfaceTexture
) {
    if (!surface->configured) {
        surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Error;
        return;
    }
    waffle_wgpu_surfaces_poll_wayland_from_locked(conn);
    uint64_t deadline = waffle_wgpu_monotonic_now_ns() + WAFFLE_SURFACE_WAIT_NS;
    wait_for_released_buffer_locked(conn, surface, deadline);
    if (conn->opened && !conn->closed) {
        while (waffle_wgpu_drain_completions(conn, 0) > 0) {
            /* Drain pending unsolicited frame-credit / surface-lost / present-failed events. */
        }
    }
    if (surface_is_lost_or_revoked(conn, surface)) {
        surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Lost;
        return;
    }
    do {
        WGPUSurfaceGetCurrentTextureStatus credit = take_frame_credit_locked(conn, surface, deadline);
        if (credit != WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal) {
            surfaceTexture->status = credit;
            return;
        }
        request_current_texture_locked(conn, surface, surfaceTexture);
    } while (surfaceTexture->status == WGPUSurfaceGetCurrentTextureStatus_Timeout
        && surface->present_mode == WGPUPresentMode_Mailbox);
}

void wgpuSurfaceGetCurrentTexture(WGPUSurface surface, WGPUSurfaceTexture *surfaceTexture) {
    if (surfaceTexture == NULL) return;
    *surfaceTexture = (WGPUSurfaceTexture)WGPU_SURFACE_TEXTURE_INIT;
    if (surface == NULL) {
        surfaceTexture->status = WGPUSurfaceGetCurrentTextureStatus_Error;
        return;
    }
    WaffleWgpuConnection *conn = surface->header.conn;
    waffle_wgpu_conn_lock(conn);
    waffle_wgpu_obj_retain_internal(&surface->header);
    surface_get_current_texture_locked(conn, surface, surfaceTexture);
    waffle_wgpu_obj_release_internal_locked(&surface->header);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

/* Present retains the surface across this wait. The ticket already belongs to Wayland,
   even if the display stays blocked or the surface is revoked while the mutex is free. */
static WGPUStatus flush_queued_commit_locked(
    WaffleWgpuConnection *conn,
    struct WGPUSurfaceImpl *surface
) {
    if (surface->present_mode != WGPUPresentMode_Mailbox) return WGPUStatus_Success;
    if (surface->wl_bridge->flush_commit == NULL) return WGPUStatus_Error;
    waffle_mutex_unlock(&conn->mutex);
    WaffleWgpuWaylandCommitResult result =
        surface->wl_bridge->flush_commit(surface->wl_surface, WAFFLE_SURFACE_WAIT_NS);
    waffle_mutex_lock(&conn->mutex);
    if (result == WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING) return WGPUStatus_Error;
    if (result == WAFFLE_WGPU_WAYLAND_COMMIT_OK && !surface_is_lost_or_revoked(conn, surface)) {
        return WGPUStatus_Success;
    }
    surface->present_failed = 1u;
    return WGPUStatus_Error;
}

static WGPUStatus surface_present_locked(
    WaffleWgpuConnection *conn,
    struct WGPUSurfaceImpl *surface
) {
    if (!surface->configured) return WGPUStatus_Error;
    waffle_wgpu_surfaces_poll_wayland_from_locked(conn);
    if (surface_is_lost_or_revoked(conn, surface)) {
        surface->present_failed = 1u;
        return WGPUStatus_Error;
    }

    uint32_t token = waffle_wgpu_wire_alloc_token(conn);
    if (token == 0u) {
        surface->present_failed = 1u;
        return WGPUStatus_Error;
    }

    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) != 0) {
        surface->present_failed = 1u;
        return WGPUStatus_Error;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_surface_present(&ctx, token, surface->header.handle);
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) {
        surface->present_failed = 1u;
        return WGPUStatus_Error;
    }

    WaffleWgpuSyncReply reply;
    memset(&reply, 0, sizeof(reply));
    if (waffle_wgpu_wire_register(conn, token, WAFFLE_WIRE_OP_SURFACE_PRESENT, 0u, &surface->header, NULL, &reply) == NULL) {
        surface->present_failed = 1u;
        return WGPUStatus_Error;
    }

    waffle_wgpu_wait_sync_reply(conn, &reply);
    release_current_texture_ref(surface);
    if (!reply.done || reply.header_status != 0 || reply.status_u32 != (uint32_t)WGPUStatus_Success) {
        surface->present_failed = 1u;
        return WGPUStatus_Error;
    }
    if (surface->wl_surface == NULL || surface->wl_bridge == NULL) {
        return WGPUStatus_Success;
    }
    if (reply.ticket_u32 == WAFFLE_GPU_NO_PRESENT_TICKET) {
        surface->present_failed = 1u;
        return WGPUStatus_Error;
    }
    poll_single_surface_wayland_from_locked(conn, surface);
    int revoked = (surface->wl_bridge->revoke_reason != NULL
        && surface->wl_bridge->revoke_reason(surface->wl_surface) != WAFFLE_WGPU_WAYLAND_REVOKE_NONE);
    if (!revoked && surface->wl_bridge->redeem_and_commit != NULL) {
        int commit_rc = surface->wl_bridge->redeem_and_commit(
            surface->wl_surface, reply.ticket_u32, surface->width, surface->height
        );
        if (commit_rc == WAFFLE_WGPU_WAYLAND_COMMIT_OK) return WGPUStatus_Success;
        if (commit_rc == WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING) {
            return flush_queued_commit_locked(conn, surface);
        }
        if (commit_rc == WAFFLE_WGPU_WAYLAND_COMMIT_ERROR_AFTER_COMMIT) {
            /* Ticket already committed into Wayland stream: MUST NOT abandon_ticket. */
            surface->present_failed = 1u;
            return WGPUStatus_Error;
        }
    }
    /* Only abandon when aborting BEFORE wl_surface_commit. */
    if (surface->wl_bridge->abandon_ticket != NULL) {
        (void)surface->wl_bridge->abandon_ticket(surface->wl_surface, reply.ticket_u32);
    }
    surface->present_failed = 1u;
    return WGPUStatus_Error;
}

WGPUStatus wgpuSurfacePresent(WGPUSurface surface) {
    if (surface == NULL) return WGPUStatus_Error;
    WaffleWgpuConnection *conn = surface->header.conn;
    waffle_wgpu_conn_lock(conn);
    waffle_wgpu_obj_retain_internal(&surface->header);
    WGPUStatus st = surface_present_locked(conn, surface);
    waffle_wgpu_obj_release_internal_locked(&surface->header);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return st;
}

/* Copies one decoded enum list out of the reply buffer; an empty list stays NULL. */
static void *copy_enum_list(WaffleGpuU32Array list, size_t element_size) {
    if (list.count == 0u) return NULL;
    uint8_t *values = (uint8_t *)malloc((size_t)list.count * element_size);
    if (values == NULL) return NULL;
    for (uint32_t i = 0u; i < list.count; ++i) {
        uint32_t value = waffle_gpu_u32_array_at(list, i);
        memcpy(values + (size_t)i * element_size, &value, sizeof(value));
    }
    return values;
}

static WGPUStatus fill_capabilities(
    const WaffleGpuDecodedSurfaceCapabilities *decoded,
    WGPUSurfaceCapabilities *capabilities
) {
    WGPUSurfaceCapabilities filled = WGPU_SURFACE_CAPABILITIES_INIT;
    filled.usages = decoded->usages;
    filled.formats = (const WGPUTextureFormat *)copy_enum_list(decoded->formats, sizeof(WGPUTextureFormat));
    filled.presentModes = (const WGPUPresentMode *)copy_enum_list(decoded->presentModes, sizeof(WGPUPresentMode));
    filled.alphaModes = (const WGPUCompositeAlphaMode *)copy_enum_list(
        decoded->alphaModes, sizeof(WGPUCompositeAlphaMode)
    );
    filled.formatCount = filled.formats != NULL ? decoded->formats.count : 0u;
    filled.presentModeCount = filled.presentModes != NULL ? decoded->presentModes.count : 0u;
    filled.alphaModeCount = filled.alphaModes != NULL ? decoded->alphaModes.count : 0u;
    if (filled.formatCount != decoded->formats.count
        || filled.presentModeCount != decoded->presentModes.count
        || filled.alphaModeCount != decoded->alphaModes.count) {
        wgpuSurfaceCapabilitiesFreeMembers(filled);
        return WGPUStatus_Error;
    }
    *capabilities = filled;
    return WGPUStatus_Success;
}

WGPUStatus wgpuSurfaceGetCapabilities(
    WGPUSurface surface,
    WGPUAdapter adapter,
    WGPUSurfaceCapabilities *capabilities
) {
    if (surface == NULL || adapter == NULL || capabilities == NULL
        || capabilities->nextInChain != NULL || adapter->header.conn != surface->header.conn) {
        return WGPUStatus_Error;
    }
    uint8_t *bytes = NULL;
    uint32_t len = 0u;
    if (waffle_wgpu_run_sync_query(
            surface->header.conn, WAFFLE_GPU_OP_SURFACE_GET_CAPABILITIES,
            surface->header.handle, 0u, &adapter->header, &bytes, &len) != 0) {
        return WGPUStatus_Error;
    }
    WaffleGpuReader r = { bytes, (size_t)len, 0u, 0 };
    WaffleGpuQuerySurfaceGetCapabilities out;
    WGPUStatus status = WGPUStatus_Error;
    if (waffle_gpu_decode_query_surface_get_capabilities(&r, &out) && out.returned == WGPUStatus_Success) {
        status = fill_capabilities(&out.capabilities, capabilities);
    }
    free(bytes);
    return status;
}

void wgpuSurfaceCapabilitiesFreeMembers(WGPUSurfaceCapabilities surfaceCapabilities) {
    free((void *)surfaceCapabilities.formats);
    free((void *)surfaceCapabilities.presentModes);
    free((void *)surfaceCapabilities.alphaModes);
}

void wgpuSurfaceSetLabel(WGPUSurface surface, WGPUStringView label) {
    if (surface == NULL) return;
    WaffleWgpuConnection *conn = surface->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_surface_set_label(&ctx, surface->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuSurfaceAddRef(WGPUSurface surface) {
    if (surface != NULL) waffle_wgpu_obj_add_ref(&surface->header);
}

void wgpuSurfaceRelease(WGPUSurface surface) {
    if (surface != NULL) waffle_wgpu_obj_release(&surface->header);
}

WGPUBool waffle_wgpu_surface_is_present_failed(WGPUSurface surface) {
    if (surface == NULL) return WGPU_FALSE;
    WaffleWgpuConnection *conn = surface->header.conn;
    waffle_wgpu_conn_lock(conn);
    WGPUBool failed = surface->present_failed ? WGPU_TRUE : WGPU_FALSE;
    waffle_wgpu_conn_unlock(conn);
    return failed;
}

WGPUBool waffle_wgpu_surface_is_awaiting_credit(WGPUSurface surface) {
    if (surface == NULL) return WGPU_FALSE;
    WaffleWgpuConnection *conn = surface->header.conn;
    waffle_wgpu_conn_lock(conn);
    WGPUBool waiting = surface->awaiting_credit ? WGPU_TRUE : WGPU_FALSE;
    waffle_wgpu_conn_unlock(conn);
    return waiting;
}

WaffleWgpuWaylandRevokeReason waffle_wgpu_surface_wayland_revoke_reason(WGPUSurface surface) {
    if (surface == NULL) return WAFFLE_WGPU_WAYLAND_REVOKE_NONE;
    WaffleWgpuConnection *conn = surface->header.conn;
    waffle_wgpu_conn_lock(conn);
    waffle_wgpu_obj_retain_internal(&surface->header);
    poll_single_surface_wayland_from_locked(conn, surface);
    WaffleWgpuWaylandRevokeReason reason = WAFFLE_WGPU_WAYLAND_REVOKE_NONE;
    if (surface->wl_surface != NULL && surface->wl_bridge != NULL
        && surface->wl_bridge->revoke_reason != NULL) {
        reason = surface->wl_bridge->revoke_reason(surface->wl_surface);
    }
    waffle_wgpu_obj_release_internal_locked(&surface->header);
    waffle_wgpu_conn_unlock(conn);
    return reason;
}
