/* SPDX-License-Identifier: Zlib */
/*
 * Wink OpenGL/GLES backend for SDL3 Wayland on Waffle WASI.
 * Replaces EGL with direct Wink + Waffle Wayland WebGPU surface calls and
 * refcounted opt-in share groups so independent contexts stay isolated when
 * SDL_GL_SHARE_WITH_CURRENT_CONTEXT == 0 while shared objects survive window
 * closes within a share group when SDL_GL_SHARE_WITH_CURRENT_CONTEXT != 0.
 */
#include "SDL_internal.h"

#if defined(SDL_VIDEO_DRIVER_WAYLAND) && defined(SDL_VIDEO_OPENGL_WINK)

#include "../SDL_sysvideo.h"
#include "SDL_waylandevents_c.h"
#include "SDL_waylandvideo.h"
#include "SDL_waylandwindow.h"
#include "SDL_waylandwink.h"

#include <wink.h>
#include <wink_waffle.h>
#include <waffle_webgpu_wayland.h>

enum {
    WINK_MIN_SURFACE_DIM = 1,
    WINK_DEFAULT_ALPHA_BITS = 8,
    WINK_DEFAULT_DEPTH_BITS = 24,
    WINK_DEFAULT_STENCIL_BITS = 8,
    WINK_SUPPORTED_SWAP_INTERVAL = 0,
    WINK_SHARE_ROOT_AUTO_VERSION = 0
};

typedef struct WinkShareGroup {
    wink_context *root;
    uint32_t refs;
} WinkShareGroup;

typedef struct WinkGLContext {
    wink_context *ctx;
    WinkShareGroup *group;
} WinkGLContext;

static bool s_wink_initialized = false;

static void flush_wayland_display(SDL_VideoDevice *_this)
{
    if (_this == NULL || _this->internal == NULL || _this->internal->display == NULL) {
        return;
    }
    WAYLAND_wl_display_flush(_this->internal->display);
}

/* Synchronize the Wayland socket on a private queue (zero re-entrancy on SDL's
 * default queue) so the compositor finishes any queued wl_surface.commit and
 * xdg_surface.ack_configure before Wink unconfigures or destroys the WebGPU surface. */
static bool sync_wayland_display(struct wl_display *display)
{
    if (display == NULL) {
        return SDL_SetError("Wayland display is NULL");
    }
    struct wl_event_queue *queue = WAYLAND_wl_display_create_queue(display);
    if (queue == NULL) {
        return SDL_SetError("wl_display_create_queue failed");
    }
    int rc = WAYLAND_wl_display_roundtrip_queue(display, queue);
    WAYLAND_wl_event_queue_destroy(queue);
    if (rc < 0) {
        return SDL_SetError("wl_display_roundtrip_queue failed");
    }
    return true;
}

static void cleanup_partial_window_surface(SDL_WindowData *data, bool created_surface)
{
    if (created_surface && data != NULL) {
        Wayland_Wink_DestroyWindowSurface(data);
    }
}

static wink_context *try_create_share_root_for_api(enum wink_api api, int *out_status)
{
    wink_context_attribs attribs;
    wink_context_attribs_default(&attribs);
    attribs.api = api;
    attribs.major = WINK_SHARE_ROOT_AUTO_VERSION;
    attribs.minor = WINK_SHARE_ROOT_AUTO_VERSION;
    return wink_context_create(&attribs, out_status);
}

static wink_context *create_share_root_context(enum wink_api preferred_api, int *out_status)
{
    wink_context *root = try_create_share_root_for_api(preferred_api, out_status);
    if (root != NULL) {
        return root;
    }
    if (preferred_api != WINK_API_OPENGL_CORE) {
        root = try_create_share_root_for_api(WINK_API_OPENGL_CORE, out_status);
        if (root != NULL) {
            return root;
        }
    }
    if (preferred_api != WINK_API_OPENGL_ES) {
        return try_create_share_root_for_api(WINK_API_OPENGL_ES, out_status);
    }
    return NULL;
}

static void release_share_group(WinkShareGroup *group)
{
    if (group == NULL) {
        return;
    }
    if (group->refs > 0u) {
        group->refs -= 1u;
    }
    if (group->refs > 0u) {
        return;
    }
    if (group->root != NULL && s_wink_initialized) {
        wink_context_destroy(group->root);
    }
    SDL_free(group);
}

static WinkShareGroup *acquire_share_group(
    SDL_VideoDevice *_this,
    enum wink_api preferred_api,
    int *out_status
)
{
    if (_this->gl_config.share_with_current_context != 0) {
        WinkGLContext *current = (WinkGLContext *)SDL_GL_GetCurrentContext();
        if (current != NULL && current->group != NULL) {
            current->group->refs += 1u;
            *out_status = WINK_OK;
            return current->group;
        }
    }

    WinkShareGroup *group = (WinkShareGroup *)SDL_calloc(1u, sizeof(*group));
    if (group == NULL) {
        *out_status = WINK_ERROR_OUT_OF_MEMORY;
        return NULL;
    }
    group->root = create_share_root_context(preferred_api, out_status);
    if (group->root == NULL) {
        SDL_free(group);
        return NULL;
    }
    group->refs = 1u;
    return group;
}

static enum wink_api select_wink_api(int profile_mask)
{
    if (profile_mask == SDL_GL_CONTEXT_PROFILE_ES) {
        return WINK_API_OPENGL_ES;
    }
    if (profile_mask == SDL_GL_CONTEXT_PROFILE_COMPATIBILITY) {
        return WINK_API_OPENGL_COMPAT;
    }
    return WINK_API_OPENGL_CORE;
}

static uint32_t build_wink_context_flags(const SDL_VideoDevice *_this)
{
    uint32_t flags = 0u;
    const int gl_flags = _this->gl_config.flags;
    if ((gl_flags & SDL_GL_CONTEXT_DEBUG_FLAG) != 0) {
        flags |= WINK_CONTEXT_DEBUG;
    }
    if ((gl_flags & SDL_GL_CONTEXT_FORWARD_COMPATIBLE_FLAG) != 0) {
        flags |= WINK_CONTEXT_FORWARD_COMPATIBLE;
    }
    if ((gl_flags & SDL_GL_CONTEXT_ROBUST_ACCESS_FLAG) != 0) {
        flags |= WINK_CONTEXT_ROBUST_ACCESS;
    }
    if ((gl_flags & SDL_GL_CONTEXT_RESET_ISOLATION_FLAG) != 0) {
        flags |= WINK_CONTEXT_LOSE_ON_RESET;
    }
    if (_this->gl_config.no_error != 0) {
        flags |= WINK_CONTEXT_NO_ERROR;
    }
    if (_this->gl_config.release_behavior == SDL_GL_CONTEXT_RELEASE_BEHAVIOR_NONE) {
        flags |= WINK_CONTEXT_RELEASE_NONE;
    }
    return flags;
}

static void resolve_positive_pixel_size(const SDL_Window *window, int *out_w, int *out_h)
{
    const SDL_WindowData *data = window->internal;
    int w = data->current.pixel_width;
    int h = data->current.pixel_height;
    if (w <= 0) {
        w = (window->w > 0) ? window->w : WINK_MIN_SURFACE_DIM;
    }
    if (h <= 0) {
        h = (window->h > 0) ? window->h : WINK_MIN_SURFACE_DIM;
    }
    *out_w = SDL_max(w, WINK_MIN_SURFACE_DIM);
    *out_h = SDL_max(h, WINK_MIN_SURFACE_DIM);
}

static wink_surface *ensure_window_wink_surface(SDL_VideoDevice *_this, SDL_Window *window)
{
    if (window == NULL || window->internal == NULL) {
        SDL_SetError("Invalid window");
        return NULL;
    }
    if (wink_device_lost() != 0) {
        SDL_SetError("Wink WebGPU device is lost");
        return NULL;
    }
    SDL_WindowData *data = window->internal;
    if (data->wink_surface != NULL) {
        return data->wink_surface;
    }

    int width = WINK_MIN_SURFACE_DIM;
    int height = WINK_MIN_SURFACE_DIM;
    resolve_positive_pixel_size(window, &width, &height);

    WinkWaffleSurfaceDesc waffle_desc;
    waffle_desc.kind = WINK_WAFFLE_SURFACE_WAYLAND;
    waffle_desc.wl_display = data->waylandData->display;
    waffle_desc.wl_surface = data->surface;
    waffle_desc.surface_id = 0u;

    wink_surface_attribs attribs;
    wink_surface_attribs_default(&attribs);
    attribs.native_layer = &waffle_desc;
    attribs.width = width;
    attribs.height = height;
    attribs.alpha_bits = (_this->gl_config.alpha_size > 0) ? _this->gl_config.alpha_size : WINK_DEFAULT_ALPHA_BITS;
    attribs.depth_bits = (_this->gl_config.depth_size > 0) ? _this->gl_config.depth_size : WINK_DEFAULT_DEPTH_BITS;
    attribs.stencil_bits = (_this->gl_config.stencil_size > 0) ? _this->gl_config.stencil_size : WINK_DEFAULT_STENCIL_BITS;
    attribs.opaque = ((window->flags & SDL_WINDOW_TRANSPARENT) != 0) ? 0 : 1;
    attribs.srgb = (_this->gl_config.framebuffer_srgb_capable != 0) ? 1 : 0;
    if (_this->gl_config.multisamplebuffers > 0 && _this->gl_config.multisamplesamples > 1) {
        attribs.samples = _this->gl_config.multisamplesamples;
    }

    int status = WINK_OK;
    wink_surface *surf = wink_surface_create(&attribs, &status);
    if (surf == NULL) {
        SDL_SetError("wink_surface_create failed: %s", wink_status_string(status));
        return NULL;
    }

    /* Keep swap pacing unpaced so holding one window never stalls siblings. */
    (void)wink_swap_interval(surf, WINK_SWAP_UNPACED);
    data->wink_surface = surf;
    data->wink_width = width;
    data->wink_height = height;
    data->wink_swap_interval = WINK_SUPPORTED_SWAP_INTERVAL;
    data->wink_resize_pending = data->in_xdg_configure;
    return surf;
}

static wink_surface *prepare_window_surface_for_current(
    SDL_VideoDevice *_this,
    SDL_Window *window,
    bool *out_created
)
{
    *out_created = false;
    if (window == NULL) {
        return NULL;
    }
    if (window->internal == NULL) {
        SDL_SetError("Invalid window");
        return NULL;
    }
    const bool created_surface = (window->internal->wink_surface == NULL);
    wink_surface *surf = ensure_window_wink_surface(_this, window);
    if (surf == NULL) {
        return NULL;
    }
    if (!Wayland_Wink_CommitPendingResize(window->internal)) {
        cleanup_partial_window_surface(window->internal, created_surface);
        return NULL;
    }
    *out_created = created_surface;
    return surf;
}

void Wayland_Wink_SetDefaultProfileConfig(SDL_VideoDevice *_this)
{
    (void)_this;
}

bool Wayland_Wink_LoadLibrary(SDL_VideoDevice *_this, const char *path)
{
    (void)path;
    waffle_wgpu_wayland_init();

    if (!s_wink_initialized) {
        wink_init_attribs init_attribs;
        wink_init_attribs_default(&init_attribs);
        int init_rc = wink_init(&init_attribs);
        if (init_rc != WINK_OK) {
            return SDL_SetError("wink_init failed: %s", wink_status_string(init_rc));
        }
        s_wink_initialized = true;
    }

    if (wink_device_lost() != 0) {
        Wayland_Wink_UnloadLibrary(_this);
        return SDL_SetError("Wink WebGPU device is lost");
    }

    _this->gl_allow_no_surface = true;
    Wayland_PumpEvents(_this);
    flush_wayland_display(_this);
    return true;
}

SDL_FunctionPointer Wayland_Wink_GetProcAddress(SDL_VideoDevice *_this, const char *proc)
{
    (void)_this;
    if (proc == NULL) {
        return NULL;
    }
    return (SDL_FunctionPointer)wink_get_proc_address(proc);
}

void Wayland_Wink_UnloadLibrary(SDL_VideoDevice *_this)
{
    (void)_this;
    if (!s_wink_initialized) {
        return;
    }
    int rc = wink_make_current(NULL, NULL, NULL);
    if (rc != WINK_OK) {
        SDL_SetError("wink_make_current(NULL) failed during unload: %s", wink_status_string(rc));
    }
    wink_shutdown();
    s_wink_initialized = false;
}

SDL_GLContext Wayland_Wink_CreateContext(SDL_VideoDevice *_this, SDL_Window *window)
{
    if (window == NULL || window->internal == NULL) {
        SDL_SetError("Invalid window");
        return NULL;
    }
    if (!s_wink_initialized) {
        SDL_SetError("Wink OpenGL library is not loaded");
        return NULL;
    }
    if (wink_device_lost() != 0) {
        SDL_SetError("Wink WebGPU device is lost");
        return NULL;
    }

    const bool created_surface = (window->internal->wink_surface == NULL);
    wink_surface *surf = ensure_window_wink_surface(_this, window);
    if (surf == NULL) {
        return NULL;
    }

    enum wink_api api = select_wink_api(_this->gl_config.profile_mask);
    int group_status = WINK_OK;
    WinkShareGroup *group = acquire_share_group(_this, api, &group_status);
    if (group == NULL) {
        cleanup_partial_window_surface(window->internal, created_surface);
        SDL_SetError("wink share group creation failed: %s", wink_status_string(group_status));
        return NULL;
    }

    WinkGLContext *wrapper = (WinkGLContext *)SDL_calloc(1u, sizeof(*wrapper));
    if (wrapper == NULL) {
        release_share_group(group);
        cleanup_partial_window_surface(window->internal, created_surface);
        SDL_OutOfMemory();
        return NULL;
    }

    wink_context_attribs attribs;
    wink_context_attribs_default(&attribs);
    attribs.api = api;
    attribs.major = _this->gl_config.major_version;
    attribs.minor = _this->gl_config.minor_version;
    attribs.flags = build_wink_context_flags(_this);
    attribs.share = group->root;

    int status = WINK_OK;
    wink_context *ctx = wink_context_create(&attribs, &status);
    if (ctx == NULL) {
        SDL_free(wrapper);
        release_share_group(group);
        cleanup_partial_window_surface(window->internal, created_surface);
        SDL_SetError("wink_context_create failed: %s", wink_status_string(status));
        return NULL;
    }

    int current_rc = wink_make_current(ctx, surf, surf);
    if (current_rc != WINK_OK) {
        wink_context_destroy(ctx);
        SDL_free(wrapper);
        release_share_group(group);
        cleanup_partial_window_surface(window->internal, created_surface);
        SDL_SetError("wink_make_current failed after create: %s", wink_status_string(current_rc));
        return NULL;
    }

    wrapper->ctx = ctx;
    wrapper->group = group;
    flush_wayland_display(_this);
    return (SDL_GLContext)wrapper;
}

bool Wayland_Wink_MakeCurrent(SDL_VideoDevice *_this, SDL_Window *window, SDL_GLContext context)
{
    if (context == NULL) {
        int rc = wink_make_current(NULL, NULL, NULL);
        if (rc != WINK_OK) {
            return SDL_SetError("wink_make_current(NULL) failed: %s", wink_status_string(rc));
        }
        flush_wayland_display(_this);
        return true;
    }

    if (wink_device_lost() != 0) {
        return SDL_SetError("Wink WebGPU device is lost");
    }

    bool created_surface = false;
    wink_surface *surf = NULL;
    if (window != NULL) {
        surf = prepare_window_surface_for_current(_this, window, &created_surface);
        if (surf == NULL) {
            return false;
        }
    }

    WinkGLContext *wrapper = (WinkGLContext *)context;
    int rc = wink_make_current(wrapper->ctx, surf, surf);
    if (rc != WINK_OK) {
        SDL_WindowData *win_data = (window != NULL) ? window->internal : NULL;
        cleanup_partial_window_surface(win_data, created_surface);
        return SDL_SetError("wink_make_current failed: %s", wink_status_string(rc));
    }

    flush_wayland_display(_this);
    return true;
}

bool Wayland_Wink_SetSwapInterval(SDL_VideoDevice *_this, int interval)
{
    (void)_this;
    if (interval != WINK_SUPPORTED_SWAP_INTERVAL) {
        return SDL_SetError(
            "Wink Wayland backend only supports unpaced swap interval (%d), requested %d",
            WINK_SUPPORTED_SWAP_INTERVAL,
            interval
        );
    }

    SDL_Window *current_win = SDL_GL_GetCurrentWindow();
    if (current_win != NULL && current_win->internal != NULL) {
        current_win->internal->wink_swap_interval = WINK_SUPPORTED_SWAP_INTERVAL;
    }
    return true;
}

bool Wayland_Wink_GetSwapInterval(SDL_VideoDevice *_this, int *interval)
{
    (void)_this;
    if (interval == NULL) {
        return SDL_InvalidParamError("interval");
    }
    *interval = WINK_SUPPORTED_SWAP_INTERVAL;
    return true;
}

bool Wayland_Wink_SwapWindow(SDL_VideoDevice *_this, SDL_Window *window)
{
    (void)_this;
    if (window == NULL || window->internal == NULL) {
        return SDL_SetError("Invalid window");
    }
    if (wink_device_lost() != 0) {
        return SDL_SetError("Wink WebGPU device is lost");
    }

    SDL_WindowData *data = window->internal;
    if (data->shell_surface_status != WAYLAND_SHELL_SURFACE_STATUS_SHOWN &&
        data->shell_surface_status != WAYLAND_SHELL_SURFACE_STATUS_WAITING_FOR_FRAME) {
        return true;
    }
    if (data->in_xdg_configure) {
        /* Defer presentation until after xdg_surface.ack_configure and replacement bind. */
        return true;
    }
    if (data->wink_surface == NULL) {
        return SDL_SetError("Window has no Wink OpenGL surface");
    }
    if (!Wayland_Wink_CommitPendingResize(data)) {
        return false;
    }

    int rc = wink_swap_buffers(data->wink_surface);
    if (rc != WINK_OK) {
        return SDL_SetError("wink_swap_buffers failed: %s", wink_status_string(rc));
    }
    if (wink_device_lost() != 0) {
        return SDL_SetError("Wink WebGPU device lost during swap");
    }

    WAYLAND_wl_display_flush(data->waylandData->display);
    return true;
}

bool Wayland_Wink_DestroyContext(SDL_VideoDevice *_this, SDL_GLContext context)
{
    if (context == NULL) {
        return true;
    }
    WinkGLContext *wrapper = (WinkGLContext *)context;
    if (s_wink_initialized && wink_get_current_context() == wrapper->ctx) {
        int rc = wink_make_current(NULL, NULL, NULL);
        if (rc != WINK_OK) {
            return SDL_SetError("wink_make_current(NULL) failed before destroy: %s", wink_status_string(rc));
        }
    }
    if (s_wink_initialized && wrapper->ctx != NULL) {
        wink_context_destroy(wrapper->ctx);
    }
    release_share_group(wrapper->group);
    SDL_free(wrapper);
    flush_wayland_display(_this);
    return true;
}

void Wayland_Wink_MarkResizePending(SDL_WindowData *data)
{
    if (data == NULL || data->wink_surface == NULL) {
        return;
    }
    data->wink_resize_pending = true;
    if (!data->in_xdg_configure) {
        (void)Wayland_Wink_CommitPendingResize(data);
    }
}

bool Wayland_Wink_CommitPendingResize(SDL_WindowData *data)
{
    if (data == NULL || !data->wink_resize_pending || data->wink_surface == NULL) {
        return true;
    }
    if (data->in_xdg_configure) {
        return true;
    }
    if (wink_device_lost() != 0) {
        return SDL_SetError("Wink WebGPU device is lost");
    }
    if (data->waylandData == NULL) {
        return SDL_SetError("Wayland display data is NULL");
    }

    int next_w = SDL_max(data->current.pixel_width, WINK_MIN_SURFACE_DIM);
    int next_h = SDL_max(data->current.pixel_height, WINK_MIN_SURFACE_DIM);

    /* Drain queued commits and ack_configure on a private queue before Wink unconfigures/rebinds. */
    if (!sync_wayland_display(data->waylandData->display)) {
        return false;
    }
    int rc = wink_surface_resize(data->wink_surface, next_w, next_h);
    if (rc != WINK_OK) {
        return SDL_SetError("wink_surface_resize failed: %s", wink_status_string(rc));
    }

    data->wink_width = next_w;
    data->wink_height = next_h;
    data->wink_resize_pending = false;
    return true;
}

void Wayland_Wink_DestroyWindowSurface(SDL_WindowData *data)
{
    if (data == NULL || data->wink_surface == NULL) {
        return;
    }
    if (s_wink_initialized && wink_get_current_surface() == data->wink_surface) {
        int rc = wink_make_current(NULL, NULL, NULL);
        if (rc != WINK_OK) {
            SDL_SetError("wink_make_current(NULL) failed during surface destroy: %s", wink_status_string(rc));
        }
    }
    if (data->waylandData != NULL) {
        (void)sync_wayland_display(data->waylandData->display);
    }
    if (s_wink_initialized) {
        wink_surface_destroy(data->wink_surface);
    }
    data->wink_surface = NULL;
    data->wink_width = 0;
    data->wink_height = 0;
    data->wink_resize_pending = false;
}

#endif /* SDL_VIDEO_DRIVER_WAYLAND && SDL_VIDEO_OPENGL_WINK */
