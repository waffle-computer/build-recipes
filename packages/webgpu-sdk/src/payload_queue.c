#include "waffle_wgpu_internal.h"

static uint8_t *ensure_discard_buffer(WaffleWgpuConnection *conn, size_t need) {
    size_t req = (need == 0u) ? 1u : need;
    if (req > WAFFLE_GPU_PAYLOAD_DATABYTES) req = WAFFLE_GPU_PAYLOAD_DATABYTES;
    if (conn->discard_cap >= req && conn->discard_buf != NULL) return conn->discard_buf;
    uint8_t *grown = (uint8_t *)realloc(conn->discard_buf, req);
    if (grown == NULL) return NULL;
    conn->discard_buf = grown;
    conn->discard_cap = req;
    return conn->discard_buf;
}

static int consume_payload_bytes(
    WaffleWgpuConnection *conn,
    WaffleGpuHandle payload,
    uint32_t length,
    int discard_only,
    uint8_t **out_bytes
) {
    *out_bytes = NULL;
    if (payload.id == 0u || payload.generation == 0u) return 0;
    if (conn->closed) return -1;
    uint8_t dummy = 0u;
    if (discard_only) {
        uint8_t *dst = (length == 0u) ? &dummy : ensure_discard_buffer(conn, length);
        if (dst == NULL) return -1;
        int32_t rc = waffle_runtime_gpu_payload(conn->conn_id, &payload, dst, length);
        if (rc < 0) {
            waffle_wgpu_conn_mark_closed(conn, 0u);
            return -1;
        }
        return 0;
    }
    uint8_t *buf = (length == 0u) ? NULL : (uint8_t *)malloc(length);
    if (length > 0u && buf == NULL) {
        uint8_t *fallback = ensure_discard_buffer(conn, length);
        if (fallback != NULL) {
            (void)waffle_runtime_gpu_payload(conn->conn_id, &payload, fallback, length);
        }
        return -1;
    }
    int32_t rc = waffle_runtime_gpu_payload(
        conn->conn_id, &payload, (length == 0u) ? &dummy : buf, length
    );
    if (rc < 0) {
        free(buf);
        waffle_wgpu_conn_mark_closed(conn, 0u);
        return -1;
    }
    *out_bytes = buf;
    return 0;
}

static int encode_query_call(WaffleGpuEncodeContext *ctx, uint32_t token, const WaffleWgpuPayloadOp *op) {
    switch (op->query_opcode) {
        case WAFFLE_GPU_OP_ADAPTER_GET_INFO:
            waffle_gpu_encode_call_adapter_get_info(ctx, token, op->query_receiver);
            return 0;
        case WAFFLE_GPU_OP_ADAPTER_GET_FEATURES:
            waffle_gpu_encode_call_adapter_get_features(ctx, token, op->query_receiver);
            return 0;
        case WAFFLE_GPU_OP_ADAPTER_HAS_FEATURE:
            waffle_gpu_encode_call_adapter_has_feature(
                ctx, token, op->query_receiver, (WGPUFeatureName)op->query_feature
            );
            return 0;
        case WAFFLE_GPU_OP_ADAPTER_GET_LIMITS:
            waffle_gpu_encode_call_adapter_get_limits(ctx, token, op->query_receiver);
            return 0;
        case WAFFLE_GPU_OP_DEVICE_GET_FEATURES:
            waffle_gpu_encode_call_device_get_features(ctx, token, op->query_receiver);
            return 0;
        case WAFFLE_GPU_OP_DEVICE_HAS_FEATURE:
            waffle_gpu_encode_call_device_has_feature(
                ctx, token, op->query_receiver, (WGPUFeatureName)op->query_feature
            );
            return 0;
        case WAFFLE_GPU_OP_DEVICE_GET_LIMITS:
            waffle_gpu_encode_call_device_get_limits(ctx, token, op->query_receiver);
            return 0;
        case WAFFLE_GPU_OP_DEVICE_GET_ADAPTER_INFO:
            waffle_gpu_encode_call_device_get_adapter_info(ctx, token, op->query_receiver);
            return 0;
        case WAFFLE_GPU_OP_INSTANCE_GET_WGSL_LANGUAGE_FEATURES:
            waffle_gpu_encode_call_instance_get_WGSL_language_features(ctx, token, op->query_receiver);
            return 0;
        case WAFFLE_GPU_OP_INSTANCE_HAS_WGSL_LANGUAGE_FEATURE:
            waffle_gpu_encode_call_instance_has_WGSL_language_feature(
                ctx, token, op->query_receiver, (WGPUWGSLLanguageFeatureName)op->query_feature
            );
            return 0;
        case WAFFLE_GPU_OP_SURFACE_GET_CAPABILITIES:
            waffle_gpu_encode_call_surface_get_capabilities(
                ctx, token, op->query_receiver, (WGPUAdapter)op->query_object
            );
            return 0;
        default:
            return -1;
    }
}

static int is_map_op_canceled(const WaffleWgpuPayloadOp *op) {
    if (op->kind != WAFFLE_PAYLOAD_OP_MAP_SLICE) return 0;
    const struct WGPUBufferImpl *buf = (const struct WGPUBufferImpl *)op->target_obj;
    return buf == NULL || buf->destroyed || buf->map_generation != op->map_generation;
}

static void fail_unpublished_op(WaffleWgpuConnection *conn, WaffleWgpuPayloadOp *op) {
    if (op->kind == WAFFLE_PAYLOAD_OP_QUERY) {
        op->query_status = WAFFLE_WGPU_ERRNO_EPIPE;
        op->query_done = 1u;
        return;
    }
    if (op->kind == WAFFLE_PAYLOAD_OP_COMPILATION_INFO) {
        if (op->future_id != 0u) {
            WaffleWgpuFutureResult res;
            memset(&res, 0, sizeof(res));
            res.status_u32 = (uint32_t)WGPUCompilationInfoRequestStatus_CallbackCancelled;
            waffle_wgpu_future_settle(conn, op->future_id, &res);
        }
        if (op->target_obj != NULL) waffle_wgpu_obj_release_internal_locked(op->target_obj);
        free(op);
        return;
    }
    if (op->kind == WAFFLE_PAYLOAD_OP_MAP_SLICE) {
        struct WGPUBufferImpl *buf = (struct WGPUBufferImpl *)op->target_obj;
        WaffleGpuStringSlice empty = { NULL, 0u, 1 };
        waffle_wgpu_buffer_on_slice_complete(
            conn, buf, op, WGPUMapAsyncStatus_CallbackCancelled, empty, NULL, 0u
        );
    }
}

static int publish_payload_op(WaffleWgpuConnection *conn, WaffleWgpuPayloadOp *op) {
    uint32_t token = waffle_wgpu_wire_alloc_token(conn);
    if (token == 0u || conn->closed) return -1;
    if (is_map_op_canceled(op)) {
        if (op->target_obj != NULL) waffle_wgpu_obj_release_internal_locked(op->target_obj);
        free(op);
        return 1;
    }
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 128u, &writer) != 0) {
        return -1;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    int enc_ok = 0;
    if (op->kind == WAFFLE_PAYLOAD_OP_MAP_SLICE) {
        waffle_gpu_encode_call_buffer_map_async(
            &ctx, token, op->target_obj->handle, op->map_mode,
            (size_t)op->slice_offset, (size_t)op->slice_size
        );
    } else if (op->kind == WAFFLE_PAYLOAD_OP_COMPILATION_INFO) {
        waffle_gpu_encode_call_shader_module_get_compilation_info(&ctx, token, op->target_obj->handle);
    } else {
        enc_ok = encode_query_call(&ctx, token, op);
    }
    if (enc_ok != 0 || writer.error) {
        return -1;
    }
    /* Never install payload_inflight or register wire slot before commit succeeds:
       keeps rollback in payload_pump as the single cleanup owner on failed append. */
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) {
        return -1;
    }
    if (waffle_wgpu_wire_register(conn, token, WAFFLE_WIRE_OP_PAYLOAD, op->future_id, op->target_obj, op, NULL) == NULL) {
        return -1;
    }
    conn->payload_inflight = op;
    return 0;
}

static WaffleWgpuPayloadOp *pop_payload_head(WaffleWgpuConnection *conn) {
    WaffleWgpuPayloadOp *op = conn->payload_head;
    if (op == NULL) return NULL;
    conn->payload_head = op->next;
    if (conn->payload_head == NULL) conn->payload_tail = NULL;
    op->next = NULL;
    return op;
}

static void fail_payload_head_if_open(WaffleWgpuConnection *conn) {
    if (conn->closed) return;
    WaffleWgpuPayloadOp *op = pop_payload_head(conn);
    if (op != NULL) fail_unpublished_op(conn, op);
}

static void drop_canceled_payload_head(WaffleWgpuConnection *conn) {
    WaffleWgpuPayloadOp *canceled = pop_payload_head(conn);
    if (canceled == NULL) return;
    if (canceled->target_obj != NULL) {
        waffle_wgpu_obj_release_internal_locked(canceled->target_obj);
    }
    free(canceled);
}

static void wait_payload_wire_slot(WaffleWgpuConnection *conn) {
    if (waffle_wgpu_wire_wait_slot_available(conn) != 0) {
        fail_payload_head_if_open(conn);
    }
}

void waffle_wgpu_payload_pump(WaffleWgpuConnection *conn) {
    if (conn == NULL || conn->closed || conn->in_batch_dispatch || conn->payload_pumping) return;
    conn->payload_pumping = 1u;
    while (conn->payload_inflight == NULL && conn->payload_head != NULL && !conn->closed) {
        if (is_map_op_canceled(conn->payload_head)) {
            drop_canceled_payload_head(conn);
            continue;
        }
        if (conn->wire_inflight_count >= WAFFLE_WGPU_MAX_WIRE_INFLIGHT) {
            wait_payload_wire_slot(conn);
            continue;
        }
        WaffleWgpuPayloadOp *op = pop_payload_head(conn);
        int pub = publish_payload_op(conn, op);
        if (pub == 1) continue;
        if (pub != 0) {
            fail_unpublished_op(conn, op);
        }
    }
    conn->payload_pumping = 0u;
}

void waffle_wgpu_payload_enqueue(WaffleWgpuConnection *conn, WaffleWgpuPayloadOp *op) {
    if (conn == NULL || op == NULL) return;
    op->next = NULL;
    if (conn->closed) {
        fail_unpublished_op(conn, op);
        return;
    }
    if (conn->payload_tail != NULL) {
        conn->payload_tail->next = op;
    } else {
        conn->payload_head = op;
    }
    conn->payload_tail = op;
    waffle_wgpu_payload_pump(conn);
}

static void decode_compilation_payload(
    const uint8_t *bytes,
    uint32_t length,
    WaffleWgpuFutureResult *res
) {
    if (bytes == NULL || length == 0u) return;
    WaffleGpuReader r = { bytes, (size_t)length, 0u, 0 };
    uint32_t count = 0u;
    if (!waffle_gpu_decode_compilation_info_header(&r, &count) || count == 0u) return;
    WGPUCompilationMessage *msgs = (WGPUCompilationMessage *)calloc(count, sizeof(WGPUCompilationMessage));
    if (msgs == NULL) return;
    size_t decoded = 0u;
    for (uint32_t i = 0u; i < count; ++i) {
        WaffleGpuDecodedCompilationMessage dm;
        if (!waffle_gpu_decode_compilation_message(&r, &dm)) break;
        msgs[i] = (WGPUCompilationMessage)WGPU_COMPILATION_MESSAGE_INIT;
        size_t len = 0u;
        msgs[i].message.data = waffle_wgpu_dup_slice(dm.message, &len);
        msgs[i].message.length = len;
        msgs[i].type = dm.type;
        msgs[i].lineNum = dm.lineNum;
        msgs[i].linePos = dm.linePos;
        msgs[i].offset = dm.offset;
        msgs[i].length = dm.length;
        decoded += 1u;
    }
    res->comp_messages = msgs;
    res->comp_message_count = decoded;
}

static void complete_map_op(
    WaffleWgpuConnection *conn,
    WaffleWgpuPayloadOp *op,
    uint16_t reply_kind,
    WaffleGpuReader *rec
) {
    struct WGPUBufferImpl *buf = (struct WGPUBufferImpl *)op->target_obj;
    WaffleGpuReplyMapResult rep;
    memset(&rep, 0, sizeof(rep));
    if (reply_kind != WAFFLE_GPU_REPLY_MAP_RESULT || rec == NULL || !waffle_gpu_decode_reply_map_result(rec, &rep)) {
        WaffleGpuStringSlice msg = { "map call failed", 15u, 0 };
        waffle_wgpu_buffer_on_slice_complete(conn, buf, op, WGPUMapAsyncStatus_Error, msg, NULL, 0u);
        return;
    }
    int discard = is_map_op_canceled(op) || rep.status != WGPUMapAsyncStatus_Success;
    uint8_t *bytes = NULL;
    int copy_rc = consume_payload_bytes(conn, rep.payload, rep.length, discard, &bytes);
    if (copy_rc != 0 && !discard) {
        WaffleGpuStringSlice msg = { "payload read failed", 19u, 0 };
        waffle_wgpu_buffer_on_slice_complete(conn, buf, op, WGPUMapAsyncStatus_Error, msg, NULL, 0u);
        return;
    }
    waffle_wgpu_buffer_on_slice_complete(conn, buf, op, rep.status, rep.message, bytes, rep.length);
    free(bytes);
}

static void complete_compilation_op(
    WaffleWgpuConnection *conn,
    WaffleWgpuPayloadOp *op,
    uint16_t reply_kind,
    WaffleGpuReader *rec
) {
    if (op->future_id == 0u) {
        if (reply_kind == WAFFLE_GPU_REPLY_COMPILATION_RESULT && rec != NULL) {
            WaffleGpuReplyCompilationResult rep;
            if (waffle_gpu_decode_reply_compilation_result(rec, &rep)) {
                uint8_t *unused = NULL;
                (void)consume_payload_bytes(conn, rep.payload, rep.length, 1, &unused);
            }
        }
        if (op->target_obj != NULL) waffle_wgpu_obj_release_internal_locked(op->target_obj);
        free(op);
        return;
    }
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)WGPUCompilationInfoRequestStatus_CallbackCancelled;
    if (reply_kind == WAFFLE_GPU_REPLY_COMPILATION_RESULT && rec != NULL) {
        WaffleGpuReplyCompilationResult rep;
        if (waffle_gpu_decode_reply_compilation_result(rec, &rep)) {
            res.status_u32 = (uint32_t)rep.status;
            uint8_t *bytes = NULL;
            if (consume_payload_bytes(conn, rep.payload, rep.length, 0, &bytes) == 0) {
                decode_compilation_payload(bytes, rep.length, &res);
            }
            free(bytes);
        }
    }
    waffle_wgpu_future_settle(conn, op->future_id, &res);
    if (op->target_obj != NULL) waffle_wgpu_obj_release_internal_locked(op->target_obj);
    free(op);
}

static void complete_query_op(
    WaffleWgpuConnection *conn,
    WaffleWgpuPayloadOp *op,
    uint16_t reply_kind,
    int32_t header_status,
    WaffleGpuReader *rec
) {
    op->query_status = header_status;
    if (reply_kind == WAFFLE_GPU_REPLY_QUERY_RESULT && rec != NULL) {
        WaffleGpuReplyQueryResult rep;
        if (waffle_gpu_decode_reply_query_result(rec, &rep)) {
            uint8_t *bytes = NULL;
            if (consume_payload_bytes(conn, rep.payload, rep.length, 0, &bytes) == 0) {
                op->query_bytes = bytes;
                op->query_len = rep.length;
            } else {
                op->query_status = WAFFLE_WGPU_ERRNO_EPIPE;
            }
        } else {
            op->query_status = -1;
        }
    } else if (op->query_status == 0) {
        op->query_status = -1;
    }
    op->query_done = 1u;
}

void waffle_wgpu_payload_handle_completion(
    WaffleWgpuConnection *conn,
    WaffleWgpuPayloadOp *op,
    uint16_t reply_kind,
    int32_t header_status,
    WaffleGpuReader *rec
) {
    if (conn == NULL || op == NULL) return;
    if (conn->payload_inflight == op) {
        conn->payload_inflight = NULL;
    }
    if (op->kind == WAFFLE_PAYLOAD_OP_MAP_SLICE) {
        complete_map_op(conn, op, reply_kind, rec);
    } else if (op->kind == WAFFLE_PAYLOAD_OP_COMPILATION_INFO) {
        complete_compilation_op(conn, op, reply_kind, rec);
    } else if (op->kind == WAFFLE_PAYLOAD_OP_QUERY) {
        complete_query_op(conn, op, reply_kind, header_status, rec);
    }
}

static void retire_payload_op_target(
    WaffleWgpuConnection *conn,
    WaffleWgpuPayloadOp *op,
    int is_inflight
) {
    WaffleWgpuObjectHeader *target = op->target_obj;
    if (target == NULL) return;
    WaffleWgpuPayloadOpKind kind = op->kind;
    uint64_t map_gen = op->map_generation;
    op->target_obj = NULL;
    /* Cancel map may flush OP_BUFFER_UNMAP, which on append failure aborts and frees `op`.
       Never touch `op` after clearing its target pointer above. */
    if (kind == WAFFLE_PAYLOAD_OP_MAP_SLICE) {
        struct WGPUBufferImpl *buf = (struct WGPUBufferImpl *)target;
        waffle_wgpu_buffer_cancel_retired_map(conn, buf, map_gen, is_inflight);
    }
    waffle_wgpu_obj_release_internal_locked(target);
}

void waffle_wgpu_payload_retire_for_future(WaffleWgpuConnection *conn, uint64_t future_id) {
    if (conn == NULL || future_id == 0u) return;
    if (conn->payload_inflight != NULL && conn->payload_inflight->future_id == future_id) {
        WaffleWgpuPayloadOp *op = conn->payload_inflight;
        op->future_id = 0u;
        retire_payload_op_target(conn, op, 1);
    }
    WaffleWgpuPayloadOp *prev = NULL;
    WaffleWgpuPayloadOp *cur = conn->payload_head;
    while (cur != NULL) {
        WaffleWgpuPayloadOp *next = cur->next;
        if (cur->future_id != future_id) {
            prev = cur;
            cur = next;
            continue;
        }
        if (prev != NULL) {
            prev->next = next;
        } else {
            conn->payload_head = next;
        }
        if (conn->payload_tail == cur) {
            conn->payload_tail = prev;
        }
        retire_payload_op_target(conn, cur, 0);
        free(cur);
        cur = next;
    }
}

void waffle_wgpu_payload_abort_all(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    if (conn->payload_inflight != NULL) {
        WaffleWgpuPayloadOp *inflight = conn->payload_inflight;
        conn->payload_inflight = NULL;
        fail_unpublished_op(conn, inflight);
    }
    while (conn->payload_head != NULL) {
        WaffleWgpuPayloadOp *op = conn->payload_head;
        conn->payload_head = op->next;
        if (conn->payload_head == NULL) conn->payload_tail = NULL;
        op->next = NULL;
        fail_unpublished_op(conn, op);
    }
}

int waffle_wgpu_run_sync_query(
    WaffleWgpuConnection *conn,
    uint32_t opcode,
    WaffleGpuHandle receiver,
    uint32_t feature,
    WaffleWgpuObjectHeader *object,
    uint8_t **out_bytes,
    uint32_t *out_len
) {
    *out_bytes = NULL;
    *out_len = 0u;
    if (conn == NULL) return -1;
    waffle_wgpu_conn_lock(conn);
    if (conn->closed || waffle_wgpu_conn_ensure_open(conn) != 0) {
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return -1;
    }

    WaffleWgpuPayloadOp op;
    memset(&op, 0, sizeof(op));
    op.kind = WAFFLE_PAYLOAD_OP_QUERY;
    op.query_opcode = opcode;
    op.query_receiver = receiver;
    op.query_feature = feature;
    op.query_object = object;

    waffle_wgpu_payload_enqueue(conn, &op);
    while (!op.query_done && !conn->closed) {
        if (waffle_wgpu_drain_completions(conn, -1) < 0) break;
    }
    int ok = (op.query_done && op.query_status == 0) ? 0 : -1;
    if (ok == 0) {
        *out_bytes = op.query_bytes;
        *out_len = op.query_len;
    } else {
        free(op.query_bytes);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return ok;
}
