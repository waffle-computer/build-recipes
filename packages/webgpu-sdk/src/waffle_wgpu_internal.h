#ifndef WAFFLE_WGPU_INTERNAL_H
#define WAFFLE_WGPU_INTERNAL_H

#include <errno.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <webgpu/webgpu.h>
#include "waffle_gpu_wire.h"
#include "waffle_webgpu.h"
#include "waffle_wgpu_imports.h"

#ifdef __wasi__
_Static_assert(EAGAIN == 6, "WASI EAGAIN must be 6");
_Static_assert(EBUSY == 10, "WASI EBUSY must be 10");
_Static_assert(EINVAL == 28, "WASI EINVAL must be 28");
_Static_assert(EMFILE == 33, "WASI EMFILE must be 33");
_Static_assert(ENOBUFS == 42, "WASI ENOBUFS must be 42");
_Static_assert(EPIPE == 64, "WASI EPIPE must be 64");
#endif

/* Thread-safety primitives: zero atomic instructions emitted on wasm32-wasip1. */
#if defined(__wasm_atomics__) || defined(_REENTRANT)
#define WAFFLE_WGPU_THREADED 1
#include <pthread.h>
#include <stdatomic.h>
typedef _Atomic uint32_t waffle_atomic_u32;
typedef pthread_mutex_t waffle_mutex_t;
typedef pthread_cond_t waffle_cond_t;
#define WAFFLE_MUTEX_INITIALIZER PTHREAD_MUTEX_INITIALIZER
static inline void waffle_mutex_init(waffle_mutex_t *m) { pthread_mutex_init(m, NULL); }
static inline void waffle_mutex_destroy(waffle_mutex_t *m) { pthread_mutex_destroy(m); }
static inline void waffle_mutex_lock(waffle_mutex_t *m) { pthread_mutex_lock(m); }
static inline void waffle_mutex_unlock(waffle_mutex_t *m) { pthread_mutex_unlock(m); }
static inline void waffle_cond_destroy(waffle_cond_t *c) { pthread_cond_destroy(c); }
static inline void waffle_cond_wait(waffle_cond_t *c, waffle_mutex_t *m) { pthread_cond_wait(c, m); }
static inline void waffle_cond_broadcast(waffle_cond_t *c) { pthread_cond_broadcast(c); }
static inline uint32_t waffle_atomic_inc(waffle_atomic_u32 *v) {
    return atomic_fetch_add_explicit(v, 1u, memory_order_relaxed) + 1u;
}
static inline int waffle_atomic_try_inc_nonzero(waffle_atomic_u32 *v) {
    uint32_t cur = atomic_load_explicit(v, memory_order_acquire);
    while (cur > 0u) {
        if (atomic_compare_exchange_weak_explicit(
                v, &cur, cur + 1u, memory_order_acq_rel, memory_order_acquire)) {
            return 1;
        }
    }
    return 0;
}
static inline uint32_t waffle_atomic_dec(waffle_atomic_u32 *v) {
    return atomic_fetch_sub_explicit(v, 1u, memory_order_acq_rel) - 1u;
}
static inline uint32_t waffle_atomic_load(const waffle_atomic_u32 *v) {
    return atomic_load_explicit(v, memory_order_acquire);
}
static inline void waffle_atomic_store(waffle_atomic_u32 *v, uint32_t val) {
    atomic_store_explicit(v, val, memory_order_release);
}
#else
typedef uint32_t waffle_atomic_u32;
typedef uint32_t waffle_mutex_t;
typedef uint32_t waffle_cond_t;
#define WAFFLE_MUTEX_INITIALIZER 0u
static inline void waffle_mutex_init(waffle_mutex_t *m) { *m = 0u; }
static inline void waffle_mutex_destroy(waffle_mutex_t *m) { (void)m; }
static inline void waffle_mutex_lock(waffle_mutex_t *m) { (void)m; }
static inline void waffle_mutex_unlock(waffle_mutex_t *m) { (void)m; }
static inline void waffle_cond_destroy(waffle_cond_t *c) { (void)c; }
static inline void waffle_cond_wait(waffle_cond_t *c, waffle_mutex_t *m) { (void)c; (void)m; }
static inline void waffle_cond_broadcast(waffle_cond_t *c) { (void)c; }
static inline uint32_t waffle_atomic_inc(waffle_atomic_u32 *v) { return ++(*v); }
static inline uint32_t waffle_atomic_dec(waffle_atomic_u32 *v) { return --(*v); }
static inline uint32_t waffle_atomic_load(const waffle_atomic_u32 *v) { return *v; }
static inline void waffle_atomic_store(waffle_atomic_u32 *v, uint32_t val) { *v = val; }
#endif

/* Protocol & client bounds (named constants — no magic literals). */
enum {
    WAFFLE_WGPU_MAX_HANDLES = 4096u,
    WAFFLE_WGPU_MAX_WIRE_INFLIGHT = 64u,
    WAFFLE_WGPU_TIMED_WAIT_ANY_MAX_COUNT = 64u,
    WAFFLE_WGPU_PUB_INITIAL_BYTES = 65536u,
    WAFFLE_WGPU_PUB_AUTO_FLUSH_BYTES = 1048576u,
    WAFFLE_WGPU_LOGICAL_RECORD_LIMIT = 16777216u,
    WAFFLE_WGPU_SAFE_RECORD_LIMIT = 15728640u,
    WAFFLE_WGPU_WRITE_CHUNK_BYTES = 8388608u,
    WAFFLE_WGPU_MAP_SLICE_BYTES = 524288u,
    WAFFLE_WGPU_COMPLETION_BUF_BYTES = 65536u,
    WAFFLE_WGPU_INITIAL_FUTURES_CAP = 128u,
    WAFFLE_WGPU_MAP_OFFSET_ALIGN = 8u,
    WAFFLE_WGPU_MAP_SIZE_ALIGN = 4u,
    WAFFLE_WGPU_TEXTURE_TILE_ROW_ALIGN = 4u,
    WAFFLE_WGPU_ERRNO_EAGAIN = -EAGAIN,
    WAFFLE_WGPU_ERRNO_EBUSY = -EBUSY,
    WAFFLE_WGPU_ERRNO_EINVAL = -EINVAL,
    WAFFLE_WGPU_ERRNO_EMFILE = -EMFILE,
    WAFFLE_WGPU_ERRNO_ENOBUFS = -ENOBUFS,
    WAFFLE_WGPU_ERRNO_EPIPE = -EPIPE
};

#define WAFFLE_WGPU_FREE_NONE SIZE_MAX

/* Forward declarations. */
typedef struct WaffleWgpuConnection WaffleWgpuConnection;
typedef struct WaffleWgpuObjectHeader WaffleWgpuObjectHeader;
typedef struct WaffleWgpuPayloadOp WaffleWgpuPayloadOp;
typedef struct WaffleWgpuGuestFuture WaffleWgpuGuestFuture;
typedef struct WaffleWgpuPendingUncapturedError WaffleWgpuPendingUncapturedError;
typedef struct WaffleWgpuPendingAsyncPipeline WaffleWgpuPendingAsyncPipeline;

/* Generic object header embedded as first member of every WGPU*Impl struct. */
struct WaffleWgpuObjectHeader {
    WaffleWgpuConnection *conn;
    WaffleGpuHandle handle;
    uint32_t object_kind;
    waffle_atomic_u32 ext_ref;
    waffle_atomic_u32 int_ref;
    uint8_t wire_published;
    uint8_t wire_released;
    void (*on_last_ext_ref)(WaffleWgpuObjectHeader *obj);
    void (*destroy)(WaffleWgpuObjectHeader *obj);
};

/* Handle table slot entry (1..WAFFLE_WGPU_MAX_HANDLES; slot 1 = root (1,1)). */
typedef struct WaffleWgpuHandleSlot {
    uint32_t generation;
    uint8_t in_use;
} WaffleWgpuHandleSlot;

/* Future kinds & states. */
typedef enum WaffleWgpuFutureKind {
    WAFFLE_FUTURE_NONE = 0u,
    WAFFLE_FUTURE_REQUEST_ADAPTER = 1u,
    WAFFLE_FUTURE_REQUEST_DEVICE = 2u,
    WAFFLE_FUTURE_POP_ERROR_SCOPE = 3u,
    WAFFLE_FUTURE_BUFFER_MAP = 4u,
    WAFFLE_FUTURE_COMPILATION_INFO = 5u,
    WAFFLE_FUTURE_QUEUE_WORK_DONE = 6u,
    WAFFLE_FUTURE_DEVICE_LOST = 7u,
    WAFFLE_FUTURE_CREATE_RENDER_PIPELINE = 8u,
    WAFFLE_FUTURE_CREATE_COMPUTE_PIPELINE = 9u
} WaffleWgpuFutureKind;

typedef enum WaffleWgpuFutureState {
    WAFFLE_FUTURE_STATE_FREE = 0u,
    WAFFLE_FUTURE_STATE_PENDING = 1u,
    WAFFLE_FUTURE_STATE_READY = 2u
} WaffleWgpuFutureState;

typedef struct WaffleWgpuFutureResult {
    uint32_t status_u32;
    uint32_t extra_u32;
    void *object;
    char *message;
    size_t message_len;
    WGPUCompilationMessage *comp_messages;
    size_t comp_message_count;
} WaffleWgpuFutureResult;

struct WaffleWgpuGuestFuture {
    uint64_t id;
    size_t next_free;
    WaffleWgpuFutureKind kind;
    WaffleWgpuFutureState state;
    WGPUCallbackMode mode;
    WaffleGpuHandle device_handle;
    void *userdata1;
    void *userdata2;
    union {
        WGPURequestAdapterCallback request_adapter;
        WGPURequestDeviceCallback request_device;
        WGPUPopErrorScopeCallback pop_error_scope;
        WGPUBufferMapCallback buffer_map;
        WGPUCompilationInfoCallback compilation_info;
        WGPUQueueWorkDoneCallback queue_work_done;
        WGPUDeviceLostCallback device_lost;
        WGPUCreateRenderPipelineAsyncCallback create_render_pipeline;
        WGPUCreateComputePipelineAsyncCallback create_compute_pipeline;
    } cb;
    WaffleWgpuFutureResult result;
};

struct WaffleWgpuPendingUncapturedError {
    WaffleWgpuPendingUncapturedError *next;
    struct WGPUDeviceImpl *device;
    WGPUErrorType type;
    WGPUUncapturedErrorCallback cb;
    void *ud1;
    void *ud2;
    char *message;
    size_t message_len;
};

/* Wire in-flight token entry (at most 64 concurrent wire tokens). */
typedef enum WaffleWgpuWireOpKind {
    WAFFLE_WIRE_OP_NONE = 0u,
    WAFFLE_WIRE_OP_REQUEST_ADAPTER = 1u,
    WAFFLE_WIRE_OP_REQUEST_DEVICE = 2u,
    WAFFLE_WIRE_OP_POP_ERROR_SCOPE = 3u,
    WAFFLE_WIRE_OP_QUEUE_WORK_DONE = 4u,
    WAFFLE_WIRE_OP_SURFACE_ACQUIRE = 5u,
    WAFFLE_WIRE_OP_SURFACE_PRESENT = 6u,
    WAFFLE_WIRE_OP_PAYLOAD = 7u,
    WAFFLE_WIRE_OP_CREATE_RENDER_PIPELINE_ASYNC = 8u,
    WAFFLE_WIRE_OP_CREATE_COMPUTE_PIPELINE_ASYNC = 9u,
    WAFFLE_WIRE_OP_SYNC_BARRIER = 10u
} WaffleWgpuWireOpKind;

enum {
    WAFFLE_WGPU_ASYNC_PIPE_MAX_DEPS = 4u
};

/* Serialized Create*PipelineAsync operation (at most 1 in flight on wire). */
struct WaffleWgpuPendingAsyncPipeline {
    WaffleWgpuPendingAsyncPipeline *next;
    WaffleWgpuWireOpKind wire_kind;
    uint32_t create_opcode;
    uint32_t token;
    uint64_t future_id;
    WaffleGpuHandle device_handle;
    WaffleWgpuObjectHeader *target_obj;
    WaffleWgpuObjectHeader *deps[WAFFLE_WGPU_ASYNC_PIPE_MAX_DEPS];
    size_t dep_count;
    uint8_t *encoded_bytes;
    size_t encoded_len;
    uint8_t failed_by_exception;
    char *exception_message;
    size_t exception_message_len;
};

typedef struct WaffleWgpuSyncReply {
    uint8_t done;
    int32_t header_status;
    uint32_t status_u32;
    uint32_t ticket_u32;
    WaffleGpuHandle handle;
} WaffleWgpuSyncReply;

typedef struct WaffleWgpuWireSlot {
    uint32_t token;
    WaffleWgpuWireOpKind kind;
    uint64_t future_id;
    WaffleWgpuObjectHeader *target_obj;
    WaffleWgpuPayloadOp *payload_op;
    WaffleWgpuSyncReply *sync_reply;
} WaffleWgpuWireSlot;

/* Connection-wide serialized payload-producer FIFO op. */
typedef enum WaffleWgpuPayloadOpKind {
    WAFFLE_PAYLOAD_OP_MAP_SLICE = 1u,
    WAFFLE_PAYLOAD_OP_COMPILATION_INFO = 2u,
    WAFFLE_PAYLOAD_OP_QUERY = 3u
} WaffleWgpuPayloadOpKind;

struct WaffleWgpuPayloadOp {
    WaffleWgpuPayloadOpKind kind;
    WaffleWgpuPayloadOp *next;
    uint64_t future_id;
    WaffleWgpuObjectHeader *target_obj;
    /* Map slice fields */
    uint32_t map_generation;
    WGPUMapMode map_mode;
    uint64_t slice_offset;
    uint64_t slice_size;
    /* Query fields */
    uint32_t query_opcode;
    WaffleGpuHandle query_receiver;
    uint32_t query_feature;
    WaffleWgpuObjectHeader *query_object;
    uint8_t query_done;
    int32_t query_status;
    uint8_t *query_bytes;
    uint32_t query_len;
};

/* Concrete WGPU object structs (match webgpu.h forward declarations). */
struct WGPUInstanceImpl {
    WaffleWgpuObjectHeader header;
    uint8_t timed_wait_any_enabled;
    size_t timed_wait_any_max_count;
};

struct WGPUAdapterImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPUDeviceImpl {
    WaffleWgpuObjectHeader header;
    uint64_t lost_future_id;
    uint8_t lost;
    uint8_t destroyed;
    WGPUUncapturedErrorCallback uncaptured_cb;
    void *uncaptured_ud1;
    void *uncaptured_ud2;
    struct WGPUDeviceImpl *next_device;
};

struct WGPUQueueImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPUBufferImpl {
    WaffleWgpuObjectHeader header;
    WaffleGpuHandle device_handle;
    uint64_t size;
    WGPUBufferUsage usage;
    WGPUBufferMapState map_state;
    WGPUMapMode map_mode;
    uint64_t map_offset;
    uint64_t map_size;
    uint64_t map_slice_done;
    uint32_t map_generation;
    uint64_t map_future_id;
    uint8_t mapped_at_creation;
    uint8_t dirty_write;
    uint8_t destroyed;
    uint8_t device_invalidated;
    uint8_t *shadow;
    struct WGPUBufferImpl *next_buffer;
};

struct WGPUTextureImpl {
    WaffleWgpuObjectHeader header;
    uint32_t width;
    uint32_t height;
    uint32_t depth_or_array_layers;
    uint32_t mip_level_count;
    uint32_t sample_count;
    WGPUTextureDimension dimension;
    WGPUTextureFormat format;
    WGPUTextureUsage usage;
    WGPUTextureViewDimension binding_view_dimension;
};

struct WGPUTextureViewImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPUSamplerImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPUBindGroupLayoutImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPUBindGroupImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPUPipelineLayoutImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPURenderPipelineImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPUComputePipelineImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPUShaderModuleImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPUQuerySetImpl {
    WaffleWgpuObjectHeader header;
    WGPUQueryType type;
    uint32_t count;
};

struct WGPUCommandBufferImpl {
    WaffleWgpuObjectHeader header;
};

struct WGPURenderBundleImpl {
    WaffleWgpuObjectHeader header;
};

/* Dynamic byte buffer for command / bundle encoder recording. */
typedef struct WaffleWgpuByteBuf {
    uint8_t *data;
    size_t len;
    size_t cap;
    uint8_t error;
} WaffleWgpuByteBuf;

/* Dynamic dependency list retaining strong internal refs until encoder finishes or drops. */
typedef struct WaffleWgpuDepList {
    WaffleWgpuObjectHeader **items;
    size_t len;
    size_t cap;
} WaffleWgpuDepList;

struct WGPUCommandEncoderImpl {
    WaffleWgpuObjectHeader header;
    WaffleWgpuByteBuf cmds;
    WaffleWgpuDepList deps;
    WaffleWgpuDepList owned_passes;
    uint8_t finished;
    uint8_t active_pass;
};

struct WGPURenderPassEncoderImpl {
    WaffleWgpuObjectHeader header;
    struct WGPUCommandEncoderImpl *parent;
    uint8_t ended;
};

struct WGPUComputePassEncoderImpl {
    WaffleWgpuObjectHeader header;
    struct WGPUCommandEncoderImpl *parent;
    uint8_t ended;
};

struct WGPURenderBundleEncoderImpl {
    WaffleWgpuObjectHeader header;
    WaffleWgpuByteBuf cmds;
    WaffleWgpuDepList deps;
    uint8_t finished;
};

struct WGPUSurfaceImpl {
    WaffleWgpuObjectHeader header;
    const WaffleWgpuWaylandBridge *wl_bridge;
    WaffleWgpuWaylandSurface *wl_surface;
    uint32_t width;
    uint32_t height;
    WGPUTextureFormat format;
    WGPUTextureUsage usage;
    uint8_t configured;
    uint8_t awaiting_credit;
    uint8_t frame_credit_pending;
    uint8_t surface_lost;
    uint8_t present_failed;
    uint8_t has_current_texture;
    struct WGPUTextureImpl *current_texture;
    struct WGPUSurfaceImpl *next_surface;
};

/* Connection storage shared across the root WGPUInstance and all child objects. */
struct WaffleWgpuConnection {
    waffle_mutex_t mutex;
    waffle_cond_t wait_cond;
    waffle_atomic_u32 conn_refs;
    uint32_t conn_id;
    uint8_t opened;
    uint8_t runtime_closed;
    uint8_t closed;
    uint8_t instance_retired;
    uint8_t reader_active;
    uint8_t in_batch_dispatch;
#ifdef WAFFLE_WGPU_THREADED
    pthread_t dispatcher_thread;
    uint8_t dispatcher_started;
    uint8_t dispatcher_ready;
    uint8_t dispatcher_stop;
    uint8_t dispatcher_exited;
#endif
    uint32_t closed_reason;
    uint32_t last_call_exception_opcode;
    uint64_t state_epoch;

    /* Handle table (slots 1..4096). */
    WaffleWgpuHandleSlot handles[WAFFLE_WGPU_MAX_HANDLES + 1u];
    uint32_t next_handle_hint;

    /* Single connection-ordered publication buffer. */
    uint8_t *pub_buf;
    size_t pub_len;
    size_t pub_cap;

    /* Decoupled wire token table (max 64 in flight). */
    uint32_t next_wire_token;
    WaffleWgpuWireSlot wire_slots[WAFFLE_WGPU_MAX_WIRE_INFLIGHT];
    uint32_t wire_inflight_count;

    /* Dynamically growable & recycled guest futures table. */
    WaffleWgpuGuestFuture *futures;
    size_t futures_cap;
    size_t futures_free_head;
    size_t futures_active_count;
    uint32_t spontaneous_ready_count;
    uint64_t next_future_id;

    /* Deferred uncaptured error callbacks dispatched outside conn->mutex. */
    WaffleWgpuPendingUncapturedError *uncaptured_head;
    WaffleWgpuPendingUncapturedError *uncaptured_tail;

    /* Connection-wide payload-producer FIFO queue (<=1 in flight on wire). */
    WaffleWgpuPayloadOp *payload_head;
    WaffleWgpuPayloadOp *payload_tail;
    WaffleWgpuPayloadOp *payload_inflight;
    uint8_t payload_pumping;
    uint8_t *discard_buf;
    size_t discard_cap;

    /* Connection-wide Create*PipelineAsync FIFO queue (<=1 in flight on wire). */
    WaffleWgpuPendingAsyncPipeline *async_pipe_head;
    WaffleWgpuPendingAsyncPipeline *async_pipe_tail;
    WaffleWgpuPendingAsyncPipeline *async_pipe_inflight;
    uint8_t async_pipe_pumping;
    uint8_t sync_pipeline_create_pending;

    /* Completion read staging buffer. */
    uint8_t *comp_buf;
    size_t comp_cap;

    /* Live devices, buffers & surfaces registries. */
    struct WGPUDeviceImpl *devices;
    struct WGPUBufferImpl *buffers;
    struct WGPUSurfaceImpl *surfaces;
};

/* ------------------------------------------------------------------------- */
/* connection.c                                                              */
/* ------------------------------------------------------------------------- */
WaffleWgpuConnection *waffle_wgpu_conn_create(void);
void waffle_wgpu_conn_retain(WaffleWgpuConnection *conn);
void waffle_wgpu_conn_release(WaffleWgpuConnection *conn);
void waffle_wgpu_conn_lock(WaffleWgpuConnection *conn);
void waffle_wgpu_conn_unlock(WaffleWgpuConnection *conn);
void waffle_wgpu_conn_unlock_and_dispatch(WaffleWgpuConnection *conn);
#ifdef WAFFLE_WGPU_THREADED
int waffle_wgpu_conn_try_retain(WaffleWgpuConnection *conn);
int waffle_wgpu_conn_release_check(WaffleWgpuConnection *conn);
int waffle_wgpu_conn_dispatch_spontaneous_and_release(WaffleWgpuConnection *conn);
void *waffle_wgpu_dispatcher_main(void *arg);
#endif
int waffle_wgpu_conn_ensure_open(WaffleWgpuConnection *conn);
int waffle_wgpu_conn_flush(WaffleWgpuConnection *conn);
void waffle_wgpu_conn_mark_closed(WaffleWgpuConnection *conn, uint32_t reason);
void waffle_wgpu_conn_wake_waiters(WaffleWgpuConnection *conn);
void waffle_wgpu_cond_init(waffle_cond_t *c);
int waffle_wgpu_cond_timedwait_ns(waffle_cond_t *c, waffle_mutex_t *m, int64_t timeout_ns);

WaffleGpuHandle waffle_wgpu_handle_alloc(WaffleWgpuConnection *conn);
void waffle_wgpu_handle_reclaim_unpublished(WaffleWgpuConnection *conn, WaffleGpuHandle h);
void waffle_wgpu_handle_release_published(WaffleWgpuConnection *conn, uint32_t object_kind, WaffleGpuHandle h);

void waffle_wgpu_obj_init(
    WaffleWgpuObjectHeader *hdr,
    WaffleWgpuConnection *conn,
    WaffleGpuHandle handle,
    uint32_t object_kind,
    uint8_t wire_published,
    void (*on_last_ext_ref)(WaffleWgpuObjectHeader *),
    void (*destroy)(WaffleWgpuObjectHeader *)
);
void waffle_wgpu_obj_add_ref(WaffleWgpuObjectHeader *hdr);
void waffle_wgpu_obj_release(WaffleWgpuObjectHeader *hdr);
void waffle_wgpu_obj_release_locked(WaffleWgpuObjectHeader *hdr);
void waffle_wgpu_obj_retain_internal(WaffleWgpuObjectHeader *hdr);
void waffle_wgpu_obj_release_internal_locked(WaffleWgpuObjectHeader *hdr);

WaffleGpuHandle waffle_wgpu_resolve_handle_direct(const void *object, uint32_t object_kind, void *userdata);
int waffle_wgpu_pub_begin(WaffleWgpuConnection *conn, size_t min_bytes, WaffleGpuWriter *out_writer);
int waffle_wgpu_pub_commit(WaffleWgpuConnection *conn, const WaffleGpuWriter *writer, int force_flush);

/* ------------------------------------------------------------------------- */
/* futures.c                                                                 */
/* ------------------------------------------------------------------------- */
int waffle_wgpu_wire_wait_slot_available(WaffleWgpuConnection *conn);
uint32_t waffle_wgpu_wire_alloc_token(WaffleWgpuConnection *conn);
WaffleWgpuWireSlot *waffle_wgpu_wire_register(
    WaffleWgpuConnection *conn,
    uint32_t token,
    WaffleWgpuWireOpKind kind,
    uint64_t future_id,
    WaffleWgpuObjectHeader *target_obj,
    WaffleWgpuPayloadOp *payload_op,
    WaffleWgpuSyncReply *sync_reply
);
void waffle_wgpu_wire_unregister(WaffleWgpuConnection *conn, uint32_t token);

WaffleWgpuGuestFuture *waffle_wgpu_future_create(
    WaffleWgpuConnection *conn,
    WaffleWgpuFutureKind kind,
    WGPUCallbackMode mode,
    void *userdata1,
    void *userdata2
);
WaffleWgpuGuestFuture *waffle_wgpu_future_find(WaffleWgpuConnection *conn, uint64_t future_id);
void waffle_wgpu_future_settle(WaffleWgpuConnection *conn, uint64_t future_id, const WaffleWgpuFutureResult *res);
void waffle_wgpu_future_deliver_copy(WaffleWgpuConnection *conn, WaffleWgpuGuestFuture *copy);
void waffle_wgpu_future_free_result(WaffleWgpuFutureResult *res);
void waffle_wgpu_futures_settle_all_closed(WaffleWgpuConnection *conn);
void waffle_wgpu_future_cancel_instance_retired(WaffleWgpuConnection *conn, WaffleWgpuGuestFuture *f);
void waffle_wgpu_futures_retire_on_instance_drop(WaffleWgpuConnection *conn);
void waffle_wgpu_uncaptured_free_all(WaffleWgpuConnection *conn);
void waffle_wgpu_dispatch_pending_unlocked(
    WaffleWgpuConnection *conn,
    WaffleWgpuPendingUncapturedError *uncaptured,
    WaffleWgpuGuestFuture *futures,
    size_t future_count
);
size_t waffle_wgpu_take_spontaneous_ready(
    WaffleWgpuConnection *conn,
    WaffleWgpuGuestFuture *buf,
    size_t cap
);
int waffle_wgpu_drain_completions(WaffleWgpuConnection *conn, int64_t timeout_ns);
void waffle_wgpu_wait_sync_reply(WaffleWgpuConnection *conn, WaffleWgpuSyncReply *reply);

void waffle_wgpu_async_pipe_enqueue(WaffleWgpuConnection *conn, WaffleWgpuPendingAsyncPipeline *op);
void waffle_wgpu_async_pipe_pump(WaffleWgpuConnection *conn);
void waffle_wgpu_async_pipe_abort_all(WaffleWgpuConnection *conn);
void waffle_wgpu_async_pipe_retire_for_future(WaffleWgpuConnection *conn, uint64_t future_id);

char *waffle_wgpu_dup_slice(WaffleGpuStringSlice s, size_t *out_len);
char *waffle_wgpu_dup_cstr(const char *s, size_t *out_len);
void waffle_wgpu_register_device(WaffleWgpuConnection *conn, struct WGPUDeviceImpl *dev);
void waffle_wgpu_unregister_device(WaffleWgpuConnection *conn, struct WGPUDeviceImpl *dev);
struct WGPUDeviceImpl *waffle_wgpu_find_device(WaffleWgpuConnection *conn, WaffleGpuHandle h);

/* ------------------------------------------------------------------------- */
/* payload_queue.c                                                           */
/* ------------------------------------------------------------------------- */
void waffle_wgpu_payload_enqueue(WaffleWgpuConnection *conn, WaffleWgpuPayloadOp *op);
void waffle_wgpu_payload_pump(WaffleWgpuConnection *conn);
void waffle_wgpu_payload_handle_completion(
    WaffleWgpuConnection *conn,
    WaffleWgpuPayloadOp *op,
    uint16_t reply_kind,
    int32_t header_status,
    WaffleGpuReader *rec
);
void waffle_wgpu_payload_abort_all(WaffleWgpuConnection *conn);
void waffle_wgpu_payload_retire_for_future(WaffleWgpuConnection *conn, uint64_t future_id);
int waffle_wgpu_run_sync_query(
    WaffleWgpuConnection *conn,
    uint32_t opcode,
    WaffleGpuHandle receiver,
    uint32_t feature,
    WaffleWgpuObjectHeader *object,
    uint8_t **out_bytes,
    uint32_t *out_len
);

/* ------------------------------------------------------------------------- */
/* buffer.c                                                                  */
/* ------------------------------------------------------------------------- */
void waffle_wgpu_buffer_on_slice_complete(
    WaffleWgpuConnection *conn,
    struct WGPUBufferImpl *buf,
    WaffleWgpuPayloadOp *op,
    WGPUMapAsyncStatus status,
    WaffleGpuStringSlice message,
    const uint8_t *payload_bytes,
    uint32_t payload_len
);
void waffle_wgpu_buffer_cancel_retired_map(
    WaffleWgpuConnection *conn,
    struct WGPUBufferImpl *buf,
    uint32_t map_generation,
    int emit_unmap
);
void waffle_wgpu_buffers_invalidate_device(WaffleWgpuConnection *conn, WaffleGpuHandle device_handle);

/* ------------------------------------------------------------------------- */
/* surface.c                                                                 */
/* ------------------------------------------------------------------------- */
void waffle_wgpu_surface_on_frame_credit(WaffleWgpuConnection *conn, WaffleGpuHandle surface_handle);
void waffle_wgpu_surface_on_lost(WaffleWgpuConnection *conn, WaffleGpuHandle surface_handle);
void waffle_wgpu_surface_on_present_failed(WaffleWgpuConnection *conn, WaffleGpuHandle surface_handle);
void waffle_wgpu_surfaces_mark_all_lost(WaffleWgpuConnection *conn);
void waffle_wgpu_surfaces_poll_wayland_from_locked(WaffleWgpuConnection *conn);

static inline size_t waffle_wgpu_string_len(WGPUStringView v) {
    if (v.data == NULL) return 0u;
    if (v.length == WGPU_STRLEN) return strlen(v.data);
    return v.length;
}

/* Weak Wayland bridge lookup (resolved if libwaffle-webgpu-wayland.a is linked). */
__attribute__((weak)) extern const WaffleWgpuWaylandBridge *waffle_wgpu_wayland_bridge_default(void);

#endif /* WAFFLE_WGPU_INTERNAL_H */
