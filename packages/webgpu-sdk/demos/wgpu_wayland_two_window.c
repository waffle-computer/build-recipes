#define _POSIX_C_SOURCE 200809L
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"
#include <webgpu/webgpu.h>
#include "waffle_webgpu_wayland.h"
#include "wgpu_demo_surface.h"

#define WL2_CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "WAYLAND2_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

enum {
    WIN_INIT_W = 128u,
    WIN_INIT_H = 128u
};

static const char k_wgsl[] =
    "@group(0) @binding(0) var<uniform> color: vec4f;\n"
    "@vertex fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {\n"
    "  var pos = array<vec2f, 3>(\n"
    "    vec2f(0.0, 0.85),\n"
    "    vec2f(-0.85, -0.85),\n"
    "    vec2f(0.85, -0.85)\n"
    "  );\n"
    "  return vec4f(pos[vid], 0.0, 1.0);\n"
    "}\n"
    "@fragment fn fs() -> @location(0) vec4f {\n"
    "  return color;\n"
    "}\n";

typedef struct { WGPURequestAdapterStatus status; WGPUAdapter adapter; } AdapterOut;
typedef struct { WGPURequestDeviceStatus status; WGPUDevice device; } DeviceOut;

typedef struct WindowState {
    struct wl_surface *wl_surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *xdg_toplevel;
    WGPUSurface gpu_surface;
    uint32_t width;
    uint32_t height;
    uint32_t pending_w;
    uint32_t pending_h;
    int configured;
    int resized;
    int closed;
} WindowState;

typedef struct TwoWinApp {
    struct wl_display *display;
    struct wl_compositor *compositor;
    struct xdg_wm_base *wm_base;
    WindowState win[2];
} TwoWinApp;

static void on_adapter(WGPURequestAdapterStatus st, WGPUAdapter a, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    AdapterOut *o = (AdapterOut *)u1;
    o->status = st;
    o->adapter = a;
}

static void on_device(WGPURequestDeviceStatus st, WGPUDevice d, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    DeviceOut *o = (DeviceOut *)u1;
    o->status = st;
    o->device = d;
}

static void wait_future(WGPUInstance inst, WGPUFuture f) {
    WGPUFutureWaitInfo wi = WGPU_FUTURE_WAIT_INFO_INIT;
    wi.future = f;
    WGPUWaitStatus ws = wgpuInstanceWaitAny(inst, 1u, &wi, UINT64_MAX);
    WL2_CHECK(ws == WGPUWaitStatus_Success && wi.completed, "wait_future");
}

static void reg_global(void *data, struct wl_registry *reg, uint32_t name, const char *iface, uint32_t ver) {
    TwoWinApp *app = (TwoWinApp *)data;
    if (strcmp(iface, wl_compositor_interface.name) == 0) {
        uint32_t bind_ver = (ver >= 4u) ? 4u : ver;
        app->compositor = (struct wl_compositor *)wl_registry_bind(reg, name, &wl_compositor_interface, bind_ver);
    } else if (strcmp(iface, xdg_wm_base_interface.name) == 0) {
        app->wm_base = (struct xdg_wm_base *)wl_registry_bind(reg, name, &xdg_wm_base_interface, 1u);
    }
}

static void reg_remove(void *data, struct wl_registry *reg, uint32_t name) {
    (void)data; (void)reg; (void)name;
}

static const struct wl_registry_listener k_reg_listener = {
    .global = reg_global,
    .global_remove = reg_remove,
};

static void wm_base_ping(void *data, struct xdg_wm_base *wm_base, uint32_t serial) {
    (void)data;
    xdg_wm_base_pong(wm_base, serial);
}

static const struct xdg_wm_base_listener k_wm_base_listener = {
    .ping = wm_base_ping,
};

static void toplevel_configure(void *data, struct xdg_toplevel *tl, int32_t w, int32_t h, struct wl_array *states) {
    (void)tl; (void)states;
    WindowState *win = (WindowState *)data;
    win->pending_w = (w > 0) ? (uint32_t)w : 0u;
    win->pending_h = (h > 0) ? (uint32_t)h : 0u;
}

static void toplevel_close(void *data, struct xdg_toplevel *tl) {
    (void)tl;
    ((WindowState *)data)->closed = 1;
}

static const struct xdg_toplevel_listener k_toplevel_listener = {
    .configure = toplevel_configure,
    .close = toplevel_close,
};

static void xdg_surface_configure(void *data, struct xdg_surface *xs, uint32_t serial) {
    WindowState *win = (WindowState *)data;
    xdg_surface_ack_configure(xs, serial);
    uint32_t next_w = (win->pending_w > 0u) ? win->pending_w : win->width;
    uint32_t next_h = (win->pending_h > 0u) ? win->pending_h : win->height;
    if (win->configured && (next_w != win->width || next_h != win->height)) {
        win->resized = 1;
    }
    win->width = next_w;
    win->height = next_h;
    win->configured = 1;
}

static const struct xdg_surface_listener k_xdg_surface_listener = {
    .configure = xdg_surface_configure,
};

static void init_window(TwoWinApp *app, WindowState *win, const char *title) {
    win->width = WIN_INIT_W;
    win->height = WIN_INIT_H;
    win->wl_surface = wl_compositor_create_surface(app->compositor);
    win->xdg_surface = xdg_wm_base_get_xdg_surface(app->wm_base, win->wl_surface);
    xdg_surface_add_listener(win->xdg_surface, &k_xdg_surface_listener, win);
    win->xdg_toplevel = xdg_surface_get_toplevel(win->xdg_surface);
    xdg_toplevel_add_listener(win->xdg_toplevel, &k_toplevel_listener, win);
    xdg_toplevel_set_title(win->xdg_toplevel, title);
    wl_surface_commit(win->wl_surface);
}

static WGPUSurface create_window_surface(WGPUInstance inst, struct wl_display *dpy, const WindowState *win) {
    WGPUSurfaceSourceWaylandSurface wl_src = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
    wl_src.display = dpy;
    wl_src.surface = win->wl_surface;
    WGPUSurfaceDescriptor sdesc = WGPU_SURFACE_DESCRIPTOR_INIT;
    sdesc.nextInChain = &wl_src.chain;
    WGPUSurface surface = wgpuInstanceCreateSurface(inst, &sdesc);
    WL2_CHECK(surface != NULL, "wgpuInstanceCreateSurface failed");
    return surface;
}

static WGPUSurface configure_window_surface(
    WGPUSurface surface,
    WGPUDevice dev,
    const WindowState *win,
    WGPUTextureFormat format
) {
    WGPUSurfaceConfiguration cfg = WGPU_SURFACE_CONFIGURATION_INIT;
    cfg.device = dev;
    cfg.format = format;
    cfg.usage = WGPUTextureUsage_RenderAttachment;
    cfg.width = win->width;
    cfg.height = win->height;
    cfg.alphaMode = WGPUCompositeAlphaMode_Opaque;
    cfg.presentMode = WGPUPresentMode_Fifo;
    wgpuSurfaceConfigure(surface, &cfg);
    return surface;
}

static void sleep_ms(long ms) {
    struct timespec ts;
    ts.tv_sec = ms / 1000L;
    ts.tv_nsec = (ms % 1000L) * 1000000L;
    (void)nanosleep(&ts, NULL);
}

static void render_and_present(
    WGPUInstance inst,
    struct wl_display *dpy,
    WGPUDevice dev,
    WGPUQueue queue,
    WGPURenderPipeline pipe,
    WGPUBindGroup bg,
    WGPUBuffer color_buf,
    WGPUSurface surface,
    const float rgba[4],
    int wait_for_credit
) {
    wgpuQueueWriteBuffer(queue, color_buf, 0u, rgba, sizeof(float) * 4u);
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    for (int attempt = 0; attempt < 1000; ++attempt) {
        st = (WGPUSurfaceTexture)WGPU_SURFACE_TEXTURE_INIT;
        wgpuSurfaceGetCurrentTexture(surface, &st);
        if (st.status != WGPUSurfaceGetCurrentTextureStatus_Timeout || !wait_for_credit) break;
        wgpuInstanceProcessEvents(inst);
        (void)wl_display_dispatch_pending(dpy);
        sleep_ms(5L);
    }
    WL2_CHECK(
        st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL,
        "acquire must succeed"
    );
    WGPUTextureView view = wgpuTextureCreateView(st.texture, NULL);
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPURenderPassColorAttachment att = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    att.view = view;
    att.loadOp = WGPULoadOp_Clear;
    att.storeOp = WGPUStoreOp_Store;
    att.clearValue = (WGPUColor){ 0.0, 0.0, 0.25, 1.0 };
    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rpd.colorAttachmentCount = 1u;
    rpd.colorAttachments = &att;

    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
    wgpuRenderPassEncoderSetPipeline(rp, pipe);
    wgpuRenderPassEncoderSetBindGroup(rp, 0u, bg, 0u, NULL);
    wgpuRenderPassEncoderDraw(rp, 3u, 1u, 0u, 0u);
    wgpuRenderPassEncoderEnd(rp);
    wgpuRenderPassEncoderRelease(rp);

    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    wgpuQueueSubmit(queue, 1u, &cb);
    wgpuCommandBufferRelease(cb);
    wgpuCommandEncoderRelease(enc);
    wgpuTextureViewRelease(view);
    wgpuTextureRelease(st.texture);

    WL2_CHECK(wgpuSurfacePresent(surface) == WGPUStatus_Success, "present must succeed");
}

int main(void) {
    waffle_wgpu_wayland_init();

    TwoWinApp app;
    memset(&app, 0, sizeof(app));
    app.display = wl_display_connect(NULL);
    WL2_CHECK(app.display != NULL, "wl_display_connect");

    struct wl_registry *reg = wl_display_get_registry(app.display);
    wl_registry_add_listener(reg, &k_reg_listener, &app);
    WL2_CHECK(wl_display_roundtrip(app.display) >= 0, "roundtrip");
    WL2_CHECK(app.compositor != NULL && app.wm_base != NULL, "globals");
    xdg_wm_base_add_listener(app.wm_base, &k_wm_base_listener, &app);

    init_window(&app, &app.win[0], "Window A");
    init_window(&app, &app.win[1], "Window B");
    while ((!app.win[0].configured || !app.win[1].configured) && !app.win[0].closed) {
        WL2_CHECK(wl_display_dispatch(app.display) >= 0, "initial configure");
    }

    WGPUInstanceFeatureName feat = WGPUInstanceFeatureName_TimedWaitAny;
    WGPUInstanceLimits ilim = WGPU_INSTANCE_LIMITS_INIT;
    ilim.timedWaitAnyMaxCount = 16u;
    WGPUInstanceDescriptor idesc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    idesc.requiredFeatureCount = 1u;
    idesc.requiredFeatures = &feat;
    idesc.requiredLimits = &ilim;
    WGPUInstance inst = wgpuCreateInstance(&idesc);
    WL2_CHECK(inst != NULL, "createInstance");

    AdapterOut aout = { WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &aout;
    wait_future(inst, wgpuInstanceRequestAdapter(inst, NULL, acb));
    DeviceOut dout = { WGPURequestDeviceStatus_Error, NULL };
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dout;
    wait_future(inst, wgpuAdapterRequestDevice(aout.adapter, NULL, dcb));
    WGPUQueue queue = wgpuDeviceGetQueue(dout.device);

    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ k_wgsl, WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUShaderModule sm = wgpuDeviceCreateShaderModule(dout.device, &smd);
    WGPUSurface first = create_window_surface(inst, app.display, &app.win[0]);
    const WGPUTextureFormat format = wgpu_demo_preferred_format(first, aout.adapter);
    WL2_CHECK(format != WGPUTextureFormat_Undefined, "surface capabilities");
    printf("WAYLAND_SURFACE_FORMAT %u\n", (unsigned)format);
    WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
    ct.format = format;
    ct.writeMask = WGPUColorWriteMask_All;
    WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
    frag.module = sm;
    frag.entryPoint = (WGPUStringView){ "fs", WGPU_STRLEN };
    frag.targetCount = 1u;
    frag.targets = &ct;
    WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd.vertex.module = sm;
    rpd.vertex.entryPoint = (WGPUStringView){ "vs", WGPU_STRLEN };
    rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    rpd.multisample.count = 1u;
    rpd.multisample.mask = 0xFFFFFFFFu;
    rpd.fragment = &frag;
    WGPURenderPipeline pipe = wgpuDeviceCreateRenderPipeline(dout.device, &rpd);

    WGPUBufferDescriptor cbd = WGPU_BUFFER_DESCRIPTOR_INIT;
    cbd.size = 16u;
    cbd.usage = WGPUBufferUsage_Uniform | WGPUBufferUsage_CopyDst;
    WGPUBuffer color_buf = wgpuDeviceCreateBuffer(dout.device, &cbd);
    WGPUBindGroupLayout bgl = wgpuRenderPipelineGetBindGroupLayout(pipe, 0u);
    WGPUBindGroupEntry bge = WGPU_BIND_GROUP_ENTRY_INIT;
    bge.binding = 0u;
    bge.buffer = color_buf;
    bge.size = 16u;
    WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    bgd.layout = bgl;
    bgd.entryCount = 1u;
    bgd.entries = &bge;
    WGPUBindGroup bg = wgpuDeviceCreateBindGroup(dout.device, &bgd);

    app.win[0].gpu_surface = configure_window_surface(first, dout.device, &app.win[0], format);
    app.win[1].gpu_surface = configure_window_surface(
        create_window_surface(inst, app.display, &app.win[1]), dout.device, &app.win[1], format
    );

    const float green[4] = { 0.0f, 1.0f, 0.0f, 1.0f };
    const float cyan[4] = { 0.0f, 1.0f, 1.0f, 1.0f };
    const float magenta[4] = { 1.0f, 0.0f, 1.0f, 1.0f };
    const float orange[4] = { 1.0f, 0.5f, 0.0f, 1.0f };
    const float yellow[4] = { 1.0f, 1.0f, 0.0f, 1.0f };
    const float blue[4] = { 0.0f, 0.5f, 1.0f, 1.0f };

    /* 1. Window A presents Frame 1 (compositor holds A's commit!) */
    render_and_present(inst, app.display, dout.device, queue, pipe, bg, color_buf, app.win[0].gpu_surface, green, 0);

    /* Next acquire on A MUST return Timeout and enter awaiting_credit without blocking! */
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(app.win[0].gpu_surface, &st);
    WL2_CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_Timeout && st.texture == NULL,
              "A held frame must return Timeout");
    WL2_CHECK(waffle_wgpu_surface_is_awaiting_credit(app.win[0].gpu_surface) == WGPU_TRUE,
              "A awaiting_credit must be set");
    printf("A_HELD_TIMEOUT_OK\n");
    fflush(stdout);

    /* 2. While A is STILL held, Window B independently advances 2 frames! */
    render_and_present(inst, app.display, dout.device, queue, pipe, bg, color_buf, app.win[1].gpu_surface, cyan, 1);
    render_and_present(inst, app.display, dout.device, queue, pipe, bg, color_buf, app.win[1].gpu_surface, magenta, 1);
    printf("B_ADVANCED_WHILE_A_HELD_OK\n");
    fflush(stdout);

    /* 3. Compositor resizes Window A BEFORE releasing A's held tick! */
    while (!app.win[0].resized && !app.win[0].closed) {
        WL2_CHECK(wl_display_dispatch(app.display) >= 0, "dispatch A resize before tick");
    }
    WL2_CHECK(app.win[0].resized, "A resize arrived before tick");
    (void)wl_display_roundtrip(app.display);
    WL2_CHECK(
        waffle_wgpu_surface_wayland_revoke_reason(app.win[0].gpu_surface) == WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED,
        "A old surface revoked for Resized before tick"
    );
    wgpuSurfaceUnconfigure(app.win[0].gpu_surface);
    wgpuSurfaceRelease(app.win[0].gpu_surface);
    app.win[0].gpu_surface = configure_window_surface(
        create_window_surface(inst, app.display, &app.win[0]), dout.device, &app.win[0], format
    );
    printf("A_RESIZE_BEFORE_TICK_OK %ux%u\n", app.win[0].width, app.win[0].height);
    fflush(stdout);

    /* 4. Window A renders Frame 2 (orange) at new size — compositor holds A again! */
    render_and_present(inst, app.display, dout.device, queue, pipe, bg, color_buf, app.win[0].gpu_surface, orange, 0);
    wgpuSurfaceGetCurrentTexture(app.win[0].gpu_surface, &st);
    WL2_CHECK(st.status == WGPUSurfaceGetCurrentTextureStatus_Timeout && st.texture == NULL,
              "A held second time must return Timeout");

    /* Window B advances Frame 3 (yellow) while A is held */
    render_and_present(inst, app.display, dout.device, queue, pipe, bg, color_buf, app.win[1].gpu_surface, yellow, 1);

    /* Compositor releases A's held commit -> A recovers frame-credit cleanly! */
    while (waffle_wgpu_surface_is_awaiting_credit(app.win[0].gpu_surface) == WGPU_TRUE) {
        wgpuInstanceProcessEvents(inst);
        (void)wl_display_dispatch_pending(app.display);
        sleep_ms(5L);
    }
    printf("A_CREDIT_RECOVERED_OK\n");
    fflush(stdout);

    /* 5. Window A renders Frame 3 (blue) after credit recovery (held again), then compositor sends Close before tick! */
    render_and_present(inst, app.display, dout.device, queue, pipe, bg, color_buf, app.win[0].gpu_surface, blue, 0);
    while (!app.win[0].closed) {
        WL2_CHECK(wl_display_dispatch(app.display) >= 0, "dispatch A close before tick");
    }
    printf("A_CLOSE_BEFORE_TICK_OK\n");
    fflush(stdout);

    wgpuSurfaceUnconfigure(app.win[1].gpu_surface);
    wgpuSurfaceRelease(app.win[1].gpu_surface);
    wgpuSurfaceUnconfigure(app.win[0].gpu_surface);
    wgpuSurfaceRelease(app.win[0].gpu_surface);
    wgpuBindGroupRelease(bg);
    wgpuBindGroupLayoutRelease(bgl);
    wgpuBufferRelease(color_buf);
    wgpuRenderPipelineRelease(pipe);
    wgpuShaderModuleRelease(sm);
    wgpuQueueRelease(queue);
    wgpuDeviceRelease(dout.device);
    wgpuAdapterRelease(aout.adapter);
    wgpuInstanceRelease(inst);

    for (int i = 1; i >= 0; --i) {
        xdg_toplevel_destroy(app.win[i].xdg_toplevel);
        xdg_surface_destroy(app.win[i].xdg_surface);
        wl_surface_destroy(app.win[i].wl_surface);
    }
    xdg_wm_base_destroy(app.wm_base);
    wl_compositor_destroy(app.compositor);
    wl_registry_destroy(reg);
    wl_display_disconnect(app.display);
    printf("TWO_WINDOW_WAYLAND_OK\n");
    return 0;
}
