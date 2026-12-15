#define _POSIX_C_SOURCE 200809L
#include "waffle_wgpu_internal.h"
#include <time.h>

static uint64_t monotonic_now_ns(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0u;
    return (uint64_t)ts.tv_sec * UINT64_C(1000000000) + (uint64_t)ts.tv_nsec;
}

char *waffle_wgpu_dup_slice(WaffleGpuStringSlice s, size_t *out_len) {
    if (s.is_null || s.data == NULL || s.length == 0u) {
        if (out_len != NULL) *out_len = 0u;
        return NULL;
    }
    char *copy = (char *)malloc((size_t)s.length + 1u);
    if (copy == NULL) {
        if (out_len != NULL) *out_len = 0u;
        return NULL;
    }
    memcpy(copy, s.data, s.length);
    copy[s.length] = '\0';
    if (out_len != NULL) *out_len = s.length;
    return copy;
}

char *waffle_wgpu_dup_cstr(const char *s, size_t *out_len) {
    if (s == NULL) {
        if (out_len != NULL) *out_len = 0u;
        return NULL;
    }
    size_t len = strlen(s);
    char *copy = (char *)malloc(len + 1u);
    if (copy == NULL) {
        if (out_len != NULL) *out_len = 0u;
        return NULL;
    }
    memcpy(copy, s, len + 1u);
    if (out_len != NULL) *out_len = len;
    return copy;
}

void waffle_wgpu_register_device(WaffleWgpuConnection *conn, struct WGPUDeviceImpl *dev) {
    if (conn == NULL || dev == NULL) return;
    dev->next_device = conn->devices;
    conn->devices = dev;
}

void waffle_wgpu_unregister_device(WaffleWgpuConnection *conn, struct WGPUDeviceImpl *dev) {
    if (conn == NULL || dev == NULL) return;
    struct WGPUDeviceImpl **cur = &conn->devices;
    while (*cur != NULL) {
        if (*cur == dev) {
            *cur = dev->next_device;
            dev->next_device = NULL;
            return;
        }
        cur = &(*cur)->next_device;
    }
}

struct WGPUDeviceImpl *waffle_wgpu_find_device(WaffleWgpuConnection *conn, WaffleGpuHandle h) {
    if (conn == NULL) return NULL;
    struct WGPUDeviceImpl *cur = conn->devices;
    while (cur != NULL) {
        if (cur->header.handle.id == h.id && cur->header.handle.generation == h.generation) {
            return cur;
        }
        cur = cur->next_device;
    }
    return NULL;
}

uint32_t waffle_wgpu_wire_alloc_token(WaffleWgpuConnection *conn) {
    if (conn == NULL || conn->closed) return 0u;
    while (conn->wire_inflight_count >= WAFFLE_WGPU_MAX_WIRE_INFLIGHT && !conn->closed) {
        if (waffle_wgpu_conn_flush(conn) != 0) return 0u;
        if (waffle_wgpu_drain_completions(conn, -1) < 0) return 0u;
    }
    if (conn->closed || conn->next_wire_token == 0u) return 0u;
    uint32_t token = conn->next_wire_token;
    conn->next_wire_token += 1u;
    return token;
}

WaffleWgpuWireSlot *waffle_wgpu_wire_register(
    WaffleWgpuConnection *conn,
    uint32_t token,
    WaffleWgpuWireOpKind kind,
    uint64_t future_id,
    WaffleWgpuObjectHeader *target_obj,
    WaffleWgpuPayloadOp *payload_op,
    WaffleWgpuSyncReply *sync_reply
) {
    if (conn == NULL || token == 0u) return NULL;
    for (uint32_t i = 0u; i < WAFFLE_WGPU_MAX_WIRE_INFLIGHT; ++i) {
        WaffleWgpuWireSlot *slot = &conn->wire_slots[i];
        if (slot->token != 0u) continue;
        slot->token = token;
        slot->kind = kind;
        slot->future_id = future_id;
        slot->target_obj = target_obj;
        slot->payload_op = payload_op;
        slot->sync_reply = sync_reply;
        conn->wire_inflight_count += 1u;
        return slot;
    }
    return NULL;
}

static int wire_take_slot(WaffleWgpuConnection *conn, uint32_t token, WaffleWgpuWireSlot *out) {
    for (uint32_t i = 0u; i < WAFFLE_WGPU_MAX_WIRE_INFLIGHT; ++i) {
        WaffleWgpuWireSlot *slot = &conn->wire_slots[i];
        if (slot->token != token) continue;
        *out = *slot;
        memset(slot, 0, sizeof(*slot));
        if (conn->wire_inflight_count > 0u) conn->wire_inflight_count -= 1u;
        return 1;
    }
    return 0;
}

void waffle_wgpu_wire_unregister(WaffleWgpuConnection *conn, uint32_t token) {
    if (conn == NULL || token == 0u) return;
    WaffleWgpuWireSlot dummy;
    (void)wire_take_slot(conn, token, &dummy);
}

static int grow_futures_table(WaffleWgpuConnection *conn) {
    size_t old_cap = conn->futures_cap;
    size_t new_cap = old_cap * 2u;
    WaffleWgpuGuestFuture *grown = (WaffleWgpuGuestFuture *)realloc(
        conn->futures, new_cap * sizeof(WaffleWgpuGuestFuture)
    );
    if (grown == NULL) return -1;
    memset(grown + old_cap, 0, (new_cap - old_cap) * sizeof(WaffleWgpuGuestFuture));
    conn->futures = grown;
    conn->futures_cap = new_cap;
    return 0;
}

WaffleWgpuGuestFuture *waffle_wgpu_future_create(
    WaffleWgpuConnection *conn,
    WaffleWgpuFutureKind kind,
    WGPUCallbackMode mode,
    void *userdata1,
    void *userdata2
) {
    if (conn == NULL) return NULL;
    size_t slot_index = conn->futures_cap;
    for (size_t i = 0u; i < conn->futures_cap; ++i) {
        if (conn->futures[i].state == WAFFLE_FUTURE_STATE_FREE) {
            slot_index = i;
            break;
        }
    }
    if (slot_index == conn->futures_cap) {
        if (grow_futures_table(conn) != 0) return NULL;
    }
    WaffleWgpuGuestFuture *f = &conn->futures[slot_index];
    memset(f, 0, sizeof(*f));
    f->id = conn->next_future_id++;
    f->kind = kind;
    f->state = WAFFLE_FUTURE_STATE_PENDING;
    f->mode = mode;
    f->userdata1 = userdata1;
    f->userdata2 = userdata2;
    return f;
}

WaffleWgpuGuestFuture *waffle_wgpu_future_find(WaffleWgpuConnection *conn, uint64_t future_id) {
    if (conn == NULL || future_id == 0u) return NULL;
    for (size_t i = 0u; i < conn->futures_cap; ++i) {
        if (conn->futures[i].state != WAFFLE_FUTURE_STATE_FREE && conn->futures[i].id == future_id) {
            return &conn->futures[i];
        }
    }
    return NULL;
}

static void free_future_result(WaffleWgpuFutureResult *res) {
    free(res->message);
    res->message = NULL;
    res->message_len = 0u;
    if (res->comp_messages != NULL) {
        for (size_t i = 0u; i < res->comp_message_count; ++i) {
            free((void *)res->comp_messages[i].message.data);
        }
        free(res->comp_messages);
        res->comp_messages = NULL;
        res->comp_message_count = 0u;
    }
}

void waffle_wgpu_future_deliver(WaffleWgpuGuestFuture *f) {
    if (f == NULL || f->state != WAFFLE_FUTURE_STATE_READY) return;
    WaffleWgpuGuestFuture copy = *f;
    /* Transition to DELIVERED before invoking callback for reentrancy safety. */
    f->state = WAFFLE_FUTURE_STATE_DELIVERED;
    memset(&f->result, 0, sizeof(f->result));

    WGPUStringView msg = { copy.result.message, copy.result.message_len };
    switch (copy.kind) {
        case WAFFLE_FUTURE_REQUEST_ADAPTER:
            if (copy.cb.request_adapter != NULL) {
                copy.cb.request_adapter(
                    (WGPURequestAdapterStatus)copy.result.status_u32,
                    (WGPUAdapter)copy.result.object,
                    msg,
                    copy.userdata1,
                    copy.userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_REQUEST_DEVICE:
            if (copy.cb.request_device != NULL) {
                copy.cb.request_device(
                    (WGPURequestDeviceStatus)copy.result.status_u32,
                    (WGPUDevice)copy.result.object,
                    msg,
                    copy.userdata1,
                    copy.userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_POP_ERROR_SCOPE:
            if (copy.cb.pop_error_scope != NULL) {
                copy.cb.pop_error_scope(
                    (WGPUPopErrorScopeStatus)copy.result.status_u32,
                    (WGPUErrorType)copy.result.extra_u32,
                    msg,
                    copy.userdata1,
                    copy.userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_BUFFER_MAP:
            if (copy.cb.buffer_map != NULL) {
                copy.cb.buffer_map(
                    (WGPUMapAsyncStatus)copy.result.status_u32,
                    msg,
                    copy.userdata1,
                    copy.userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_COMPILATION_INFO:
            if (copy.cb.compilation_info != NULL) {
                WGPUCompilationInfo info = WGPU_COMPILATION_INFO_INIT;
                info.messageCount = copy.result.comp_message_count;
                info.messages = copy.result.comp_messages;
                copy.cb.compilation_info(
                    (WGPUCompilationInfoRequestStatus)copy.result.status_u32,
                    &info,
                    copy.userdata1,
                    copy.userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_QUEUE_WORK_DONE:
            if (copy.cb.queue_work_done != NULL) {
                copy.cb.queue_work_done(
                    (WGPUQueueWorkDoneStatus)copy.result.status_u32,
                    msg,
                    copy.userdata1,
                    copy.userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_DEVICE_LOST:
            if (copy.cb.device_lost != NULL) {
                WGPUDevice dev_val = copy.device_ptr;
                copy.cb.device_lost(
                    &dev_val,
                    (WGPUDeviceLostReason)copy.result.status_u32,
                    msg,
                    copy.userdata1,
                    copy.userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_CREATE_RENDER_PIPELINE:
            if (copy.cb.create_render_pipeline != NULL) {
                copy.cb.create_render_pipeline(
                    (WGPUCreatePipelineAsyncStatus)copy.result.status_u32,
                    (WGPURenderPipeline)copy.result.object,
                    msg,
                    copy.userdata1,
                    copy.userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_CREATE_COMPUTE_PIPELINE:
            if (copy.cb.create_compute_pipeline != NULL) {
                copy.cb.create_compute_pipeline(
                    (WGPUCreatePipelineAsyncStatus)copy.result.status_u32,
                    (WGPUComputePipeline)copy.result.object,
                    msg,
                    copy.userdata1,
                    copy.userdata2
                );
            }
            break;
        default:
            break;
    }
    free_future_result(&copy.result);
}

void waffle_wgpu_future_settle(
    WaffleWgpuConnection *conn,
    uint64_t future_id,
    const WaffleWgpuFutureResult *res
) {
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_find(conn, future_id);
    if (f == NULL || f->state != WAFFLE_FUTURE_STATE_PENDING) {
        if (res != NULL) {
            WaffleWgpuFutureResult tmp = *res;
            free_future_result(&tmp);
        }
        return;
    }
    f->result = *res;
    f->state = WAFFLE_FUTURE_STATE_READY;
    if (f->mode == WGPUCallbackMode_AllowSpontaneous) {
        waffle_wgpu_future_deliver(f);
    }
}

static uint32_t closed_status_for_kind(WaffleWgpuFutureKind kind) {
    switch (kind) {
        case WAFFLE_FUTURE_REQUEST_ADAPTER: return (uint32_t)WGPURequestAdapterStatus_CallbackCancelled;
        case WAFFLE_FUTURE_REQUEST_DEVICE: return (uint32_t)WGPURequestDeviceStatus_CallbackCancelled;
        case WAFFLE_FUTURE_POP_ERROR_SCOPE: return (uint32_t)WGPUPopErrorScopeStatus_CallbackCancelled;
        case WAFFLE_FUTURE_BUFFER_MAP: return (uint32_t)WGPUMapAsyncStatus_CallbackCancelled;
        case WAFFLE_FUTURE_COMPILATION_INFO: return (uint32_t)WGPUCompilationInfoRequestStatus_CallbackCancelled;
        case WAFFLE_FUTURE_QUEUE_WORK_DONE: return (uint32_t)WGPUQueueWorkDoneStatus_CallbackCancelled;
        case WAFFLE_FUTURE_DEVICE_LOST: return (uint32_t)WGPUDeviceLostReason_Unknown;
        case WAFFLE_FUTURE_CREATE_RENDER_PIPELINE: return (uint32_t)WGPUCreatePipelineAsyncStatus_CallbackCancelled;
        case WAFFLE_FUTURE_CREATE_COMPUTE_PIPELINE: return (uint32_t)WGPUCreatePipelineAsyncStatus_CallbackCancelled;
        default: return 0u;
    }
}

void waffle_wgpu_futures_settle_all_closed(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    for (uint32_t i = 0u; i < WAFFLE_WGPU_MAX_WIRE_INFLIGHT; ++i) {
        WaffleWgpuWireSlot *slot = &conn->wire_slots[i];
        if (slot->token == 0u) continue;
        if (slot->sync_reply != NULL) {
            slot->sync_reply->done = 1u;
            slot->sync_reply->header_status = WAFFLE_WGPU_ERRNO_EPIPE;
            slot->sync_reply->status_u32 = (slot->kind == WAFFLE_WIRE_OP_SURFACE_ACQUIRE)
                ? (uint32_t)WGPUSurfaceGetCurrentTextureStatus_Lost
                : (uint32_t)WGPUStatus_Error;
        }
        if ((slot->kind == WAFFLE_WIRE_OP_REQUEST_ADAPTER || slot->kind == WAFFLE_WIRE_OP_REQUEST_DEVICE)
            && slot->target_obj != NULL) {
            waffle_wgpu_obj_release(slot->target_obj);
        }
        memset(slot, 0, sizeof(*slot));
    }
    conn->wire_inflight_count = 0u;

    for (size_t i = 0u; i < conn->futures_cap; ++i) {
        if (conn->futures[i].state != WAFFLE_FUTURE_STATE_PENDING) continue;
        uint64_t fid = conn->futures[i].id;
        WaffleWgpuFutureKind fkind = conn->futures[i].kind;
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = closed_status_for_kind(fkind);
        res.extra_u32 = (uint32_t)WGPUErrorType_Unknown;
        res.message = waffle_wgpu_dup_cstr("GPU connection closed", &res.message_len);
        waffle_wgpu_future_settle(conn, fid, &res);
    }
}

static void handle_reply_adapter(
    WaffleWgpuConnection *conn,
    const WaffleWgpuWireSlot *slot,
    WaffleGpuReader *rec
) {
    WaffleGpuReplyAdapter rep;
    if (!waffle_gpu_decode_reply_adapter(rec, &rep)) return;
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)rep.status;
    res.message = waffle_wgpu_dup_slice(rep.message, &res.message_len);
    if (rep.status == WGPURequestAdapterStatus_Success) {
        res.object = slot->target_obj;
    } else if (slot->target_obj != NULL) {
        waffle_wgpu_obj_release(slot->target_obj);
    }
    waffle_wgpu_future_settle(conn, slot->future_id, &res);
}

static void handle_reply_device(
    WaffleWgpuConnection *conn,
    const WaffleWgpuWireSlot *slot,
    WaffleGpuReader *rec
) {
    WaffleGpuReplyDevice rep;
    if (!waffle_gpu_decode_reply_device(rec, &rep)) return;
    struct WGPUDeviceImpl *dev = (struct WGPUDeviceImpl *)slot->target_obj;
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)rep.status;
    res.message = waffle_wgpu_dup_slice(rep.message, &res.message_len);
    if (rep.status == WGPURequestDeviceStatus_Success) {
        res.object = dev;
        waffle_wgpu_future_settle(conn, slot->future_id, &res);
        return;
    }
    if (dev != NULL) {
        uint64_t lost_id = dev->lost_future_id;
        WaffleWgpuFutureResult lost_res;
        memset(&lost_res, 0, sizeof(lost_res));
        lost_res.status_u32 = (uint32_t)WGPUDeviceLostReason_FailedCreation;
        lost_res.message = waffle_wgpu_dup_slice(rep.message, &lost_res.message_len);
        waffle_wgpu_future_settle(conn, lost_id, &lost_res);
        waffle_wgpu_obj_release(&dev->header);
    }
    waffle_wgpu_future_settle(conn, slot->future_id, &res);
}

static void handle_reply_error_scope(
    WaffleWgpuConnection *conn,
    const WaffleWgpuWireSlot *slot,
    WaffleGpuReader *rec
) {
    WaffleGpuReplyErrorScope rep;
    if (!waffle_gpu_decode_reply_error_scope(rec, &rep)) return;
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)rep.status;
    res.extra_u32 = (uint32_t)rep.type;
    res.message = waffle_wgpu_dup_slice(rep.message, &res.message_len);
    waffle_wgpu_future_settle(conn, slot->future_id, &res);
}

static void handle_reply_queue_work(
    WaffleWgpuConnection *conn,
    const WaffleWgpuWireSlot *slot,
    WaffleGpuReader *rec
) {
    WaffleGpuReplyQueueWorkResult rep;
    if (!waffle_gpu_decode_reply_queue_work_result(rec, &rep)) return;
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)rep.status;
    res.message = waffle_wgpu_dup_slice(rep.message, &res.message_len);
    waffle_wgpu_future_settle(conn, slot->future_id, &res);
}

static void handle_unsolicited_record(
    WaffleWgpuConnection *conn,
    uint16_t kind,
    WaffleGpuReader *rec
) {
    if (kind == WAFFLE_GPU_REPLY_UNCAPTURED_ERROR) {
        WaffleGpuReplyUncapturedError ev;
        if (!waffle_gpu_decode_reply_uncaptured_error(rec, &ev)) return;
        struct WGPUDeviceImpl *dev = waffle_wgpu_find_device(conn, ev.device);
        if (dev == NULL || dev->lost || dev->uncaptured_cb == NULL) return;
        WGPUDevice dev_ptr = dev;
        WGPUStringView msg = { ev.message.data, ev.message.length };
        dev->uncaptured_cb(&dev_ptr, ev.type, msg, dev->uncaptured_ud1, dev->uncaptured_ud2);
        return;
    }
    if (kind == WAFFLE_GPU_REPLY_DEVICE_LOST) {
        WaffleGpuReplyDeviceLost ev;
        if (!waffle_gpu_decode_reply_device_lost(rec, &ev)) return;
        struct WGPUDeviceImpl *dev = waffle_wgpu_find_device(conn, ev.device);
        if (dev == NULL) return;
        dev->lost = 1u;
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)ev.reason;
        res.message = waffle_wgpu_dup_slice(ev.message, &res.message_len);
        waffle_wgpu_future_settle(conn, dev->lost_future_id, &res);
        return;
    }
    if (kind == WAFFLE_GPU_REPLY_FRAME_CREDIT) {
        WaffleGpuReplyFrameCredit ev;
        if (waffle_gpu_decode_reply_frame_credit(rec, &ev)) {
            waffle_wgpu_surface_on_frame_credit(conn, ev.surface);
        }
        return;
    }
    if (kind == WAFFLE_GPU_REPLY_SURFACE_LOST) {
        WaffleGpuReplySurfaceLost ev;
        if (waffle_gpu_decode_reply_surface_lost(rec, &ev)) {
            waffle_wgpu_surface_on_lost(conn, ev.surface);
        }
        return;
    }
    if (kind == WAFFLE_GPU_REPLY_PRESENT_FAILED) {
        WaffleGpuReplyPresentFailed ev;
        if (waffle_gpu_decode_reply_present_failed(rec, &ev)) {
            waffle_wgpu_surface_on_present_failed(conn, ev.surface);
        }
        return;
    }
    if (kind == WAFFLE_GPU_REPLY_CLOSED) {
        WaffleGpuReplyClosed ev;
        uint32_t reason = waffle_gpu_decode_reply_closed(rec, &ev) ? ev.reason : 0u;
        waffle_wgpu_conn_mark_closed(conn, reason);
        return;
    }
    if (kind == WAFFLE_GPU_REPLY_CALL_EXCEPTION) {
        WaffleGpuReplyCallException ev;
        if (waffle_gpu_decode_reply_call_exception(rec, &ev)) {
            conn->last_call_exception_opcode = ev.opcode;
        }
    }
}

static void handle_token_exception(
    WaffleWgpuConnection *conn,
    const WaffleWgpuWireSlot *slot,
    const WaffleGpuCompletionHeader *hdr,
    WaffleGpuReader *rec
) {
    WaffleGpuReplyCallException ev;
    memset(&ev, 0, sizeof(ev));
    if (waffle_gpu_decode_reply_call_exception(rec, &ev)) {
        conn->last_call_exception_opcode = ev.opcode;
    }
    if (slot->kind == WAFFLE_WIRE_OP_PAYLOAD && slot->payload_op != NULL) {
        waffle_wgpu_payload_handle_completion(conn, slot->payload_op, hdr->kind, hdr->status, NULL);
        return;
    }
    if (slot->sync_reply != NULL) {
        slot->sync_reply->done = 1u;
        slot->sync_reply->header_status = hdr->status;
        slot->sync_reply->status_u32 = (slot->kind == WAFFLE_WIRE_OP_SURFACE_ACQUIRE)
            ? (uint32_t)WGPUSurfaceGetCurrentTextureStatus_Error
            : (uint32_t)WGPUStatus_Error;
        return;
    }
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.message = waffle_wgpu_dup_slice(ev.message, &res.message_len);
    res.extra_u32 = (uint32_t)WGPUErrorType_Unknown;
    if (slot->kind == WAFFLE_WIRE_OP_POP_ERROR_SCOPE) {
        res.status_u32 = (uint32_t)WGPUPopErrorScopeStatus_Error;
    } else if (slot->kind == WAFFLE_WIRE_OP_QUEUE_WORK_DONE) {
        res.status_u32 = (uint32_t)WGPUQueueWorkDoneStatus_Error;
    } else if (slot->kind == WAFFLE_WIRE_OP_REQUEST_ADAPTER) {
        res.status_u32 = (uint32_t)WGPURequestAdapterStatus_Error;
        if (slot->target_obj != NULL) waffle_wgpu_obj_release(slot->target_obj);
    } else if (slot->kind == WAFFLE_WIRE_OP_REQUEST_DEVICE) {
        res.status_u32 = (uint32_t)WGPURequestDeviceStatus_Error;
        if (slot->target_obj != NULL) waffle_wgpu_obj_release(slot->target_obj);
    }
    waffle_wgpu_future_settle(conn, slot->future_id, &res);
}

static void handle_token_record(
    WaffleWgpuConnection *conn,
    const WaffleGpuCompletionHeader *hdr,
    WaffleGpuReader *rec
) {
    WaffleWgpuWireSlot slot;
    if (!wire_take_slot(conn, hdr->token, &slot)) return;
    if (hdr->kind == WAFFLE_GPU_REPLY_CALL_EXCEPTION) {
        handle_token_exception(conn, &slot, hdr, rec);
        return;
    }
    if (slot.kind == WAFFLE_WIRE_OP_PAYLOAD && slot.payload_op != NULL) {
        waffle_wgpu_payload_handle_completion(conn, slot.payload_op, hdr->kind, hdr->status, rec);
        return;
    }
    if (slot.kind == WAFFLE_WIRE_OP_SURFACE_ACQUIRE && hdr->kind == WAFFLE_GPU_REPLY_SURFACE_TEXTURE) {
        WaffleGpuReplySurfaceTexture rep;
        if (waffle_gpu_decode_reply_surface_texture(rec, &rep) && slot.sync_reply != NULL) {
            slot.sync_reply->done = 1u;
            slot.sync_reply->header_status = hdr->status;
            slot.sync_reply->handle = rep.texture;
            slot.sync_reply->status_u32 = (uint32_t)rep.status;
        }
        return;
    }
    if (slot.kind == WAFFLE_WIRE_OP_SURFACE_PRESENT && hdr->kind == WAFFLE_GPU_REPLY_PRESENT) {
        WaffleGpuReplyPresent rep;
        if (waffle_gpu_decode_reply_present(rec, &rep) && slot.sync_reply != NULL) {
            slot.sync_reply->done = 1u;
            slot.sync_reply->header_status = hdr->status;
            slot.sync_reply->status_u32 = (uint32_t)rep.status;
            slot.sync_reply->ticket_u32 = rep.ticket;
        }
        return;
    }
    if (slot.kind == WAFFLE_WIRE_OP_REQUEST_ADAPTER && hdr->kind == WAFFLE_GPU_REPLY_ADAPTER) {
        handle_reply_adapter(conn, &slot, rec);
        return;
    }
    if (slot.kind == WAFFLE_WIRE_OP_REQUEST_DEVICE && hdr->kind == WAFFLE_GPU_REPLY_DEVICE) {
        handle_reply_device(conn, &slot, rec);
        return;
    }
    if (slot.kind == WAFFLE_WIRE_OP_POP_ERROR_SCOPE && hdr->kind == WAFFLE_GPU_REPLY_ERROR_SCOPE) {
        handle_reply_error_scope(conn, &slot, rec);
        return;
    }
    if (slot.kind == WAFFLE_WIRE_OP_QUEUE_WORK_DONE && hdr->kind == WAFFLE_GPU_REPLY_QUEUE_WORK_RESULT) {
        handle_reply_queue_work(conn, &slot, rec);
    }
}

int waffle_wgpu_drain_completions(WaffleWgpuConnection *conn, int64_t timeout_ns) {
    if (conn == NULL || conn->closed) return -1;
    if (!conn->opened) return 0;
    if (conn->pub_len > 0u && waffle_wgpu_conn_flush(conn) != 0) return -1;

    if (conn->comp_buf == NULL) {
        conn->comp_buf = (uint8_t *)malloc(WAFFLE_WGPU_COMPLETION_BUF_BYTES);
        if (conn->comp_buf == NULL) return -1;
        conn->comp_cap = WAFFLE_WGPU_COMPLETION_BUF_BYTES;
    }

    uint32_t written = 0u;
    int32_t rc = 0;
    for (int attempt = 0; attempt < 6; ++attempt) {
        rc = waffle_runtime_gpu_completions(
            conn->conn_id,
            conn->comp_buf,
            (uint32_t)conn->comp_cap,
            timeout_ns,
            &written
        );
        if (rc != WAFFLE_WGPU_ERRNO_ENOBUFS) break;
        size_t next_cap = conn->comp_cap * 2u;
        uint8_t *grown = (uint8_t *)realloc(conn->comp_buf, next_cap);
        if (grown == NULL) return -1;
        conn->comp_buf = grown;
        conn->comp_cap = next_cap;
    }
    if (rc < 0) {
        waffle_wgpu_conn_mark_closed(conn, 0u);
        return -1;
    }
    if (written == 0u) return 0;

    /* Detach comp_buf during dispatch so reentrant drains cannot overwrite active records. */
    uint8_t *active_buf = conn->comp_buf;
    size_t active_cap = conn->comp_cap;
    conn->comp_buf = (uint8_t *)malloc(WAFFLE_WGPU_COMPLETION_BUF_BYTES);
    conn->comp_cap = (conn->comp_buf != NULL) ? WAFFLE_WGPU_COMPLETION_BUF_BYTES : 0u;

    WaffleGpuReader batch = { active_buf, (size_t)written, 0u, 0 };
    while (batch.offset < batch.length && !batch.error) {
        WaffleGpuCompletionHeader hdr;
        WaffleGpuReader rec;
        if (!waffle_gpu_read_completion_record(&batch, &hdr, &rec)) break;
        if (hdr.token == 0u) {
            handle_unsolicited_record(conn, hdr.kind, &rec);
        } else {
            handle_token_record(conn, &hdr, &rec);
        }
    }
    if (conn->comp_buf == NULL || active_cap > conn->comp_cap) {
        free(conn->comp_buf);
        conn->comp_buf = active_buf;
        conn->comp_cap = active_cap;
    } else {
        free(active_buf);
    }
    waffle_wgpu_payload_pump(conn);
    return 1;
}

void waffle_wgpu_wait_sync_reply(WaffleWgpuConnection *conn, WaffleWgpuSyncReply *reply) {
    while (!reply->done && !conn->closed) {
        if (waffle_wgpu_drain_completions(conn, -1) < 0) break;
    }
}

/* ------------------------------------------------------------------------- */
/* Public Instance event processing & WaitAny                                */
/* ------------------------------------------------------------------------- */
void wgpuInstanceProcessEvents(WGPUInstance instance) {
    if (instance == NULL) return;
    WaffleWgpuConnection *conn = instance->header.conn;
    if (conn->opened && !conn->closed) {
        while (waffle_wgpu_drain_completions(conn, 0) > 0) {
            /* Drain all currently ready completion batches without blocking. */
        }
    }
    for (size_t i = 0u; i < conn->futures_cap; ++i) {
        if (conn->futures[i].state != WAFFLE_FUTURE_STATE_READY) continue;
        WGPUCallbackMode mode = conn->futures[i].mode;
        if (mode != WGPUCallbackMode_AllowProcessEvents && mode != WGPUCallbackMode_AllowSpontaneous) {
            continue;
        }
        waffle_wgpu_future_deliver(&conn->futures[i]);
    }
}

static size_t collect_ready_wait_infos(
    WaffleWgpuConnection *conn,
    size_t future_count,
    WGPUFutureWaitInfo *futures
) {
    size_t ready_count = 0u;
    for (size_t i = 0u; i < future_count; ++i) {
        futures[i].completed = WGPU_FALSE;
        WaffleWgpuGuestFuture *f = waffle_wgpu_future_find(conn, futures[i].future.id);
        if (f == NULL || f->state == WAFFLE_FUTURE_STATE_DELIVERED) {
            futures[i].completed = WGPU_TRUE;
            ready_count += 1u;
            continue;
        }
        if (f->state == WAFFLE_FUTURE_STATE_READY) {
            futures[i].completed = WGPU_TRUE;
            ready_count += 1u;
        }
    }
    if (ready_count == 0u) return 0u;
    for (size_t i = 0u; i < future_count; ++i) {
        if (!futures[i].completed) continue;
        WaffleWgpuGuestFuture *f = waffle_wgpu_future_find(conn, futures[i].future.id);
        if (f != NULL && f->state == WAFFLE_FUTURE_STATE_READY) {
            waffle_wgpu_future_deliver(f);
        }
    }
    return ready_count;
}

WGPUWaitStatus wgpuInstanceWaitAny(
    WGPUInstance instance,
    size_t futureCount,
    WGPUFutureWaitInfo *futures,
    uint64_t timeoutNS
) {
    if (instance == NULL) return WGPUWaitStatus_Error;
    if (futureCount > 0u && futures == NULL) return WGPUWaitStatus_Error;
    if (timeoutNS > 0u) {
        if (!instance->timed_wait_any_enabled || futureCount > instance->timed_wait_any_max_count) {
            return WGPUWaitStatus_Error;
        }
    }
    if (futureCount == 0u) return WGPUWaitStatus_Success;

    WaffleWgpuConnection *conn = instance->header.conn;
    if (conn->opened && !conn->closed) {
        (void)waffle_wgpu_conn_flush(conn);
        waffle_wgpu_payload_pump(conn);
    }
    if (collect_ready_wait_infos(conn, futureCount, futures) > 0u) {
        return WGPUWaitStatus_Success;
    }
    if (conn->opened && !conn->closed) {
        (void)waffle_wgpu_drain_completions(conn, 0);
        if (collect_ready_wait_infos(conn, futureCount, futures) > 0u) {
            return WGPUWaitStatus_Success;
        }
    }
    if (timeoutNS == 0u) return WGPUWaitStatus_TimedOut;

    uint64_t start_ns = (timeoutNS == UINT64_MAX) ? 0u : monotonic_now_ns();
    for (;;) {
        int64_t wait_ns = -1;
        if (timeoutNS != UINT64_MAX) {
            uint64_t elapsed = monotonic_now_ns() - start_ns;
            if (elapsed >= timeoutNS) return WGPUWaitStatus_TimedOut;
            uint64_t rem = timeoutNS - elapsed;
            wait_ns = (rem > (uint64_t)INT64_MAX) ? INT64_MAX : (int64_t)rem;
        }
        int drained = waffle_wgpu_drain_completions(conn, wait_ns);
        if (collect_ready_wait_infos(conn, futureCount, futures) > 0u) {
            return WGPUWaitStatus_Success;
        }
        if (drained < 0 || conn->closed) return WGPUWaitStatus_TimedOut;
    }
}
