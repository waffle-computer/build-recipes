#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <wayland-client.h>
#include "xdg-shell-client-protocol.h"
#include <webgpu/webgpu.h>
#include "waffle_webgpu_wayland.h"
#include "wgpu_demo_surface.h"

#define WL_CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "WAYLAND_DEMO_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

enum {
    DEMO_INITIAL_WIDTH = 128u,
    DEMO_INITIAL_HEIGHT = 128u
};

static const char k_wayland_triangle_wgsl[] =
    "@group(0) @binding(0) var<uniform> color: vec4f;\n"
    "@vertex fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {\n"
    "  var pos = array<vec2f, 3>(\n"
    "    vec2f(0.0, 0.8),\n"
    "    vec2f(-0.8, -0.8),\n"
    "    vec2f(0.8, -0.8)\n"
    "  );\n"
    "  return vec4f(pos[vid], 0.0, 1.0);\n"
    "}\n"
    "@fragment fn fs() -> @location(0) vec4f {\n"
    "  return color;\n"
    "}\n";

typedef struct { WGPURequestAdapterStatus status; WGPUAdapter adapter; } AdapterOut;
typedef struct { WGPURequestDeviceStatus status; WGPUDevice device; } DeviceOut;

typedef struct AppState {
    struct wl_display *display;
    struct wl_compositor *compositor;
    struct xdg_wm_base *wm_base;
    struct wl_surface *wl_surface;
    struct xdg_surface *xdg_surface;
    struct xdg_toplevel *xdg_toplevel;
    uint32_t width;
    uint32_t height;
    uint32_t pending_w;
    uint32_t pending_h;
    int configured;
    int resized;
    int closed;
} AppState;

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
    WL_CHECK(ws == WGPUWaitStatus_Success && wi.completed, "wait_future");
}

static void reg_global(void *data, struct wl_registry *reg, uint32_t name, const char *iface, uint32_t ver) {
    AppState *app = (AppState *)data;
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
    AppState *app = (AppState *)data;
    app->pending_w = (w > 0) ? (uint32_t)w : 0u;
    app->pending_h = (h > 0) ? (uint32_t)h : 0u;
}

static void toplevel_close(void *data, struct xdg_toplevel *tl) {
    (void)tl;
    ((AppState *)data)->closed = 1;
}

static const struct xdg_toplevel_listener k_toplevel_listener = {
    .configure = toplevel_configure,
    .close = toplevel_close,
};

static void xdg_surface_configure(void *data, struct xdg_surface *xs, uint32_t serial) {
    AppState *app = (AppState *)data;
    xdg_surface_ack_configure(xs, serial);
    /* Initial 0x0 configure keeps client requested initial dimensions. */
    uint32_t next_w = (app->pending_w > 0u) ? app->pending_w : app->width;
    uint32_t next_h = (app->pending_h > 0u) ? app->pending_h : app->height;
    if (app->configured && (next_w != app->width || next_h != app->height)) {
        app->resized = 1;
    }
    app->width = next_w;
    app->height = next_h;
    app->configured = 1;
}

static const struct xdg_surface_listener k_xdg_surface_listener = {
    .configure = xdg_surface_configure,
};

static WGPUSurface bind_surface(WGPUInstance inst, AppState *app) {
    WGPUSurfaceSourceWaylandSurface wl_src = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
    wl_src.display = app->display;
    wl_src.surface = app->wl_surface;
    WGPUSurfaceDescriptor sdesc = WGPU_SURFACE_DESCRIPTOR_INIT;
    sdesc.nextInChain = &wl_src.chain;
    WGPUSurface surface = wgpuInstanceCreateSurface(inst, &sdesc);
    WL_CHECK(surface != NULL, "wgpuInstanceCreateSurface(Wayland) failed");
    return surface;
}

static WGPUSurface configure_surface(
    WGPUSurface surface,
    WGPUDevice dev,
    const AppState *app,
    WGPUTextureFormat format
) {
    WGPUSurfaceConfiguration cfg = WGPU_SURFACE_CONFIGURATION_INIT;
    cfg.device = dev;
    cfg.format = format;
    cfg.usage = WGPUTextureUsage_RenderAttachment;
    cfg.width = app->width;
    cfg.height = app->height;
    cfg.alphaMode = WGPUCompositeAlphaMode_Opaque;
    cfg.presentMode = WGPUPresentMode_Fifo;
    wgpuSurfaceConfigure(surface, &cfg);
    return surface;
}

static void render_and_present_frame(
    WGPUDevice dev,
    WGPUQueue queue,
    WGPURenderPipeline pipe,
    WGPUBindGroup bg,
    WGPUBuffer color_buf,
    WGPUSurface surface,
    const float rgba[4]
) {
    wgpuQueueWriteBuffer(queue, color_buf, 0u, rgba, sizeof(float) * 4u);
    WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
    wgpuSurfaceGetCurrentTexture(surface, &st);
    WL_CHECK(
        st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.texture != NULL,
        "wgpuSurfaceGetCurrentTexture failed"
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

    WL_CHECK(wgpuSurfacePresent(surface) == WGPUStatus_Success, "wgpuSurfacePresent failed");
}

int main(void) {
    waffle_wgpu_wayland_init();

    AppState app;
    memset(&app, 0, sizeof(app));
    app.width = DEMO_INITIAL_WIDTH;
    app.height = DEMO_INITIAL_HEIGHT;
    app.display = wl_display_connect(NULL);
    WL_CHECK(app.display != NULL, "wl_display_connect failed");

    struct wl_registry *reg = wl_display_get_registry(app.display);
    wl_registry_add_listener(reg, &k_reg_listener, &app);
    WL_CHECK(wl_display_roundtrip(app.display) >= 0, "initial roundtrip");
    WL_CHECK(app.compositor != NULL && app.wm_base != NULL, "missing wl_compositor or xdg_wm_base");
    xdg_wm_base_add_listener(app.wm_base, &k_wm_base_listener, &app);

    app.wl_surface = wl_compositor_create_surface(app.compositor);
    app.xdg_surface = xdg_wm_base_get_xdg_surface(app.wm_base, app.wl_surface);
    xdg_surface_add_listener(app.xdg_surface, &k_xdg_surface_listener, &app);
    app.xdg_toplevel = xdg_surface_get_toplevel(app.xdg_surface);
    xdg_toplevel_add_listener(app.xdg_toplevel, &k_toplevel_listener, &app);
    xdg_toplevel_set_title(app.xdg_toplevel, "Waffle C WebGPU Triangle");
    wl_surface_commit(app.wl_surface);

    while (!app.configured && !app.closed) {
        WL_CHECK(wl_display_dispatch(app.display) >= 0, "dispatch initial configure");
    }
    WL_CHECK(app.configured && !app.closed, "never received initial configure");

    WGPUInstanceFeatureName feat = WGPUInstanceFeatureName_TimedWaitAny;
    WGPUInstanceLimits ilim = WGPU_INSTANCE_LIMITS_INIT;
    ilim.timedWaitAnyMaxCount = 16u;
    WGPUInstanceDescriptor idesc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    idesc.requiredFeatureCount = 1u;
    idesc.requiredFeatures = &feat;
    idesc.requiredLimits = &ilim;
    WGPUInstance inst = wgpuCreateInstance(&idesc);
    WL_CHECK(inst != NULL, "createInstance");

    AdapterOut aout = { WGPURequestAdapterStatus_Error, NULL };
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_WaitAnyOnly;
    acb.callback = on_adapter;
    acb.userdata1 = &aout;
    wait_future(inst, wgpuInstanceRequestAdapter(inst, NULL, acb));
    WL_CHECK(aout.status == WGPURequestAdapterStatus_Success && aout.adapter != NULL, "adapter");

    DeviceOut dout = { WGPURequestDeviceStatus_Error, NULL };
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_WaitAnyOnly;
    dcb.callback = on_device;
    dcb.userdata1 = &dout;
    wait_future(inst, wgpuAdapterRequestDevice(aout.adapter, NULL, dcb));
    WL_CHECK(dout.status == WGPURequestDeviceStatus_Success && dout.device != NULL, "device");
    WGPUQueue queue = wgpuDeviceGetQueue(dout.device);

    WGPUShaderSourceWGSL wgsl = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl.code = (WGPUStringView){ k_wayland_triangle_wgsl, WGPU_STRLEN };
    WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    smd.nextInChain = &wgsl.chain;
    WGPUShaderModule sm = wgpuDeviceCreateShaderModule(dout.device, &smd);

    WGPUSurface surface = bind_surface(inst, &app);
    const WGPUTextureFormat format = wgpu_demo_preferred_format(surface, aout.adapter);
    WL_CHECK(format != WGPUTextureFormat_Undefined, "surface capabilities");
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

    /* Frame 1 at initial dimensions (after 0x0 initial configure): bright green triangle. */
    configure_surface(surface, dout.device, &app, format);
    const float green[4] = { 0.0f, 1.0f, 0.0f, 1.0f };
    render_and_present_frame(dout.device, queue, pipe, bg, color_buf, surface, green);
    printf("WAYLAND_FRAME 1 %ux%u\n", app.width, app.height);
    fflush(stdout);

    /* Wait for live resize configure from compositor. */
    while (!app.resized && !app.closed) {
        WL_CHECK(wl_display_dispatch(app.display) >= 0, "dispatch resize");
    }
    WL_CHECK(app.resized && !app.closed, "expected live resize before close");

    /* Verify old binding was revoked for Resized, then retire and rebind at new dimensions! */
    (void)wl_display_roundtrip(app.display);
    WaffleWgpuWaylandRevokeReason reason = waffle_wgpu_surface_wayland_revoke_reason(surface);
    WL_CHECK(reason == WAFFLE_WGPU_WAYLAND_REVOKE_RESIZED, "expected Resized revoke reason on old surface");

    wgpuSurfaceUnconfigure(surface);
    wgpuSurfaceRelease(surface);
    surface = configure_surface(bind_surface(inst, &app), dout.device, &app, format);

    /* Frame 2 at resized dimensions: bright orange triangle. */
    const float orange[4] = { 1.0f, 0.5f, 0.0f, 1.0f };
    render_and_present_frame(dout.device, queue, pipe, bg, color_buf, surface, orange);
    printf("WAYLAND_FRAME 2 %ux%u\n", app.width, app.height);
    fflush(stdout);

    /* Wait for compositor close event. */
    while (!app.closed) {
        WL_CHECK(wl_display_dispatch(app.display) >= 0, "dispatch close");
    }

    wgpuSurfaceUnconfigure(surface);
    wgpuSurfaceRelease(surface);
    wgpuBindGroupRelease(bg);
    wgpuBindGroupLayoutRelease(bgl);
    wgpuBufferRelease(color_buf);
    wgpuRenderPipelineRelease(pipe);
    wgpuShaderModuleRelease(sm);
    wgpuQueueRelease(queue);
    wgpuDeviceRelease(dout.device);
    wgpuAdapterRelease(aout.adapter);
    wgpuInstanceRelease(inst);

    xdg_toplevel_destroy(app.xdg_toplevel);
    xdg_surface_destroy(app.xdg_surface);
    wl_surface_destroy(app.wl_surface);
    xdg_wm_base_destroy(app.wm_base);
    wl_compositor_destroy(app.compositor);
    wl_registry_destroy(reg);
    wl_display_disconnect(app.display);
    printf("WAYLAND_DEMO_OK\n");
    return 0;
}
