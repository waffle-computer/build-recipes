#define _POSIX_C_SOURCE 200809L
#include "waffle_wgpu_internal.h"
#include <time.h>

enum {
    WAFFLE_WAIT_BATCH_CAP = 16u
};

#if defined(__wasm_atomics__) || defined(_REENTRANT)
enum {
    WAFFLE_WGPU_THREADED_POLL_SLICE_NS = 10000000
};
#endif

uint64_t waffle_wgpu_monotonic_now_ns(void) {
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

#ifdef WAFFLE_WGPU_THREADED
static _Atomic uintptr_t g_wire_slot_wait_hook = 0u;

void waffle_wgpu_set_wire_slot_wait_hook(void (*hook)(void)) {
    atomic_store_explicit(&g_wire_slot_wait_hook, (uintptr_t)hook, memory_order_release);
}
#else
static uintptr_t g_wire_slot_wait_hook = 0u;

void waffle_wgpu_set_wire_slot_wait_hook(void (*hook)(void)) {
    g_wire_slot_wait_hook = (uintptr_t)hook;
}
#endif

static inline void invoke_wire_slot_wait_hook(void) {
#ifdef WAFFLE_WGPU_THREADED
    uintptr_t hook_addr = atomic_load_explicit(&g_wire_slot_wait_hook, memory_order_acquire);
#else
    uintptr_t hook_addr = g_wire_slot_wait_hook;
#endif
    if (hook_addr == 0u) return;
    void (*hook)(void) = NULL;
    memcpy(&hook, &hook_addr, sizeof(hook));
    hook();
}

int waffle_wgpu_wire_wait_slot_available(WaffleWgpuConnection *conn) {
    if (conn == NULL || conn->closed) return -1;
    while (conn->wire_inflight_count >= WAFFLE_WGPU_MAX_WIRE_INFLIGHT && !conn->closed) {
        if (waffle_wgpu_conn_flush(conn) != 0) return -1;
        invoke_wire_slot_wait_hook();
        if (waffle_wgpu_drain_completions(conn, -1) < 0) return -1;
    }
    return conn->closed ? -1 : 0;
}

uint32_t waffle_wgpu_wire_alloc_token(WaffleWgpuConnection *conn) {
    if (waffle_wgpu_wire_wait_slot_available(conn) != 0) return 0u;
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
    /* Only a retired instance has no table. Its child requests recycle
       their slot before unlocking to deliver cancellation. */
    size_t new_cap = (old_cap == 0u) ? 1u : (old_cap * 2u);
    WaffleWgpuGuestFuture *grown = (WaffleWgpuGuestFuture *)realloc(
        conn->futures, new_cap * sizeof(WaffleWgpuGuestFuture)
    );
    if (grown == NULL) return -1;
    memset(grown + old_cap, 0, (new_cap - old_cap) * sizeof(WaffleWgpuGuestFuture));
    for (size_t i = old_cap; i < new_cap; ++i) {
        grown[i].next_free = (i + 1u < new_cap) ? (i + 1u) : conn->futures_free_head;
    }
    conn->futures = grown;
    conn->futures_cap = new_cap;
    conn->futures_free_head = old_cap;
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
    if (conn->futures_free_head == WAFFLE_WGPU_FREE_NONE) {
        if (grow_futures_table(conn) != 0) return NULL;
    }
    size_t slot_index = conn->futures_free_head;
    WaffleWgpuGuestFuture *f = &conn->futures[slot_index];
    conn->futures_free_head = f->next_free;
    memset(f, 0, sizeof(*f));
    f->id = conn->next_future_id++;
    f->next_free = WAFFLE_WGPU_FREE_NONE;
    f->kind = kind;
    f->state = WAFFLE_FUTURE_STATE_PENDING;
    f->mode = mode;
    f->userdata1 = userdata1;
    f->userdata2 = userdata2;
    conn->futures_active_count += 1u;
    return f;
}

WaffleWgpuGuestFuture *waffle_wgpu_future_find(WaffleWgpuConnection *conn, uint64_t future_id) {
    if (conn == NULL || future_id == 0u || conn->futures_active_count == 0u) return NULL;
    for (size_t i = 0u; i < conn->futures_cap; ++i) {
        if (conn->futures[i].state != WAFFLE_FUTURE_STATE_FREE && conn->futures[i].id == future_id) {
            return &conn->futures[i];
        }
    }
    return NULL;
}

void waffle_wgpu_future_free_result(WaffleWgpuFutureResult *res) {
    if (res == NULL) return;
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

static void recycle_future_slot(WaffleWgpuConnection *conn, WaffleWgpuGuestFuture *f, WaffleWgpuGuestFuture *out_copy) {
    if (f->state == WAFFLE_FUTURE_STATE_READY
        && f->mode == WGPUCallbackMode_AllowSpontaneous
        && conn->spontaneous_ready_count > 0u) {
        conn->spontaneous_ready_count -= 1u;
    }
    *out_copy = *f;
    size_t idx = (size_t)(f - conn->futures);
    memset(f, 0, sizeof(*f));
    f->state = WAFFLE_FUTURE_STATE_FREE;
    f->next_free = conn->futures_free_head;
    conn->futures_free_head = idx;
    if (conn->futures_active_count > 0u) conn->futures_active_count -= 1u;
}

static void deliver_device_lost_unlocked(
    WaffleWgpuConnection *conn,
    const WaffleWgpuGuestFuture *copy,
    WGPUStringView msg
) {
    if (copy->cb.device_lost == NULL) return;
    WGPUDevice dev_val = NULL;
    struct WGPUDeviceImpl *pinned = NULL;
    if (copy->result.status_u32 != (uint32_t)WGPUDeviceLostReason_FailedCreation
        && conn != NULL && copy->device_handle.id != 0u) {
        waffle_wgpu_conn_lock(conn);
        struct WGPUDeviceImpl *live = waffle_wgpu_find_device(conn, copy->device_handle);
        if (live != NULL && waffle_atomic_load(&live->header.ext_ref) > 0u) {
            waffle_wgpu_obj_retain_internal(&live->header);
            pinned = live;
            dev_val = live;
        }
        waffle_wgpu_conn_unlock(conn);
    }
    copy->cb.device_lost(
        &dev_val,
        (WGPUDeviceLostReason)copy->result.status_u32,
        msg,
        copy->userdata1,
        copy->userdata2
    );
    if (pinned != NULL) {
        waffle_wgpu_conn_lock(conn);
        waffle_wgpu_obj_release_internal_locked(&pinned->header);
        waffle_wgpu_conn_unlock(conn);
    }
}

void waffle_wgpu_future_deliver_copy(WaffleWgpuConnection *conn, WaffleWgpuGuestFuture *copy) {
    if (copy == NULL || copy->state != WAFFLE_FUTURE_STATE_READY) return;
    WGPUStringView msg = { copy->result.message, copy->result.message_len };
    switch (copy->kind) {
        case WAFFLE_FUTURE_REQUEST_ADAPTER:
            if (copy->cb.request_adapter != NULL) {
                copy->cb.request_adapter(
                    (WGPURequestAdapterStatus)copy->result.status_u32,
                    (WGPUAdapter)copy->result.object,
                    msg,
                    copy->userdata1,
                    copy->userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_REQUEST_DEVICE:
            if (copy->cb.request_device != NULL) {
                copy->cb.request_device(
                    (WGPURequestDeviceStatus)copy->result.status_u32,
                    (WGPUDevice)copy->result.object,
                    msg,
                    copy->userdata1,
                    copy->userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_POP_ERROR_SCOPE:
            if (copy->cb.pop_error_scope != NULL) {
                copy->cb.pop_error_scope(
                    (WGPUPopErrorScopeStatus)copy->result.status_u32,
                    (WGPUErrorType)copy->result.extra_u32,
                    msg,
                    copy->userdata1,
                    copy->userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_BUFFER_MAP:
            if (copy->cb.buffer_map != NULL) {
                copy->cb.buffer_map(
                    (WGPUMapAsyncStatus)copy->result.status_u32,
                    msg,
                    copy->userdata1,
                    copy->userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_COMPILATION_INFO:
            if (copy->cb.compilation_info != NULL) {
                WGPUCompilationInfo info = WGPU_COMPILATION_INFO_INIT;
                info.messageCount = copy->result.comp_message_count;
                info.messages = copy->result.comp_messages;
                copy->cb.compilation_info(
                    (WGPUCompilationInfoRequestStatus)copy->result.status_u32,
                    &info,
                    copy->userdata1,
                    copy->userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_QUEUE_WORK_DONE:
            if (copy->cb.queue_work_done != NULL) {
                copy->cb.queue_work_done(
                    (WGPUQueueWorkDoneStatus)copy->result.status_u32,
                    msg,
                    copy->userdata1,
                    copy->userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_DEVICE_LOST:
            deliver_device_lost_unlocked(conn, copy, msg);
            break;
        case WAFFLE_FUTURE_CREATE_RENDER_PIPELINE:
            if (copy->cb.create_render_pipeline != NULL) {
                copy->cb.create_render_pipeline(
                    (WGPUCreatePipelineAsyncStatus)copy->result.status_u32,
                    (WGPURenderPipeline)copy->result.object,
                    msg,
                    copy->userdata1,
                    copy->userdata2
                );
            }
            break;
        case WAFFLE_FUTURE_CREATE_COMPUTE_PIPELINE:
            if (copy->cb.create_compute_pipeline != NULL) {
                copy->cb.create_compute_pipeline(
                    (WGPUCreatePipelineAsyncStatus)copy->result.status_u32,
                    (WGPUComputePipeline)copy->result.object,
                    msg,
                    copy->userdata1,
                    copy->userdata2
                );
            }
            break;
        default:
            break;
    }
    waffle_wgpu_future_free_result(&copy->result);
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
            waffle_wgpu_future_free_result(&tmp);
        }
        return;
    }
    f->result = *res;
    f->state = WAFFLE_FUTURE_STATE_READY;
    if (f->mode == WGPUCallbackMode_AllowSpontaneous) {
        conn->spontaneous_ready_count += 1u;
    }
    waffle_wgpu_conn_wake_waiters(conn);
}

size_t waffle_wgpu_take_spontaneous_ready(
    WaffleWgpuConnection *conn,
    WaffleWgpuGuestFuture *buf,
    size_t cap
) {
    if (conn == NULL || conn->spontaneous_ready_count == 0u || cap == 0u) return 0u;
    size_t count = 0u;
    for (size_t i = 0u; i < conn->futures_cap && count < cap; ++i) {
        WaffleWgpuGuestFuture *f = &conn->futures[i];
        if (f->state != WAFFLE_FUTURE_STATE_READY) continue;
        if (f->mode != WGPUCallbackMode_AllowSpontaneous) continue;
        recycle_future_slot(conn, f, &buf[count]);
        count += 1u;
    }
    return count;
}

static size_t take_process_events_ready(
    WaffleWgpuConnection *conn,
    WaffleWgpuGuestFuture *buf,
    size_t cap,
    int *out_has_more
) {
    *out_has_more = 0;
    if (conn == NULL || conn->futures_active_count == 0u || cap == 0u) return 0u;
    size_t count = 0u;
    for (size_t i = 0u; i < conn->futures_cap; ++i) {
        WaffleWgpuGuestFuture *f = &conn->futures[i];
        if (f->state != WAFFLE_FUTURE_STATE_READY) continue;
        if (f->mode != WGPUCallbackMode_AllowProcessEvents && f->mode != WGPUCallbackMode_AllowSpontaneous) {
            continue;
        }
        if (count == cap) {
            *out_has_more = 1;
            break;
        }
        recycle_future_slot(conn, f, &buf[count]);
        count += 1u;
    }
    return count;
}

void waffle_wgpu_uncaptured_free_all(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    WaffleWgpuPendingUncapturedError *cur = conn->uncaptured_head;
    conn->uncaptured_head = NULL;
    conn->uncaptured_tail = NULL;
    while (cur != NULL) {
        WaffleWgpuPendingUncapturedError *next = cur->next;
        free(cur->message);
        if (cur->device != NULL) {
            waffle_wgpu_obj_release_internal_locked(&cur->device->header);
        }
        free(cur);
        cur = next;
    }
}

void waffle_wgpu_dispatch_pending_unlocked(
    WaffleWgpuConnection *conn,
    WaffleWgpuPendingUncapturedError *uncaptured,
    WaffleWgpuGuestFuture *futures,
    size_t future_count
) {
    WaffleWgpuPendingUncapturedError *cur = uncaptured;
    while (cur != NULL) {
        WaffleWgpuPendingUncapturedError *next = cur->next;
        if (cur->cb != NULL && cur->device != NULL) {
            WGPUDevice dev_ptr = cur->device;
            WGPUStringView msg = { cur->message, cur->message_len };
            cur->cb(&dev_ptr, cur->type, msg, cur->ud1, cur->ud2);
        }
        free(cur->message);
        if (cur->device != NULL) {
            waffle_wgpu_conn_lock(conn);
            waffle_wgpu_obj_release_internal_locked(&cur->device->header);
            waffle_wgpu_conn_unlock(conn);
        }
        free(cur);
        cur = next;
    }
    for (size_t i = 0u; i < future_count; ++i) {
        waffle_wgpu_future_deliver_copy(conn, &futures[i]);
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

static uint32_t instance_dropped_status_for_kind(WaffleWgpuFutureKind kind) {
    if (kind == WAFFLE_FUTURE_DEVICE_LOST) {
        return (uint32_t)WGPUDeviceLostReason_CallbackCancelled;
    }
    return closed_status_for_kind(kind);
}

static int future_kind_owns_result_obj(WaffleWgpuFutureKind kind) {
    return kind == WAFFLE_FUTURE_REQUEST_ADAPTER
        || kind == WAFFLE_FUTURE_REQUEST_DEVICE
        || kind == WAFFLE_FUTURE_CREATE_RENDER_PIPELINE
        || kind == WAFFLE_FUTURE_CREATE_COMPUTE_PIPELINE;
}

static int wire_slot_owns_target_obj(WaffleWgpuWireOpKind kind) {
    return kind == WAFFLE_WIRE_OP_REQUEST_ADAPTER
        || kind == WAFFLE_WIRE_OP_REQUEST_DEVICE
        || kind == WAFFLE_WIRE_OP_CREATE_RENDER_PIPELINE_ASYNC
        || kind == WAFFLE_WIRE_OP_CREATE_COMPUTE_PIPELINE_ASYNC;
}

static void release_unhanded_device_obj(WaffleWgpuObjectHeader *obj) {
    struct WGPUDeviceImpl *dev = (struct WGPUDeviceImpl *)obj;
    dev->lost = 1u;
    dev->destroyed = 1u;
    waffle_wgpu_obj_release_locked(&dev->header);
}

/* ------------------------------------------------------------------------- */
/* Serialized Create*PipelineAsync FIFO queue (<=1 in flight on wire)        */
/* ------------------------------------------------------------------------- */
static void async_pipe_release_deps_locked(WaffleWgpuPendingAsyncPipeline *op) {
    for (size_t i = 0u; i < op->dep_count; ++i) {
        if (op->deps[i] != NULL) {
            waffle_wgpu_obj_release_internal_locked(op->deps[i]);
            op->deps[i] = NULL;
        }
    }
    op->dep_count = 0u;
}

static void async_pipe_free_node(WaffleWgpuPendingAsyncPipeline *op) {
    if (op == NULL) return;
    free(op->encoded_bytes);
    free(op->exception_message);
    free(op);
}

static void async_pipe_fail_unpublished_locked(
    WaffleWgpuConnection *conn,
    WaffleWgpuPendingAsyncPipeline *op,
    WGPUCreatePipelineAsyncStatus status,
    const char *msg
) {
    async_pipe_release_deps_locked(op);
    if (op->target_obj != NULL) {
        op->target_obj->wire_published = 0u;
        waffle_wgpu_obj_release_locked(op->target_obj);
        op->target_obj = NULL;
    }
    if (op->future_id != 0u) {
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)status;
        res.message = waffle_wgpu_dup_cstr(msg, &res.message_len);
        waffle_wgpu_future_settle(conn, op->future_id, &res);
    }
    async_pipe_free_node(op);
}

static int async_pipe_publish_locked(WaffleWgpuConnection *conn, WaffleWgpuPendingAsyncPipeline *op) {
    uint32_t token = waffle_wgpu_wire_alloc_token(conn);
    if (token == 0u || conn->closed) return -1;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, op->encoded_len + 64u, &writer) != 0) return -1;
    if (op->encoded_len > 0u) {
        memcpy(writer.data + writer.offset, op->encoded_bytes, op->encoded_len);
        writer.offset += op->encoded_len;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_pop_error_scope(&ctx, token, op->device_handle);
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) return -1;

    if (op->target_obj != NULL) {
        op->target_obj->wire_published = 1u;
    }
    async_pipe_release_deps_locked(op);
    free(op->encoded_bytes);
    op->encoded_bytes = NULL;
    op->encoded_len = 0u;
    op->token = token;
    if (waffle_wgpu_wire_register(conn, token, op->wire_kind, op->future_id, op->target_obj, NULL, NULL) == NULL) {
        return -1;
    }
    conn->async_pipe_inflight = op;
    return 0;
}

static WaffleWgpuPendingAsyncPipeline *pop_async_pipe_head(WaffleWgpuConnection *conn) {
    WaffleWgpuPendingAsyncPipeline *op = conn->async_pipe_head;
    if (op == NULL) return NULL;
    conn->async_pipe_head = op->next;
    if (conn->async_pipe_head == NULL) conn->async_pipe_tail = NULL;
    op->next = NULL;
    return op;
}

static int async_pipe_drain_sync_barrier_locked(WaffleWgpuConnection *conn) {
    if (!conn->sync_pipeline_create_pending) return 0;
    if (waffle_wgpu_wire_wait_slot_available(conn) != 0) return -1;
    if (!conn->sync_pipeline_create_pending || conn->async_pipe_head == NULL || conn->closed) {
        return conn->closed ? -1 : 0;
    }
    WaffleGpuHandle device_handle = conn->async_pipe_head->device_handle;
    uint32_t token = waffle_wgpu_wire_alloc_token(conn);
    if (token == 0u || conn->closed) return -1;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 128u, &writer) != 0) return -1;
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_push_error_scope(&ctx, device_handle, WGPUErrorFilter_Validation);
    waffle_gpu_encode_call_device_pop_error_scope(&ctx, token, device_handle);
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) return -1;

    conn->sync_pipeline_create_pending = 0u;
    WaffleWgpuSyncReply barrier;
    memset(&barrier, 0, sizeof(barrier));
    if (waffle_wgpu_wire_register(
            conn, token, WAFFLE_WIRE_OP_SYNC_BARRIER, 0u, NULL, NULL, &barrier) == NULL) {
        return -1;
    }
    waffle_wgpu_wait_sync_reply(conn, &barrier);
    return conn->closed ? -1 : 0;
}

static void async_pipe_fail_head_if_open(WaffleWgpuConnection *conn) {
    if (conn->closed) return;
    WaffleWgpuPendingAsyncPipeline *op = pop_async_pipe_head(conn);
    if (op == NULL) return;
    async_pipe_fail_unpublished_locked(
        conn, op, WGPUCreatePipelineAsyncStatus_InternalError, "Failed to publish async pipeline request"
    );
}

static void async_pipe_step_barrier_or_slot_locked(WaffleWgpuConnection *conn) {
    if (conn->sync_pipeline_create_pending) {
        if (async_pipe_drain_sync_barrier_locked(conn) != 0) {
            async_pipe_fail_head_if_open(conn);
        }
        return;
    }
    if (waffle_wgpu_wire_wait_slot_available(conn) != 0) {
        async_pipe_fail_head_if_open(conn);
    }
}

void waffle_wgpu_async_pipe_pump(WaffleWgpuConnection *conn) {
    if (conn == NULL || conn->closed || conn->in_batch_dispatch || conn->async_pipe_pumping) return;
    conn->async_pipe_pumping = 1u;
    while (conn->async_pipe_inflight == NULL && conn->async_pipe_head != NULL && !conn->closed) {
        if (conn->sync_pipeline_create_pending ||
            conn->wire_inflight_count >= WAFFLE_WGPU_MAX_WIRE_INFLIGHT) {
            async_pipe_step_barrier_or_slot_locked(conn);
            continue;
        }
        WaffleWgpuPendingAsyncPipeline *op = pop_async_pipe_head(conn);
        if (async_pipe_publish_locked(conn, op) != 0) {
            WGPUCreatePipelineAsyncStatus st = conn->closed
                ? WGPUCreatePipelineAsyncStatus_CallbackCancelled
                : WGPUCreatePipelineAsyncStatus_InternalError;
            async_pipe_fail_unpublished_locked(conn, op, st, "Failed to publish async pipeline request");
        }
    }
    conn->async_pipe_pumping = 0u;
}

void waffle_wgpu_async_pipe_enqueue(WaffleWgpuConnection *conn, WaffleWgpuPendingAsyncPipeline *op) {
    if (conn == NULL || op == NULL) return;
    op->next = NULL;
    if (conn->closed) {
        async_pipe_fail_unpublished_locked(
            conn, op, WGPUCreatePipelineAsyncStatus_CallbackCancelled, "GPU connection closed"
        );
        return;
    }
    if (conn->async_pipe_tail != NULL) {
        conn->async_pipe_tail->next = op;
    } else {
        conn->async_pipe_head = op;
    }
    conn->async_pipe_tail = op;
    waffle_wgpu_async_pipe_pump(conn);
}

void waffle_wgpu_async_pipe_abort_all(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    if (conn->async_pipe_inflight != NULL) {
        WaffleWgpuPendingAsyncPipeline *inflight = conn->async_pipe_inflight;
        conn->async_pipe_inflight = NULL;
        async_pipe_release_deps_locked(inflight);
        /* Target obj and future for inflight are owned by wire_slot / settled in futures_settle_all_closed. */
        async_pipe_free_node(inflight);
    }
    while (conn->async_pipe_head != NULL) {
        WaffleWgpuPendingAsyncPipeline *op = conn->async_pipe_head;
        conn->async_pipe_head = op->next;
        if (conn->async_pipe_head == NULL) conn->async_pipe_tail = NULL;
        op->next = NULL;
        async_pipe_fail_unpublished_locked(
            conn, op, WGPUCreatePipelineAsyncStatus_CallbackCancelled, "GPU connection closed"
        );
    }
}

void waffle_wgpu_async_pipe_retire_for_future(WaffleWgpuConnection *conn, uint64_t future_id) {
    if (conn == NULL || future_id == 0u) return;
    if (conn->async_pipe_inflight != NULL && conn->async_pipe_inflight->future_id == future_id) {
        WaffleWgpuPendingAsyncPipeline *inflight = conn->async_pipe_inflight;
        conn->async_pipe_inflight = NULL;
        async_pipe_release_deps_locked(inflight);
        async_pipe_free_node(inflight);
    }
    WaffleWgpuPendingAsyncPipeline *prev = NULL;
    WaffleWgpuPendingAsyncPipeline *cur = conn->async_pipe_head;
    while (cur != NULL) {
        WaffleWgpuPendingAsyncPipeline *next = cur->next;
        if (cur->future_id != future_id) {
            prev = cur;
            cur = next;
            continue;
        }
        if (prev != NULL) {
            prev->next = next;
        } else {
            conn->async_pipe_head = next;
        }
        if (conn->async_pipe_tail == cur) {
            conn->async_pipe_tail = prev;
        }
        cur->future_id = 0u;
        async_pipe_fail_unpublished_locked(
            conn, cur, WGPUCreatePipelineAsyncStatus_CallbackCancelled, "Instance dropped"
        );
        cur = next;
    }
}

static void retire_wire_slot_for_future(WaffleWgpuConnection *conn, uint64_t future_id) {
    for (uint32_t i = 0u; i < WAFFLE_WGPU_MAX_WIRE_INFLIGHT; ++i) {
        WaffleWgpuWireSlot *slot = &conn->wire_slots[i];
        if (slot->token == 0u || slot->future_id != future_id) continue;
        if (slot->kind == WAFFLE_WIRE_OP_PAYLOAD) {
            slot->future_id = 0u;
            slot->target_obj = NULL;
            continue;
        }
        WaffleWgpuWireSlot copy = *slot;
        memset(slot, 0, sizeof(*slot));
        if (conn->wire_inflight_count > 0u) conn->wire_inflight_count -= 1u;
        if (wire_slot_owns_target_obj(copy.kind) && copy.target_obj != NULL) {
            if (copy.kind == WAFFLE_WIRE_OP_REQUEST_DEVICE) {
                release_unhanded_device_obj(copy.target_obj);
            } else {
                waffle_wgpu_obj_release_locked(copy.target_obj);
            }
        }
    }
}

static void discard_ready_future_result_locked(WaffleWgpuGuestFuture *f) {
    if (f->state != WAFFLE_FUTURE_STATE_READY) return;
    if (f->result.object != NULL && future_kind_owns_result_obj(f->kind)) {
        WaffleWgpuObjectHeader *obj = (WaffleWgpuObjectHeader *)f->result.object;
        f->result.object = NULL;
        if (f->kind == WAFFLE_FUTURE_REQUEST_DEVICE) {
            release_unhanded_device_obj(obj);
        } else {
            waffle_wgpu_obj_release_locked(obj);
        }
    }
    waffle_wgpu_future_free_result(&f->result);
}

static void prepare_instance_cancellation_locked(WaffleWgpuGuestFuture *f) {
    discard_ready_future_result_locked(f);
    memset(&f->result, 0, sizeof(f->result));
    f->result.status_u32 = instance_dropped_status_for_kind(f->kind);
    f->result.extra_u32 = (uint32_t)WGPUErrorType_NoError;
    f->result.message = waffle_wgpu_dup_cstr("Instance dropped", &f->result.message_len);
    f->state = WAFFLE_FUTURE_STATE_READY;
}

void waffle_wgpu_future_cancel_instance_retired(WaffleWgpuConnection *conn, WaffleWgpuGuestFuture *f) {
    WaffleWgpuGuestFuture cancelled;
    recycle_future_slot(conn, f, &cancelled);
    prepare_instance_cancellation_locked(&cancelled);
    waffle_mutex_unlock(&conn->mutex);
    waffle_wgpu_future_deliver_copy(conn, &cancelled);
    waffle_mutex_lock(&conn->mutex);
}

void waffle_wgpu_futures_retire_on_instance_drop(WaffleWgpuConnection *conn) {
    if (conn->futures_active_count == 0u) return;
    WaffleWgpuGuestFuture *retired = conn->futures;
    size_t cap = conn->futures_cap;
    for (size_t i = 0u; i < cap; ++i) {
        WaffleWgpuGuestFuture *f = &retired[i];
        if (f->state == WAFFLE_FUTURE_STATE_FREE) continue;
        uint64_t fid = f->id;
        retire_wire_slot_for_future(conn, fid);
        waffle_wgpu_payload_retire_for_future(conn, fid);
        waffle_wgpu_async_pipe_retire_for_future(conn, fid);
        prepare_instance_cancellation_locked(f);
    }

    /* Transfer the entire table before unlocking. Even a reentrant request
       on a surviving child must not share these slots with the releaser. */
    conn->futures = NULL;
    conn->futures_cap = 0u;
    conn->futures_free_head = WAFFLE_WGPU_FREE_NONE;
    conn->futures_active_count = 0u;
    conn->spontaneous_ready_count = 0u;
    waffle_wgpu_conn_wake_waiters(conn);

    waffle_mutex_unlock(&conn->mutex);
    for (size_t i = 0u; i < cap; ++i) {
        waffle_wgpu_future_deliver_copy(conn, &retired[i]);
    }
    free(retired);
    waffle_mutex_lock(&conn->mutex);
}

void waffle_wgpu_futures_settle_all_closed(WaffleWgpuConnection *conn) {
    if (conn == NULL) return;
    for (uint32_t i = 0u; i < WAFFLE_WGPU_MAX_WIRE_INFLIGHT; ++i) {
        WaffleWgpuWireSlot *slot = &conn->wire_slots[i];
        if (slot->token == 0u) continue;
        WaffleWgpuWireSlot copy = *slot;
        memset(slot, 0, sizeof(*slot));
        if (copy.sync_reply != NULL) {
            copy.sync_reply->done = 1u;
            copy.sync_reply->header_status = WAFFLE_WGPU_ERRNO_EPIPE;
            copy.sync_reply->status_u32 = (copy.kind == WAFFLE_WIRE_OP_SURFACE_ACQUIRE)
                ? (uint32_t)WGPUSurfaceGetCurrentTextureStatus_Lost
                : (uint32_t)WGPUStatus_Error;
        }
        if (wire_slot_owns_target_obj(copy.kind) && copy.target_obj != NULL) {
            if (copy.kind == WAFFLE_WIRE_OP_REQUEST_DEVICE) {
                release_unhanded_device_obj(copy.target_obj);
            } else {
                waffle_wgpu_obj_release_locked(copy.target_obj);
            }
        }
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
        waffle_wgpu_obj_release_locked(slot->target_obj);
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
        dev->lost = 1u;
        dev->destroyed = 1u;
        WaffleWgpuFutureResult lost_res;
        memset(&lost_res, 0, sizeof(lost_res));
        lost_res.status_u32 = (uint32_t)WGPUDeviceLostReason_FailedCreation;
        lost_res.message = waffle_wgpu_dup_slice(rep.message, &lost_res.message_len);
        waffle_wgpu_future_settle(conn, lost_id, &lost_res);
        waffle_wgpu_obj_release_locked(&dev->header);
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

static void handle_reply_pipeline_async_scope(
    WaffleWgpuConnection *conn,
    const WaffleWgpuWireSlot *slot,
    WaffleGpuReader *rec
) {
    WaffleWgpuPendingAsyncPipeline *op = NULL;
    if (conn->async_pipe_inflight != NULL && conn->async_pipe_inflight->token == slot->token) {
        op = conn->async_pipe_inflight;
        conn->async_pipe_inflight = NULL;
    }
    WaffleGpuReplyErrorScope rep;
    if (!waffle_gpu_decode_reply_error_scope(rec, &rep)) {
        async_pipe_free_node(op);
        return;
    }
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    int failed_by_exc = (op != NULL && op->failed_by_exception != 0u);
    if (!failed_by_exc && rep.status == WGPUPopErrorScopeStatus_Success && rep.type == WGPUErrorType_NoError) {
        res.status_u32 = (uint32_t)WGPUCreatePipelineAsyncStatus_Success;
        res.object = slot->target_obj;
        waffle_wgpu_future_settle(conn, slot->future_id, &res);
        async_pipe_free_node(op);
        return;
    }
    if (slot->target_obj != NULL) {
        waffle_wgpu_obj_release_locked(slot->target_obj);
    }
    res.object = NULL;
    if (failed_by_exc) {
        res.status_u32 = (uint32_t)WGPUCreatePipelineAsyncStatus_ValidationError;
        if (op->exception_message != NULL) {
            res.message = op->exception_message;
            res.message_len = op->exception_message_len;
            op->exception_message = NULL;
            op->exception_message_len = 0u;
        } else {
            res.message = waffle_wgpu_dup_cstr("Pipeline lowering exception", &res.message_len);
        }
    } else {
        res.message = waffle_wgpu_dup_slice(rep.message, &res.message_len);
        if (rep.status == WGPUPopErrorScopeStatus_Success && rep.type == WGPUErrorType_Validation) {
            res.status_u32 = (uint32_t)WGPUCreatePipelineAsyncStatus_ValidationError;
        } else if (rep.status == WGPUPopErrorScopeStatus_CallbackCancelled) {
            res.status_u32 = (uint32_t)WGPUCreatePipelineAsyncStatus_CallbackCancelled;
        } else {
            res.status_u32 = (uint32_t)WGPUCreatePipelineAsyncStatus_InternalError;
        }
    }
    async_pipe_free_node(op);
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

static void enqueue_uncaptured_error(
    WaffleWgpuConnection *conn,
    struct WGPUDeviceImpl *dev,
    WGPUErrorType type,
    WaffleGpuStringSlice message
) {
    WaffleWgpuPendingUncapturedError *node = (WaffleWgpuPendingUncapturedError *)calloc(1u, sizeof(*node));
    if (node == NULL) return;
    node->device = dev;
    node->type = type;
    node->cb = dev->uncaptured_cb;
    node->ud1 = dev->uncaptured_ud1;
    node->ud2 = dev->uncaptured_ud2;
    node->message = waffle_wgpu_dup_slice(message, &node->message_len);
    waffle_wgpu_obj_retain_internal(&dev->header);
    if (conn->uncaptured_tail != NULL) {
        conn->uncaptured_tail->next = node;
    } else {
        conn->uncaptured_head = node;
    }
    conn->uncaptured_tail = node;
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
        enqueue_uncaptured_error(conn, dev, ev.type, ev.message);
        return;
    }
    if (kind == WAFFLE_GPU_REPLY_DEVICE_LOST) {
        WaffleGpuReplyDeviceLost ev;
        if (!waffle_gpu_decode_reply_device_lost(rec, &ev)) return;
        waffle_wgpu_buffers_invalidate_device(conn, ev.device);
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
            WaffleWgpuPendingAsyncPipeline *op = conn->async_pipe_inflight;
            if (op != NULL && op->create_opcode == ev.opcode && !op->failed_by_exception) {
                op->failed_by_exception = 1u;
                op->exception_message = waffle_wgpu_dup_slice(ev.message, &op->exception_message_len);
            }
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
        if (slot->target_obj != NULL) waffle_wgpu_obj_release_locked(slot->target_obj);
    } else if (slot->kind == WAFFLE_WIRE_OP_REQUEST_DEVICE) {
        res.status_u32 = (uint32_t)WGPURequestDeviceStatus_Error;
        if (slot->target_obj != NULL) {
            struct WGPUDeviceImpl *dev = (struct WGPUDeviceImpl *)slot->target_obj;
            uint64_t lost_id = dev->lost_future_id;
            dev->lost = 1u;
            dev->destroyed = 1u;
            WaffleWgpuFutureResult lost_res;
            memset(&lost_res, 0, sizeof(lost_res));
            lost_res.status_u32 = (uint32_t)WGPUDeviceLostReason_FailedCreation;
            lost_res.message = waffle_wgpu_dup_slice(ev.message, &lost_res.message_len);
            waffle_wgpu_future_settle(conn, lost_id, &lost_res);
            waffle_wgpu_obj_release_locked(&dev->header);
        }
    } else if (slot->kind == WAFFLE_WIRE_OP_CREATE_RENDER_PIPELINE_ASYNC
               || slot->kind == WAFFLE_WIRE_OP_CREATE_COMPUTE_PIPELINE_ASYNC) {
        if (conn->async_pipe_inflight != NULL && conn->async_pipe_inflight->token == slot->token) {
            WaffleWgpuPendingAsyncPipeline *op = conn->async_pipe_inflight;
            conn->async_pipe_inflight = NULL;
            async_pipe_free_node(op);
        }
        res.status_u32 = (uint32_t)WGPUCreatePipelineAsyncStatus_InternalError;
        if (slot->target_obj != NULL) waffle_wgpu_obj_release_locked(slot->target_obj);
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
            /* Counted here and not after the wait: a credit in the same batch may follow. */
            if (hdr->status == 0 && rep.status == WGPUStatus_Success) {
                waffle_wgpu_surface_on_presented((struct WGPUSurfaceImpl *)slot.target_obj);
            }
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
    if ((slot.kind == WAFFLE_WIRE_OP_CREATE_RENDER_PIPELINE_ASYNC
         || slot.kind == WAFFLE_WIRE_OP_CREATE_COMPUTE_PIPELINE_ASYNC)
        && hdr->kind == WAFFLE_GPU_REPLY_ERROR_SCOPE) {
        handle_reply_pipeline_async_scope(conn, &slot, rec);
        return;
    }
    if (slot.kind == WAFFLE_WIRE_OP_SYNC_BARRIER && hdr->kind == WAFFLE_GPU_REPLY_ERROR_SCOPE) {
        WaffleGpuReplyErrorScope rep;
        (void)waffle_gpu_decode_reply_error_scope(rec, &rep);
        if (slot.sync_reply != NULL) {
            slot.sync_reply->done = 1u;
            slot.sync_reply->header_status = hdr->status;
        }
        return;
    }
    if (slot.kind == WAFFLE_WIRE_OP_QUEUE_WORK_DONE && hdr->kind == WAFFLE_GPU_REPLY_QUEUE_WORK_RESULT) {
        handle_reply_queue_work(conn, &slot, rec);
    }
}

static int wait_for_active_reader_locked(WaffleWgpuConnection *conn, int64_t timeout_ns) {
    if (timeout_ns == 0) return 0;
    uint64_t observed_epoch = conn->state_epoch;
    while (conn->reader_active && !conn->closed && conn->state_epoch == observed_epoch) {
        int rc = waffle_wgpu_cond_timedwait_ns(&conn->wait_cond, &conn->mutex, timeout_ns);
        if (rc == ETIMEDOUT) return 0;
    }
    if (conn->closed) return -1;
    if (conn->state_epoch != observed_epoch) return 0;
    return conn->reader_active ? 0 : 1;
}

static int32_t read_completions_unlocked(
    uint32_t conn_id,
    uint8_t **io_buf,
    size_t *io_cap,
    int64_t timeout_ns,
    uint32_t *out_written
) {
    uint8_t *buf = *io_buf;
    size_t cap = *io_cap;
    int32_t rc = 0;
    *out_written = 0u;
    for (int attempt = 0; attempt < 6; ++attempt) {
        rc = waffle_runtime_gpu_completions(conn_id, buf, (uint32_t)cap, timeout_ns, out_written);
        if (rc != WAFFLE_WGPU_ERRNO_ENOBUFS) break;
        size_t next_cap = cap * 2u;
        uint8_t *grown = (uint8_t *)realloc(buf, next_cap);
        if (grown == NULL) {
            rc = WAFFLE_WGPU_ERRNO_ENOBUFS;
            break;
        }
        buf = grown;
        cap = next_cap;
    }
    *io_buf = buf;
    *io_cap = cap;
    return rc;
}

static void apply_completion_batch_locked(WaffleWgpuConnection *conn, uint32_t written) {
    /* Process EVERY record in the batch into internal state BEFORE any user callback or
       recursive pump runs, keeping comp_buf exclusively owned while reader_active is set. */
    conn->in_batch_dispatch = 1u;
    WaffleGpuReader batch = { conn->comp_buf, (size_t)written, 0u, 0 };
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
    conn->in_batch_dispatch = 0u;
    conn->reader_active = 0u;
    waffle_wgpu_conn_wake_waiters(conn);
    waffle_wgpu_payload_pump(conn);
    waffle_wgpu_async_pipe_pump(conn);
}

#ifdef WAFFLE_WGPU_THREADED
static int wait_for_dispatcher_locked(WaffleWgpuConnection *conn, int64_t timeout_ns) {
    if (timeout_ns == 0) return 0;
    if (conn->closed || conn->dispatcher_exited) return -1;
    uint64_t observed_epoch = conn->state_epoch;
    int rc = waffle_wgpu_cond_timedwait_ns(&conn->wait_cond, &conn->mutex, timeout_ns);
    if (conn->closed) return -1;
    if (rc == ETIMEDOUT) return 0;
    return (conn->state_epoch != observed_epoch) ? 1 : 0;
}

static int ensure_comp_buf_locked(WaffleWgpuConnection *conn) {
    if (conn->comp_buf != NULL) return 0;
    conn->comp_buf = (uint8_t *)malloc(WAFFLE_WGPU_COMPLETION_BUF_BYTES);
    if (conn->comp_buf == NULL) return -1;
    conn->comp_cap = WAFFLE_WGPU_COMPLETION_BUF_BYTES;
    return 0;
}

static int dispatcher_step_once_locked(WaffleWgpuConnection *conn) {
    if (ensure_comp_buf_locked(conn) != 0) {
        waffle_wgpu_conn_mark_closed(conn, 0u);
        return 1;
    }
    uint32_t conn_id = conn->conn_id;
    uint8_t *buf = conn->comp_buf;
    size_t cap = conn->comp_cap;
    conn->reader_active = 1u;

    /* Release conn->mutex across runtime_gpu.completions() with bounded poll slice. */
    waffle_mutex_unlock(&conn->mutex);
    uint32_t written = 0u;
    int32_t rc = read_completions_unlocked(
        conn_id, &buf, &cap, (int64_t)WAFFLE_WGPU_THREADED_POLL_SLICE_NS, &written
    );
    waffle_mutex_lock(&conn->mutex);

    conn->comp_buf = buf;
    conn->comp_cap = cap;
    if (conn->closed) {
        conn->reader_active = 0u;
        return 0;
    }
    if (rc < 0) {
        conn->reader_active = 0u;
        waffle_wgpu_conn_mark_closed(conn, 0u);
    } else if (written > 0u) {
        apply_completion_batch_locked(conn, written);
    } else {
        conn->reader_active = 0u;
    }
    return 1;
}

void *waffle_wgpu_dispatcher_main(void *arg) {
    WaffleWgpuConnection *conn = (WaffleWgpuConnection *)arg;
    waffle_mutex_lock(&conn->mutex);
    conn->dispatcher_ready = 1u;
    waffle_cond_broadcast(&conn->wait_cond);

    while (!conn->closed && dispatcher_step_once_locked(conn)) {
        /* A pump can drop the mutex for a nested read. Final release revokes
           dispatch here, while a host close still needs to deliver results. */
        if (!conn->dispatcher_started) break;
        if (conn->spontaneous_ready_count == 0u && conn->uncaptured_head == NULL) continue;
        conn->dispatcher_in_callback = 1u;
        waffle_wgpu_dispatch_spontaneous_and_unlock(conn);
        waffle_mutex_lock(&conn->mutex);
        conn->dispatcher_in_callback = 0u;
    }

    conn->dispatcher_exited = 1u;
    waffle_cond_broadcast(&conn->wait_cond);
    waffle_wgpu_conn_unlock(conn);
    return NULL;
}
#endif

int waffle_wgpu_drain_completions(WaffleWgpuConnection *conn, int64_t timeout_ns) {
    if (conn == NULL || conn->closed) return -1;
    if (!conn->opened) return 0;
    if (conn->pub_len > 0u && waffle_wgpu_conn_flush(conn) != 0) return -1;

#ifdef WAFFLE_WGPU_THREADED
    if (conn->dispatcher_started && !pthread_equal(pthread_self(), conn->dispatcher_thread)) {
        return wait_for_dispatcher_locked(conn, timeout_ns);
    }
#endif

    if (conn->reader_active) {
        int cont = wait_for_active_reader_locked(conn, timeout_ns);
        if (cont <= 0) return cont;
        if (conn->pub_len > 0u && waffle_wgpu_conn_flush(conn) != 0) return -1;
    }

    if (conn->comp_buf == NULL) {
        conn->comp_buf = (uint8_t *)malloc(WAFFLE_WGPU_COMPLETION_BUF_BYTES);
        if (conn->comp_buf == NULL) return -1;
        conn->comp_cap = WAFFLE_WGPU_COMPLETION_BUF_BYTES;
    }

    uint32_t conn_id = conn->conn_id;
    uint8_t *buf = conn->comp_buf;
    size_t cap = conn->comp_cap;
    int64_t read_timeout_ns = timeout_ns;
#ifdef WAFFLE_WGPU_THREADED
    if (read_timeout_ns < 0 || read_timeout_ns > (int64_t)WAFFLE_WGPU_THREADED_POLL_SLICE_NS) {
        read_timeout_ns = (int64_t)WAFFLE_WGPU_THREADED_POLL_SLICE_NS;
    }
#endif
    conn->reader_active = 1u;

    /* Release conn->mutex across runtime_gpu.completions() so other threads can acquire
       conn->mutex to call wgpuDeviceDestroy, wgpuDeviceRelease, or record commands. */
    waffle_mutex_unlock(&conn->mutex);
    uint32_t written = 0u;
    int32_t rc = read_completions_unlocked(conn_id, &buf, &cap, read_timeout_ns, &written);
    waffle_mutex_lock(&conn->mutex);

    conn->comp_buf = buf;
    conn->comp_cap = cap;
    if (conn->closed || rc < 0) {
        conn->reader_active = 0u;
        waffle_wgpu_conn_mark_closed(conn, 0u);
        return -1;
    }
    if (written == 0u) {
        conn->reader_active = 0u;
        waffle_cond_broadcast(&conn->wait_cond);
        return 0;
    }

    apply_completion_batch_locked(conn, written);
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
    waffle_wgpu_conn_lock(conn);
    waffle_wgpu_surfaces_poll_wayland_from_locked(conn);
    if (conn->opened && !conn->closed) {
        while (waffle_wgpu_drain_completions(conn, 0) > 0) {
            /* Drain all currently ready completion batches without blocking. */
        }
    }
    for (;;) {
        WaffleWgpuPendingUncapturedError *uncaptured = conn->uncaptured_head;
        conn->uncaptured_head = NULL;
        conn->uncaptured_tail = NULL;

        WaffleWgpuGuestFuture batch[WAFFLE_WAIT_BATCH_CAP];
        int has_more = 0;
        size_t count = take_process_events_ready(conn, batch, WAFFLE_WAIT_BATCH_CAP, &has_more);
        waffle_mutex_unlock(&conn->mutex);

        waffle_wgpu_dispatch_pending_unlocked(conn, uncaptured, batch, count);
        if (!has_more) {
            waffle_wgpu_conn_release(conn);
            return;
        }
        waffle_mutex_lock(&conn->mutex);
    }
}

static int has_any_wait_ready(
    WaffleWgpuConnection *conn,
    size_t future_count,
    const WGPUFutureWaitInfo *futures
) {
    for (size_t i = 0u; i < future_count; ++i) {
        WaffleWgpuGuestFuture *f = waffle_wgpu_future_find(conn, futures[i].future.id);
        if (f == NULL || f->state == WAFFLE_FUTURE_STATE_READY) return 1;
    }
    return 0;
}

static size_t pop_wait_ready_batch(
    WaffleWgpuConnection *conn,
    size_t future_count,
    WGPUFutureWaitInfo *futures,
    WaffleWgpuGuestFuture *batch,
    size_t cap,
    int *out_more_wait
) {
    *out_more_wait = 0;
    size_t count = 0u;
    for (size_t i = 0u; i < future_count; ++i) {
        if (futures[i].completed) continue;
        WaffleWgpuGuestFuture *f = waffle_wgpu_future_find(conn, futures[i].future.id);
        if (f == NULL) {
            futures[i].completed = WGPU_TRUE;
            continue;
        }
        if (f->state != WAFFLE_FUTURE_STATE_READY) continue;
        if (count == cap) {
            *out_more_wait = 1;
            break;
        }
        recycle_future_slot(conn, f, &batch[count]);
        futures[i].completed = WGPU_TRUE;
        count += 1u;
    }
    return count;
}

static void dispatch_wait_ready_and_unlock(
    WaffleWgpuConnection *conn,
    size_t future_count,
    WGPUFutureWaitInfo *futures
) {
    for (size_t i = 0u; i < future_count; ++i) {
        futures[i].completed = WGPU_FALSE;
    }
    for (;;) {
        WaffleWgpuPendingUncapturedError *uncaptured = conn->uncaptured_head;
        conn->uncaptured_head = NULL;
        conn->uncaptured_tail = NULL;

        WaffleWgpuGuestFuture wait_batch[WAFFLE_WAIT_BATCH_CAP];
        int more_wait = 0;
        size_t wait_count = pop_wait_ready_batch(
            conn, future_count, futures, wait_batch, WAFFLE_WAIT_BATCH_CAP, &more_wait
        );
        WaffleWgpuGuestFuture spon_batch[WAFFLE_WAIT_BATCH_CAP];
        size_t spon_count = waffle_wgpu_take_spontaneous_ready(
            conn, spon_batch, WAFFLE_WAIT_BATCH_CAP
        );
        int more = more_wait || (conn->spontaneous_ready_count > 0u);
        waffle_mutex_unlock(&conn->mutex);

        waffle_wgpu_dispatch_pending_unlocked(conn, uncaptured, spon_batch, spon_count);
        for (size_t i = 0u; i < wait_count; ++i) {
            waffle_wgpu_future_deliver_copy(conn, &wait_batch[i]);
        }
        if (!more) {
            waffle_wgpu_conn_release(conn);
            return;
        }
        waffle_mutex_lock(&conn->mutex);
    }
}

static void flush_spontaneous_between_waits(WaffleWgpuConnection *conn) {
    while (conn->spontaneous_ready_count > 0u || conn->uncaptured_head != NULL) {
        WaffleWgpuPendingUncapturedError *uncaptured = conn->uncaptured_head;
        conn->uncaptured_head = NULL;
        conn->uncaptured_tail = NULL;

        WaffleWgpuGuestFuture spon_batch[WAFFLE_WAIT_BATCH_CAP];
        size_t spon_count = waffle_wgpu_take_spontaneous_ready(
            conn, spon_batch, WAFFLE_WAIT_BATCH_CAP
        );
        waffle_mutex_unlock(&conn->mutex);

        waffle_wgpu_dispatch_pending_unlocked(conn, uncaptured, spon_batch, spon_count);
        waffle_mutex_lock(&conn->mutex);
    }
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
    waffle_wgpu_conn_lock(conn);
    if (conn->opened && !conn->closed) {
        (void)waffle_wgpu_conn_flush(conn);
        waffle_wgpu_payload_pump(conn);
        waffle_wgpu_async_pipe_pump(conn);
    }

    if (has_any_wait_ready(conn, futureCount, futures)) {
        dispatch_wait_ready_and_unlock(conn, futureCount, futures);
        return WGPUWaitStatus_Success;
    }
    if (conn->opened && !conn->closed) {
        (void)waffle_wgpu_drain_completions(conn, 0);
        if (has_any_wait_ready(conn, futureCount, futures)) {
            dispatch_wait_ready_and_unlock(conn, futureCount, futures);
            return WGPUWaitStatus_Success;
        }
    }
    if (timeoutNS == 0u || !conn->opened) {
        for (size_t i = 0u; i < futureCount; ++i) futures[i].completed = WGPU_FALSE;
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return WGPUWaitStatus_TimedOut;
    }

    uint64_t start_ns = (timeoutNS == UINT64_MAX) ? 0u : waffle_wgpu_monotonic_now_ns();
    for (;;) {
        flush_spontaneous_between_waits(conn);
        if (has_any_wait_ready(conn, futureCount, futures)) {
            dispatch_wait_ready_and_unlock(conn, futureCount, futures);
            return WGPUWaitStatus_Success;
        }
        int64_t wait_ns = -1;
        if (timeoutNS != UINT64_MAX) {
            uint64_t elapsed = waffle_wgpu_monotonic_now_ns() - start_ns;
            if (elapsed >= timeoutNS) {
                for (size_t i = 0u; i < futureCount; ++i) futures[i].completed = WGPU_FALSE;
                waffle_wgpu_conn_unlock_and_dispatch(conn);
                return WGPUWaitStatus_TimedOut;
            }
            uint64_t rem = timeoutNS - elapsed;
            wait_ns = (rem > (uint64_t)INT64_MAX) ? INT64_MAX : (int64_t)rem;
        }
        int drained = waffle_wgpu_drain_completions(conn, wait_ns);
        if (has_any_wait_ready(conn, futureCount, futures)) {
            dispatch_wait_ready_and_unlock(conn, futureCount, futures);
            return WGPUWaitStatus_Success;
        }
        if (drained < 0 || conn->closed) {
            for (size_t i = 0u; i < futureCount; ++i) futures[i].completed = WGPU_FALSE;
            waffle_wgpu_conn_unlock_and_dispatch(conn);
            return WGPUWaitStatus_TimedOut;
        }
    }
}
