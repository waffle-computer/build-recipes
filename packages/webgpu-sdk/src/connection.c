#include "waffle_wgpu_internal.h"

static void waffle_wgpu_obj_finalize(WaffleWgpuObjectHeader *hdr) {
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
}

WaffleWgpuConnection *waffle_wgpu_conn_create(void) {
    WaffleWgpuConnection *conn = (WaffleWgpuConnection *)calloc(1u, sizeof(*conn));
    if (conn == NULL) return NULL;
    waffle_mutex_init(&conn->mutex);
    conn->handles[WAFFLE_GPU_ROOT_ID].generation = WAFFLE_GPU_ROOT_GENERATION;
    conn->handles[WAFFLE_GPU_ROOT_ID].in_use = 1u;
    conn->next_handle_hint = 2u;
    conn->next_wire_token = 1u;
    conn->next_future_id = 1u;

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
    return conn;
}

void waffle_wgpu_conn_destroy(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    if (conn->opened && !conn->closed) {
        (void)waffle_wgpu_conn_flush(conn);
        (void)waffle_runtime_gpu_close(conn->conn_id);
        conn->closed = 1u;
    }
    waffle_wgpu_payload_abort_all(conn);
    waffle_wgpu_futures_settle_all_closed(conn);
    if (conn->futures != NULL) {
        for (size_t i = 0u; i < conn->futures_cap; ++i) {
            WaffleWgpuGuestFuture *f = &conn->futures[i];
            free(f->result.message);
            if (f->result.comp_messages != NULL) {
                for (size_t j = 0u; j < f->result.comp_message_count; ++j) {
                    free((void *)f->result.comp_messages[j].message.data);
                }
                free(f->result.comp_messages);
            }
        }
        free(conn->futures);
    }
    free(conn->pub_buf);
    free(conn->comp_buf);
    free(conn->discard_buf);
    waffle_mutex_destroy(&conn->mutex);
    free(conn);
}

void waffle_wgpu_conn_mark_closed(WaffleWgpuConnection *conn, uint32_t reason) {
    if (conn == NULL || conn->closed) return;
    conn->closed = 1u;
    conn->closed_reason = reason;
    conn->pub_len = 0u;
    waffle_wgpu_surfaces_mark_all_lost(conn);
    waffle_wgpu_payload_abort_all(conn);
    waffle_wgpu_futures_settle_all_closed(conn);
}

int waffle_wgpu_conn_ensure_open(WaffleWgpuConnection *conn) {
    if (conn == NULL || conn->closed) return -1;
    if (conn->opened) return 0;
    uint32_t id = 0u;
    int32_t rc = waffle_runtime_gpu_open(0u, &id);
    if (rc < 0 || id == 0u) {
        waffle_wgpu_conn_mark_closed(conn, 0u);
        return -1;
    }
    conn->conn_id = id;
    conn->opened = 1u;
    return 0;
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

void waffle_wgpu_obj_release(WaffleWgpuObjectHeader *hdr) {
    if (hdr == NULL) return;
    uint32_t rem = waffle_atomic_dec(&hdr->ext_ref);
    if (rem > 0u) return;
    if (hdr->on_last_ext_ref != NULL) {
        hdr->on_last_ext_ref(hdr);
    }
    if (waffle_atomic_load(&hdr->int_ref) == 0u) {
        waffle_wgpu_obj_finalize(hdr);
    }
}

void waffle_wgpu_obj_retain_internal(WaffleWgpuObjectHeader *hdr) {
    if (hdr == NULL) return;
    (void)waffle_atomic_inc(&hdr->int_ref);
}

void waffle_wgpu_obj_release_internal(WaffleWgpuObjectHeader *hdr) {
    if (hdr == NULL) return;
    uint32_t rem = waffle_atomic_dec(&hdr->int_ref);
    if (rem > 0u) return;
    if (waffle_atomic_load(&hdr->ext_ref) == 0u) {
        waffle_wgpu_obj_finalize(hdr);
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
    const uint8_t *src = (const uint8_t *)data;
    if (size <= WAFFLE_WGPU_WRITE_CHUNK_BYTES) {
        write_buffer_chunk(conn, queue->header.handle, buffer, bufferOffset, src, size, 0);
        return;
    }
    size_t written = 0u;
    while (written < size) {
        size_t rem = size - written;
        size_t chunk = (rem > WAFFLE_WGPU_WRITE_CHUNK_BYTES) ? WAFFLE_WGPU_WRITE_CHUNK_BYTES : rem;
        write_buffer_chunk(conn, queue->header.handle, buffer, bufferOffset + written, src + written, chunk, 1);
        written += chunk;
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

static uint32_t choose_rows_per_tile(uint32_t bytes_per_row, uint32_t total_rows) {
    uint32_t max_rows = WAFFLE_WGPU_WRITE_CHUNK_BYTES / bytes_per_row;
    if (max_rows == 0u) return 1u;
    if (max_rows >= WAFFLE_WGPU_TEXTURE_TILE_ROW_ALIGN && total_rows > max_rows) {
        max_rows -= (max_rows % WAFFLE_WGPU_TEXTURE_TILE_ROW_ALIGN);
    }
    return max_rows;
}

static void write_texture_layer_rows(
    WaffleWgpuConnection *conn,
    WaffleGpuHandle queue_handle,
    const WGPUTexelCopyTextureInfo *base_dest,
    const uint8_t *layer_data,
    size_t layer_avail,
    uint32_t bytes_per_row,
    const WGPUExtent3D *write_size,
    uint32_t z_index
) {
    uint32_t rows_per_tile = choose_rows_per_tile(bytes_per_row, write_size->height);
    uint32_t y = 0u;
    while (y < write_size->height) {
        uint32_t tile_rows = write_size->height - y;
        if (tile_rows > rows_per_tile) tile_rows = rows_per_tile;
        size_t row_off = (size_t)y * (size_t)bytes_per_row;
        if (row_off >= layer_avail) return;
        size_t need = (size_t)tile_rows * (size_t)bytes_per_row;
        size_t avail = layer_avail - row_off;
        size_t tile_bytes = (need < avail) ? need : avail;

        WGPUTexelCopyTextureInfo dest = *base_dest;
        dest.origin.y += y;
        dest.origin.z += z_index;
        WGPUTexelCopyBufferLayout layout = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
        layout.offset = 0u;
        layout.bytesPerRow = bytes_per_row;
        layout.rowsPerImage = tile_rows;
        WGPUExtent3D extent = *write_size;
        extent.height = tile_rows;
        extent.depthOrArrayLayers = 1u;
        emit_write_texture_record(conn, queue_handle, &dest, layer_data + row_off, tile_bytes, &layout, &extent, 1);
        y += tile_rows;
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
    const uint8_t *src = (const uint8_t *)data;
    if (dataSize <= WAFFLE_WGPU_WRITE_CHUNK_BYTES) {
        emit_write_texture_record(conn, queue->header.handle, destination, src, dataSize, dataLayout, writeSize, 0);
        return;
    }
    uint32_t bpr = dataLayout->bytesPerRow;
    if (bpr == 0u || bpr == WGPU_COPY_STRIDE_UNDEFINED) {
        if (dataSize > WAFFLE_WGPU_SAFE_RECORD_LIMIT) return;
        emit_write_texture_record(conn, queue->header.handle, destination, src, dataSize, dataLayout, writeSize, 1);
        return;
    }
    if (bpr > WAFFLE_WGPU_SAFE_RECORD_LIMIT) return;
    if (dataLayout->offset > dataSize) return;
    const uint8_t *base = src + (size_t)dataLayout->offset;
    size_t avail = dataSize - (size_t)dataLayout->offset;
    uint32_t depth = writeSize->depthOrArrayLayers;
    if (depth == 0u) return;
    uint32_t rpi = (dataLayout->rowsPerImage == WGPU_COPY_STRIDE_UNDEFINED || dataLayout->rowsPerImage == 0u)
        ? writeSize->height
        : dataLayout->rowsPerImage;
    size_t image_bytes = (size_t)bpr * (size_t)rpi;
    for (uint32_t z = 0u; z < depth; ++z) {
        size_t layer_off = (size_t)z * image_bytes;
        if (layer_off >= avail) return;
        write_texture_layer_rows(
            conn,
            queue->header.handle,
            destination,
            base + layer_off,
            avail - layer_off,
            bpr,
            writeSize,
            z
        );
    }
}
