#include "waffle_wgpu_internal.h"

/* ------------------------------------------------------------------------- */
/* Descriptor size estimators                                                */
/* ------------------------------------------------------------------------- */
static size_t estimate_shader_module_bytes(const WGPUShaderModuleDescriptor *desc) {
    size_t total = waffle_wgpu_string_len(desc->label) + 256u;
    if (desc->nextInChain != NULL && desc->nextInChain->sType == WGPUSType_ShaderSourceWGSL) {
        const WGPUShaderSourceWGSL *wgsl = (const WGPUShaderSourceWGSL *)desc->nextInChain;
        total += waffle_wgpu_string_len(wgsl->code);
    }
    return total;
}

static size_t estimate_constants_bytes(size_t count, const WGPUConstantEntry *entries) {
    size_t total = 32u;
    if (entries == NULL) return total;
    for (size_t i = 0u; i < count; ++i) {
        total += waffle_wgpu_string_len(entries[i].key) + 32u;
    }
    return total;
}

static size_t estimate_render_pipeline_bytes(const WGPURenderPipelineDescriptor *desc) {
    size_t total = waffle_wgpu_string_len(desc->label)
        + waffle_wgpu_string_len(desc->vertex.entryPoint)
        + estimate_constants_bytes(desc->vertex.constantCount, desc->vertex.constants)
        + 1024u;
    if (desc->vertex.buffers != NULL) {
        for (size_t i = 0u; i < desc->vertex.bufferCount; ++i) {
            total += 48u + desc->vertex.buffers[i].attributeCount * 32u;
        }
    }
    if (desc->fragment != NULL) {
        total += waffle_wgpu_string_len(desc->fragment->entryPoint)
            + estimate_constants_bytes(desc->fragment->constantCount, desc->fragment->constants)
            + desc->fragment->targetCount * 128u + 256u;
    }
    return total;
}

static size_t estimate_compute_pipeline_bytes(const WGPUComputePipelineDescriptor *desc) {
    return waffle_wgpu_string_len(desc->label)
        + waffle_wgpu_string_len(desc->compute.entryPoint)
        + estimate_constants_bytes(desc->compute.constantCount, desc->compute.constants)
        + 512u;
}

/* ------------------------------------------------------------------------- */
/* ShaderModule                                                              */
/* ------------------------------------------------------------------------- */
WGPUShaderModule wgpuDeviceCreateShaderModule(
    WGPUDevice device,
    WGPUShaderModuleDescriptor const *descriptor
) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUShaderModuleImpl *mod = (struct WGPUShaderModuleImpl *)calloc(1u, sizeof(*mod));
    if (mod == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&mod->header, conn, h, WAFFLE_GPU_OBJECT_SHADER_MODULE, 1u, NULL, NULL);

    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, estimate_shader_module_bytes(descriptor), &writer) != 0) {
        mod->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&mod->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_shader_module(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        mod->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&mod->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return mod;
}

WGPUFuture wgpuShaderModuleGetCompilationInfo(
    WGPUShaderModule shaderModule,
    WGPUCompilationInfoCallbackInfo callbackInfo
) {
    WGPUFuture zero = { 0u };
    if (shaderModule == NULL) return zero;
    WaffleWgpuConnection *conn = shaderModule->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_COMPILATION_INFO, callbackInfo.mode,
        callbackInfo.userdata1, callbackInfo.userdata2
    );
    if (f == NULL) {
        waffle_wgpu_conn_unlock(conn);
        return zero;
    }
    f->cb.compilation_info = callbackInfo.callback;
    uint64_t fid = f->id;
    WGPUFuture out = { fid };
    if (conn->instance_retired) {
        waffle_wgpu_future_cancel_instance_retired(conn, f);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    WaffleWgpuPayloadOp *op = (WaffleWgpuPayloadOp *)calloc(1u, sizeof(*op));
    if (op == NULL) {
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)WGPUCompilationInfoRequestStatus_CallbackCancelled;
        waffle_wgpu_future_settle(conn, fid, &res);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    op->kind = WAFFLE_PAYLOAD_OP_COMPILATION_INFO;
    op->future_id = fid;
    op->target_obj = &shaderModule->header;
    waffle_wgpu_obj_retain_internal(&shaderModule->header);
    waffle_wgpu_payload_enqueue(conn, op);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return out;
}

void wgpuShaderModuleSetLabel(WGPUShaderModule shaderModule, WGPUStringView label) {
    if (shaderModule == NULL) return;
    WaffleWgpuConnection *conn = shaderModule->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_shader_module_set_label(&ctx, shaderModule->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuShaderModuleAddRef(WGPUShaderModule shaderModule) {
    if (shaderModule != NULL) waffle_wgpu_obj_add_ref(&shaderModule->header);
}

void wgpuShaderModuleRelease(WGPUShaderModule shaderModule) {
    if (shaderModule != NULL) waffle_wgpu_obj_release(&shaderModule->header);
}

/* ------------------------------------------------------------------------- */
/* BindGroupLayout, PipelineLayout, BindGroup, Sampler                       */
/* ------------------------------------------------------------------------- */
WGPUBindGroupLayout wgpuDeviceCreateBindGroupLayout(
    WGPUDevice device,
    WGPUBindGroupLayoutDescriptor const *descriptor
) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUBindGroupLayoutImpl *bgl = (struct WGPUBindGroupLayoutImpl *)calloc(1u, sizeof(*bgl));
    if (bgl == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&bgl->header, conn, h, WAFFLE_GPU_OBJECT_BIND_GROUP_LAYOUT, 1u, NULL, NULL);
    size_t reserve = waffle_wgpu_string_len(descriptor->label) + descriptor->entryCount * 128u + 128u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, reserve, &writer) != 0) {
        bgl->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&bgl->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_bind_group_layout(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        bgl->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&bgl->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return bgl;
}

void wgpuBindGroupLayoutSetLabel(WGPUBindGroupLayout bgl, WGPUStringView label) {
    if (bgl == NULL) return;
    WaffleWgpuConnection *conn = bgl->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_bind_group_layout_set_label(&ctx, bgl->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuBindGroupLayoutAddRef(WGPUBindGroupLayout bgl) {
    if (bgl != NULL) waffle_wgpu_obj_add_ref(&bgl->header);
}

void wgpuBindGroupLayoutRelease(WGPUBindGroupLayout bgl) {
    if (bgl != NULL) waffle_wgpu_obj_release(&bgl->header);
}

WGPUPipelineLayout wgpuDeviceCreatePipelineLayout(
    WGPUDevice device,
    WGPUPipelineLayoutDescriptor const *descriptor
) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUPipelineLayoutImpl *pl = (struct WGPUPipelineLayoutImpl *)calloc(1u, sizeof(*pl));
    if (pl == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&pl->header, conn, h, WAFFLE_GPU_OBJECT_PIPELINE_LAYOUT, 1u, NULL, NULL);
    size_t reserve = waffle_wgpu_string_len(descriptor->label) + descriptor->bindGroupLayoutCount * 8u + 128u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, reserve, &writer) != 0) {
        pl->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&pl->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_pipeline_layout(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        pl->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&pl->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return pl;
}

void wgpuPipelineLayoutSetLabel(WGPUPipelineLayout pl, WGPUStringView label) {
    if (pl == NULL) return;
    WaffleWgpuConnection *conn = pl->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_pipeline_layout_set_label(&ctx, pl->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuPipelineLayoutAddRef(WGPUPipelineLayout pl) {
    if (pl != NULL) waffle_wgpu_obj_add_ref(&pl->header);
}

void wgpuPipelineLayoutRelease(WGPUPipelineLayout pl) {
    if (pl != NULL) waffle_wgpu_obj_release(&pl->header);
}

WGPUBindGroup wgpuDeviceCreateBindGroup(
    WGPUDevice device,
    WGPUBindGroupDescriptor const *descriptor
) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUBindGroupImpl *bg = (struct WGPUBindGroupImpl *)calloc(1u, sizeof(*bg));
    if (bg == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&bg->header, conn, h, WAFFLE_GPU_OBJECT_BIND_GROUP, 1u, NULL, NULL);
    size_t reserve = waffle_wgpu_string_len(descriptor->label) + descriptor->entryCount * 64u + 128u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, reserve, &writer) != 0) {
        bg->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&bg->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_bind_group(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        bg->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&bg->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return bg;
}

void wgpuBindGroupSetLabel(WGPUBindGroup bg, WGPUStringView label) {
    if (bg == NULL) return;
    WaffleWgpuConnection *conn = bg->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_bind_group_set_label(&ctx, bg->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuBindGroupAddRef(WGPUBindGroup bg) {
    if (bg != NULL) waffle_wgpu_obj_add_ref(&bg->header);
}

void wgpuBindGroupRelease(WGPUBindGroup bg) {
    if (bg != NULL) waffle_wgpu_obj_release(&bg->header);
}

WGPUSampler wgpuDeviceCreateSampler(WGPUDevice device, WGPUSamplerDescriptor const *descriptor) {
    if (device == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUSamplerImpl *samp = (struct WGPUSamplerImpl *)calloc(1u, sizeof(*samp));
    if (samp == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&samp->header, conn, h, WAFFLE_GPU_OBJECT_SAMPLER, 1u, NULL, NULL);
    size_t reserve = ((descriptor != NULL) ? waffle_wgpu_string_len(descriptor->label) : 0u) + 160u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, reserve, &writer) != 0) {
        samp->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&samp->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_sampler(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        samp->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&samp->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return samp;
}

void wgpuSamplerSetLabel(WGPUSampler samp, WGPUStringView label) {
    if (samp == NULL) return;
    WaffleWgpuConnection *conn = samp->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_sampler_set_label(&ctx, samp->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuSamplerAddRef(WGPUSampler samp) {
    if (samp != NULL) waffle_wgpu_obj_add_ref(&samp->header);
}

void wgpuSamplerRelease(WGPUSampler samp) {
    if (samp != NULL) waffle_wgpu_obj_release(&samp->header);
}

/* ------------------------------------------------------------------------- */
/* Texture & TextureView                                                     */
/* ------------------------------------------------------------------------- */
static WGPUTextureViewDimension default_binding_view_dim(WGPUTextureDimension dim, uint32_t depth) {
    if (dim == WGPUTextureDimension_1D) return WGPUTextureViewDimension_1D;
    if (dim == WGPUTextureDimension_3D) return WGPUTextureViewDimension_3D;
    return (depth > 1u) ? WGPUTextureViewDimension_2DArray : WGPUTextureViewDimension_2D;
}

WGPUTexture wgpuDeviceCreateTexture(WGPUDevice device, WGPUTextureDescriptor const *descriptor) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUTextureImpl *tex = (struct WGPUTextureImpl *)calloc(1u, sizeof(*tex));
    if (tex == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&tex->header, conn, h, WAFFLE_GPU_OBJECT_TEXTURE, 1u, NULL, NULL);
    tex->width = descriptor->size.width;
    tex->height = descriptor->size.height;
    tex->depth_or_array_layers = descriptor->size.depthOrArrayLayers;
    tex->mip_level_count = descriptor->mipLevelCount;
    tex->sample_count = descriptor->sampleCount;
    tex->dimension = (descriptor->dimension == WGPUTextureDimension_Undefined)
        ? WGPUTextureDimension_2D
        : descriptor->dimension;
    tex->format = descriptor->format;
    tex->usage = descriptor->usage;
    tex->binding_view_dimension = default_binding_view_dim(tex->dimension, tex->depth_or_array_layers);

    size_t reserve = waffle_wgpu_string_len(descriptor->label) + descriptor->viewFormatCount * 4u + 192u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, reserve, &writer) != 0) {
        tex->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&tex->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_texture(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        tex->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&tex->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return tex;
}

WGPUTextureView wgpuTextureCreateView(
    WGPUTexture texture,
    WGPUTextureViewDescriptor const *descriptor
) {
    if (texture == NULL) return NULL;
    WaffleWgpuConnection *conn = texture->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUTextureViewImpl *view = (struct WGPUTextureViewImpl *)calloc(1u, sizeof(*view));
    if (view == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&view->header, conn, h, WAFFLE_GPU_OBJECT_TEXTURE_VIEW, 1u, NULL, NULL);
    size_t reserve = ((descriptor != NULL) ? waffle_wgpu_string_len(descriptor->label) : 0u) + 160u;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, reserve, &writer) != 0) {
        view->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&view->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_texture_create_view(&ctx, h, texture->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        view->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&view->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return view;
}

void wgpuTextureDestroy(WGPUTexture texture) {
    if (texture == NULL) return;
    WaffleWgpuConnection *conn = texture->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_texture_destroy(&ctx, texture->header.handle);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

uint32_t wgpuTextureGetWidth(WGPUTexture texture) { return (texture != NULL) ? texture->width : 0u; }
uint32_t wgpuTextureGetHeight(WGPUTexture texture) { return (texture != NULL) ? texture->height : 0u; }
uint32_t wgpuTextureGetDepthOrArrayLayers(WGPUTexture texture) { return (texture != NULL) ? texture->depth_or_array_layers : 0u; }
uint32_t wgpuTextureGetMipLevelCount(WGPUTexture texture) { return (texture != NULL) ? texture->mip_level_count : 0u; }
uint32_t wgpuTextureGetSampleCount(WGPUTexture texture) { return (texture != NULL) ? texture->sample_count : 0u; }
WGPUTextureDimension wgpuTextureGetDimension(WGPUTexture texture) { return (texture != NULL) ? texture->dimension : WGPUTextureDimension_Undefined; }
WGPUTextureFormat wgpuTextureGetFormat(WGPUTexture texture) { return (texture != NULL) ? texture->format : WGPUTextureFormat_Undefined; }
WGPUTextureUsage wgpuTextureGetUsage(WGPUTexture texture) { return (texture != NULL) ? texture->usage : WGPUTextureUsage_None; }
WGPUTextureViewDimension wgpuTextureGetTextureBindingViewDimension(WGPUTexture texture) {
    return (texture != NULL) ? texture->binding_view_dimension : WGPUTextureViewDimension_Undefined;
}

void wgpuTextureSetLabel(WGPUTexture texture, WGPUStringView label) {
    if (texture == NULL) return;
    WaffleWgpuConnection *conn = texture->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_texture_set_label(&ctx, texture->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuTextureAddRef(WGPUTexture texture) {
    if (texture != NULL) waffle_wgpu_obj_add_ref(&texture->header);
}

void wgpuTextureRelease(WGPUTexture texture) {
    if (texture != NULL) waffle_wgpu_obj_release(&texture->header);
}

void wgpuTextureViewSetLabel(WGPUTextureView view, WGPUStringView label) {
    if (view == NULL) return;
    WaffleWgpuConnection *conn = view->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_texture_view_set_label(&ctx, view->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuTextureViewAddRef(WGPUTextureView view) {
    if (view != NULL) waffle_wgpu_obj_add_ref(&view->header);
}

void wgpuTextureViewRelease(WGPUTextureView view) {
    if (view != NULL) waffle_wgpu_obj_release(&view->header);
}

/* ------------------------------------------------------------------------- */
/* RenderPipeline & ComputePipeline                                          */
/* ------------------------------------------------------------------------- */
static void settle_pipeline_async_failure(
    WaffleWgpuConnection *conn,
    uint64_t fid,
    WGPUCreatePipelineAsyncStatus status,
    const char *msg
) {
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)status;
    res.object = NULL;
    res.message = waffle_wgpu_dup_cstr(msg, &res.message_len);
    waffle_wgpu_future_settle(conn, fid, &res);
}

WGPURenderPipeline wgpuDeviceCreateRenderPipeline(
    WGPUDevice device,
    WGPURenderPipelineDescriptor const *descriptor
) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPURenderPipelineImpl *pipe = (struct WGPURenderPipelineImpl *)calloc(1u, sizeof(*pipe));
    if (pipe == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&pipe->header, conn, h, WAFFLE_GPU_OBJECT_RENDER_PIPELINE, 1u, NULL, NULL);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, estimate_render_pipeline_bytes(descriptor), &writer) != 0) {
        pipe->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&pipe->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_render_pipeline(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        pipe->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&pipe->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    conn->sync_pipeline_create_pending = 1u;
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return pipe;
}

static void async_pipe_add_dep(WaffleWgpuPendingAsyncPipeline *op, WaffleWgpuObjectHeader *hdr) {
    if (op == NULL || hdr == NULL) return;
    for (size_t i = 0u; i < op->dep_count; ++i) {
        if (op->deps[i] == hdr) return;
    }
    if (op->dep_count >= WAFFLE_WGPU_ASYNC_PIPE_MAX_DEPS) return;
    waffle_wgpu_obj_retain_internal(hdr);
    op->deps[op->dep_count++] = hdr;
}

WGPUFuture wgpuDeviceCreateRenderPipelineAsync(
    WGPUDevice device,
    WGPURenderPipelineDescriptor const *descriptor,
    WGPUCreateRenderPipelineAsyncCallbackInfo callbackInfo
) {
    WGPUFuture zero = { 0u };
    if (device == NULL) return zero;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_CREATE_RENDER_PIPELINE, callbackInfo.mode,
        callbackInfo.userdata1, callbackInfo.userdata2
    );
    if (f == NULL) {
        waffle_wgpu_conn_unlock(conn);
        return zero;
    }
    f->cb.create_render_pipeline = callbackInfo.callback;
    uint64_t fid = f->id;
    WGPUFuture out = { fid };
    if (conn->instance_retired) {
        waffle_wgpu_future_cancel_instance_retired(conn, f);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    if (descriptor == NULL) {
        settle_pipeline_async_failure(
            conn, fid, WGPUCreatePipelineAsyncStatus_ValidationError, "RenderPipeline descriptor is NULL"
        );
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    struct WGPURenderPipelineImpl *pipe = (h.id != 0u)
        ? (struct WGPURenderPipelineImpl *)calloc(1u, sizeof(*pipe))
        : NULL;
    WaffleWgpuPendingAsyncPipeline *op = (pipe != NULL)
        ? (WaffleWgpuPendingAsyncPipeline *)calloc(1u, sizeof(*op))
        : NULL;
    size_t reserve = estimate_render_pipeline_bytes(descriptor) + 128u;
    uint8_t *buf = (op != NULL) ? (uint8_t *)malloc(reserve) : NULL;
    if (pipe == NULL || op == NULL || buf == NULL) {
        free(buf);
        free(op);
        free(pipe);
        if (h.id != 0u) waffle_wgpu_handle_reclaim_unpublished(conn, h);
        WGPUCreatePipelineAsyncStatus st = conn->closed
            ? WGPUCreatePipelineAsyncStatus_CallbackCancelled
            : WGPUCreatePipelineAsyncStatus_InternalError;
        settle_pipeline_async_failure(conn, fid, st, "Failed to allocate render pipeline async request");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    waffle_wgpu_obj_init(&pipe->header, conn, h, WAFFLE_GPU_OBJECT_RENDER_PIPELINE, 0u, NULL, NULL);

    /* Wrap pipeline creation in PushErrorScope(Validation) + Create + PopErrorScope(token)
       serialized through conn->async_pipe_head so token-0 lowering CALL_EXCEPTIONs attribute
       deterministically without blaming concurrent creates. */
    WaffleGpuWriter writer = { buf, reserve, 0u, 0 };
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_push_error_scope(&ctx, device->header.handle, WGPUErrorFilter_Validation);
    waffle_gpu_encode_call_device_create_render_pipeline(&ctx, h, device->header.handle, descriptor);
    if (writer.error) {
        free(buf);
        free(op);
        waffle_wgpu_obj_release_locked(&pipe->header);
        settle_pipeline_async_failure(
            conn, fid, WGPUCreatePipelineAsyncStatus_InternalError, "Failed to encode render pipeline async"
        );
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    op->wire_kind = WAFFLE_WIRE_OP_CREATE_RENDER_PIPELINE_ASYNC;
    op->create_opcode = WAFFLE_GPU_OP_DEVICE_CREATE_RENDER_PIPELINE;
    op->future_id = fid;
    op->device_handle = device->header.handle;
    op->target_obj = &pipe->header;
    op->encoded_bytes = buf;
    op->encoded_len = writer.offset;
    async_pipe_add_dep(op, &device->header);
    if (descriptor->layout != NULL) async_pipe_add_dep(op, &descriptor->layout->header);
    if (descriptor->vertex.module != NULL) async_pipe_add_dep(op, &descriptor->vertex.module->header);
    if (descriptor->fragment != NULL && descriptor->fragment->module != NULL) {
        async_pipe_add_dep(op, &descriptor->fragment->module->header);
    }

    waffle_wgpu_async_pipe_enqueue(conn, op);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return out;
}

WGPUBindGroupLayout wgpuRenderPipelineGetBindGroupLayout(
    WGPURenderPipeline renderPipeline,
    uint32_t groupIndex
) {
    if (renderPipeline == NULL) return NULL;
    WaffleWgpuConnection *conn = renderPipeline->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUBindGroupLayoutImpl *bgl = (struct WGPUBindGroupLayoutImpl *)calloc(1u, sizeof(*bgl));
    if (bgl == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&bgl->header, conn, h, WAFFLE_GPU_OBJECT_BIND_GROUP_LAYOUT, 1u, NULL, NULL);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) != 0) {
        bgl->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&bgl->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_render_pipeline_get_bind_group_layout(&ctx, h, renderPipeline->header.handle, groupIndex);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        bgl->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&bgl->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return bgl;
}

void wgpuRenderPipelineSetLabel(WGPURenderPipeline pipe, WGPUStringView label) {
    if (pipe == NULL) return;
    WaffleWgpuConnection *conn = pipe->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_render_pipeline_set_label(&ctx, pipe->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuRenderPipelineAddRef(WGPURenderPipeline pipe) {
    if (pipe != NULL) waffle_wgpu_obj_add_ref(&pipe->header);
}

void wgpuRenderPipelineRelease(WGPURenderPipeline pipe) {
    if (pipe != NULL) waffle_wgpu_obj_release(&pipe->header);
}

WGPUComputePipeline wgpuDeviceCreateComputePipeline(
    WGPUDevice device,
    WGPUComputePipelineDescriptor const *descriptor
) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUComputePipelineImpl *pipe = (struct WGPUComputePipelineImpl *)calloc(1u, sizeof(*pipe));
    if (pipe == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&pipe->header, conn, h, WAFFLE_GPU_OBJECT_COMPUTE_PIPELINE, 1u, NULL, NULL);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, estimate_compute_pipeline_bytes(descriptor), &writer) != 0) {
        pipe->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&pipe->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_compute_pipeline(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        pipe->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&pipe->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    conn->sync_pipeline_create_pending = 1u;
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return pipe;
}

WGPUFuture wgpuDeviceCreateComputePipelineAsync(
    WGPUDevice device,
    WGPUComputePipelineDescriptor const *descriptor,
    WGPUCreateComputePipelineAsyncCallbackInfo callbackInfo
) {
    WGPUFuture zero = { 0u };
    if (device == NULL) return zero;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_CREATE_COMPUTE_PIPELINE, callbackInfo.mode,
        callbackInfo.userdata1, callbackInfo.userdata2
    );
    if (f == NULL) {
        waffle_wgpu_conn_unlock(conn);
        return zero;
    }
    f->cb.create_compute_pipeline = callbackInfo.callback;
    uint64_t fid = f->id;
    WGPUFuture out = { fid };
    if (conn->instance_retired) {
        waffle_wgpu_future_cancel_instance_retired(conn, f);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    if (descriptor == NULL) {
        settle_pipeline_async_failure(
            conn, fid, WGPUCreatePipelineAsyncStatus_ValidationError, "ComputePipeline descriptor is NULL"
        );
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    struct WGPUComputePipelineImpl *pipe = (h.id != 0u)
        ? (struct WGPUComputePipelineImpl *)calloc(1u, sizeof(*pipe))
        : NULL;
    WaffleWgpuPendingAsyncPipeline *op = (pipe != NULL)
        ? (WaffleWgpuPendingAsyncPipeline *)calloc(1u, sizeof(*op))
        : NULL;
    size_t reserve = estimate_compute_pipeline_bytes(descriptor) + 128u;
    uint8_t *buf = (op != NULL) ? (uint8_t *)malloc(reserve) : NULL;
    if (pipe == NULL || op == NULL || buf == NULL) {
        free(buf);
        free(op);
        free(pipe);
        if (h.id != 0u) waffle_wgpu_handle_reclaim_unpublished(conn, h);
        WGPUCreatePipelineAsyncStatus st = conn->closed
            ? WGPUCreatePipelineAsyncStatus_CallbackCancelled
            : WGPUCreatePipelineAsyncStatus_InternalError;
        settle_pipeline_async_failure(conn, fid, st, "Failed to allocate compute pipeline async request");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    waffle_wgpu_obj_init(&pipe->header, conn, h, WAFFLE_GPU_OBJECT_COMPUTE_PIPELINE, 0u, NULL, NULL);

    WaffleGpuWriter writer = { buf, reserve, 0u, 0 };
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_push_error_scope(&ctx, device->header.handle, WGPUErrorFilter_Validation);
    waffle_gpu_encode_call_device_create_compute_pipeline(&ctx, h, device->header.handle, descriptor);
    if (writer.error) {
        free(buf);
        free(op);
        waffle_wgpu_obj_release_locked(&pipe->header);
        settle_pipeline_async_failure(
            conn, fid, WGPUCreatePipelineAsyncStatus_InternalError, "Failed to encode compute pipeline async"
        );
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    op->wire_kind = WAFFLE_WIRE_OP_CREATE_COMPUTE_PIPELINE_ASYNC;
    op->create_opcode = WAFFLE_GPU_OP_DEVICE_CREATE_COMPUTE_PIPELINE;
    op->future_id = fid;
    op->device_handle = device->header.handle;
    op->target_obj = &pipe->header;
    op->encoded_bytes = buf;
    op->encoded_len = writer.offset;
    async_pipe_add_dep(op, &device->header);
    if (descriptor->layout != NULL) async_pipe_add_dep(op, &descriptor->layout->header);
    if (descriptor->compute.module != NULL) async_pipe_add_dep(op, &descriptor->compute.module->header);

    waffle_wgpu_async_pipe_enqueue(conn, op);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return out;
}

WGPUBindGroupLayout wgpuComputePipelineGetBindGroupLayout(
    WGPUComputePipeline computePipeline,
    uint32_t groupIndex
) {
    if (computePipeline == NULL) return NULL;
    WaffleWgpuConnection *conn = computePipeline->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUBindGroupLayoutImpl *bgl = (struct WGPUBindGroupLayoutImpl *)calloc(1u, sizeof(*bgl));
    if (bgl == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&bgl->header, conn, h, WAFFLE_GPU_OBJECT_BIND_GROUP_LAYOUT, 1u, NULL, NULL);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) != 0) {
        bgl->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&bgl->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_compute_pipeline_get_bind_group_layout(&ctx, h, computePipeline->header.handle, groupIndex);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        bgl->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&bgl->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return bgl;
}

void wgpuComputePipelineSetLabel(WGPUComputePipeline pipe, WGPUStringView label) {
    if (pipe == NULL) return;
    WaffleWgpuConnection *conn = pipe->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_compute_pipeline_set_label(&ctx, pipe->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuComputePipelineAddRef(WGPUComputePipeline pipe) {
    if (pipe != NULL) waffle_wgpu_obj_add_ref(&pipe->header);
}

void wgpuComputePipelineRelease(WGPUComputePipeline pipe) {
    if (pipe != NULL) waffle_wgpu_obj_release(&pipe->header);
}

/* ------------------------------------------------------------------------- */
/* QuerySet, CommandBuffer, RenderBundle, ExternalTexture                    */
/* ------------------------------------------------------------------------- */
WGPUQuerySet wgpuDeviceCreateQuerySet(WGPUDevice device, WGPUQuerySetDescriptor const *descriptor) {
    if (device == NULL || descriptor == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUQuerySetImpl *qs = (struct WGPUQuerySetImpl *)calloc(1u, sizeof(*qs));
    if (qs == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&qs->header, conn, h, WAFFLE_GPU_OBJECT_QUERY_SET, 1u, NULL, NULL);
    qs->type = descriptor->type;
    qs->count = descriptor->count;
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(descriptor->label) + 128u, &writer) != 0) {
        qs->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&qs->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_create_query_set(&ctx, h, device->header.handle, descriptor);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        qs->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&qs->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return qs;
}

void wgpuQuerySetDestroy(WGPUQuerySet querySet) {
    if (querySet == NULL) return;
    WaffleWgpuConnection *conn = querySet->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_query_set_destroy(&ctx, querySet->header.handle);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

WGPUQueryType wgpuQuerySetGetType(WGPUQuerySet querySet) {
    return (querySet != NULL) ? querySet->type : (WGPUQueryType)0;
}

uint32_t wgpuQuerySetGetCount(WGPUQuerySet querySet) {
    return (querySet != NULL) ? querySet->count : 0u;
}

void wgpuQuerySetSetLabel(WGPUQuerySet querySet, WGPUStringView label) {
    if (querySet == NULL) return;
    WaffleWgpuConnection *conn = querySet->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_query_set_set_label(&ctx, querySet->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuQuerySetAddRef(WGPUQuerySet querySet) {
    if (querySet != NULL) waffle_wgpu_obj_add_ref(&querySet->header);
}

void wgpuQuerySetRelease(WGPUQuerySet querySet) {
    if (querySet != NULL) waffle_wgpu_obj_release(&querySet->header);
}

void wgpuCommandBufferSetLabel(WGPUCommandBuffer cb, WGPUStringView label) {
    if (cb == NULL) return;
    WaffleWgpuConnection *conn = cb->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_command_buffer_set_label(&ctx, cb->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuCommandBufferAddRef(WGPUCommandBuffer cb) {
    if (cb != NULL) waffle_wgpu_obj_add_ref(&cb->header);
}

void wgpuCommandBufferRelease(WGPUCommandBuffer cb) {
    if (cb != NULL) waffle_wgpu_obj_release(&cb->header);
}

void wgpuRenderBundleSetLabel(WGPURenderBundle rb, WGPUStringView label) {
    if (rb == NULL) return;
    WaffleWgpuConnection *conn = rb->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_render_bundle_set_label(&ctx, rb->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuRenderBundleAddRef(WGPURenderBundle rb) {
    if (rb != NULL) waffle_wgpu_obj_add_ref(&rb->header);
}

void wgpuRenderBundleRelease(WGPURenderBundle rb) {
    if (rb != NULL) waffle_wgpu_obj_release(&rb->header);
}

void wgpuExternalTextureSetLabel(WGPUExternalTexture ext, WGPUStringView label) {
    (void)ext;
    (void)label;
}

void wgpuExternalTextureAddRef(WGPUExternalTexture ext) { (void)ext; }
void wgpuExternalTextureRelease(WGPUExternalTexture ext) { (void)ext; }
