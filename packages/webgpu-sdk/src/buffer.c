#include "waffle_wgpu_internal.h"

static void register_buffer(WaffleWgpuConnection *conn, struct WGPUBufferImpl *buf) {
    if (conn == NULL || buf == NULL) return;
    buf->next_buffer = conn->buffers;
    conn->buffers = buf;
}

static void unregister_buffer(WaffleWgpuConnection *conn, struct WGPUBufferImpl *buf) {
    if (conn == NULL || buf == NULL) return;
    struct WGPUBufferImpl **cur = &conn->buffers;
    while (*cur != NULL) {
        if (*cur == buf) {
            *cur = buf->next_buffer;
            buf->next_buffer = NULL;
            return;
        }
        cur = &(*cur)->next_buffer;
    }
}

void waffle_wgpu_buffers_invalidate_device(WaffleWgpuConnection *conn, WaffleGpuHandle device_handle) {
    if (conn == NULL || device_handle.id == 0u) return;
    struct WGPUBufferImpl *cur = conn->buffers;
    while (cur != NULL) {
        if (cur->device_handle.id == device_handle.id
            && cur->device_handle.generation == device_handle.generation) {
            cur->device_invalidated = 1u;
            cur->dirty_write = 0u;
            cur->mapped_at_creation = 0u;
        }
        cur = cur->next_buffer;
    }
}

static void emit_buffer_unmap_wire(WaffleWgpuConnection *conn, WaffleGpuHandle handle) {
    if (conn == NULL || conn->closed) return;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) != 0) return;
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_buffer_unmap(&ctx, handle);
    (void)waffle_wgpu_pub_commit(conn, &writer, 1);
}

static void emit_buffer_unmap_writes_wire(
    WaffleWgpuConnection *conn,
    WaffleGpuHandle handle,
    uint64_t offset,
    const uint8_t *data,
    size_t size
) {
    if (conn == NULL || conn->closed) return;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, size + 128u, &writer) != 0) return;
    WaffleGpuWriteRange range = { offset, data, size };
    waffle_gpu_encode_record_buffer_unmap_writes(&writer, handle, 1u, &range);
    (void)waffle_wgpu_pub_commit(conn, &writer, 1);
}

static void cancel_active_buffer_map(struct WGPUBufferImpl *buf, WGPUMapAsyncStatus status, const char *reason) {
    if (buf->map_state == WGPUBufferMapState_Unmapped) return;
    buf->map_generation += 1u;
    uint64_t fid = buf->map_future_id;
    buf->map_future_id = 0u;
    buf->map_state = WGPUBufferMapState_Unmapped;
    buf->mapped_at_creation = 0u;
    buf->dirty_write = 0u;
    free(buf->shadow);
    buf->shadow = NULL;
    buf->map_offset = 0u;
    buf->map_size = 0u;
    buf->map_slice_done = 0u;
    if (fid != 0u) {
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)status;
        res.message = waffle_wgpu_dup_cstr(reason, &res.message_len);
        waffle_wgpu_future_settle(buf->header.conn, fid, &res);
    }
}

void waffle_wgpu_buffer_cancel_retired_map(
    WaffleWgpuConnection *conn,
    struct WGPUBufferImpl *buf,
    uint32_t map_generation,
    int emit_unmap
) {
    if (buf == NULL || buf->destroyed) return;
    if (buf->map_state != WGPUBufferMapState_Pending) return;
    if (buf->map_generation != map_generation) return;
    buf->map_generation += 1u;
    buf->map_future_id = 0u;
    buf->map_state = WGPUBufferMapState_Unmapped;
    buf->mapped_at_creation = 0u;
    buf->dirty_write = 0u;
    free(buf->shadow);
    buf->shadow = NULL;
    buf->map_offset = 0u;
    buf->map_size = 0u;
    buf->map_slice_done = 0u;
    if (emit_unmap && !buf->device_invalidated) {
        emit_buffer_unmap_wire(conn, buf->header.handle);
    }
}

static void buffer_unmap_locked(struct WGPUBufferImpl *buffer) {
    if (buffer == NULL || buffer->destroyed) return;
    if (buffer->map_state == WGPUBufferMapState_Unmapped) return;
    WaffleWgpuConnection *conn = buffer->header.conn;
    if (buffer->map_state == WGPUBufferMapState_Pending) {
        cancel_active_buffer_map(buffer, WGPUMapAsyncStatus_Aborted, "Buffer unmapped before map completed");
        if (!buffer->device_invalidated) {
            emit_buffer_unmap_wire(conn, buffer->header.handle);
        }
        return;
    }
    int is_write = buffer->mapped_at_creation || (buffer->map_mode == WGPUMapMode_Write);
    if (!buffer->device_invalidated) {
        if (is_write && buffer->dirty_write && buffer->shadow != NULL && buffer->map_size > 0u) {
            emit_buffer_unmap_writes_wire(
                conn, buffer->header.handle, buffer->map_offset, buffer->shadow, (size_t)buffer->map_size
            );
        } else if (is_write) {
            emit_buffer_unmap_wire(conn, buffer->header.handle);
        }
    }
    /* Read maps already emitted native buffer.unmap after the last slice. */
    buffer->map_generation += 1u;
    buffer->map_state = WGPUBufferMapState_Unmapped;
    buffer->mapped_at_creation = 0u;
    buffer->dirty_write = 0u;
    free(buffer->shadow);
    buffer->shadow = NULL;
    buffer->map_offset = 0u;
    buffer->map_size = 0u;
    buffer->map_slice_done = 0u;
}

static void buffer_on_last_ext_ref(WaffleWgpuObjectHeader *hdr) {
    struct WGPUBufferImpl *buf = (struct WGPUBufferImpl *)hdr;
    if (buf->map_state == WGPUBufferMapState_Pending) {
        cancel_active_buffer_map(buf, WGPUMapAsyncStatus_Aborted, "Buffer released while mapping");
        return;
    }
    if (buf->map_state == WGPUBufferMapState_Mapped) {
        buffer_unmap_locked(buf);
    }
}

static void buffer_destroy_obj(WaffleWgpuObjectHeader *hdr) {
    struct WGPUBufferImpl *buf = (struct WGPUBufferImpl *)hdr;
    unregister_buffer(hdr->conn, buf);
    free(buf->shadow);
    buf->shadow = NULL;
}

static int enqueue_next_map_slice(struct WGPUBufferImpl *buf) {
    uint64_t remaining = buf->map_size - buf->map_slice_done;
    uint64_t chunk = (remaining > WAFFLE_WGPU_MAP_SLICE_BYTES)
        ? WAFFLE_WGPU_MAP_SLICE_BYTES
        : remaining;
    WaffleWgpuPayloadOp *op = (WaffleWgpuPayloadOp *)calloc(1u, sizeof(*op));
    if (op == NULL) return -1;
    op->kind = WAFFLE_PAYLOAD_OP_MAP_SLICE;
    op->future_id = buf->map_future_id;
    op->target_obj = &buf->header;
    op->map_generation = buf->map_generation;
    op->map_mode = buf->map_mode;
    op->slice_offset = buf->map_offset + buf->map_slice_done;
    op->slice_size = chunk;
    waffle_wgpu_obj_retain_internal(&buf->header);
    waffle_wgpu_payload_enqueue(buf->header.conn, op);
    return 0;
}

void waffle_wgpu_buffer_on_slice_complete(
    WaffleWgpuConnection *conn,
    struct WGPUBufferImpl *buf,
    WaffleWgpuPayloadOp *op,
    WGPUMapAsyncStatus status,
    WaffleGpuStringSlice message,
    const uint8_t *payload_bytes,
    uint32_t payload_len
) {
    if (buf == NULL || op == NULL) {
        free(op);
        return;
    }
    int stale = buf->destroyed || buf->map_generation != op->map_generation
        || buf->map_state != WGPUBufferMapState_Pending;
    if (stale) {
        waffle_wgpu_obj_release_internal_locked(&buf->header);
        free(op);
        return;
    }
    if (status != WGPUMapAsyncStatus_Success) {
        uint64_t fid = buf->map_future_id;
        buf->map_future_id = 0u;
        buf->map_state = WGPUBufferMapState_Unmapped;
        free(buf->shadow);
        buf->shadow = NULL;
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)status;
        res.message = waffle_wgpu_dup_slice(message, &res.message_len);
        waffle_wgpu_future_settle(conn, fid, &res);
        waffle_wgpu_obj_release_internal_locked(&buf->header);
        free(op);
        return;
    }

    uint64_t dest_off = op->slice_offset - buf->map_offset;
    uint64_t copy_len = op->slice_size;
    if (copy_len > (uint64_t)payload_len) copy_len = (uint64_t)payload_len;
    if (buf->shadow != NULL && payload_bytes != NULL && copy_len > 0u) {
        memcpy(buf->shadow + (size_t)dest_off, payload_bytes, (size_t)copy_len);
    }

    if (op->map_mode == WGPUMapMode_Read) {
        emit_buffer_unmap_wire(conn, buf->header.handle);
        buf->map_slice_done += op->slice_size;
        if (buf->map_slice_done < buf->map_size) {
            int next_rc = enqueue_next_map_slice(buf);
            waffle_wgpu_obj_release_internal_locked(&buf->header);
            free(op);
            if (next_rc != 0) {
                cancel_active_buffer_map(buf, WGPUMapAsyncStatus_Error, "Out of memory queueing map slice");
            }
            return;
        }
    } else {
        buf->map_slice_done = buf->map_size;
    }

    uint64_t fid = buf->map_future_id;
    buf->map_future_id = 0u;
    buf->map_state = WGPUBufferMapState_Mapped;
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)WGPUMapAsyncStatus_Success;
    waffle_wgpu_future_settle(conn, fid, &res);
    waffle_wgpu_obj_release_internal_locked(&buf->header);
    free(op);
}

WGPUBuffer wgpuDeviceCreateBuffer(WGPUDevice device, WGPUBufferDescriptor const *descriptor) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }

    struct WGPUBufferImpl *buf = (struct WGPUBufferImpl *)calloc(1u, sizeof(*buf));
    if (buf == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(
        &buf->header, conn, h, WAFFLE_GPU_OBJECT_BUFFER, 1u,
        buffer_on_last_ext_ref, buffer_destroy_obj
    );
    buf->device_handle = device->header.handle;
    buf->device_invalidated = (device->destroyed || device->lost) ? 1u : 0u;
    buf->size = descriptor->size;
    buf->usage = descriptor->usage;
    buf->map_state = WGPUBufferMapState_Unmapped;
    register_buffer(conn, buf);

    if (descriptor->mappedAtCreation) {
        if (descriptor->size > WAFFLE_WGPU_SAFE_RECORD_LIMIT) {
            buf->header.wire_published = 0u;
            waffle_wgpu_obj_release_locked(&buf->header);
            waffle_wgpu_conn_unlock(conn);
            return NULL;
        }
        buf->shadow = (descriptor->size == 0u) ? NULL : (uint8_t *)calloc(1u, (size_t)descriptor->size);
        if (descriptor->size > 0u && buf->shadow == NULL) {
            buf->header.wire_published = 0u;
            waffle_wgpu_obj_release_locked(&buf->header);
            waffle_wgpu_conn_unlock(conn);
            return NULL;
        }
        buf->map_state = WGPUBufferMapState_Mapped;
        buf->map_mode = WGPUMapMode_Write;
        buf->map_offset = 0u;
        buf->map_size = descriptor->size;
        buf->mapped_at_creation = 1u;
    }

    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 256u, &writer) != 0) {
        buf->header.wire_published = 0u;
        buf->device_invalidated = 1u;
        waffle_wgpu_obj_release_locked(&buf->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_buffer(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        buf->header.wire_published = 0u;
        buf->device_invalidated = 1u;
        waffle_wgpu_obj_release_locked(&buf->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return buf;
}

static WGPUFuture settle_immediate_map_error_locked(
    WaffleWgpuConnection *conn,
    WGPUBufferMapCallbackInfo cb_info,
    WGPUMapAsyncStatus status,
    const char *msg
) {
    WGPUFuture zero = { 0u };
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_BUFFER_MAP, cb_info.mode, cb_info.userdata1, cb_info.userdata2
    );
    if (f == NULL) return zero;
    f->cb.buffer_map = cb_info.callback;
    uint64_t fid = f->id;
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)status;
    res.message = waffle_wgpu_dup_cstr(msg, &res.message_len);
    waffle_wgpu_future_settle(conn, fid, &res);
    WGPUFuture out = { fid };
    return out;
}

static WGPUFuture buffer_map_async_locked(
    WaffleWgpuConnection *conn,
    WGPUBuffer buffer,
    WGPUMapMode mode,
    size_t offset,
    size_t size,
    WGPUBufferMapCallbackInfo callbackInfo
) {
    WGPUFuture zero = { 0u };
    if (conn->instance_retired) {
        WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
            conn, WAFFLE_FUTURE_BUFFER_MAP, callbackInfo.mode,
            callbackInfo.userdata1, callbackInfo.userdata2
        );
        if (f == NULL) return zero;
        f->cb.buffer_map = callbackInfo.callback;
        uint64_t fid = f->id;
        waffle_wgpu_future_cancel_instance_retired(conn, f);
        WGPUFuture out = { fid };
        return out;
    }
    if (buffer->destroyed) {
        return settle_immediate_map_error_locked(conn, callbackInfo, WGPUMapAsyncStatus_Error, "Buffer is destroyed");
    }
    if (buffer->map_state != WGPUBufferMapState_Unmapped) {
        return settle_immediate_map_error_locked(conn, callbackInfo, WGPUMapAsyncStatus_Error, "Buffer is already mapped or pending");
    }
    if (mode != WGPUMapMode_Read && mode != WGPUMapMode_Write) {
        return settle_immediate_map_error_locked(conn, callbackInfo, WGPUMapAsyncStatus_Error, "Invalid map mode");
    }
    uint64_t uoffset = (uint64_t)offset;
    if (uoffset > buffer->size || (uoffset % WAFFLE_WGPU_MAP_OFFSET_ALIGN) != 0u) {
        return settle_immediate_map_error_locked(conn, callbackInfo, WGPUMapAsyncStatus_Error, "Invalid map offset");
    }
    uint64_t actual_size = (size == WGPU_WHOLE_MAP_SIZE) ? (buffer->size - uoffset) : (uint64_t)size;
    if (actual_size > buffer->size - uoffset || (actual_size % WAFFLE_WGPU_MAP_SIZE_ALIGN) != 0u) {
        return settle_immediate_map_error_locked(conn, callbackInfo, WGPUMapAsyncStatus_Error, "Invalid map size");
    }
    if (actual_size > (uint64_t)SIZE_MAX) {
        return settle_immediate_map_error_locked(
            conn, callbackInfo, WGPUMapAsyncStatus_Error, "Map size exceeds address space"
        );
    }
    if (mode == WGPUMapMode_Write && actual_size > WAFFLE_WGPU_MAP_SLICE_BYTES) {
        return settle_immediate_map_error_locked(
            conn, callbackInfo, WGPUMapAsyncStatus_Error, "MAP_WRITE exceeds 512 KiB payload limit"
        );
    }

    uint8_t *shadow = (actual_size == 0u) ? NULL : (uint8_t *)calloc(1u, (size_t)actual_size);
    if (actual_size > 0u && shadow == NULL) {
        return settle_immediate_map_error_locked(conn, callbackInfo, WGPUMapAsyncStatus_Error, "Out of memory");
    }
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_BUFFER_MAP, callbackInfo.mode, callbackInfo.userdata1, callbackInfo.userdata2
    );
    if (f == NULL) {
        free(shadow);
        return zero;
    }
    f->cb.buffer_map = callbackInfo.callback;
    uint64_t fid = f->id;

    buffer->shadow = shadow;
    buffer->map_state = WGPUBufferMapState_Pending;
    buffer->map_mode = mode;
    buffer->map_offset = uoffset;
    buffer->map_size = actual_size;
    buffer->map_slice_done = 0u;
    buffer->dirty_write = 0u;
    buffer->map_generation += 1u;
    buffer->map_future_id = fid;

    if (enqueue_next_map_slice(buffer) != 0) {
        cancel_active_buffer_map(buffer, WGPUMapAsyncStatus_Error, "Out of memory");
    }
    WGPUFuture out = { fid };
    return out;
}

WGPUFuture wgpuBufferMapAsync(
    WGPUBuffer buffer,
    WGPUMapMode mode,
    size_t offset,
    size_t size,
    WGPUBufferMapCallbackInfo callbackInfo
) {
    WGPUFuture zero = { 0u };
    if (buffer == NULL) return zero;
    WaffleWgpuConnection *conn = buffer->header.conn;
    waffle_wgpu_conn_lock(conn);
    WGPUFuture out = buffer_map_async_locked(conn, buffer, mode, offset, size, callbackInfo);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return out;
}

void wgpuBufferUnmap(WGPUBuffer buffer) {
    if (buffer == NULL) return;
    WaffleWgpuConnection *conn = buffer->header.conn;
    waffle_wgpu_conn_lock(conn);
    buffer_unmap_locked(buffer);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuBufferDestroy(WGPUBuffer buffer) {
    if (buffer == NULL) return;
    WaffleWgpuConnection *conn = buffer->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (buffer->destroyed) {
        waffle_wgpu_conn_unlock(conn);
        return;
    }
    if (buffer->map_state == WGPUBufferMapState_Pending) {
        cancel_active_buffer_map(buffer, WGPUMapAsyncStatus_Aborted, "Buffer destroyed while mapping");
    } else if (buffer->map_state == WGPUBufferMapState_Mapped) {
        buffer->map_generation += 1u;
        buffer->map_state = WGPUBufferMapState_Unmapped;
        buffer->mapped_at_creation = 0u;
        buffer->dirty_write = 0u;
        free(buffer->shadow);
        buffer->shadow = NULL;
    }
    buffer->destroyed = 1u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_buffer_destroy(&ctx, buffer->header.handle);
        (void)waffle_wgpu_pub_commit(conn, &writer, 1);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

static int validate_mapped_subrange(
    const struct WGPUBufferImpl *buf,
    size_t offset,
    size_t size,
    int allow_whole_size,
    size_t *out_rel_off,
    size_t *out_len
) {
    if (buf == NULL || buf->map_state != WGPUBufferMapState_Mapped) return 0;
    if (!allow_whole_size && size == WGPU_WHOLE_MAP_SIZE) return 0;
    uint64_t uoff = (uint64_t)offset;
    if ((uoff % WAFFLE_WGPU_MAP_OFFSET_ALIGN) != 0u) return 0;
    if (uoff < buf->map_offset || uoff > buf->map_offset + buf->map_size) return 0;
    uint64_t ulen = 0u;
    if (allow_whole_size && size == WGPU_WHOLE_MAP_SIZE) {
        if (uoff > buf->size) return 0;
        ulen = buf->size - uoff;
    } else {
        ulen = (uint64_t)size;
    }
    if ((ulen % WAFFLE_WGPU_MAP_SIZE_ALIGN) != 0u) return 0;
    uint64_t rel = uoff - buf->map_offset;
    uint64_t max_len = buf->map_size - rel;
    if (ulen > max_len) return 0;
    if (rel > (uint64_t)SIZE_MAX || ulen > (uint64_t)SIZE_MAX) return 0;
    *out_rel_off = (size_t)rel;
    *out_len = (size_t)ulen;
    return 1;
}

void *wgpuBufferGetMappedRange(WGPUBuffer buffer, size_t offset, size_t size) {
    if (buffer == NULL) return NULL;
    WaffleWgpuConnection *conn = buffer->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (!buffer->mapped_at_creation && buffer->map_mode != WGPUMapMode_Write) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    size_t rel = 0u;
    size_t len = 0u;
    if (!validate_mapped_subrange(buffer, offset, size, 1, &rel, &len)) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    buffer->dirty_write = 1u;
    void *ptr = (len == 0u || buffer->shadow == NULL) ? NULL : (buffer->shadow + rel);
    waffle_wgpu_conn_unlock(conn);
    return ptr;
}

void const *wgpuBufferGetConstMappedRange(WGPUBuffer buffer, size_t offset, size_t size) {
    if (buffer == NULL) return NULL;
    WaffleWgpuConnection *conn = buffer->header.conn;
    waffle_wgpu_conn_lock(conn);
    size_t rel = 0u;
    size_t len = 0u;
    if (!validate_mapped_subrange(buffer, offset, size, 1, &rel, &len)) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    void const *ptr = (len == 0u || buffer->shadow == NULL) ? NULL : (buffer->shadow + rel);
    waffle_wgpu_conn_unlock(conn);
    return ptr;
}

WGPUStatus wgpuBufferReadMappedRange(WGPUBuffer buffer, size_t offset, void *data, size_t size) {
    if (buffer == NULL || size == WGPU_WHOLE_MAP_SIZE) return WGPUStatus_Error;
    if (size > 0u && data == NULL) return WGPUStatus_Error;
    WaffleWgpuConnection *conn = buffer->header.conn;
    waffle_wgpu_conn_lock(conn);
    size_t rel = 0u;
    size_t len = 0u;
    if (!validate_mapped_subrange(buffer, offset, size, 0, &rel, &len)) {
        waffle_wgpu_conn_unlock(conn);
        return WGPUStatus_Error;
    }
    if (len > 0u && buffer->shadow != NULL) {
        memcpy(data, buffer->shadow + rel, len);
    }
    waffle_wgpu_conn_unlock(conn);
    return WGPUStatus_Success;
}

WGPUStatus wgpuBufferWriteMappedRange(WGPUBuffer buffer, size_t offset, void const *data, size_t size) {
    if (buffer == NULL || size == WGPU_WHOLE_MAP_SIZE) return WGPUStatus_Error;
    if (size > 0u && data == NULL) return WGPUStatus_Error;
    WaffleWgpuConnection *conn = buffer->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (!buffer->mapped_at_creation && buffer->map_mode != WGPUMapMode_Write) {
        waffle_wgpu_conn_unlock(conn);
        return WGPUStatus_Error;
    }
    size_t rel = 0u;
    size_t len = 0u;
    if (!validate_mapped_subrange(buffer, offset, size, 0, &rel, &len)) {
        waffle_wgpu_conn_unlock(conn);
        return WGPUStatus_Error;
    }
    buffer->dirty_write = 1u;
    if (len > 0u && buffer->shadow != NULL) {
        memcpy(buffer->shadow + rel, data, len);
    }
    waffle_wgpu_conn_unlock(conn);
    return WGPUStatus_Success;
}

WGPUBufferMapState wgpuBufferGetMapState(WGPUBuffer buffer) {
    if (buffer == NULL) return WGPUBufferMapState_Unmapped;
    WaffleWgpuConnection *conn = buffer->header.conn;
    waffle_wgpu_conn_lock(conn);
    WGPUBufferMapState st = buffer->map_state;
    waffle_wgpu_conn_unlock(conn);
    return st;
}

uint64_t wgpuBufferGetSize(WGPUBuffer buffer) {
    return (buffer == NULL) ? 0u : buffer->size;
}

WGPUBufferUsage wgpuBufferGetUsage(WGPUBuffer buffer) {
    return (buffer == NULL) ? WGPUBufferUsage_None : buffer->usage;
}

void wgpuBufferSetLabel(WGPUBuffer buffer, WGPUStringView label) {
    if (buffer == NULL) return;
    WaffleWgpuConnection *conn = buffer->header.conn;
    waffle_wgpu_conn_lock(conn);
    size_t slen = waffle_wgpu_string_len(label);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, slen + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_buffer_set_label(&ctx, buffer->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuBufferAddRef(WGPUBuffer buffer) {
    if (buffer != NULL) waffle_wgpu_obj_add_ref(&buffer->header);
}

void wgpuBufferRelease(WGPUBuffer buffer) {
    if (buffer != NULL) waffle_wgpu_obj_release(&buffer->header);
}
