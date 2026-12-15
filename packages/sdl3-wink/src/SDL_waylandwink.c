/* SPDX-License-Identifier: Zlib */
/*
 * Wink OpenGL/GLES backend for SDL3 Wayland on Waffle WASI.
 * Replaces EGL with direct Wink + Waffle Wayland WebGPU surface calls and a
 * permanent hidden share-root context so sibling windows keep shared objects
 * alive when any window is closed.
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
    WINK_MIN_SWAP_INTERVAL = -1,
    WINK_MAX_SWAP_INTERVAL = 1,
    WINK_DEFAULT_SWAP_INTERVAL = 0,
    WINK_SHARE_ROOT_AUTO_VERSION = 0
};

static bool s_wink_initialized = false;
static wink_context *s_share_root = NULL;
static int s_default_swap_interval = WINK_DEFAULT_SWAP_INTERVAL;

static wink_context *create_share_root_context(int *out_status)
{
    wink_context_attribs attribs;
    wink_context_attribs_default(&attribs);
    attribs.api = WINK_API_OPENGL_CORE;
    attribs.major = WINK_SHARE_ROOT_AUTO_VERSION;
    attribs.minor = WINK_SHARE_ROOT_AUTO_VERSION;

    wink_context *root = wink_context_create(&attribs, out_status);
    if (root != NULL) {
        return root;
    }

    wink_context_attribs_default(&attribs);
    attribs.api = WINK_API_OPENGL_ES;
    attribs.major = WINK_SHARE_ROOT_AUTO_VERSION;
    attribs.minor = WINK_SHARE_ROOT_AUTO_VERSION;
    return wink_context_create(&attribs, out_status);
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

    /* Keep swap pacing non-blocking so holding one window never stalls siblings. */
    (void)wink_swap_interval(surf, WINK_SWAP_UNPACED);
    data->wink_surface = surf;
    data->wink_width = width;
    data->wink_height = height;
    data->wink_swap_interval = s_default_swap_interval;
    data->wink_resize_pending = false;
    return surf;
}

void Wayland_Wink_SetDefaultProfileConfig(SDL_VideoDevice *_this)
{
    (void)_this;
}

bool Wayland_Wink_LoadLibrary(SDL_VideoDevice *_this, const char *path)
{
    (void)path;
    SDL_VideoData *data = _this->internal;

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

    if (s_share_root == NULL) {
        int root_status = WINK_OK;
        s_share_root = create_share_root_context(&root_status);
        if (s_share_root == NULL) {
            wink_shutdown();
            s_wink_initialized = false;
            return SDL_SetError("wink share-root context creation failed: %s", wink_status_string(root_status));
        }
    }

    _this->gl_allow_no_surface = true;
    Wayland_PumpEvents(_this);
    WAYLAND_wl_display_flush(data->display);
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
    if (s_share_root != NULL) {
        wink_context_destroy(s_share_root);
        s_share_root = NULL;
    }
    if (s_wink_initialized) {
        wink_shutdown();
        s_wink_initialized = false;
    }
}

SDL_GLContext Wayland_Wink_CreateContext(SDL_VideoDevice *_this, SDL_Window *window)
{
    if (!s_wink_initialized || s_share_root == NULL) {
        SDL_SetError("Wink OpenGL library is not loaded");
        return NULL;
    }

    wink_surface *surf = ensure_window_wink_surface(_this, window);
    if (surf == NULL) {
        return NULL;
    }

    wink_context_attribs attribs;
    wink_context_attribs_default(&attribs);
    attribs.api = select_wink_api(_this->gl_config.profile_mask);
    attribs.major = _this->gl_config.major_version;
    attribs.minor = _this->gl_config.minor_version;
    attribs.flags = build_wink_context_flags(_this);
    attribs.share = s_share_root;

    int status = WINK_OK;
    wink_context *ctx = wink_context_create(&attribs, &status);
    if (ctx == NULL) {
        SDL_SetError("wink_context_create failed: %s", wink_status_string(status));
        return NULL;
    }

    int current_rc = wink_make_current(ctx, surf, surf);
    if (current_rc != WINK_OK) {
        wink_context_destroy(ctx);
        SDL_SetError("wink_make_current failed after create: %s", wink_status_string(current_rc));
        return NULL;
    }

    WAYLAND_wl_display_flush(_this->internal->display);
    return (SDL_GLContext)ctx;
}

bool Wayland_Wink_MakeCurrent(SDL_VideoDevice *_this, SDL_Window *window, SDL_GLContext context)
{
    if (context == NULL) {
        int rc = wink_make_current(NULL, NULL, NULL);
        if (rc != WINK_OK) {
            return SDL_SetError("wink_make_current(NULL) failed: %s", wink_status_string(rc));
        }
        WAYLAND_wl_display_flush(_this->internal->display);
        return true;
    }

    wink_surface *surf = NULL;
    if (window != NULL) {
        surf = ensure_window_wink_surface(_this, window);
        if (surf == NULL) {
            return false;
        }
        Wayland_Wink_CommitPendingResize(window->internal);
    }

    int rc = wink_make_current((wink_context *)context, surf, surf);
    if (rc != WINK_OK) {
        return SDL_SetError("wink_make_current failed: %s", wink_status_string(rc));
    }

    WAYLAND_wl_display_flush(_this->internal->display);
    return true;
}

bool Wayland_Wink_SetSwapInterval(SDL_VideoDevice *_this, int interval)
{
    (void)_this;
    int clamped = interval;
    if (clamped > WINK_MAX_SWAP_INTERVAL) {
        clamped = WINK_MAX_SWAP_INTERVAL;
    }
    if (clamped < WINK_MIN_SWAP_INTERVAL) {
        clamped = WINK_MIN_SWAP_INTERVAL;
    }

    s_default_swap_interval = clamped;
    SDL_Window *current_win = SDL_GL_GetCurrentWindow();
    if (current_win != NULL && current_win->internal != NULL) {
        current_win->internal->wink_swap_interval = clamped;
    }
    return true;
}

bool Wayland_Wink_GetSwapInterval(SDL_VideoDevice *_this, int *interval)
{
    (void)_this;
    SDL_Window *current_win = SDL_GL_GetCurrentWindow();
    if (current_win != NULL && current_win->internal != NULL) {
        *interval = current_win->internal->wink_swap_interval;
        return true;
    }
    *interval = s_default_swap_interval;
    return true;
}

bool Wayland_Wink_SwapWindow(SDL_VideoDevice *_this, SDL_Window *window)
{
    (void)_this;
    SDL_WindowData *data = window->internal;

    if (data->shell_surface_status != WAYLAND_SHELL_SURFACE_STATUS_SHOWN &&
        data->shell_surface_status != WAYLAND_SHELL_SURFACE_STATUS_WAITING_FOR_FRAME) {
        return true;
    }

    if (data->wink_surface == NULL) {
        return SDL_SetError("Window has no Wink OpenGL surface");
    }

    Wayland_Wink_CommitPendingResize(data);

    int rc = wink_swap_buffers(data->wink_surface);
    if (rc != WINK_OK) {
        return SDL_SetError("wink_swap_buffers failed: %s", wink_status_string(rc));
    }

    WAYLAND_wl_display_flush(data->waylandData->display);
    return true;
}

bool Wayland_Wink_DestroyContext(SDL_VideoDevice *_this, SDL_GLContext context)
{
    if (context == NULL) {
        return true;
    }
    wink_context_destroy((wink_context *)context);
    WAYLAND_wl_display_flush(_this->internal->display);
    return true;
}

void Wayland_Wink_MarkResizePending(SDL_WindowData *data)
{
    if (data == NULL || data->wink_surface == NULL) {
        return;
    }
    data->wink_resize_pending = true;
    if (!data->in_xdg_configure) {
        Wayland_Wink_CommitPendingResize(data);
    }
}

void Wayland_Wink_CommitPendingResize(SDL_WindowData *data)
{
    if (data == NULL || !data->wink_resize_pending || data->wink_surface == NULL) {
        return;
    }
    data->wink_resize_pending = false;

    int next_w = SDL_max(data->current.pixel_width, WINK_MIN_SURFACE_DIM);
    int next_h = SDL_max(data->current.pixel_height, WINK_MIN_SURFACE_DIM);
    if (next_w == data->wink_width && next_h == data->wink_height) {
        return;
    }

    /* Flush ack_configure before wink_surface_resize rebinds waffle_webgpu_surface_v1. */
    WAYLAND_wl_display_flush(data->waylandData->display);
    (void)wink_surface_resize(data->wink_surface, next_w, next_h);
    data->wink_width = next_w;
    data->wink_height = next_h;
}

void Wayland_Wink_DestroyWindowSurface(SDL_WindowData *data)
{
    if (data == NULL || data->wink_surface == NULL) {
        return;
    }
    if (wink_get_current_surface() == data->wink_surface) {
        (void)wink_make_current(NULL, NULL, NULL);
    }
    wink_surface_destroy(data->wink_surface);
    data->wink_surface = NULL;
    data->wink_width = 0;
    data->wink_height = 0;
    data->wink_resize_pending = false;
}

#endif /* SDL_VIDEO_DRIVER_WAYLAND && SDL_VIDEO_OPENGL_WINK */
