#define _POSIX_C_SOURCE 200809L
#include "waffle_wgpu_internal.h"
#include <time.h>

enum {
    WAFFLE_WGPU_DISPATCH_BATCH_CAP = 16u
};

void waffle_wgpu_cond_init(waffle_cond_t *c) {
#if defined(__wasm_atomics__) || defined(_REENTRANT)
    pthread_condattr_t attr;
    pthread_condattr_init(&attr);
    (void)pthread_condattr_setclock(&attr, CLOCK_MONOTONIC);
    pthread_cond_init(c, &attr);
    pthread_condattr_destroy(&attr);
#else
    *c = 0u;
#endif
}

int waffle_wgpu_cond_timedwait_ns(waffle_cond_t *c, waffle_mutex_t *m, int64_t timeout_ns) {
#if defined(__wasm_atomics__) || defined(_REENTRANT)
    if (timeout_ns < 0) {
        pthread_cond_wait(c, m);
        return 0;
    }
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return ETIMEDOUT;
    }
    uint64_t total_ns = (uint64_t)ts.tv_nsec + (uint64_t)timeout_ns;
    ts.tv_sec += (time_t)(total_ns / UINT64_C(1000000000));
    ts.tv_nsec = (long)(total_ns % UINT64_C(1000000000));
    return pthread_cond_timedwait(c, m, &ts);
#else
    (void)c;
    (void)m;
    (void)timeout_ns;
    return 0;
#endif
}

void waffle_wgpu_conn_wake_waiters(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    conn->state_epoch += 1u;
    waffle_cond_broadcast(&conn->wait_cond);
}

static void waffle_wgpu_conn_close_runtime(WaffleWgpuConnection *conn) {
    if (conn == NULL || !conn->opened || conn->runtime_closed) return;
    conn->runtime_closed = 1u;
    (void)waffle_runtime_gpu_close(conn->conn_id);
}

#ifdef WAFFLE_WGPU_THREADED
static void stop_and_join_dispatcher_for_destroy(WaffleWgpuConnection *conn) {
    waffle_mutex_lock(&conn->mutex);
    conn->dispatcher_stop = 1u;
    if (conn->opened && !conn->closed) {
        (void)waffle_wgpu_conn_flush(conn);
    }
    waffle_wgpu_conn_close_runtime(conn);
    waffle_cond_broadcast(&conn->wait_cond);

    int should_join = 0;
    pthread_t disp_tid = conn->dispatcher_thread;
    if (conn->dispatcher_started) {
        conn->dispatcher_started = 0u;
        if (pthread_equal(pthread_self(), disp_tid)) {
            (void)pthread_detach(disp_tid);
        } else {
            should_join = 1;
        }
    }
    waffle_mutex_unlock(&conn->mutex);

    if (should_join) {
        (void)pthread_join(disp_tid, NULL);
    }
}
#endif

static void waffle_wgpu_conn_destroy(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
#ifdef WAFFLE_WGPU_THREADED
    stop_and_join_dispatcher_for_destroy(conn);
#else
    if (conn->opened && !conn->closed) {
        (void)waffle_wgpu_conn_flush(conn);
    }
    waffle_wgpu_conn_close_runtime(conn);
#endif
    waffle_wgpu_conn_mark_closed(conn, 0u);
    waffle_wgpu_uncaptured_free_all(conn);
    if (conn->futures != NULL) {
        for (size_t i = 0u; i < conn->futures_cap; ++i) {
            waffle_wgpu_future_free_result(&conn->futures[i].result);
        }
        free(conn->futures);
    }
    free(conn->pub_buf);
    free(conn->comp_buf);
    free(conn->discard_buf);
    waffle_cond_destroy(&conn->wait_cond);
    waffle_mutex_destroy(&conn->mutex);
    free(conn);
}

static void waffle_wgpu_obj_finalize_locked(WaffleWgpuObjectHeader *hdr) {
    WaffleWgpuConnection *conn = hdr->conn;
    if (hdr->wire_published && !hdr->wire_released) {
        hdr->wire_released = 1u;
        waffle_wgpu_handle_release_published(conn, hdr->object_kind, hdr->handle);
    } else if (!hdr->wire_published && !hdr->wire_released) {
        hdr->wire_released = 1u;
        waffle_wgpu_handle_reclaim_unpublished(conn, hdr->handle);
    }
    if (hdr->destroy != NULL) {
        hdr->destroy(hdr);
    }
    free(hdr);
    waffle_wgpu_conn_release(conn);
}

WaffleWgpuConnection *waffle_wgpu_conn_create(void) {
    WaffleWgpuConnection *conn = (WaffleWgpuConnection *)calloc(1u, sizeof(*conn));
    if (conn == NULL) return NULL;
    waffle_mutex_init(&conn->mutex);
    waffle_wgpu_cond_init(&conn->wait_cond);
    waffle_atomic_store(&conn->conn_refs, 1u);
    conn->handles[WAFFLE_GPU_ROOT_ID].generation = WAFFLE_GPU_ROOT_GENERATION;
    conn->handles[WAFFLE_GPU_ROOT_ID].in_use = 1u;
    conn->next_handle_hint = 2u;
    conn->next_wire_token = 1u;
    conn->next_future_id = 1u;
    conn->futures_free_head = WAFFLE_WGPU_FREE_NONE;

    conn->pub_buf = (uint8_t *)malloc(WAFFLE_WGPU_PUB_INITIAL_BYTES);
    conn->comp_buf = (uint8_t *)malloc(WAFFLE_WGPU_COMPLETION_BUF_BYTES);
    conn->futures = (WaffleWgpuGuestFuture *)calloc(
        WAFFLE_WGPU_INITIAL_FUTURES_CAP, sizeof(WaffleWgpuGuestFuture)
    );
    if (conn->pub_buf == NULL || conn->comp_buf == NULL || conn->futures == NULL) {
        waffle_wgpu_conn_destroy(conn);
        return NULL;
    }
    conn->pub_cap = WAFFLE_WGPU_PUB_INITIAL_BYTES;
    conn->comp_cap = WAFFLE_WGPU_COMPLETION_BUF_BYTES;
    conn->futures_cap = WAFFLE_WGPU_INITIAL_FUTURES_CAP;
    for (size_t i = 0u; i < conn->futures_cap; ++i) {
        conn->futures[i].next_free = (i + 1u < conn->futures_cap) ? (i + 1u) : WAFFLE_WGPU_FREE_NONE;
    }
    conn->futures_free_head = 0u;
    return conn;
}

void waffle_wgpu_conn_retain(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    (void)waffle_atomic_inc(&conn->conn_refs);
}

#ifdef WAFFLE_WGPU_THREADED
int waffle_wgpu_conn_try_retain(WaffleWgpuConnection *conn) {
    if (conn == NULL) return 0;
    return waffle_atomic_try_inc_nonzero(&conn->conn_refs);
}

int waffle_wgpu_conn_release_check(WaffleWgpuConnection *conn) {
    if (conn == NULL) return 0;
    if (waffle_atomic_dec(&conn->conn_refs) == 0u) {
        waffle_wgpu_conn_destroy(conn);
        return 1;
    }
    return 0;
}
#endif

void waffle_wgpu_conn_release(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    if (waffle_atomic_dec(&conn->conn_refs) == 0u) {
        waffle_wgpu_conn_destroy(conn);
    }
}

void waffle_wgpu_conn_lock(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    waffle_wgpu_conn_retain(conn);
    waffle_mutex_lock(&conn->mutex);
}

void waffle_wgpu_conn_unlock(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    waffle_mutex_unlock(&conn->mutex);
    waffle_wgpu_conn_release(conn);
}

static int dispatch_spontaneous_loop_and_release(WaffleWgpuConnection *conn) {
    for (;;) {
        if (conn->spontaneous_ready_count == 0u && conn->uncaptured_head == NULL) {
            waffle_mutex_unlock(&conn->mutex);
#ifdef WAFFLE_WGPU_THREADED
            return waffle_wgpu_conn_release_check(conn);
#else
            waffle_wgpu_conn_release(conn);
            return 0;
#endif
        }
        WaffleWgpuPendingUncapturedError *uncaptured = conn->uncaptured_head;
        conn->uncaptured_head = NULL;
        conn->uncaptured_tail = NULL;

        WaffleWgpuGuestFuture batch[WAFFLE_WGPU_DISPATCH_BATCH_CAP];
        size_t count = waffle_wgpu_take_spontaneous_ready(
            conn, batch, WAFFLE_WGPU_DISPATCH_BATCH_CAP
        );
        int more = (conn->spontaneous_ready_count > 0u);
        waffle_mutex_unlock(&conn->mutex);

        waffle_wgpu_dispatch_pending_unlocked(conn, uncaptured, batch, count);
        if (!more) {
#ifdef WAFFLE_WGPU_THREADED
            return waffle_wgpu_conn_release_check(conn);
#else
            waffle_wgpu_conn_release(conn);
            return 0;
#endif
        }
        waffle_mutex_lock(&conn->mutex);
    }
}

#ifdef WAFFLE_WGPU_THREADED
int waffle_wgpu_conn_dispatch_spontaneous_and_release(WaffleWgpuConnection *conn) {
    if (conn == NULL) return 0;
    return dispatch_spontaneous_loop_and_release(conn);
}
#endif

void waffle_wgpu_conn_unlock_and_dispatch(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    (void)dispatch_spontaneous_loop_and_release(conn);
}

void waffle_wgpu_conn_mark_closed(WaffleWgpuConnection *conn, uint32_t reason) {
    if (conn == NULL) return;
    waffle_wgpu_conn_close_runtime(conn);
    if (conn->closed) return;
    conn->closed = 1u;
    conn->closed_reason = reason;
    conn->pub_len = 0u;
    waffle_wgpu_surfaces_mark_all_lost(conn);
    waffle_wgpu_payload_abort_all(conn);
    waffle_wgpu_async_pipe_abort_all(conn);
    waffle_wgpu_futures_settle_all_closed(conn);
    waffle_wgpu_conn_wake_waiters(conn);
}

#ifdef WAFFLE_WGPU_THREADED
static int start_dispatcher_quiescent_locked(WaffleWgpuConnection *conn) {
    conn->dispatcher_stop = 0u;
    conn->dispatcher_exited = 0u;
    conn->dispatcher_ready = 0u;
    if (pthread_create(&conn->dispatcher_thread, NULL, waffle_wgpu_dispatcher_main, conn) != 0) {
        waffle_wgpu_conn_mark_closed(conn, 0u);
        return -1;
    }
    conn->dispatcher_started = 1u;
    while (!conn->dispatcher_ready && !conn->dispatcher_exited && !conn->closed) {
        waffle_cond_wait(&conn->wait_cond, &conn->mutex);
    }
    return conn->closed ? -1 : 0;
}
#endif

int waffle_wgpu_conn_ensure_open(WaffleWgpuConnection *conn) {
    if (conn == NULL || conn->closed) return -1;
    if (conn->opened) {
#ifdef WAFFLE_WGPU_THREADED
        while (conn->dispatcher_started && !conn->dispatcher_ready
               && !conn->dispatcher_exited && !conn->closed) {
            waffle_cond_wait(&conn->wait_cond, &conn->mutex);
        }
        return conn->closed ? -1 : 0;
#else
        return 0;
#endif
    }
    uint32_t id = 0u;
    int32_t rc = waffle_runtime_gpu_open(0u, &id);
    if (rc < 0 || id == 0u) {
        waffle_wgpu_conn_mark_closed(conn, 0u);
        return -1;
    }
    conn->conn_id = id;
    conn->opened = 1u;
#ifdef WAFFLE_WGPU_THREADED
    return start_dispatcher_quiescent_locked(conn);
#else
    return 0;
#endif
}

int waffle_wgpu_conn_flush(WaffleWgpuConnection *conn) {
    if (conn == NULL) return -1;
    if (conn->pub_len == 0u) return conn->closed ? -1 : 0;
    if (conn->closed) {
        conn->pub_len = 0u;
        return -1;
    }
    if (waffle_wgpu_conn_ensure_open(conn) != 0) {
        conn->pub_len = 0u;
        return -1;
    }
    size_t to_send = conn->pub_len;
    conn->pub_len = 0u;
    int32_t rc = waffle_runtime_gpu_append(conn->conn_id, conn->pub_buf, (uint32_t)to_send);
    if (rc < 0) {
        waffle_wgpu_conn_mark_closed(conn, 0u);
        return -1;
    }
    return 0;
}

WaffleGpuHandle waffle_wgpu_handle_alloc(WaffleWgpuConnection *conn) {
    WaffleGpuHandle zero = { 0u, 0u };
    if (conn == NULL) return zero;
    uint32_t span = WAFFLE_WGPU_MAX_HANDLES - 1u;
    for (uint32_t step = 0u; step < span; ++step) {
        uint32_t id = 2u + ((conn->next_handle_hint - 2u + step) % span);
        WaffleWgpuHandleSlot *slot = &conn->handles[id];
        if (slot->in_use || slot->generation == UINT32_MAX) continue;
        slot->in_use = 1u;
        slot->generation += 1u;
        conn->next_handle_hint = (id == WAFFLE_WGPU_MAX_HANDLES) ? 2u : (id + 1u);
        WaffleGpuHandle out = { id, slot->generation };
        return out;
    }
    return zero;
}

void waffle_wgpu_handle_reclaim_unpublished(WaffleWgpuConnection *conn, WaffleGpuHandle h) {
    if (conn == NULL || h.id <= WAFFLE_GPU_ROOT_ID || h.id > WAFFLE_WGPU_MAX_HANDLES) return;
    WaffleWgpuHandleSlot *slot = &conn->handles[h.id];
    if (!slot->in_use || slot->generation != h.generation) return;
    slot->generation -= 1u;
    slot->in_use = 0u;
}

void waffle_wgpu_handle_release_published(
    WaffleWgpuConnection *conn,
    uint32_t object_kind,
    WaffleGpuHandle h
) {
    if (conn == NULL || h.id == 0u || h.id > WAFFLE_WGPU_MAX_HANDLES) return;
    if (h.id == WAFFLE_GPU_ROOT_ID && h.generation == WAFFLE_GPU_ROOT_GENERATION) return;
    WaffleWgpuHandleSlot *slot = &conn->handles[h.id];
    if (!slot->in_use || slot->generation != h.generation) return;
    if (!conn->closed && conn->opened) {
        WaffleGpuWriter writer;
        if (waffle_wgpu_pub_begin(conn, 32u, &writer) == 0) {
            waffle_gpu_encode_record_release(&writer, object_kind, h);
            (void)waffle_wgpu_pub_commit(conn, &writer, 0);
        }
    }
    slot->in_use = 0u;
}

void waffle_wgpu_obj_init(
    WaffleWgpuObjectHeader *hdr,
    WaffleWgpuConnection *conn,
    WaffleGpuHandle handle,
    uint32_t object_kind,
    uint8_t wire_published,
    void (*on_last_ext_ref)(WaffleWgpuObjectHeader *),
    void (*destroy)(WaffleWgpuObjectHeader *)
) {
    waffle_wgpu_conn_retain(conn);
    hdr->conn = conn;
    hdr->handle = handle;
    hdr->object_kind = object_kind;
    waffle_atomic_store(&hdr->ext_ref, 1u);
    waffle_atomic_store(&hdr->int_ref, 0u);
    hdr->wire_published = wire_published;
    hdr->wire_released = 0u;
    hdr->on_last_ext_ref = on_last_ext_ref;
    hdr->destroy = destroy;
}

void waffle_wgpu_obj_add_ref(WaffleWgpuObjectHeader *hdr) {
    if (hdr == NULL) return;
    (void)waffle_atomic_inc(&hdr->ext_ref);
}

void waffle_wgpu_obj_release_locked(WaffleWgpuObjectHeader *hdr) {
    if (hdr == NULL) return;
    uint32_t rem = waffle_atomic_dec(&hdr->ext_ref);
    if (rem > 0u) return;
    if (hdr->on_last_ext_ref != NULL) {
        waffle_wgpu_obj_retain_internal(hdr);
        hdr->on_last_ext_ref(hdr);
        waffle_wgpu_obj_release_internal_locked(hdr);
        return;
    }
    if (waffle_atomic_load(&hdr->int_ref) == 0u) {
        waffle_wgpu_obj_finalize_locked(hdr);
    }
}

void waffle_wgpu_obj_release(WaffleWgpuObjectHeader *hdr) {
    if (hdr == NULL) return;
    WaffleWgpuConnection *conn = hdr->conn;
    waffle_wgpu_conn_lock(conn);
    waffle_wgpu_obj_release_locked(hdr);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void waffle_wgpu_obj_retain_internal(WaffleWgpuObjectHeader *hdr) {
    if (hdr == NULL) return;
    (void)waffle_atomic_inc(&hdr->int_ref);
}

void waffle_wgpu_obj_release_internal_locked(WaffleWgpuObjectHeader *hdr) {
    if (hdr == NULL) return;
    uint32_t rem = waffle_atomic_dec(&hdr->int_ref);
    if (rem > 0u) return;
    if (waffle_atomic_load(&hdr->ext_ref) == 0u) {
        waffle_wgpu_obj_finalize_locked(hdr);
    }
}

WaffleGpuHandle waffle_wgpu_resolve_handle_direct(
    const void *object,
    uint32_t object_kind,
    void *userdata
) {
    (void)userdata;
    WaffleGpuHandle zero = { 0u, 0u };
    if (object == NULL) return zero;
    const WaffleWgpuObjectHeader *hdr = (const WaffleWgpuObjectHeader *)object;
    if (hdr->object_kind != object_kind) return zero;
    return hdr->handle;
}

static int waffle_wgpu_pub_grow(WaffleWgpuConnection *conn, size_t required) {
    if (required > WAFFLE_WGPU_LOGICAL_RECORD_LIMIT) return -1;
    size_t new_cap = conn->pub_cap;
    while (new_cap < required) {
        size_t doubled = new_cap * 2u;
        new_cap = (doubled > WAFFLE_WGPU_LOGICAL_RECORD_LIMIT)
            ? WAFFLE_WGPU_LOGICAL_RECORD_LIMIT
            : doubled;
    }
    uint8_t *grown = (uint8_t *)realloc(conn->pub_buf, new_cap);
    if (grown == NULL) return -1;
    conn->pub_buf = grown;
    conn->pub_cap = new_cap;
    return 0;
}

int waffle_wgpu_pub_begin(WaffleWgpuConnection *conn, size_t min_bytes, WaffleGpuWriter *out_writer) {
    if (conn == NULL || out_writer == NULL) return -1;
    if (waffle_wgpu_conn_ensure_open(conn) != 0) return -1;
    if (min_bytes > WAFFLE_WGPU_LOGICAL_RECORD_LIMIT) return -1;
    if (conn->pub_len > 0u && conn->pub_len + min_bytes > WAFFLE_WGPU_SAFE_RECORD_LIMIT) {
        if (waffle_wgpu_conn_flush(conn) != 0) return -1;
    }
    if (conn->pub_len + min_bytes > conn->pub_cap) {
        if (waffle_wgpu_pub_grow(conn, conn->pub_len + min_bytes) != 0) return -1;
    }
    out_writer->data = conn->pub_buf + conn->pub_len;
    out_writer->capacity = conn->pub_cap - conn->pub_len;
    out_writer->offset = 0u;
    out_writer->error = 0;
    return 0;
}

int waffle_wgpu_pub_commit(WaffleWgpuConnection *conn, const WaffleGpuWriter *writer, int force_flush) {
    if (conn == NULL || writer == NULL || writer->error) return -1;
    conn->pub_len += writer->offset;
    if (force_flush || conn->pub_len >= WAFFLE_WGPU_PUB_AUTO_FLUSH_BYTES) {
        return waffle_wgpu_conn_flush(conn);
    }
    return 0;
}

/* Chunked wgpuQueueWriteBuffer (> 8 MiB split into <= 8 MiB 4-byte-aligned records). */
static void write_buffer_chunk(
    WaffleWgpuConnection *conn,
    WaffleGpuHandle queue_handle,
    WGPUBuffer buffer,
    uint64_t offset,
    const uint8_t *bytes,
    size_t chunk_size,
    int force_flush
) {
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, chunk_size + 128u, &writer) != 0) return;
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_queue_write_buffer(&ctx, queue_handle, buffer, offset, bytes, chunk_size);
    (void)waffle_wgpu_pub_commit(conn, &writer, force_flush);
}

void wgpuQueueWriteBuffer(
    WGPUQueue queue,
    WGPUBuffer buffer,
    uint64_t bufferOffset,
    void const *data,
    size_t size
) {
    if (queue == NULL || buffer == NULL) return;
    if (size > 0u && data == NULL) return;
    WaffleWgpuConnection *conn = queue->header.conn;
    waffle_wgpu_conn_lock(conn);
    const uint8_t *src = (const uint8_t *)data;
    if (size <= WAFFLE_WGPU_WRITE_CHUNK_BYTES) {
        write_buffer_chunk(conn, queue->header.handle, buffer, bufferOffset, src, size, 0);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return;
    }
    size_t written = 0u;
    while (written < size && !conn->closed) {
        size_t rem = size - written;
        size_t chunk = (rem > WAFFLE_WGPU_WRITE_CHUNK_BYTES) ? WAFFLE_WGPU_WRITE_CHUNK_BYTES : rem;
        write_buffer_chunk(conn, queue->header.handle, buffer, bufferOffset + written, src + written, chunk, 1);
        written += chunk;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

typedef struct WaffleTextureBlockInfo {
    uint32_t block_width;
    uint32_t block_height;
    uint32_t bytes_per_block;
} WaffleTextureBlockInfo;

static int texture_format_block_info(WGPUTextureFormat format, WaffleTextureBlockInfo *out) {
    switch (format) {
        case WGPUTextureFormat_R8Unorm:
        case WGPUTextureFormat_R8Snorm:
        case WGPUTextureFormat_R8Uint:
        case WGPUTextureFormat_R8Sint:
        case WGPUTextureFormat_Stencil8:
            *out = (WaffleTextureBlockInfo){ 1u, 1u, 1u };
            return 1;
        case WGPUTextureFormat_R16Unorm:
        case WGPUTextureFormat_R16Snorm:
        case WGPUTextureFormat_R16Uint:
        case WGPUTextureFormat_R16Sint:
        case WGPUTextureFormat_R16Float:
        case WGPUTextureFormat_RG8Unorm:
        case WGPUTextureFormat_RG8Snorm:
        case WGPUTextureFormat_RG8Uint:
        case WGPUTextureFormat_RG8Sint:
        case WGPUTextureFormat_Depth16Unorm:
            *out = (WaffleTextureBlockInfo){ 1u, 1u, 2u };
            return 1;
        case WGPUTextureFormat_R32Float:
        case WGPUTextureFormat_R32Uint:
        case WGPUTextureFormat_R32Sint:
        case WGPUTextureFormat_RG16Unorm:
        case WGPUTextureFormat_RG16Snorm:
        case WGPUTextureFormat_RG16Uint:
        case WGPUTextureFormat_RG16Sint:
        case WGPUTextureFormat_RG16Float:
        case WGPUTextureFormat_RGBA8Unorm:
        case WGPUTextureFormat_RGBA8UnormSrgb:
        case WGPUTextureFormat_RGBA8Snorm:
        case WGPUTextureFormat_RGBA8Uint:
        case WGPUTextureFormat_RGBA8Sint:
        case WGPUTextureFormat_BGRA8Unorm:
        case WGPUTextureFormat_BGRA8UnormSrgb:
        case WGPUTextureFormat_RGB10A2Uint:
        case WGPUTextureFormat_RGB10A2Unorm:
        case WGPUTextureFormat_RG11B10Ufloat:
        case WGPUTextureFormat_RGB9E5Ufloat:
        case WGPUTextureFormat_Depth24Plus:
        case WGPUTextureFormat_Depth24PlusStencil8:
        case WGPUTextureFormat_Depth32Float:
        case WGPUTextureFormat_Depth32FloatStencil8:
            *out = (WaffleTextureBlockInfo){ 1u, 1u, 4u };
            return 1;
        case WGPUTextureFormat_RG32Float:
        case WGPUTextureFormat_RG32Uint:
        case WGPUTextureFormat_RG32Sint:
        case WGPUTextureFormat_RGBA16Unorm:
        case WGPUTextureFormat_RGBA16Snorm:
        case WGPUTextureFormat_RGBA16Uint:
        case WGPUTextureFormat_RGBA16Sint:
        case WGPUTextureFormat_RGBA16Float:
            *out = (WaffleTextureBlockInfo){ 1u, 1u, 8u };
            return 1;
        case WGPUTextureFormat_RGBA32Float:
        case WGPUTextureFormat_RGBA32Uint:
        case WGPUTextureFormat_RGBA32Sint:
            *out = (WaffleTextureBlockInfo){ 1u, 1u, 16u };
            return 1;
        case WGPUTextureFormat_BC1RGBAUnorm:
        case WGPUTextureFormat_BC1RGBAUnormSrgb:
        case WGPUTextureFormat_BC4RUnorm:
        case WGPUTextureFormat_BC4RSnorm:
        case WGPUTextureFormat_ETC2RGB8Unorm:
        case WGPUTextureFormat_ETC2RGB8UnormSrgb:
        case WGPUTextureFormat_ETC2RGB8A1Unorm:
        case WGPUTextureFormat_ETC2RGB8A1UnormSrgb:
        case WGPUTextureFormat_EACR11Unorm:
        case WGPUTextureFormat_EACR11Snorm:
            *out = (WaffleTextureBlockInfo){ 4u, 4u, 8u };
            return 1;
        case WGPUTextureFormat_BC2RGBAUnorm:
        case WGPUTextureFormat_BC2RGBAUnormSrgb:
        case WGPUTextureFormat_BC3RGBAUnorm:
        case WGPUTextureFormat_BC3RGBAUnormSrgb:
        case WGPUTextureFormat_BC5RGUnorm:
        case WGPUTextureFormat_BC5RGSnorm:
        case WGPUTextureFormat_BC6HRGBUfloat:
        case WGPUTextureFormat_BC6HRGBFloat:
        case WGPUTextureFormat_BC7RGBAUnorm:
        case WGPUTextureFormat_BC7RGBAUnormSrgb:
        case WGPUTextureFormat_ETC2RGBA8Unorm:
        case WGPUTextureFormat_ETC2RGBA8UnormSrgb:
        case WGPUTextureFormat_EACRG11Unorm:
        case WGPUTextureFormat_EACRG11Snorm:
        case WGPUTextureFormat_ASTC4x4Unorm:
        case WGPUTextureFormat_ASTC4x4UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 4u, 4u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC5x4Unorm:
        case WGPUTextureFormat_ASTC5x4UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 5u, 4u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC5x5Unorm:
        case WGPUTextureFormat_ASTC5x5UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 5u, 5u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC6x5Unorm:
        case WGPUTextureFormat_ASTC6x5UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 6u, 5u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC6x6Unorm:
        case WGPUTextureFormat_ASTC6x6UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 6u, 6u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC8x5Unorm:
        case WGPUTextureFormat_ASTC8x5UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 8u, 5u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC8x6Unorm:
        case WGPUTextureFormat_ASTC8x6UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 8u, 6u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC8x8Unorm:
        case WGPUTextureFormat_ASTC8x8UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 8u, 8u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC10x5Unorm:
        case WGPUTextureFormat_ASTC10x5UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 10u, 5u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC10x6Unorm:
        case WGPUTextureFormat_ASTC10x6UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 10u, 6u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC10x8Unorm:
        case WGPUTextureFormat_ASTC10x8UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 10u, 8u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC10x10Unorm:
        case WGPUTextureFormat_ASTC10x10UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 10u, 10u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC12x10Unorm:
        case WGPUTextureFormat_ASTC12x10UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 12u, 10u, 16u };
            return 1;
        case WGPUTextureFormat_ASTC12x12Unorm:
        case WGPUTextureFormat_ASTC12x12UnormSrgb:
            *out = (WaffleTextureBlockInfo){ 12u, 12u, 16u };
            return 1;
        default:
            return 0;
    }
}

static void emit_write_texture_record(
    WaffleWgpuConnection *conn,
    WaffleGpuHandle queue_handle,
    const WGPUTexelCopyTextureInfo *dest,
    const uint8_t *bytes,
    size_t byte_len,
    const WGPUTexelCopyBufferLayout *layout,
    const WGPUExtent3D *extent,
    int force_flush
) {
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, byte_len + 256u, &writer) != 0) return;
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_queue_write_texture(&ctx, queue_handle, dest, bytes, byte_len, layout, extent);
    (void)waffle_wgpu_pub_commit(conn, &writer, force_flush);
}

static uint32_t choose_block_rows_per_tile(uint32_t bytes_per_row, uint32_t total_block_rows, uint32_t bh) {
    uint32_t max_rows = WAFFLE_WGPU_WRITE_CHUNK_BYTES / bytes_per_row;
    if (max_rows == 0u) return 1u;
    if (bh == 1u && max_rows >= WAFFLE_WGPU_TEXTURE_TILE_ROW_ALIGN && total_block_rows > max_rows) {
        max_rows -= (max_rows % WAFFLE_WGPU_TEXTURE_TILE_ROW_ALIGN);
    }
    return max_rows;
}

static int checked_u64_mul(uint64_t a, uint64_t b, uint64_t *out) {
    if (a != 0u && b > UINT64_MAX / a) return 0;
    *out = a * b;
    return 1;
}

static int checked_u64_add(uint64_t a, uint64_t b, uint64_t *out) {
    if (b > UINT64_MAX - a) return 0;
    *out = a + b;
    return 1;
}

typedef struct WaffleWriteTextureSpan {
    uint32_t bpr;
    uint32_t rpi;
    uint32_t blocks_y;
    uint64_t bytes_in_last_row;
    uint64_t image_bytes;
    uint64_t required_bytes;
} WaffleWriteTextureSpan;

static int compute_write_texture_span(
    const WGPUTexelCopyBufferLayout *layout,
    const WGPUExtent3D *write_size,
    WaffleTextureBlockInfo block,
    WaffleWriteTextureSpan *out
) {
    if (write_size->width == 0u || write_size->height == 0u || write_size->depthOrArrayLayers == 0u) {
        return 0;
    }
    if (write_size->width > UINT32_MAX - (block.block_width - 1u)) return 0;
    if (write_size->height > UINT32_MAX - (block.block_height - 1u)) return 0;

    uint32_t blocks_x = (write_size->width + block.block_width - 1u) / block.block_width;
    uint32_t blocks_y = (write_size->height + block.block_height - 1u) / block.block_height;
    uint64_t bytes_in_last_row = 0u;
    if (!checked_u64_mul((uint64_t)blocks_x, (uint64_t)block.bytes_per_block, &bytes_in_last_row)) {
        return 0;
    }

    uint32_t bpr = layout->bytesPerRow;
    if (bpr == 0u || bpr == WGPU_COPY_STRIDE_UNDEFINED) {
        if (blocks_y > 1u || write_size->depthOrArrayLayers > 1u) return 0;
        out->bpr = 0u;
        out->rpi = 1u;
        out->blocks_y = 1u;
        out->bytes_in_last_row = bytes_in_last_row;
        out->image_bytes = bytes_in_last_row;
        out->required_bytes = bytes_in_last_row;
        return 1;
    }
    if ((uint64_t)bpr < bytes_in_last_row) return 0;

    uint32_t rpi = (layout->rowsPerImage == WGPU_COPY_STRIDE_UNDEFINED || layout->rowsPerImage == 0u)
        ? blocks_y
        : layout->rowsPerImage;
    if (write_size->depthOrArrayLayers > 1u && rpi < blocks_y) return 0;

    uint64_t image_bytes = 0u;
    uint64_t prefix_layers = 0u;
    if (write_size->depthOrArrayLayers > 1u) {
        if (!checked_u64_mul((uint64_t)bpr, (uint64_t)rpi, &image_bytes)) return 0;
        if (!checked_u64_mul((uint64_t)(write_size->depthOrArrayLayers - 1u), image_bytes, &prefix_layers)) {
            return 0;
        }
    }
    uint64_t last_layer_prefix = 0u;
    uint64_t last_layer_bytes = 0u;
    uint64_t required = 0u;
    if (!checked_u64_mul((uint64_t)(blocks_y - 1u), (uint64_t)bpr, &last_layer_prefix)) return 0;
    if (!checked_u64_add(last_layer_prefix, bytes_in_last_row, &last_layer_bytes)) return 0;
    if (!checked_u64_add(prefix_layers, last_layer_bytes, &required)) return 0;

    out->bpr = bpr;
    out->rpi = rpi;
    out->blocks_y = blocks_y;
    out->bytes_in_last_row = bytes_in_last_row;
    out->image_bytes = image_bytes;
    out->required_bytes = required;
    return 1;
}

static void write_texture_layer_rows(
    WaffleWgpuConnection *conn,
    WaffleGpuHandle queue_handle,
    const WGPUTexelCopyTextureInfo *base_dest,
    const uint8_t *layer_data,
    const WGPUExtent3D *write_size,
    const WaffleWriteTextureSpan *span,
    WaffleTextureBlockInfo block,
    uint32_t z_index
) {
    if (base_dest->origin.z > UINT32_MAX - z_index) return;
    uint32_t block_rows_per_tile = choose_block_rows_per_tile(span->bpr, span->blocks_y, block.block_height);
    uint32_t block_y = 0u;
    while (block_y < span->blocks_y && !conn->closed) {
        uint32_t tile_block_rows = span->blocks_y - block_y;
        if (tile_block_rows > block_rows_per_tile) tile_block_rows = block_rows_per_tile;

        uint64_t texel_y = (uint64_t)block_y * (uint64_t)block.block_height;
        if (texel_y >= (uint64_t)write_size->height) return;
        if (texel_y > (uint64_t)(UINT32_MAX - base_dest->origin.y)) return;

        uint64_t rem_texels = (uint64_t)write_size->height - texel_y;
        uint64_t tile_texel_h = (uint64_t)tile_block_rows * (uint64_t)block.block_height;
        if (tile_texel_h > rem_texels) tile_texel_h = rem_texels;

        uint64_t row_off = (uint64_t)block_y * (uint64_t)span->bpr;
        uint64_t tile_bytes = (uint64_t)(tile_block_rows - 1u) * (uint64_t)span->bpr
            + span->bytes_in_last_row;

        WGPUTexelCopyTextureInfo dest = *base_dest;
        dest.origin.y += (uint32_t)texel_y;
        dest.origin.z += z_index;
        WGPUTexelCopyBufferLayout layout = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
        layout.offset = 0u;
        layout.bytesPerRow = span->bpr;
        layout.rowsPerImage = tile_block_rows;
        WGPUExtent3D extent = *write_size;
        extent.height = (uint32_t)tile_texel_h;
        extent.depthOrArrayLayers = 1u;
        emit_write_texture_record(
            conn, queue_handle, &dest, layer_data + (size_t)row_off, (size_t)tile_bytes, &layout, &extent, 1
        );
        block_y += tile_block_rows;
    }
}

static void queue_write_texture_tiled_locked(
    WaffleWgpuConnection *conn,
    WaffleGpuHandle queue_handle,
    const WGPUTexelCopyTextureInfo *destination,
    const uint8_t *base,
    size_t avail,
    const WGPUTexelCopyBufferLayout *rebased_layout,
    const WGPUExtent3D *writeSize
) {
    if (destination->texture == NULL) return;
    WaffleTextureBlockInfo block;
    if (!texture_format_block_info(destination->texture->format, &block)) return;
    if ((destination->origin.x % block.block_width) != 0u) return;
    if ((destination->origin.y % block.block_height) != 0u) return;

    WaffleWriteTextureSpan span;
    if (!compute_write_texture_span(rebased_layout, writeSize, block, &span)) return;
    if (span.required_bytes > (uint64_t)avail) return;

    if (span.required_bytes <= WAFFLE_WGPU_WRITE_CHUNK_BYTES) {
        emit_write_texture_record(
            conn, queue_handle, destination, base, (size_t)span.required_bytes, rebased_layout, writeSize, 0
        );
        return;
    }
    if (span.bpr == 0u || span.bpr > WAFFLE_WGPU_SAFE_RECORD_LIMIT) return;

    for (uint32_t z = 0u; z < writeSize->depthOrArrayLayers && !conn->closed; ++z) {
        uint64_t layer_off = (uint64_t)z * span.image_bytes;
        write_texture_layer_rows(
            conn,
            queue_handle,
            destination,
            base + (size_t)layer_off,
            writeSize,
            &span,
            block,
            z
        );
    }
}

void wgpuQueueWriteTexture(
    WGPUQueue queue,
    WGPUTexelCopyTextureInfo const *destination,
    void const *data,
    size_t dataSize,
    WGPUTexelCopyBufferLayout const *dataLayout,
    WGPUExtent3D const *writeSize
) {
    if (queue == NULL || destination == NULL || dataLayout == NULL || writeSize == NULL) return;
    if (dataSize > 0u && data == NULL) return;
    WaffleWgpuConnection *conn = queue->header.conn;
    waffle_wgpu_conn_lock(conn);
    const uint8_t *src = (const uint8_t *)data;
    if (dataLayout->offset > (uint64_t)dataSize) {
        if (dataSize <= WAFFLE_WGPU_WRITE_CHUNK_BYTES) {
            emit_write_texture_record(conn, queue->header.handle, destination, src, dataSize, dataLayout, writeSize, 0);
        }
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return;
    }
    const uint8_t *base = src + (size_t)dataLayout->offset;
    size_t avail = dataSize - (size_t)dataLayout->offset;
    WGPUTexelCopyBufferLayout rebased = *dataLayout;
    rebased.offset = 0u;
    if (avail <= WAFFLE_WGPU_WRITE_CHUNK_BYTES) {
        emit_write_texture_record(conn, queue->header.handle, destination, base, avail, &rebased, writeSize, 0);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return;
    }
    queue_write_texture_tiled_locked(conn, queue->header.handle, destination, base, avail, &rebased, writeSize);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}
