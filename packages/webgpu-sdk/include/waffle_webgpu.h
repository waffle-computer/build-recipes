#ifndef WAFFLE_WEBGPU_H
#define WAFFLE_WEBGPU_H

#include <stddef.h>
#include <stdint.h>
#include <webgpu/webgpu.h>

#ifdef __cplusplus
extern "C" {
#endif

#ifndef WAFFLE_GPU_SURFACE_SOURCE_WAFFLE
#define WAFFLE_GPU_SURFACE_SOURCE_WAFFLE 4096u
#endif

#ifndef WAFFLE_GPU_SURFACE_SOURCE_WAFFLE_DEFINED
#define WAFFLE_GPU_SURFACE_SOURCE_WAFFLE_DEFINED
typedef struct WGPUSurfaceSourceWaffle {
    WGPUChainedStruct chain;
    uint32_t surfaceId;
} WGPUSurfaceSourceWaffle;
#endif

typedef enum WaffleWgpuWaylandRevokeReason {
    WAFFLE_WGPU_WAYLAND_REVOKE_NONE = 0u,
    WAFFLE_WGPU_WAYLAND_REVOKE_SURFACE_LOST = 1u,
    WAFFLE_WGPU_WAYLAND_REVOKE_GRANT_REVOKED = 2u,
    WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED = 3u
} WaffleWgpuWaylandRevokeReason;

typedef enum WaffleWgpuWaylandCommitResult {
    WAFFLE_WGPU_WAYLAND_COMMIT_OK = 0,
    WAFFLE_WGPU_WAYLAND_COMMIT_FLUSH_PENDING = 1,
    WAFFLE_WGPU_WAYLAND_COMMIT_ABORTED_BEFORE_COMMIT = -1,
    WAFFLE_WGPU_WAYLAND_COMMIT_ERROR_AFTER_COMMIT = -2
} WaffleWgpuWaylandCommitResult;

/** How waffle_wgpu_surface_wait_shown ended. */
typedef enum WaffleWgpuSurfaceWait {
    WAFFLE_WGPU_SURFACE_WAIT_SHOWN = 0u,
    WAFFLE_WGPU_SURFACE_WAIT_TIMED_OUT = 1u,
    WAFFLE_WGPU_SURFACE_WAIT_LOST = 2u
} WaffleWgpuSurfaceWait;

typedef struct WaffleWgpuWaylandSurface WaffleWgpuWaylandSurface;

typedef struct WaffleWgpuWaylandBridge {
    WaffleWgpuWaylandSurface *(*bind)(void *wl_display, void *wl_surface, uint32_t *out_binding_id, uint32_t *out_resize_gen);
    int (*redeem_and_commit)(WaffleWgpuWaylandSurface *ws, uint32_t ticket, uint32_t width, uint32_t height);
    /** After a mailbox commit returned FLUSH_PENDING, wait for writable and flush without
        dispatching application events. Return FLUSH_PENDING on timeout. The ticket is spent. */
    WaffleWgpuWaylandCommitResult (*flush_commit)(WaffleWgpuWaylandSurface *ws, uint64_t timeout_ns);
    int (*abandon_ticket)(WaffleWgpuWaylandSurface *ws, uint32_t ticket);
    void (*poll_private_queue)(WaffleWgpuWaylandSurface *ws);
    /** Reads the Wayland socket and handles this surface's events, for at most timeout_ns.
        Events of the program's own queues stay queued for the program. */
    void (*dispatch_private_queue)(WaffleWgpuWaylandSurface *ws, uint64_t timeout_ns);
    /** Buffers the compositor has yet to release. */
    size_t (*held_buffers)(WaffleWgpuWaylandSurface *ws);
    WaffleWgpuWaylandRevokeReason (*revoke_reason)(WaffleWgpuWaylandSurface *ws);
    void (*destroy)(WaffleWgpuWaylandSurface *ws);
} WaffleWgpuWaylandBridge;

/** Registers a Wayland surface bridge implementation with libwaffle-webgpu.a. */
void waffle_wgpu_register_wayland_bridge(const WaffleWgpuWaylandBridge *bridge);

/** Returns nonzero for a persistent presentation failure. A mailbox flush timeout
    returns an error from wgpuSurfacePresent but leaves this flag clear. */
WGPUBool waffle_wgpu_surface_is_present_failed(WGPUSurface surface);

/** Returns nonzero if this surface is currently awaiting a frame-credit reply after Timeout. */
WGPUBool waffle_wgpu_surface_is_awaiting_credit(WGPUSurface surface);

/**
 * Waits until every frame presented on this surface was shown or gave way to a newer one, for at
 * most timeout_ns. A hidden page shows no frames, so a caller has to choose a limit. Ends early
 * when the surface is lost. Other threads can use the connection meanwhile.
 */
WaffleWgpuSurfaceWait waffle_wgpu_surface_wait_shown(WGPUSurface surface, uint64_t timeout_ns);

/** Returns the Wayland revoke reason for a Wayland-backed surface (or NONE if live/direct). */
WaffleWgpuWaylandRevokeReason waffle_wgpu_surface_wayland_revoke_reason(WGPUSurface surface);

/** Returns the last non-zero runtime_gpu call-exception opcode recorded on this instance's connection, if any. */
uint32_t waffle_wgpu_instance_last_call_exception_opcode(WGPUInstance instance);

/** Returns the current allocated guest future table capacity for this instance's connection. */
size_t waffle_wgpu_instance_futures_capacity(WGPUInstance instance);

#ifdef __cplusplus
}
#endif

#endif /* WAFFLE_WEBGPU_H */
