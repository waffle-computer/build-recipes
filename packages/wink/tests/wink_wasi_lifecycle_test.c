/* SPDX-License-Identifier: MIT */
/*
 * Real wasm32-wasip1 lifecycle guest linked against libwink.a + libwink_tint.a +
 * libwaffle-webgpu.a and executed in Chromium SwiftShader.
 * Verifies:
 *  - P1 #1: external webgpu_device rejected on WASI with WINK_ERROR_BAD_ATTRIBUTE
 *           before taking any ref or initializing Wink; normal readback & instance release work.
 *  - Note #1: missing native_layer, direct surface_id == 0, and onscreen >4096 dimensions rejected.
 *  - P1 #4: clean shutdown leaves wink_waffle_unexpected_device_lost() == 0, while an unexpected
 *           device loss before wink_shutdown() survives both wink_shutdown() and re-init.
 */
#define _POSIX_C_SOURCE 200809L

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <webgpu/webgpu.h>
#include "waffle_webgpu.h"
#include "wink.h"
#include "wink_waffle.h"
#include "../demos/wink_wayland_common.h"

typedef unsigned int GLenum;
typedef int GLint;
typedef int GLsizei;
typedef float GLfloat;
typedef unsigned int GLbitfield;

enum {
    GL_COLOR_BUFFER_BIT = 0x00004000u,
    GL_RGBA = 0x1908u,
    GL_UNSIGNED_BYTE = 0x1401u,
    TEST_OFFSCREEN_W = 64u,
    TEST_OFFSCREEN_H = 48u,
    TEST_WAYLAND_INIT_DIM = 128u,
    TEST_WAYLAND_RETRY_W = 192u,
    TEST_WAYLAND_RETRY_H = 160u
};

#define CHECK_OR_FAIL(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "LIFECYCLE_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

typedef struct ExternalAdapterReply {
    bool done;
    WGPURequestAdapterStatus status;
    WGPUAdapter adapter;
} ExternalAdapterReply;

typedef struct ExternalDeviceReply {
    bool done;
    WGPURequestDeviceStatus status;
    WGPUDevice device;
} ExternalDeviceReply;

static void on_ext_adapter(
    WGPURequestAdapterStatus status,
    WGPUAdapter adapter,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)message;
    (void)userdata2;
    ExternalAdapterReply *out = (ExternalAdapterReply *)userdata1;
    out->status = status;
    out->adapter = adapter;
    out->done = true;
}

static void on_ext_device(
    WGPURequestDeviceStatus status,
    WGPUDevice device,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)message;
    (void)userdata2;
    ExternalDeviceReply *out = (ExternalDeviceReply *)userdata1;
    out->status = status;
    out->device = device;
    out->done = true;
}

static bool wait_ext_future(WGPUInstance inst, WGPUFuture future) {
    if (future.id == 0u) return false;
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = future;
    return wgpuInstanceWaitAny(inst, 1u, &wi, UINT64_MAX) == WGPUWaitStatus_Success
        && wi.completed != 0u;
}

static void test_reject_external_device(void) {
    WGPUInstanceFeatureName feat = WGPUInstanceFeatureName_TimedWaitAny;
    WGPUInstanceLimits limits = WGPU_INSTANCE_LIMITS_INIT;
    limits.timedWaitAnyMaxCount = 4u;
    WGPUInstanceDescriptor desc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    desc.requiredFeatureCount = 1u;
    desc.requiredFeatures = &feat;
    desc.requiredLimits = &limits;
    WGPUInstance ext_inst = wgpuCreateInstance(&desc);
    CHECK_OR_FAIL(ext_inst != NULL, "Failed to create caller WGPUInstance");

    ExternalAdapterReply a_reply = { false, WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterOptions a_opts = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    WGPURequestAdapterCallbackInfo a_cb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    a_cb.mode = WGPUCallbackMode_WaitAnyOnly;
    a_cb.callback = on_ext_adapter;
    a_cb.userdata1 = &a_reply;
    WGPUFuture af = wgpuInstanceRequestAdapter(ext_inst, &a_opts, a_cb);
    CHECK_OR_FAIL(
        wait_ext_future(ext_inst, af) && a_reply.done && a_reply.adapter != NULL,
        "Caller adapter request failed"
    );

    ExternalDeviceReply d_reply = { false, WGPURequestDeviceStatus_Error, NULL };
    WGPUDeviceDescriptor d_desc = WGPU_DEVICE_DESCRIPTOR_INIT;
    WGPURequestDeviceCallbackInfo d_cb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    d_cb.mode = WGPUCallbackMode_WaitAnyOnly;
    d_cb.callback = on_ext_device;
    d_cb.userdata1 = &d_reply;
    WGPUFuture df = wgpuAdapterRequestDevice(a_reply.adapter, &d_desc, d_cb);
    CHECK_OR_FAIL(
        wait_ext_future(ext_inst, df) && d_reply.done && d_reply.device != NULL,
        "Caller device request failed"
    );

    wink_init_attribs ia;
    wink_init_attribs_default(&ia);
    ia.webgpu_device = d_reply.device;
    int status = wink_init(&ia);
    CHECK_OR_FAIL(
        status == WINK_ERROR_BAD_ATTRIBUTE,
        "wink_init with external webgpu_device must return WINK_ERROR_BAD_ATTRIBUTE on WASI"
    );
    CHECK_OR_FAIL(wink_webgpu_device() == NULL, "wink_init must not retain external device");
    CHECK_OR_FAIL(
        wink_waffle_webgpu_instance() == NULL,
        "Rejected external device init must not initialize Wink's WGPUInstance"
    );

    wgpuDeviceRelease(d_reply.device);
    wgpuAdapterRelease(a_reply.adapter);
    wgpuInstanceProcessEvents(ext_inst);
    wgpuInstanceRelease(ext_inst);
}

static void test_surface_validation_and_readback(void) {
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();

    wink_init_attribs ia;
    wink_init_attribs_default(&ia);
    CHECK_OR_FAIL(wink_init(&ia) == WINK_OK, "wink_init failed");

    /* Missing native_layer rejected for onscreen surface. */
    wink_surface_attribs sa;
    wink_surface_attribs_default(&sa);
    sa.width = 64;
    sa.height = 64;
    sa.offscreen = 0;
    sa.native_layer = NULL;
    int status = WINK_OK;
    CHECK_OR_FAIL(
        wink_surface_create(&sa, &status) == NULL && status == WINK_ERROR_BAD_ATTRIBUTE,
        "Missing native_layer must be rejected"
    );

    /* Direct surface_id == 0 rejected. */
    WinkWaffleSurfaceDesc zero_direct = { WINK_WAFFLE_SURFACE_DIRECT, NULL, NULL, 0u };
    sa.native_layer = &zero_direct;
    CHECK_OR_FAIL(
        wink_surface_create(&sa, &status) == NULL && status == WINK_ERROR_BAD_ATTRIBUTE,
        "Direct surface_id == 0 must be rejected"
    );

    /* Out-of-bounds onscreen dimension (4097) rejected. */
    WinkWaffleSurfaceDesc valid_direct = { WINK_WAFFLE_SURFACE_DIRECT, NULL, NULL, 1u };
    sa.native_layer = &valid_direct;
    sa.width = (int32_t)(WINK_WAFFLE_MAX_SURFACE_DIM + 1u);
    sa.height = 64;
    CHECK_OR_FAIL(
        wink_surface_create(&sa, &status) == NULL && status == WINK_ERROR_BAD_ATTRIBUTE,
        "Onscreen width > 4096 must be rejected"
    );

    /* Normal offscreen render + glReadPixels proves heap-backed map wait path end-to-end. */
    wink_surface_attribs_default(&sa);
    sa.width = TEST_OFFSCREEN_W;
    sa.height = TEST_OFFSCREEN_H;
    sa.offscreen = 1;
    sa.alpha_bits = 8;
    wink_surface *surf = wink_surface_create(&sa, &status);
    CHECK_OR_FAIL(surf != NULL && status == WINK_OK, "Offscreen surface create failed");

    wink_context_attribs ca;
    wink_context_attribs_default(&ca);
    ca.api = WINK_API_OPENGL_ES;
    ca.major = 3;
    ca.minor = 0;
    wink_context *ctx = wink_context_create(&ca, &status);
    CHECK_OR_FAIL(ctx != NULL && status == WINK_OK, "GLES 3.0 context create failed");
    CHECK_OR_FAIL(wink_make_current(ctx, surf, surf) == WINK_OK, "wink_make_current failed");

    void (*gl_clear_color)(GLfloat, GLfloat, GLfloat, GLfloat) = NULL;
    void (*gl_clear)(GLbitfield) = NULL;
    void (*gl_read_pixels)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *) = NULL;
    void *sym_cc = wink_get_proc_address("glClearColor");
    void *sym_cl = wink_get_proc_address("glClear");
    void *sym_rp = wink_get_proc_address("glReadPixels");
    CHECK_OR_FAIL(sym_cc && sym_cl && sym_rp, "Missing GL procs");
    memcpy(&gl_clear_color, &sym_cc, sizeof(sym_cc));
    memcpy(&gl_clear, &sym_cl, sizeof(sym_cl));
    memcpy(&gl_read_pixels, &sym_rp, sizeof(sym_rp));

    gl_clear_color(0.25f, 0.75f, 0.50f, 1.0f);
    gl_clear(GL_COLOR_BUFFER_BIT);
    uint8_t px[4] = { 0u, 0u, 0u, 0u };
    gl_read_pixels(16, 16, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, px);
    CHECK_OR_FAIL(
        px[0] >= 58u && px[0] <= 70u && px[1] >= 186u && px[1] <= 198u
        && px[2] >= 122u && px[2] <= 134u && px[3] == 255u,
        "Offscreen glReadPixels color mismatch"
    );
    CHECK_OR_FAIL(wink_waffle_live_map_waits() == 0u, "Leaked live map wait after readback");

    wink_make_current(NULL, NULL, NULL);
    wink_context_destroy(ctx);
    wink_surface_destroy(surf);
    wink_shutdown();
    CHECK_OR_FAIL(
        wink_waffle_unexpected_device_lost() == 0,
        "Clean shutdown must not latch unexpected device_lost"
    );
}

static void test_replacement_device_swap_and_same_size_resize_retry(void) {
    WinkWaylandWindow win;
    CHECK_OR_FAIL(
        wink_wl_window_open(&win, "Wink Lifecycle", TEST_WAYLAND_INIT_DIM, TEST_WAYLAND_INIT_DIM),
        "Wayland window open failed on replacement device"
    );

    WinkWaffleSurfaceDesc wdesc = {
        WINK_WAFFLE_SURFACE_WAYLAND,
        win.display,
        win.wl_surface,
        0u,
    };
    wink_surface_attribs sa;
    wink_surface_attribs_default(&sa);
    sa.width = (int32_t)TEST_WAYLAND_INIT_DIM;
    sa.height = (int32_t)TEST_WAYLAND_INIT_DIM;
    sa.offscreen = 0;
    sa.alpha_bits = 8;
    sa.native_layer = &wdesc;
    int status = WINK_OK;
    wink_surface *surf = wink_surface_create(&sa, &status);
    CHECK_OR_FAIL(surf != NULL && status == WINK_OK, "Replacement onscreen surface create failed");

    wink_context_attribs ca;
    wink_context_attribs_default(&ca);
    ca.api = WINK_API_OPENGL_ES;
    ca.major = 3;
    ca.minor = 0;
    wink_context *ctx = wink_context_create(&ca, &status);
    CHECK_OR_FAIL(ctx != NULL && status == WINK_OK, "Replacement GLES 3.0 context create failed");
    CHECK_OR_FAIL(wink_make_current(ctx, surf, surf) == WINK_OK, "Replacement make_current failed");

    void (*gl_clear_color)(GLfloat, GLfloat, GLfloat, GLfloat) = NULL;
    void (*gl_clear)(GLbitfield) = NULL;
    void *sym_cc = wink_get_proc_address("glClearColor");
    void *sym_cl = wink_get_proc_address("glClear");
    CHECK_OR_FAIL(sym_cc != NULL && sym_cl != NULL, "Missing GL clear procs");
    memcpy(&gl_clear_color, &sym_cc, sizeof(sym_cc));
    memcpy(&gl_clear, &sym_cl, sizeof(sym_cl));

    /* 1. Healthy replacement device MUST present onscreen even with diagnostic latch == 1. */
    wink_waffle_reset_error_count();
    CHECK_OR_FAIL(wink_device_lost() == 0, "Replacement device must not be lost");
    CHECK_OR_FAIL(
        wink_waffle_unexpected_device_lost() == 1,
        "Diagnostic latch must remain set during replacement swap"
    );
    gl_clear_color(0.05f, 0.85f, 0.90f, 1.0f);
    gl_clear(GL_COLOR_BUFFER_BIT);
    CHECK_OR_FAIL(
        wink_swap_buffers(surf) == WINK_OK,
        "Onscreen swap on healthy replacement device must succeed while diagnostic latch == 1"
    );

    /* Wait until compositor finishes committing & sampling Frame 1 before unconfiguring via resize. */
    while (!win.pinged && !win.closed) {
        CHECK_OR_FAIL(wink_wl_window_wait_event(&win), "Waiting for frame-1 ping failed");
    }
    win.pinged = false;

    /* 2. First resize hits compositor's injected bind failure -> must return WINK_ERROR_NO_CANVAS. */
    int resize_fail = wink_surface_resize(
        surf, (int32_t)TEST_WAYLAND_RETRY_W, (int32_t)TEST_WAYLAND_RETRY_H
    );
    CHECK_OR_FAIL(
        resize_fail == WINK_ERROR_NO_CANVAS,
        "Expected failed rebind on first resize to return WINK_ERROR_NO_CANVAS"
    );

    /* 3. Same-size retry MUST NOT early-return: rebind succeeds and subsequent swap presents. */
    int resize_retry = wink_surface_resize(
        surf, (int32_t)TEST_WAYLAND_RETRY_W, (int32_t)TEST_WAYLAND_RETRY_H
    );
    CHECK_OR_FAIL(
        resize_retry == WINK_OK,
        "Same-size wink_surface_resize retry after failed rebind must succeed"
    );
    gl_clear_color(0.95f, 0.85f, 0.10f, 1.0f);
    gl_clear(GL_COLOR_BUFFER_BIT);
    CHECK_OR_FAIL(
        wink_swap_buffers(surf) == WINK_OK,
        "Onscreen swap after same-size resize retry must succeed"
    );

    /* Wait until compositor revokes the binding with Reason.Resized and pings for Frame 3. */
    while (!win.pinged && !win.closed) {
        CHECK_OR_FAIL(wink_wl_window_wait_event(&win), "Waiting for frame-2 revoke ping failed");
    }
    win.pinged = false;

    /* 4. Revoked with Reason.Resized BEFORE swap (no prior wink_surface_resize):
     *    wink_swap_buffers must transparently rebind and present Frame 3 with 0 WebGPU errors. */
    gl_clear_color(0.15f, 0.92f, 0.25f, 1.0f);
    gl_clear(GL_COLOR_BUFFER_BIT);
    CHECK_OR_FAIL(
        wink_swap_buffers(surf) == WINK_OK,
        "Onscreen swap after Reason.Resized revoke without wink_surface_resize must recover"
    );
    CHECK_OR_FAIL(
        wink_waffle_webgpu_error_count() == 0u,
        "Swap recovery after Reason.Resized must produce 0 WebGPU errors"
    );

    /* Wait until compositor revokes again with Reason.Resized and pings for same-size resize test. */
    while (!win.pinged && !win.closed) {
        CHECK_OR_FAIL(wink_wl_window_wait_event(&win), "Waiting for frame-3 revoke ping failed");
    }
    win.pinged = false;

    /* 5. Revoked with Reason.Resized followed by SAME-SIZE wink_surface_resize:
     *    must NOT early-return; must rebind immediately before ping 4 unlocks swap. */
    int resize_after_revoke = wink_surface_resize(
        surf, (int32_t)TEST_WAYLAND_RETRY_W, (int32_t)TEST_WAYLAND_RETRY_H
    );
    CHECK_OR_FAIL(
        resize_after_revoke == WINK_OK,
        "Same-size wink_surface_resize after Reason.Resized revoke must rebind and succeed"
    );
    while (!win.pinged && !win.closed) {
        CHECK_OR_FAIL(wink_wl_window_wait_event(&win), "Waiting for post-resize ping failed");
    }
    win.pinged = false;

    gl_clear_color(0.90f, 0.20f, 0.90f, 1.0f);
    gl_clear(GL_COLOR_BUFFER_BIT);
    CHECK_OR_FAIL(
        wink_swap_buffers(surf) == WINK_OK,
        "Onscreen swap after same-size revoked wink_surface_resize must succeed"
    );
    CHECK_OR_FAIL(
        wink_waffle_webgpu_error_count() == 0u,
        "Same-size resize recovery after Reason.Resized must produce 0 WebGPU errors"
    );

    while (!win.closed) {
        CHECK_OR_FAIL(wink_wl_window_wait_event(&win), "Waiting for lifecycle window close failed");
    }

    wink_make_current(NULL, NULL, NULL);
    wink_context_destroy(ctx);
    wink_surface_destroy(surf);
    wink_wl_window_close(&win);
}

static void test_injected_device_loss_survives_shutdown_and_reinit(void) {
    wink_waffle_reset_device_lost();
    wink_init_attribs ia;
    wink_init_attribs_default(&ia);
    CHECK_OR_FAIL(wink_init(&ia) == WINK_OK, "wink_init before device loss failed");

    /* Bind a real context + offscreen surface BEFORE device loss so we verify
     * lost-device detach clears thread-local bindings cleanly without failing. */
    wink_surface_attribs sa;
    wink_surface_attribs_default(&sa);
    sa.width = TEST_OFFSCREEN_W;
    sa.height = TEST_OFFSCREEN_H;
    sa.offscreen = 1;
    sa.alpha_bits = 8;
    int status = WINK_OK;
    wink_surface *lost_surf = wink_surface_create(&sa, &status);
    CHECK_OR_FAIL(lost_surf != NULL && status == WINK_OK, "Pre-loss surface create failed");

    wink_context_attribs ca;
    wink_context_attribs_default(&ca);
    ca.api = WINK_API_OPENGL_ES;
    ca.major = 3;
    ca.minor = 0;
    wink_context *lost_ctx = wink_context_create(&ca, &status);
    CHECK_OR_FAIL(lost_ctx != NULL && status == WINK_OK, "Pre-loss context create failed");
    CHECK_OR_FAIL(
        wink_make_current(lost_ctx, lost_surf, lost_surf) == WINK_OK,
        "Pre-loss wink_make_current failed"
    );
    CHECK_OR_FAIL(wink_get_current_context() == lost_ctx, "Expected lost_ctx current before loss");
    CHECK_OR_FAIL(wink_get_current_surface() == lost_surf, "Expected lost_surf current before loss");

    /* Trigger real unexpected device destruction BEFORE wink_shutdown() and wait
     * for the host's asynchronous DEVICE_LOST completion to reach on_device_lost. */
    WGPUDevice dev = (WGPUDevice)wink_webgpu_device();
    WGPUInstance inst = (WGPUInstance)wink_waffle_webgpu_instance();
    CHECK_OR_FAIL(dev != NULL && inst != NULL, "Missing active Wink WebGPU device/instance");
    wgpuDeviceDestroy(dev);
    struct timespec pause = { 0, 5000000L }; /* 5ms */
    for (int attempt = 0; attempt < 1000 && wink_waffle_unexpected_device_lost() == 0; ++attempt) {
        wgpuInstanceProcessEvents(inst);
        if (wink_waffle_unexpected_device_lost() != 0) break;
        nanosleep(&pause, NULL);
    }
    CHECK_OR_FAIL(wink_device_lost() != 0, "Expected transient wink_device_lost() before shutdown");
    CHECK_OR_FAIL(
        wink_waffle_unexpected_device_lost() != 0,
        "Expected latched wink_waffle_unexpected_device_lost() before shutdown"
    );

    /* Rebinding on a lost device must still fail, while detaching (NULL, NULL, NULL) MUST succeed
     * and clear both current context and current surface before destroying them. */
    CHECK_OR_FAIL(
        wink_make_current(lost_ctx, lost_surf, lost_surf) == WINK_ERROR_DEVICE_LOST,
        "Expected rebind on lost device to return WINK_ERROR_DEVICE_LOST"
    );
    CHECK_OR_FAIL(
        wink_make_current(NULL, lost_surf, NULL) == WINK_ERROR_BAD_CONTEXT,
        "Expected invalid detach with surface to return WINK_ERROR_BAD_CONTEXT"
    );
    CHECK_OR_FAIL(
        wink_make_current(NULL, NULL, NULL) == WINK_OK,
        "wink_make_current(NULL, NULL, NULL) must succeed even when device is lost"
    );
    CHECK_OR_FAIL(
        wink_get_current_context() == NULL,
        "Expected wink_get_current_context() == NULL after lost-device detach"
    );
    CHECK_OR_FAIL(
        wink_get_current_surface() == NULL,
        "Expected wink_get_current_surface() == NULL after lost-device detach"
    );
    wink_context_destroy(lost_ctx);
    wink_surface_destroy(lost_surf);

    /* wink_shutdown() zeroes wink.lost, but backend latch MUST remain set. */
    wink_shutdown();
    CHECK_OR_FAIL(wink_device_lost() == 0, "Expected wink_shutdown() to zero wink.lost");
    CHECK_OR_FAIL(
        wink_waffle_unexpected_device_lost() != 0,
        "Unexpected device_lost latch must survive wink_shutdown()"
    );

    /* Reinit on replacement device: onscreen swap + same-size retry must succeed while latch stays 1. */
    CHECK_OR_FAIL(wink_init(&ia) == WINK_OK, "wink_init reinit after device loss failed");
    test_replacement_device_swap_and_same_size_resize_retry();
    wink_shutdown();
    CHECK_OR_FAIL(
        wink_waffle_unexpected_device_lost() != 0,
        "Unexpected device_lost latch must survive reinit, onscreen swap, and subsequent shutdown"
    );
}

static void test_fatal_revoke_not_swallowed_by_resize(void) {
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();

    wink_init_attribs ia;
    wink_init_attribs_default(&ia);
    CHECK_OR_FAIL(wink_init(&ia) == WINK_OK, "wink_init for fatal-revoke failed");

    WinkWaylandWindow win;
    CHECK_OR_FAIL(
        wink_wl_window_open(&win, "Wink Fatal Revoke", TEST_WAYLAND_INIT_DIM, TEST_WAYLAND_INIT_DIM),
        "Wayland window open failed for fatal-revoke"
    );

    WinkWaffleSurfaceDesc wdesc = {
        WINK_WAFFLE_SURFACE_WAYLAND,
        win.display,
        win.wl_surface,
        0u,
    };
    wink_surface_attribs sa;
    wink_surface_attribs_default(&sa);
    sa.width = (int32_t)TEST_WAYLAND_INIT_DIM;
    sa.height = (int32_t)TEST_WAYLAND_INIT_DIM;
    sa.offscreen = 0;
    sa.alpha_bits = 8;
    sa.native_layer = &wdesc;
    int status = WINK_OK;
    wink_surface *surf = wink_surface_create(&sa, &status);
    CHECK_OR_FAIL(surf != NULL && status == WINK_OK, "Fatal-revoke onscreen surface create failed");

    wink_context_attribs ca;
    wink_context_attribs_default(&ca);
    ca.api = WINK_API_OPENGL_ES;
    ca.major = 3;
    ca.minor = 0;
    wink_context *ctx = wink_context_create(&ca, &status);
    CHECK_OR_FAIL(ctx != NULL && status == WINK_OK, "Fatal-revoke GLES 3.0 context create failed");
    CHECK_OR_FAIL(wink_make_current(ctx, surf, surf) == WINK_OK, "Fatal-revoke make_current failed");

    void (*gl_clear_color)(GLfloat, GLfloat, GLfloat, GLfloat) = NULL;
    void (*gl_clear)(GLbitfield) = NULL;
    void *sym_cc = wink_get_proc_address("glClearColor");
    void *sym_cl = wink_get_proc_address("glClear");
    CHECK_OR_FAIL(sym_cc != NULL && sym_cl != NULL, "Missing GL clear procs");
    memcpy(&gl_clear_color, &sym_cc, sizeof(sym_cc));
    memcpy(&gl_clear, &sym_cl, sizeof(sym_cl));

    /* Present Frame 1 cleanly before the compositor injects a fatal revoke. */
    gl_clear_color(0.15f, 0.70f, 0.95f, 1.0f);
    gl_clear(GL_COLOR_BUFFER_BIT);
    CHECK_OR_FAIL(wink_swap_buffers(surf) == WINK_OK, "Fatal-revoke Frame 1 swap failed");

    /* Wait for ping 1 delivered AFTER compositor sends GrantRevoked / SurfaceLost. */
    while (!win.pinged && !win.closed) {
        CHECK_OR_FAIL(wink_wl_window_wait_event(&win), "Waiting for fatal-revoke ping 1 failed");
    }
    win.pinged = false;

    /* Neither same-size nor different-size resize may swallow a fatal Wayland revoke. */
    int same_resize = wink_surface_resize(
        surf, (int32_t)TEST_WAYLAND_INIT_DIM, (int32_t)TEST_WAYLAND_INIT_DIM
    );
    CHECK_OR_FAIL(
        same_resize == WINK_ERROR_NO_CANVAS,
        "Same-size wink_surface_resize after fatal revoke must return WINK_ERROR_NO_CANVAS"
    );
    int diff_resize = wink_surface_resize(
        surf, (int32_t)TEST_WAYLAND_RETRY_W, (int32_t)TEST_WAYLAND_RETRY_H
    );
    CHECK_OR_FAIL(
        diff_resize == WINK_ERROR_NO_CANVAS,
        "Different-size wink_surface_resize after fatal revoke must return WINK_ERROR_NO_CANVAS"
    );

    /* Subsequent swap must still observe WINK_ERROR_NO_CANVAS (error preserved, not swallowed). */
    gl_clear_color(0.95f, 0.20f, 0.20f, 1.0f);
    gl_clear(GL_COLOR_BUFFER_BIT);
    CHECK_OR_FAIL(
        wink_swap_buffers(surf) == WINK_ERROR_NO_CANVAS,
        "wink_swap_buffers after fatal revoke and resize must still return WINK_ERROR_NO_CANVAS"
    );

    /* Flush Wayland socket and synchronize with ping 2 before close so host observes final binds. */
    CHECK_OR_FAIL(wl_display_roundtrip(win.display) >= 0, "Fatal-revoke roundtrip failed");
    while (!win.pinged && !win.closed) {
        CHECK_OR_FAIL(wink_wl_window_wait_event(&win), "Waiting for fatal-revoke ping 2 failed");
    }
    while (!win.closed) {
        CHECK_OR_FAIL(wink_wl_window_wait_event(&win), "Waiting for fatal-revoke close failed");
    }

    wink_make_current(NULL, NULL, NULL);
    wink_context_destroy(ctx);
    wink_surface_destroy(surf);
    wink_shutdown();
    wink_wl_window_close(&win);

    CHECK_OR_FAIL(
        wink_waffle_unexpected_device_lost() == 0,
        "Fatal Wayland revoke must not latch unexpected device_lost"
    );
    CHECK_OR_FAIL(
        wink_waffle_webgpu_error_count() == 0u,
        "Fatal Wayland revoke handling must produce 0 WebGPU errors"
    );
}

int main(int argc, char **argv) {
    if (argc >= 2 && strcmp(argv[1], "external-device") == 0) {
        test_reject_external_device();
        printf("LIFECYCLE_EXT_OK ext_rejected=1\n");
        fflush(stdout);
        return 0;
    }
    if (argc >= 2 && strcmp(argv[1], "fatal-revoke") == 0) {
        test_fatal_revoke_not_swallowed_by_resize();
        printf(
            "LIFECYCLE_FATAL_REVOKE_OK same_size_no_canvas=1 diff_size_no_canvas=1 swap_no_canvas=1 webgpu_errors=%u\n",
            wink_waffle_webgpu_error_count()
        );
        fflush(stdout);
        return 0;
    }
    test_surface_validation_and_readback();
    test_injected_device_loss_survives_shutdown_and_reinit();
    printf(
        "LIFECYCLE_OK readback_ok=1 clean_shutdown_lost=0 injected_lost_survived=1 replacement_swap=1 same_size_retry=1 swap_rebind=1 same_size_revoked_rebind=1 webgpu_errors=%u\n",
        wink_waffle_webgpu_error_count()
    );
    fflush(stdout);
    return 0;
}
