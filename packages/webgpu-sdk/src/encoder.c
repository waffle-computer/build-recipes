#include "waffle_wgpu_internal.h"

enum {
    WAFFLE_ENCODER_BUF_INIT = 1024u,
    WAFFLE_DEP_LIST_INIT = 16u
};

static int byte_buf_reserve(WaffleWgpuByteBuf *buf, size_t extra) {
    if (buf->error) return -1;
    if (extra > WAFFLE_WGPU_SAFE_RECORD_LIMIT || buf->len > WAFFLE_WGPU_SAFE_RECORD_LIMIT - extra) {
        buf->error = 1u;
        return -1;
    }
    size_t need = buf->len + extra;
    if (need <= buf->cap && buf->data != NULL) return 0;
    size_t cap = (buf->cap == 0u) ? WAFFLE_ENCODER_BUF_INIT : buf->cap;
    while (cap < need) {
        cap *= 2u;
        if (cap > WAFFLE_WGPU_SAFE_RECORD_LIMIT) cap = WAFFLE_WGPU_SAFE_RECORD_LIMIT;
    }
    uint8_t *grown = (uint8_t *)realloc(buf->data, cap);
    if (grown == NULL) {
        buf->error = 1u;
        return -1;
    }
    buf->data = grown;
    buf->cap = cap;
    return 0;
}

static void byte_buf_free(WaffleWgpuByteBuf *buf) {
    free(buf->data);
    buf->data = NULL;
    buf->len = 0u;
    buf->cap = 0u;
}

static int dep_list_add(WaffleWgpuDepList *list, WaffleWgpuObjectHeader *hdr) {
    if (hdr == NULL) return 0;
    for (size_t i = 0u; i < list->len; ++i) {
        if (list->items[i] == hdr) return 0;
    }
    if (list->len == list->cap) {
        size_t next_cap = (list->cap == 0u) ? WAFFLE_DEP_LIST_INIT : (list->cap * 2u);
        WaffleWgpuObjectHeader **grown = (WaffleWgpuObjectHeader **)realloc(
            list->items, next_cap * sizeof(*grown)
        );
        if (grown == NULL) return -1;
        list->items = grown;
        list->cap = next_cap;
    }
    waffle_wgpu_obj_retain_internal(hdr);
    list->items[list->len++] = hdr;
    return 0;
}

static void dep_list_release_all(WaffleWgpuDepList *list, int mark_wire_published) {
    for (size_t i = 0u; i < list->len; ++i) {
        if (mark_wire_published) {
            list->items[i]->wire_published = 1u;
        }
        waffle_wgpu_obj_release_internal_locked(list->items[i]);
    }
    free(list->items);
    list->items = NULL;
    list->len = 0u;
    list->cap = 0u;
}

static WaffleGpuHandle encoder_resolve_handle(
    const void *object,
    uint32_t object_kind,
    void *userdata
) {
    WaffleGpuHandle zero = { 0u, 0u };
    if (object == NULL) return zero;
    WaffleWgpuObjectHeader *hdr = (WaffleWgpuObjectHeader *)(uintptr_t)object;
    if (hdr->object_kind != object_kind) return zero;
    WaffleWgpuDepList *deps = (WaffleWgpuDepList *)userdata;
    if (deps != NULL && dep_list_add(deps, hdr) != 0) return zero;
    return hdr->handle;
}

static int encoder_begin_record(
    WaffleWgpuByteBuf *buf,
    size_t reserve_bytes,
    WaffleWgpuDepList *deps,
    WaffleGpuWriter *writer,
    WaffleGpuEncodeContext *ctx
) {
    if (byte_buf_reserve(buf, reserve_bytes) != 0) return -1;
    writer->data = buf->data + buf->len;
    writer->capacity = buf->cap - buf->len;
    writer->offset = 0u;
    writer->error = 0;
    ctx->writer = writer;
    ctx->resolve_handle = encoder_resolve_handle;
    ctx->userdata = deps;
    return 0;
}

static void encoder_commit_record(WaffleWgpuByteBuf *buf, const WaffleGpuWriter *writer) {
    if (writer->error) {
        buf->error = 1u;
        return;
    }
    buf->len += writer->offset;
}

static int command_encoder_ready_for_top_cmd(struct WGPUCommandEncoderImpl *enc) {
    if (enc == NULL || enc->finished) return 0;
    if (enc->active_pass) {
        enc->cmds.error = 1u;
        return 0;
    }
    return !enc->cmds.error;
}

/* ------------------------------------------------------------------------- */
/* Destroy & last-ext-ref hooks                                              */
/* ------------------------------------------------------------------------- */
static void command_encoder_destroy(WaffleWgpuObjectHeader *hdr) {
    struct WGPUCommandEncoderImpl *enc = (struct WGPUCommandEncoderImpl *)hdr;
    byte_buf_free(&enc->cmds);
    /* Unfinished encoders reclaim unpublished pass handles locally (mark_wire_published = 0). */
    dep_list_release_all(&enc->owned_passes, 0);
    dep_list_release_all(&enc->deps, 0);
}

static void render_pass_on_last_ext_ref(WaffleWgpuObjectHeader *hdr) {
    struct WGPURenderPassEncoderImpl *pass = (struct WGPURenderPassEncoderImpl *)hdr;
    if (pass->parent != NULL) {
        struct WGPUCommandEncoderImpl *parent = pass->parent;
        pass->parent = NULL;
        waffle_wgpu_obj_release_internal_locked(&parent->header);
    }
}

static void render_pass_destroy(WaffleWgpuObjectHeader *hdr) {
    struct WGPURenderPassEncoderImpl *pass = (struct WGPURenderPassEncoderImpl *)hdr;
    if (pass->parent != NULL) {
        struct WGPUCommandEncoderImpl *parent = pass->parent;
        pass->parent = NULL;
        waffle_wgpu_obj_release_internal_locked(&parent->header);
    }
}

static void compute_pass_on_last_ext_ref(WaffleWgpuObjectHeader *hdr) {
    struct WGPUComputePassEncoderImpl *pass = (struct WGPUComputePassEncoderImpl *)hdr;
    if (pass->parent != NULL) {
        struct WGPUCommandEncoderImpl *parent = pass->parent;
        pass->parent = NULL;
        waffle_wgpu_obj_release_internal_locked(&parent->header);
    }
}

static void compute_pass_destroy(WaffleWgpuObjectHeader *hdr) {
    struct WGPUComputePassEncoderImpl *pass = (struct WGPUComputePassEncoderImpl *)hdr;
    if (pass->parent != NULL) {
        struct WGPUCommandEncoderImpl *parent = pass->parent;
        pass->parent = NULL;
        waffle_wgpu_obj_release_internal_locked(&parent->header);
    }
}

static void render_bundle_encoder_destroy(WaffleWgpuObjectHeader *hdr) {
    struct WGPURenderBundleEncoderImpl *enc = (struct WGPURenderBundleEncoderImpl *)hdr;
    byte_buf_free(&enc->cmds);
    dep_list_release_all(&enc->deps, 0);
}

/* ------------------------------------------------------------------------- */
/* CommandEncoder                                                            */
/* ------------------------------------------------------------------------- */
WGPUCommandEncoder wgpuDeviceCreateCommandEncoder(
    WGPUDevice device,
    WGPUCommandEncoderDescriptor const *descriptor
) {
    if (device == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }

    struct WGPUCommandEncoderImpl *enc = (struct WGPUCommandEncoderImpl *)calloc(1u, sizeof(*enc));
    if (enc == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(
        &enc->header, conn, h, WAFFLE_GPU_OBJECT_COMMAND_ENCODER, 1u, NULL, command_encoder_destroy
    );

    size_t label_len = (descriptor != NULL) ? waffle_wgpu_string_len(descriptor->label) : 0u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, label_len + 128u, &writer) != 0) {
        enc->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&enc->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_command_encoder(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        enc->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&enc->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return enc;
}

WGPURenderPassEncoder wgpuCommandEncoderBeginRenderPass(
    WGPUCommandEncoder commandEncoder,
    WGPURenderPassDescriptor const *descriptor
) {
    if (commandEncoder == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (!command_encoder_ready_for_top_cmd(commandEncoder)) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }

    struct WGPURenderPassEncoderImpl *pass = (struct WGPURenderPassEncoderImpl *)calloc(1u, sizeof(*pass));
    if (pass == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    /* Unpublished until CommandEncoderFinish emits 0x1001 encode.
       Parent ref is held only while pass has live external refs (breaks abandonment cycle). */
    waffle_wgpu_obj_init(
        &pass->header, conn, h, WAFFLE_GPU_OBJECT_RENDER_PASS_ENCODER, 0u,
        render_pass_on_last_ext_ref, render_pass_destroy
    );
    pass->parent = commandEncoder;
    waffle_wgpu_obj_retain_internal(&commandEncoder->header);

    size_t reserve = waffle_wgpu_string_len(descriptor->label)
        + descriptor->colorAttachmentCount * 128u + 512u;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (encoder_begin_record(&commandEncoder->cmds, reserve, &commandEncoder->deps, &writer, &ctx) != 0
        || dep_list_add(&commandEncoder->owned_passes, &pass->header) != 0) {
        waffle_wgpu_obj_release_locked(&pass->header);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_gpu_encode_call_command_encoder_begin_render_pass(&ctx, h, descriptor);
    encoder_commit_record(&commandEncoder->cmds, &writer);
    commandEncoder->active_pass = 1u;
    waffle_wgpu_conn_unlock(conn);
    return pass;
}

WGPUComputePassEncoder wgpuCommandEncoderBeginComputePass(
    WGPUCommandEncoder commandEncoder,
    WGPUComputePassDescriptor const *descriptor
) {
    if (commandEncoder == NULL) return NULL;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (!command_encoder_ready_for_top_cmd(commandEncoder)) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }

    struct WGPUComputePassEncoderImpl *pass = (struct WGPUComputePassEncoderImpl *)calloc(1u, sizeof(*pass));
    if (pass == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(
        &pass->header, conn, h, WAFFLE_GPU_OBJECT_COMPUTE_PASS_ENCODER, 0u,
        compute_pass_on_last_ext_ref, compute_pass_destroy
    );
    pass->parent = commandEncoder;
    waffle_wgpu_obj_retain_internal(&commandEncoder->header);

    size_t reserve = ((descriptor != NULL) ? waffle_wgpu_string_len(descriptor->label) : 0u) + 256u;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (encoder_begin_record(&commandEncoder->cmds, reserve, &commandEncoder->deps, &writer, &ctx) != 0
        || dep_list_add(&commandEncoder->owned_passes, &pass->header) != 0) {
        waffle_wgpu_obj_release_locked(&pass->header);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_gpu_encode_call_command_encoder_begin_compute_pass(&ctx, h, descriptor);
    encoder_commit_record(&commandEncoder->cmds, &writer);
    commandEncoder->active_pass = 1u;
    waffle_wgpu_conn_unlock(conn);
    return pass;
}

WGPUCommandBuffer wgpuCommandEncoderFinish(
    WGPUCommandEncoder commandEncoder,
    WGPUCommandBufferDescriptor const *descriptor
) {
    if (commandEncoder == NULL) return NULL;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (!command_encoder_ready_for_top_cmd(commandEncoder)) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    WaffleGpuHandle cb_h = waffle_wgpu_handle_alloc(conn);
    if (cb_h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }

    struct WGPUCommandBufferImpl *cb = (struct WGPUCommandBufferImpl *)calloc(1u, sizeof(*cb));
    if (cb == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, cb_h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&cb->header, conn, cb_h, WAFFLE_GPU_OBJECT_COMMAND_BUFFER, 0u, NULL, NULL);

    size_t label_len = (descriptor != NULL) ? waffle_wgpu_string_len(descriptor->label) : 0u;
    WaffleGpuWriter nested_writer;
    WaffleGpuEncodeContext nested_ctx;
    if (encoder_begin_record(&commandEncoder->cmds, label_len + 128u, &commandEncoder->deps, &nested_writer, &nested_ctx) != 0) {
        waffle_wgpu_obj_release_locked(&cb->header);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_gpu_encode_call_command_encoder_finish(&nested_ctx, cb_h, descriptor);
    encoder_commit_record(&commandEncoder->cmds, &nested_writer);
    if (commandEncoder->cmds.error) {
        waffle_wgpu_obj_release_locked(&cb->header);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }

    WaffleGpuWriter pub_writer;
    if (waffle_wgpu_pub_begin(conn, commandEncoder->cmds.len + 64u, &pub_writer) != 0) {
        waffle_wgpu_obj_release_locked(&cb->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_gpu_encode_record_encode(
        &pub_writer, commandEncoder->header.handle, commandEncoder->cmds.data, commandEncoder->cmds.len
    );
    if (waffle_wgpu_pub_commit(conn, &pub_writer, 0) != 0) {
        waffle_wgpu_obj_release_locked(&cb->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }

    commandEncoder->finished = 1u;
    cb->header.wire_published = 1u;
    byte_buf_free(&commandEncoder->cmds);
    /* Only NOW mark passes published and release them (0x1000 emitted strictly AFTER 0x1001). */
    dep_list_release_all(&commandEncoder->owned_passes, 1);
    dep_list_release_all(&commandEncoder->deps, 0);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return cb;
}

void wgpuCommandEncoderClearBuffer(
    WGPUCommandEncoder commandEncoder,
    WGPUBuffer buffer,
    uint64_t offset,
    uint64_t size
) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, 64u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_clear_buffer(&ctx, buffer, offset, size);
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderCopyBufferToBuffer(
    WGPUCommandEncoder commandEncoder,
    WGPUBuffer source,
    uint64_t sourceOffset,
    WGPUBuffer destination,
    uint64_t destinationOffset,
    uint64_t size
) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, 96u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_copy_buffer_to_buffer(
                &ctx, source, sourceOffset, destination, destinationOffset, size
            );
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderCopyBufferToTexture(
    WGPUCommandEncoder commandEncoder,
    WGPUTexelCopyBufferInfo const *source,
    WGPUTexelCopyTextureInfo const *destination,
    WGPUExtent3D const *copySize
) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, 192u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_copy_buffer_to_texture(&ctx, source, destination, copySize);
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderCopyTextureToBuffer(
    WGPUCommandEncoder commandEncoder,
    WGPUTexelCopyTextureInfo const *source,
    WGPUTexelCopyBufferInfo const *destination,
    WGPUExtent3D const *copySize
) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, 192u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_copy_texture_to_buffer(&ctx, source, destination, copySize);
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderCopyTextureToTexture(
    WGPUCommandEncoder commandEncoder,
    WGPUTexelCopyTextureInfo const *source,
    WGPUTexelCopyTextureInfo const *destination,
    WGPUExtent3D const *copySize
) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, 192u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_copy_texture_to_texture(&ctx, source, destination, copySize);
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderResolveQuerySet(
    WGPUCommandEncoder commandEncoder,
    WGPUQuerySet querySet,
    uint32_t firstQuery,
    uint32_t queryCount,
    WGPUBuffer destination,
    uint64_t destinationOffset
) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, 96u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_resolve_query_set(
                &ctx, querySet, firstQuery, queryCount, destination, destinationOffset
            );
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderInsertDebugMarker(WGPUCommandEncoder commandEncoder, WGPUStringView markerLabel) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, waffle_wgpu_string_len(markerLabel) + 64u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_insert_debug_marker(&ctx, markerLabel);
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderPushDebugGroup(WGPUCommandEncoder commandEncoder, WGPUStringView groupLabel) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, waffle_wgpu_string_len(groupLabel) + 64u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_push_debug_group(&ctx, groupLabel);
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderPopDebugGroup(WGPUCommandEncoder commandEncoder) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, 32u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_pop_debug_group(&ctx);
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderSetLabel(WGPUCommandEncoder commandEncoder, WGPUStringView label) {
    if (commandEncoder == NULL) return;
    WaffleWgpuConnection *conn = commandEncoder->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (command_encoder_ready_for_top_cmd(commandEncoder)) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&commandEncoder->cmds, waffle_wgpu_string_len(label) + 64u, &commandEncoder->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_command_encoder_set_label(&ctx, label);
            encoder_commit_record(&commandEncoder->cmds, &writer);
        }
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuCommandEncoderAddRef(WGPUCommandEncoder commandEncoder) {
    if (commandEncoder != NULL) waffle_wgpu_obj_add_ref(&commandEncoder->header);
}

void wgpuCommandEncoderRelease(WGPUCommandEncoder commandEncoder) {
    if (commandEncoder != NULL) waffle_wgpu_obj_release(&commandEncoder->header);
}

/* ------------------------------------------------------------------------- */
/* RenderPassEncoder                                                         */
/* ------------------------------------------------------------------------- */
static struct WGPUCommandEncoderImpl *active_render_parent(WGPURenderPassEncoder pass) {
    if (pass == NULL || pass->ended || pass->parent == NULL || pass->parent->finished) return NULL;
    return pass->parent;
}

static int begin_render_pass_record_locked(
    WGPURenderPassEncoder pass,
    size_t reserve_bytes,
    struct WGPUCommandEncoderImpl **out_enc,
    WaffleGpuWriter *writer,
    WaffleGpuEncodeContext *ctx
) {
    struct WGPUCommandEncoderImpl *enc = active_render_parent(pass);
    if (enc == NULL) return -1;
    if (encoder_begin_record(&enc->cmds, reserve_bytes, &enc->deps, writer, ctx) != 0) return -1;
    *out_enc = enc;
    return 0;
}

void wgpuRenderPassEncoderSetPipeline(WGPURenderPassEncoder pass, WGPURenderPipeline pipeline) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_pipeline(&ctx, pipeline);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderSetBindGroup(
    WGPURenderPassEncoder pass,
    uint32_t groupIndex,
    WGPUBindGroup group,
    size_t dynamicOffsetCount,
    uint32_t const *dynamicOffsets
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, dynamicOffsetCount * 4u + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_bind_group(&ctx, groupIndex, group, dynamicOffsetCount, dynamicOffsets);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderSetVertexBuffer(
    WGPURenderPassEncoder pass,
    uint32_t slot,
    WGPUBuffer buffer,
    uint64_t offset,
    uint64_t size
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_vertex_buffer(&ctx, slot, buffer, offset, size);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderSetIndexBuffer(
    WGPURenderPassEncoder pass,
    WGPUBuffer buffer,
    WGPUIndexFormat format,
    uint64_t offset,
    uint64_t size
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_index_buffer(&ctx, buffer, format, offset, size);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderDraw(
    WGPURenderPassEncoder pass,
    uint32_t vertexCount,
    uint32_t instanceCount,
    uint32_t firstVertex,
    uint32_t firstInstance
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_draw(&ctx, vertexCount, instanceCount, firstVertex, firstInstance);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderDrawIndexed(
    WGPURenderPassEncoder pass,
    uint32_t indexCount,
    uint32_t instanceCount,
    uint32_t firstIndex,
    int32_t baseVertex,
    uint32_t firstInstance
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_draw_indexed(
            &ctx, indexCount, instanceCount, firstIndex, baseVertex, firstInstance
        );
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderDrawIndirect(WGPURenderPassEncoder pass, WGPUBuffer indirectBuffer, uint64_t indirectOffset) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_draw_indirect(&ctx, indirectBuffer, indirectOffset);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderDrawIndexedIndirect(WGPURenderPassEncoder pass, WGPUBuffer indirectBuffer, uint64_t indirectOffset) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_draw_indexed_indirect(&ctx, indirectBuffer, indirectOffset);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderExecuteBundles(
    WGPURenderPassEncoder pass,
    size_t bundleCount,
    WGPURenderBundle const *bundles
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, bundleCount * 8u + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_execute_bundles(&ctx, bundleCount, bundles);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderBeginOcclusionQuery(WGPURenderPassEncoder pass, uint32_t queryIndex) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 32u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_begin_occlusion_query(&ctx, queryIndex);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderEndOcclusionQuery(WGPURenderPassEncoder pass) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 32u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_end_occlusion_query(&ctx);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderSetStencilReference(WGPURenderPassEncoder pass, uint32_t reference) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 32u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_stencil_reference(&ctx, reference);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderSetBlendConstant(WGPURenderPassEncoder pass, WGPUColor const *color) {
    if (pass == NULL || color == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_blend_constant(&ctx, color);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderSetViewport(
    WGPURenderPassEncoder pass,
    float x,
    float y,
    float width,
    float height,
    float minDepth,
    float maxDepth
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_viewport(&ctx, x, y, width, height, minDepth, maxDepth);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderSetScissorRect(
    WGPURenderPassEncoder pass,
    uint32_t x,
    uint32_t y,
    uint32_t width,
    uint32_t height
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_scissor_rect(&ctx, x, y, width, height);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderSetImmediates(
    WGPURenderPassEncoder pass,
    uint32_t offset,
    void const *data,
    size_t size
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, size + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_immediates(&ctx, offset, data, size);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderInsertDebugMarker(WGPURenderPassEncoder pass, WGPUStringView markerLabel) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, waffle_wgpu_string_len(markerLabel) + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_insert_debug_marker(&ctx, markerLabel);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderPushDebugGroup(WGPURenderPassEncoder pass, WGPUStringView groupLabel) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, waffle_wgpu_string_len(groupLabel) + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_push_debug_group(&ctx, groupLabel);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderPopDebugGroup(WGPURenderPassEncoder pass) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, 32u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_pop_debug_group(&ctx);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderSetLabel(WGPURenderPassEncoder pass, WGPUStringView label) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_pass_record_locked(pass, waffle_wgpu_string_len(label) + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_pass_encoder_set_label(&ctx, label);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderEnd(WGPURenderPassEncoder pass) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = active_render_parent(pass);
    if (enc != NULL) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&enc->cmds, 32u, &enc->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_render_pass_encoder_end(&ctx);
            encoder_commit_record(&enc->cmds, &writer);
        }
        pass->ended = 1u;
        enc->active_pass = 0u;
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderPassEncoderAddRef(WGPURenderPassEncoder pass) {
    if (pass != NULL) waffle_wgpu_obj_add_ref(&pass->header);
}

void wgpuRenderPassEncoderRelease(WGPURenderPassEncoder pass) {
    if (pass != NULL) waffle_wgpu_obj_release(&pass->header);
}

/* ------------------------------------------------------------------------- */
/* ComputePassEncoder                                                        */
/* ------------------------------------------------------------------------- */
static struct WGPUCommandEncoderImpl *active_compute_parent(WGPUComputePassEncoder pass) {
    if (pass == NULL || pass->ended || pass->parent == NULL || pass->parent->finished) return NULL;
    return pass->parent;
}

static int begin_compute_pass_record_locked(
    WGPUComputePassEncoder pass,
    size_t reserve_bytes,
    struct WGPUCommandEncoderImpl **out_enc,
    WaffleGpuWriter *writer,
    WaffleGpuEncodeContext *ctx
) {
    struct WGPUCommandEncoderImpl *enc = active_compute_parent(pass);
    if (enc == NULL) return -1;
    if (encoder_begin_record(&enc->cmds, reserve_bytes, &enc->deps, writer, ctx) != 0) return -1;
    *out_enc = enc;
    return 0;
}

void wgpuComputePassEncoderSetPipeline(WGPUComputePassEncoder pass, WGPUComputePipeline pipeline) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_compute_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_compute_pass_encoder_set_pipeline(&ctx, pipeline);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderSetBindGroup(
    WGPUComputePassEncoder pass,
    uint32_t groupIndex,
    WGPUBindGroup group,
    size_t dynamicOffsetCount,
    uint32_t const *dynamicOffsets
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_compute_pass_record_locked(pass, dynamicOffsetCount * 4u + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_compute_pass_encoder_set_bind_group(&ctx, groupIndex, group, dynamicOffsetCount, dynamicOffsets);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderSetImmediates(
    WGPUComputePassEncoder pass,
    uint32_t offset,
    void const *data,
    size_t size
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_compute_pass_record_locked(pass, size + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_compute_pass_encoder_set_immediates(&ctx, offset, data, size);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderDispatchWorkgroups(
    WGPUComputePassEncoder pass,
    uint32_t workgroupCountX,
    uint32_t workgroupCountY,
    uint32_t workgroupCountZ
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_compute_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_compute_pass_encoder_dispatch_workgroups(
            &ctx, workgroupCountX, workgroupCountY, workgroupCountZ
        );
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderDispatchWorkgroupsIndirect(
    WGPUComputePassEncoder pass,
    WGPUBuffer indirectBuffer,
    uint64_t indirectOffset
) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_compute_pass_record_locked(pass, 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_compute_pass_encoder_dispatch_workgroups_indirect(&ctx, indirectBuffer, indirectOffset);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderInsertDebugMarker(WGPUComputePassEncoder pass, WGPUStringView markerLabel) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_compute_pass_record_locked(pass, waffle_wgpu_string_len(markerLabel) + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_compute_pass_encoder_insert_debug_marker(&ctx, markerLabel);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderPushDebugGroup(WGPUComputePassEncoder pass, WGPUStringView groupLabel) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_compute_pass_record_locked(pass, waffle_wgpu_string_len(groupLabel) + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_compute_pass_encoder_push_debug_group(&ctx, groupLabel);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderPopDebugGroup(WGPUComputePassEncoder pass) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_compute_pass_record_locked(pass, 32u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_compute_pass_encoder_pop_debug_group(&ctx);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderSetLabel(WGPUComputePassEncoder pass, WGPUStringView label) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = NULL;
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_compute_pass_record_locked(pass, waffle_wgpu_string_len(label) + 64u, &enc, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_compute_pass_encoder_set_label(&ctx, label);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderEnd(WGPUComputePassEncoder pass) {
    if (pass == NULL) return;
    WaffleWgpuConnection *conn = pass->header.conn;
    waffle_wgpu_conn_lock(conn);
    struct WGPUCommandEncoderImpl *enc = active_compute_parent(pass);
    if (enc != NULL) {
        WaffleGpuWriter writer;
        WaffleGpuEncodeContext ctx;
        if (encoder_begin_record(&enc->cmds, 32u, &enc->deps, &writer, &ctx) == 0) {
            waffle_gpu_encode_call_compute_pass_encoder_end(&ctx);
            encoder_commit_record(&enc->cmds, &writer);
        }
        pass->ended = 1u;
        enc->active_pass = 0u;
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuComputePassEncoderAddRef(WGPUComputePassEncoder pass) {
    if (pass != NULL) waffle_wgpu_obj_add_ref(&pass->header);
}

void wgpuComputePassEncoderRelease(WGPUComputePassEncoder pass) {
    if (pass != NULL) waffle_wgpu_obj_release(&pass->header);
}

/* ------------------------------------------------------------------------- */
/* RenderBundleEncoder                                                       */
/* ------------------------------------------------------------------------- */
WGPURenderBundleEncoder wgpuDeviceCreateRenderBundleEncoder(
    WGPUDevice device,
    WGPURenderBundleEncoderDescriptor const *descriptor
) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }

    struct WGPURenderBundleEncoderImpl *enc = (struct WGPURenderBundleEncoderImpl *)calloc(1u, sizeof(*enc));
    if (enc == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(
        &enc->header, conn, h, WAFFLE_GPU_OBJECT_RENDER_BUNDLE_ENCODER, 1u, NULL, render_bundle_encoder_destroy
    );

    size_t reserve = waffle_wgpu_string_len(descriptor->label) + descriptor->colorFormatCount * 4u + 128u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, reserve, &writer) != 0) {
        enc->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&enc->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_render_bundle_encoder(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        enc->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&enc->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return enc;
}

WGPURenderBundle wgpuRenderBundleEncoderFinish(
    WGPURenderBundleEncoder enc,
    WGPURenderBundleDescriptor const *descriptor
) {
    if (enc == NULL) return NULL;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    if (enc->finished) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    WaffleGpuHandle rb_h = waffle_wgpu_handle_alloc(conn);
    if (rb_h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }

    struct WGPURenderBundleImpl *rb = (struct WGPURenderBundleImpl *)calloc(1u, sizeof(*rb));
    if (rb == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, rb_h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&rb->header, conn, rb_h, WAFFLE_GPU_OBJECT_RENDER_BUNDLE, 0u, NULL, NULL);

    size_t label_len = (descriptor != NULL) ? waffle_wgpu_string_len(descriptor->label) : 0u;
    WaffleGpuWriter nested_writer;
    WaffleGpuEncodeContext nested_ctx;
    if (encoder_begin_record(&enc->cmds, label_len + 128u, &enc->deps, &nested_writer, &nested_ctx) != 0) {
        waffle_wgpu_obj_release_locked(&rb->header);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_gpu_encode_call_render_bundle_encoder_finish(&nested_ctx, rb_h, descriptor);
    encoder_commit_record(&enc->cmds, &nested_writer);
    if (enc->cmds.error) {
        waffle_wgpu_obj_release_locked(&rb->header);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }

    WaffleGpuWriter pub_writer;
    if (waffle_wgpu_pub_begin(conn, enc->cmds.len + 64u, &pub_writer) != 0) {
        waffle_wgpu_obj_release_locked(&rb->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_gpu_encode_record_render_bundle(&pub_writer, enc->header.handle, enc->cmds.data, enc->cmds.len);
    if (waffle_wgpu_pub_commit(conn, &pub_writer, 0) != 0) {
        waffle_wgpu_obj_release_locked(&rb->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    enc->finished = 1u;
    rb->header.wire_published = 1u;
    byte_buf_free(&enc->cmds);
    dep_list_release_all(&enc->deps, 0);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return rb;
}

static int begin_render_bundle_record_locked(
    WGPURenderBundleEncoder enc,
    size_t reserve_bytes,
    WaffleGpuWriter *writer,
    WaffleGpuEncodeContext *ctx
) {
    if (enc == NULL || enc->finished) return -1;
    return encoder_begin_record(&enc->cmds, reserve_bytes, &enc->deps, writer, ctx);
}

void wgpuRenderBundleEncoderSetPipeline(WGPURenderBundleEncoder enc, WGPURenderPipeline pipeline) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_set_pipeline(&ctx, pipeline);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderSetBindGroup(
    WGPURenderBundleEncoder enc,
    uint32_t groupIndex,
    WGPUBindGroup group,
    size_t dynamicOffsetCount,
    uint32_t const *dynamicOffsets
) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, dynamicOffsetCount * 4u + 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_set_bind_group(&ctx, groupIndex, group, dynamicOffsetCount, dynamicOffsets);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderSetVertexBuffer(
    WGPURenderBundleEncoder enc,
    uint32_t slot,
    WGPUBuffer buffer,
    uint64_t offset,
    uint64_t size
) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_set_vertex_buffer(&ctx, slot, buffer, offset, size);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderSetIndexBuffer(
    WGPURenderBundleEncoder enc,
    WGPUBuffer buffer,
    WGPUIndexFormat format,
    uint64_t offset,
    uint64_t size
) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_set_index_buffer(&ctx, buffer, format, offset, size);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderSetImmediates(
    WGPURenderBundleEncoder enc,
    uint32_t offset,
    void const *data,
    size_t size
) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, size + 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_set_immediates(&ctx, offset, data, size);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderDraw(
    WGPURenderBundleEncoder enc,
    uint32_t vertexCount,
    uint32_t instanceCount,
    uint32_t firstVertex,
    uint32_t firstInstance
) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_draw(&ctx, vertexCount, instanceCount, firstVertex, firstInstance);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderDrawIndexed(
    WGPURenderBundleEncoder enc,
    uint32_t indexCount,
    uint32_t instanceCount,
    uint32_t firstIndex,
    int32_t baseVertex,
    uint32_t firstInstance
) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_draw_indexed(
            &ctx, indexCount, instanceCount, firstIndex, baseVertex, firstInstance
        );
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderDrawIndirect(WGPURenderBundleEncoder enc, WGPUBuffer indirectBuffer, uint64_t indirectOffset) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_draw_indirect(&ctx, indirectBuffer, indirectOffset);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderDrawIndexedIndirect(WGPURenderBundleEncoder enc, WGPUBuffer indirectBuffer, uint64_t indirectOffset) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_draw_indexed_indirect(&ctx, indirectBuffer, indirectOffset);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderInsertDebugMarker(WGPURenderBundleEncoder enc, WGPUStringView markerLabel) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, waffle_wgpu_string_len(markerLabel) + 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_insert_debug_marker(&ctx, markerLabel);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderPushDebugGroup(WGPURenderBundleEncoder enc, WGPUStringView groupLabel) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, waffle_wgpu_string_len(groupLabel) + 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_push_debug_group(&ctx, groupLabel);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderPopDebugGroup(WGPURenderBundleEncoder enc) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, 32u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_pop_debug_group(&ctx);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderSetLabel(WGPURenderBundleEncoder enc, WGPUStringView label) {
    if (enc == NULL) return;
    WaffleWgpuConnection *conn = enc->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    WaffleGpuEncodeContext ctx;
    if (begin_render_bundle_record_locked(enc, waffle_wgpu_string_len(label) + 64u, &writer, &ctx) == 0) {
        waffle_gpu_encode_call_render_bundle_encoder_set_label(&ctx, label);
        encoder_commit_record(&enc->cmds, &writer);
    }
    waffle_wgpu_conn_unlock(conn);
}

void wgpuRenderBundleEncoderAddRef(WGPURenderBundleEncoder enc) {
    if (enc != NULL) waffle_wgpu_obj_add_ref(&enc->header);
}

void wgpuRenderBundleEncoderRelease(WGPURenderBundleEncoder enc) {
    if (enc != NULL) waffle_wgpu_obj_release(&enc->header);
}
