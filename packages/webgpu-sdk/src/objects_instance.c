#include "waffle_wgpu_internal.h"

/* ------------------------------------------------------------------------- */
/* Instance features, limits, creation & teardown                            */
/* ------------------------------------------------------------------------- */
void wgpuGetInstanceFeatures(WGPUSupportedInstanceFeatures *features) {
    if (features == NULL) return;
    WGPUInstanceFeatureName *arr = (WGPUInstanceFeatureName *)malloc(sizeof(WGPUInstanceFeatureName));
    if (arr == NULL) {
        features->featureCount = 0u;
        features->features = NULL;
        return;
    }
    arr[0] = WGPUInstanceFeatureName_TimedWaitAny;
    features->featureCount = 1u;
    features->features = arr;
}

void wgpuSupportedInstanceFeaturesFreeMembers(WGPUSupportedInstanceFeatures supportedInstanceFeatures) {
    free((void *)supportedInstanceFeatures.features);
}

WGPUBool wgpuHasInstanceFeature(WGPUInstanceFeatureName feature) {
    return (feature == WGPUInstanceFeatureName_TimedWaitAny) ? WGPU_TRUE : WGPU_FALSE;
}

WGPUStatus wgpuGetInstanceLimits(WGPUInstanceLimits *limits) {
    if (limits == NULL || limits->nextInChain != NULL) return WGPUStatus_Error;
    limits->timedWaitAnyMaxCount = WAFFLE_WGPU_TIMED_WAIT_ANY_MAX_COUNT;
    return WGPUStatus_Success;
}

WGPUProc wgpuGetProcAddress(WGPUStringView procName) {
    (void)procName;
    return NULL;
}

static void instance_on_last_ext_ref(WaffleWgpuObjectHeader *hdr) {
    /* Retire the root instance and cancel undeliverable WaitAny/ProcessEvents futures
       while preserving already handed-out live child objects. */
    if (hdr->conn == NULL) return;
    hdr->conn->instance_retired = 1u;
    waffle_wgpu_futures_retire_on_instance_drop(hdr->conn);
}

static void instance_destroy_obj(WaffleWgpuObjectHeader *hdr) {
    if (hdr->conn != NULL) {
        hdr->conn->instance_retired = 1u;
    }
}

WGPUInstance wgpuCreateInstance(WGPUInstanceDescriptor const *descriptor) {
    uint8_t timed_enabled = 0u;
    size_t timed_max = 0u;

    if (descriptor != NULL) {
        if (descriptor->requiredFeatureCount > 0u && descriptor->requiredFeatures == NULL) {
            return NULL;
        }
        for (size_t i = 0u; i < descriptor->requiredFeatureCount; ++i) {
            if (descriptor->requiredFeatures[i] == WGPUInstanceFeatureName_TimedWaitAny) {
                timed_enabled = 1u;
            } else {
                return NULL;
            }
        }
        if (descriptor->requiredLimits != NULL) {
            if (descriptor->requiredLimits->timedWaitAnyMaxCount > WAFFLE_WGPU_TIMED_WAIT_ANY_MAX_COUNT) {
                return NULL;
            }
            timed_max = descriptor->requiredLimits->timedWaitAnyMaxCount;
        } else if (timed_enabled) {
            timed_max = WAFFLE_WGPU_TIMED_WAIT_ANY_MAX_COUNT;
        }
    }

    WaffleWgpuConnection *conn = waffle_wgpu_conn_create();
    if (conn == NULL) return NULL;

    struct WGPUInstanceImpl *inst = (struct WGPUInstanceImpl *)calloc(1u, sizeof(*inst));
    if (inst == NULL) {
        waffle_wgpu_conn_release(conn);
        return NULL;
    }
    WaffleGpuHandle root = { WAFFLE_GPU_ROOT_ID, WAFFLE_GPU_ROOT_GENERATION };
    waffle_wgpu_obj_init(
        &inst->header, conn, root, WAFFLE_GPU_OBJECT_INSTANCE, 1u,
        instance_on_last_ext_ref, instance_destroy_obj
    );
    /* Transfer initial creator conn_ref ownership to the instance object. */
    waffle_wgpu_conn_release(conn);
    inst->timed_wait_any_enabled = timed_enabled;
    inst->timed_wait_any_max_count = timed_max;
    return inst;
}

void wgpuInstanceAddRef(WGPUInstance instance) {
    if (instance != NULL) waffle_wgpu_obj_add_ref(&instance->header);
}

void wgpuInstanceRelease(WGPUInstance instance) {
    if (instance != NULL) waffle_wgpu_obj_release(&instance->header);
}

uint32_t waffle_wgpu_instance_last_call_exception_opcode(WGPUInstance instance) {
    if (instance == NULL || instance->header.conn == NULL) return 0u;
    WaffleWgpuConnection *conn = instance->header.conn;
    waffle_wgpu_conn_lock(conn);
    uint32_t op = conn->last_call_exception_opcode;
    waffle_wgpu_conn_unlock(conn);
    return op;
}

size_t waffle_wgpu_instance_futures_capacity(WGPUInstance instance) {
    if (instance == NULL || instance->header.conn == NULL) return 0u;
    WaffleWgpuConnection *conn = instance->header.conn;
    waffle_wgpu_conn_lock(conn);
    size_t cap = conn->futures_cap;
    waffle_wgpu_conn_unlock(conn);
    return cap;
}

/* ------------------------------------------------------------------------- */
/* Shared metadata query helpers                                             */
/* ------------------------------------------------------------------------- */
static void fill_adapter_info_from_decoded(
    const WaffleGpuDecodedAdapterInfo *src,
    WGPUAdapterInfo *dst
) {
    *dst = (WGPUAdapterInfo)WGPU_ADAPTER_INFO_INIT;
    size_t len = 0u;
    dst->vendor.data = waffle_wgpu_dup_slice(src->vendor, &len);
    dst->vendor.length = len;
    dst->architecture.data = waffle_wgpu_dup_slice(src->architecture, &len);
    dst->architecture.length = len;
    dst->device.data = waffle_wgpu_dup_slice(src->device, &len);
    dst->device.length = len;
    dst->description.data = waffle_wgpu_dup_slice(src->description, &len);
    dst->description.length = len;
    dst->backendType = src->backendType;
    dst->adapterType = src->adapterType;
    dst->vendorID = src->vendorID;
    dst->deviceID = src->deviceID;
    dst->subgroupMinSize = src->subgroupMinSize;
    dst->subgroupMaxSize = src->subgroupMaxSize;
}

void wgpuAdapterInfoFreeMembers(WGPUAdapterInfo adapterInfo) {
    free((void *)adapterInfo.vendor.data);
    free((void *)adapterInfo.architecture.data);
    free((void *)adapterInfo.device.data);
    free((void *)adapterInfo.description.data);
}

void wgpuSupportedFeaturesFreeMembers(WGPUSupportedFeatures supportedFeatures) {
    free((void *)supportedFeatures.features);
}

void wgpuSupportedWGSLLanguageFeaturesFreeMembers(
    WGPUSupportedWGSLLanguageFeatures supportedWGSLLanguageFeatures
) {
    free((void *)supportedWGSLLanguageFeatures.features);
}

static void query_feature_list(
    WaffleWgpuConnection *conn,
    uint32_t opcode,
    WaffleGpuHandle receiver,
    size_t *out_count,
    uint32_t **out_values
) {
    *out_count = 0u;
    *out_values = NULL;
    uint8_t *bytes = NULL;
    uint32_t len = 0u;
    if (waffle_wgpu_run_sync_query(conn, opcode, receiver, 0u, NULL, &bytes, &len) != 0) return;
    WaffleGpuReader r = { bytes, (size_t)len, 0u, 0 };
    uint32_t count = 0u;
    if (waffle_gpu_decode_supported_features_header(&r, &count) && count > 0u) {
        uint32_t *arr = (uint32_t *)malloc((size_t)count * sizeof(uint32_t));
        if (arr != NULL) {
            uint32_t ok = 0u;
            for (uint32_t i = 0u; i < count && !r.error; ++i) {
                arr[i] = waffle_gpu_read_u32(&r);
                if (!r.error) ok += 1u;
            }
            if (!r.error && ok == count) {
                *out_count = (size_t)count;
                *out_values = arr;
            } else {
                free(arr);
            }
        }
    }
    free(bytes);
}

void wgpuInstanceGetWGSLLanguageFeatures(
    WGPUInstance instance,
    WGPUSupportedWGSLLanguageFeatures *features
) {
    if (features == NULL) return;
    features->featureCount = 0u;
    features->features = NULL;
    if (instance == NULL) return;
    uint32_t *vals = NULL;
    size_t count = 0u;
    query_feature_list(
        instance->header.conn,
        WAFFLE_GPU_OP_INSTANCE_GET_WGSL_LANGUAGE_FEATURES,
        instance->header.handle,
        &count,
        &vals
    );
    features->featureCount = count;
    features->features = (const WGPUWGSLLanguageFeatureName *)vals;
}

WGPUBool wgpuInstanceHasWGSLLanguageFeature(
    WGPUInstance instance,
    WGPUWGSLLanguageFeatureName feature
) {
    if (instance == NULL) return WGPU_FALSE;
    uint8_t *bytes = NULL;
    uint32_t len = 0u;
    if (waffle_wgpu_run_sync_query(
            instance->header.conn,
            WAFFLE_GPU_OP_INSTANCE_HAS_WGSL_LANGUAGE_FEATURE,
            instance->header.handle,
            (uint32_t)feature,
            NULL,
            &bytes,
            &len) != 0) {
        return WGPU_FALSE;
    }
    WaffleGpuReader r = { bytes, (size_t)len, 0u, 0 };
    WaffleGpuQueryInstanceHasWGSLLanguageFeature out;
    WGPUBool result = waffle_gpu_decode_query_instance_has_WGSL_language_feature(&r, &out)
        ? out.returned
        : WGPU_FALSE;
    free(bytes);
    return result;
}

/* ------------------------------------------------------------------------- */
/* RequestAdapter & Adapter methods                                          */
/* ------------------------------------------------------------------------- */
static void settle_adapter_failure(
    WaffleWgpuConnection *conn,
    uint64_t fid,
    WGPURequestAdapterStatus status,
    const char *msg
) {
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)status;
    res.message = waffle_wgpu_dup_cstr(msg, &res.message_len);
    waffle_wgpu_future_settle(conn, fid, &res);
}

WGPUFuture wgpuInstanceRequestAdapter(
    WGPUInstance instance,
    WGPURequestAdapterOptions const *options,
    WGPURequestAdapterCallbackInfo callbackInfo
) {
    WGPUFuture zero = { 0u };
    if (instance == NULL) return zero;
    WaffleWgpuConnection *conn = instance->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_REQUEST_ADAPTER, callbackInfo.mode,
        callbackInfo.userdata1, callbackInfo.userdata2
    );
    if (f == NULL) {
        waffle_wgpu_conn_unlock(conn);
        return zero;
    }
    f->cb.request_adapter = callbackInfo.callback;
    uint64_t fid = f->id;
    WGPUFuture out = { fid };
    if (conn->instance_retired) {
        waffle_wgpu_future_cancel_instance_retired(conn, f);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    if (waffle_wgpu_conn_ensure_open(conn) != 0) {
        settle_adapter_failure(conn, fid, WGPURequestAdapterStatus_Unavailable, "GPU connection unavailable");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    struct WGPUAdapterImpl *adapter = (h.id != 0u) ? (struct WGPUAdapterImpl *)calloc(1u, sizeof(*adapter)) : NULL;
    uint32_t token = (adapter != NULL) ? waffle_wgpu_wire_alloc_token(conn) : 0u;
    if (conn->instance_retired) {
        free(adapter);
        if (h.id != 0u) waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    if (adapter == NULL || token == 0u) {
        free(adapter);
        if (h.id != 0u) waffle_wgpu_handle_reclaim_unpublished(conn, h);
        settle_adapter_failure(conn, fid, WGPURequestAdapterStatus_Error, "Failed to allocate adapter request");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    waffle_wgpu_obj_init(&adapter->header, conn, h, WAFFLE_GPU_OBJECT_ADAPTER, 1u, NULL, NULL);

    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 128u, &writer) != 0) {
        adapter->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&adapter->header);
        settle_adapter_failure(conn, fid, WGPURequestAdapterStatus_Error, "Failed to encode adapter request");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_instance_request_adapter(&ctx, h, token, instance->header.handle, options);
    /* Register wire slot ONLY after commit succeeds: single rollback owner on failed append. */
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) {
        adapter->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&adapter->header);
        settle_adapter_failure(conn, fid, WGPURequestAdapterStatus_CallbackCancelled, "Failed to send adapter request");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    (void)waffle_wgpu_wire_register(conn, token, WAFFLE_WIRE_OP_REQUEST_ADAPTER, fid, &adapter->header, NULL, NULL);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return out;
}

void wgpuAdapterGetFeatures(WGPUAdapter adapter, WGPUSupportedFeatures *features) {
    if (features == NULL) return;
    features->featureCount = 0u;
    features->features = NULL;
    if (adapter == NULL) return;
    uint32_t *vals = NULL;
    size_t count = 0u;
    query_feature_list(
        adapter->header.conn, WAFFLE_GPU_OP_ADAPTER_GET_FEATURES, adapter->header.handle, &count, &vals
    );
    features->featureCount = count;
    features->features = (const WGPUFeatureName *)vals;
}

WGPUBool wgpuAdapterHasFeature(WGPUAdapter adapter, WGPUFeatureName feature) {
    if (adapter == NULL) return WGPU_FALSE;
    uint8_t *bytes = NULL;
    uint32_t len = 0u;
    if (waffle_wgpu_run_sync_query(
            adapter->header.conn, WAFFLE_GPU_OP_ADAPTER_HAS_FEATURE,
            adapter->header.handle, (uint32_t)feature, NULL, &bytes, &len) != 0) {
        return WGPU_FALSE;
    }
    WaffleGpuReader r = { bytes, (size_t)len, 0u, 0 };
    WaffleGpuQueryAdapterHasFeature out;
    WGPUBool result = waffle_gpu_decode_query_adapter_has_feature(&r, &out) ? out.returned : WGPU_FALSE;
    free(bytes);
    return result;
}

WGPUStatus wgpuAdapterGetLimits(WGPUAdapter adapter, WGPULimits *limits) {
    if (adapter == NULL || limits == NULL || limits->nextInChain != NULL) return WGPUStatus_Error;
    uint8_t *bytes = NULL;
    uint32_t len = 0u;
    if (waffle_wgpu_run_sync_query(
            adapter->header.conn, WAFFLE_GPU_OP_ADAPTER_GET_LIMITS,
            adapter->header.handle, 0u, NULL, &bytes, &len) != 0) {
        return WGPUStatus_Error;
    }
    WaffleGpuReader r = { bytes, (size_t)len, 0u, 0 };
    WaffleGpuQueryAdapterGetLimits out;
    WGPUStatus status = WGPUStatus_Error;
    if (waffle_gpu_decode_query_adapter_get_limits(&r, &out)) {
        *limits = out.limits;
        status = out.returned;
    }
    free(bytes);
    return status;
}

WGPUStatus wgpuAdapterGetInfo(WGPUAdapter adapter, WGPUAdapterInfo *info) {
    if (adapter == NULL || info == NULL || info->nextInChain != NULL) return WGPUStatus_Error;
    uint8_t *bytes = NULL;
    uint32_t len = 0u;
    if (waffle_wgpu_run_sync_query(
            adapter->header.conn, WAFFLE_GPU_OP_ADAPTER_GET_INFO,
            adapter->header.handle, 0u, NULL, &bytes, &len) != 0) {
        return WGPUStatus_Error;
    }
    WaffleGpuReader r = { bytes, (size_t)len, 0u, 0 };
    WaffleGpuQueryAdapterGetInfo out;
    WGPUStatus status = WGPUStatus_Error;
    if (waffle_gpu_decode_query_adapter_get_info(&r, &out)) {
        fill_adapter_info_from_decoded(&out.info, info);
        status = out.returned;
    }
    free(bytes);
    return status;
}

void wgpuAdapterAddRef(WGPUAdapter adapter) {
    if (adapter != NULL) waffle_wgpu_obj_add_ref(&adapter->header);
}

void wgpuAdapterRelease(WGPUAdapter adapter) {
    if (adapter != NULL) waffle_wgpu_obj_release(&adapter->header);
}

/* ------------------------------------------------------------------------- */
/* RequestDevice & Device methods                                            */
/* ------------------------------------------------------------------------- */
static void device_on_last_ext_ref(WaffleWgpuObjectHeader *hdr) {
    struct WGPUDeviceImpl *dev = (struct WGPUDeviceImpl *)hdr;
    WaffleWgpuConnection *conn = hdr->conn;
    /* Emit OP_DEVICE_DESTROY before OP_RELEASE_OBJECT when a live device is dropped so
       a host DEVICE_LOST reply wakes any thread parked in runtime_gpu.completions(-1). */
    if (!dev->destroyed && !dev->lost && dev->header.wire_published && !conn->closed && conn->opened) {
        dev->destroyed = 1u;
        waffle_wgpu_buffers_invalidate_device(conn, dev->header.handle);
        WaffleGpuWriter writer;
        if (waffle_wgpu_pub_begin(conn, 64u, &writer) == 0) {
            WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
            waffle_gpu_encode_call_device_destroy(&ctx, dev->header.handle);
            (void)waffle_wgpu_pub_commit(conn, &writer, 1);
        }
    }
    if (!dev->lost && dev->lost_future_id != 0u) {
        dev->lost = 1u;
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)WGPUDeviceLostReason_Destroyed;
        res.message = waffle_wgpu_dup_cstr("Device released", &res.message_len);
        waffle_wgpu_future_settle(conn, dev->lost_future_id, &res);
    }
}

static void device_destroy_obj(WaffleWgpuObjectHeader *hdr) {
    struct WGPUDeviceImpl *dev = (struct WGPUDeviceImpl *)hdr;
    waffle_wgpu_unregister_device(hdr->conn, dev);
}

static size_t estimate_device_descriptor_bytes(const WGPUDeviceDescriptor *desc) {
    if (desc == NULL) return 128u;
    return waffle_wgpu_string_len(desc->label)
        + waffle_wgpu_string_len(desc->defaultQueue.label)
        + desc->requiredFeatureCount * 4u
        + 512u;
}

static void settle_device_failure(
    WaffleWgpuConnection *conn,
    uint64_t fid,
    WGPURequestDeviceStatus status,
    const char *msg
) {
    WaffleWgpuFutureResult res;
    memset(&res, 0, sizeof(res));
    res.status_u32 = (uint32_t)status;
    res.message = waffle_wgpu_dup_cstr(msg, &res.message_len);
    waffle_wgpu_future_settle(conn, fid, &res);
}

static void rollback_device_request(
    WaffleWgpuConnection *conn,
    struct WGPUDeviceImpl *dev,
    uint64_t fid,
    uint64_t lost_fid,
    WGPURequestDeviceStatus req_status,
    const char *msg
) {
    dev->lost = 1u;
    dev->destroyed = 1u;
    WaffleWgpuFutureResult lost_res;
    memset(&lost_res, 0, sizeof(lost_res));
    lost_res.status_u32 = (uint32_t)WGPUDeviceLostReason_FailedCreation;
    lost_res.message = waffle_wgpu_dup_cstr(msg, &lost_res.message_len);
    waffle_wgpu_future_settle(conn, lost_fid, &lost_res);

    dev->header.wire_published = 0u;
    waffle_wgpu_obj_release_locked(&dev->header);
    settle_device_failure(conn, fid, req_status, msg);
}

WGPUFuture wgpuAdapterRequestDevice(
    WGPUAdapter adapter,
    WGPUDeviceDescriptor const *descriptor,
    WGPURequestDeviceCallbackInfo callbackInfo
) {
    WGPUFuture zero = { 0u };
    if (adapter == NULL) return zero;
    WaffleWgpuConnection *conn = adapter->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_REQUEST_DEVICE, callbackInfo.mode,
        callbackInfo.userdata1, callbackInfo.userdata2
    );
    if (f == NULL) {
        waffle_wgpu_conn_unlock(conn);
        return zero;
    }
    f->cb.request_device = callbackInfo.callback;
    uint64_t fid = f->id;
    WGPUFuture out = { fid };
    if (conn->instance_retired) {
        waffle_wgpu_future_cancel_instance_retired(conn, f);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    struct WGPUDeviceImpl *dev = (h.id != 0u) ? (struct WGPUDeviceImpl *)calloc(1u, sizeof(*dev)) : NULL;
    uint32_t token = (dev != NULL) ? waffle_wgpu_wire_alloc_token(conn) : 0u;
    if (conn->instance_retired) {
        free(dev);
        if (h.id != 0u) waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    if (dev == NULL || token == 0u) {
        free(dev);
        if (h.id != 0u) waffle_wgpu_handle_reclaim_unpublished(conn, h);
        settle_device_failure(conn, fid, WGPURequestDeviceStatus_Error, "Failed to allocate device request");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    WGPUDeviceLostCallbackInfo lost_info = WGPU_DEVICE_LOST_CALLBACK_INFO_INIT;
    lost_info.mode = WGPUCallbackMode_AllowSpontaneous;
    if (descriptor != NULL) {
        if (descriptor->deviceLostCallbackInfo.mode != (WGPUCallbackMode)0) {
            lost_info = descriptor->deviceLostCallbackInfo;
        } else if (descriptor->deviceLostCallbackInfo.callback != NULL) {
            lost_info = descriptor->deviceLostCallbackInfo;
            lost_info.mode = WGPUCallbackMode_AllowSpontaneous;
        }
        dev->uncaptured_cb = descriptor->uncapturedErrorCallbackInfo.callback;
        dev->uncaptured_ud1 = descriptor->uncapturedErrorCallbackInfo.userdata1;
        dev->uncaptured_ud2 = descriptor->uncapturedErrorCallbackInfo.userdata2;
    }

    WaffleWgpuGuestFuture *lost_f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_DEVICE_LOST, lost_info.mode, lost_info.userdata1, lost_info.userdata2
    );
    if (lost_f == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        free(dev);
        settle_device_failure(conn, fid, WGPURequestDeviceStatus_Error, "Failed to allocate device lost future");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    lost_f->cb.device_lost = lost_info.callback;
    lost_f->device_handle = h;
    uint64_t lost_fid = lost_f->id;
    dev->lost_future_id = lost_fid;

    waffle_wgpu_obj_init(
        &dev->header, conn, h, WAFFLE_GPU_OBJECT_DEVICE, 1u, device_on_last_ext_ref, device_destroy_obj
    );
    waffle_wgpu_register_device(conn, dev);

    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, estimate_device_descriptor_bytes(descriptor), &writer) != 0) {
        rollback_device_request(conn, dev, fid, lost_fid, WGPURequestDeviceStatus_Error, "Failed to encode device request");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_adapter_request_device(&ctx, h, token, adapter->header.handle, descriptor);
    /* Register wire slot & attach device_ptr ONLY after commit succeeds: single rollback owner. */
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) {
        rollback_device_request(conn, dev, fid, lost_fid, WGPURequestDeviceStatus_CallbackCancelled, "Failed to send device request");
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    (void)waffle_wgpu_wire_register(conn, token, WAFFLE_WIRE_OP_REQUEST_DEVICE, fid, &dev->header, NULL, NULL);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return out;
}

WGPUQueue wgpuDeviceGetQueue(WGPUDevice device) {
    if (device == NULL) return NULL;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuHandle h = waffle_wgpu_handle_alloc(conn);
    if (h.id == 0u) {
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    struct WGPUQueueImpl *q = (struct WGPUQueueImpl *)calloc(1u, sizeof(*q));
    if (q == NULL) {
        waffle_wgpu_handle_reclaim_unpublished(conn, h);
        waffle_wgpu_conn_unlock(conn);
        return NULL;
    }
    waffle_wgpu_obj_init(&q->header, conn, h, WAFFLE_GPU_OBJECT_QUEUE, 1u, NULL, NULL);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) != 0) {
        q->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&q->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_get_queue(&ctx, h, device->header.handle);
    if (waffle_wgpu_pub_commit(conn, &writer, 0) != 0) {
        q->header.wire_published = 0u;
        waffle_wgpu_obj_release_locked(&q->header);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return NULL;
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return q;
}

void wgpuDeviceGetFeatures(WGPUDevice device, WGPUSupportedFeatures *features) {
    if (features == NULL) return;
    features->featureCount = 0u;
    features->features = NULL;
    if (device == NULL) return;
    uint32_t *vals = NULL;
    size_t count = 0u;
    query_feature_list(
        device->header.conn, WAFFLE_GPU_OP_DEVICE_GET_FEATURES, device->header.handle, &count, &vals
    );
    features->featureCount = count;
    features->features = (const WGPUFeatureName *)vals;
}

WGPUBool wgpuDeviceHasFeature(WGPUDevice device, WGPUFeatureName feature) {
    if (device == NULL) return WGPU_FALSE;
    uint8_t *bytes = NULL;
    uint32_t len = 0u;
    if (waffle_wgpu_run_sync_query(
            device->header.conn, WAFFLE_GPU_OP_DEVICE_HAS_FEATURE,
            device->header.handle, (uint32_t)feature, NULL, &bytes, &len) != 0) {
        return WGPU_FALSE;
    }
    WaffleGpuReader r = { bytes, (size_t)len, 0u, 0 };
    WaffleGpuQueryDeviceHasFeature out;
    WGPUBool result = waffle_gpu_decode_query_device_has_feature(&r, &out) ? out.returned : WGPU_FALSE;
    free(bytes);
    return result;
}

WGPUStatus wgpuDeviceGetLimits(WGPUDevice device, WGPULimits *limits) {
    if (device == NULL || limits == NULL || limits->nextInChain != NULL) return WGPUStatus_Error;
    uint8_t *bytes = NULL;
    uint32_t len = 0u;
    if (waffle_wgpu_run_sync_query(
            device->header.conn, WAFFLE_GPU_OP_DEVICE_GET_LIMITS,
            device->header.handle, 0u, NULL, &bytes, &len) != 0) {
        return WGPUStatus_Error;
    }
    WaffleGpuReader r = { bytes, (size_t)len, 0u, 0 };
    WaffleGpuQueryDeviceGetLimits out;
    WGPUStatus status = WGPUStatus_Error;
    if (waffle_gpu_decode_query_device_get_limits(&r, &out)) {
        *limits = out.limits;
        status = out.returned;
    }
    free(bytes);
    return status;
}

WGPUStatus wgpuDeviceGetAdapterInfo(WGPUDevice device, WGPUAdapterInfo *adapterInfo) {
    if (device == NULL || adapterInfo == NULL || adapterInfo->nextInChain != NULL) return WGPUStatus_Error;
    uint8_t *bytes = NULL;
    uint32_t len = 0u;
    if (waffle_wgpu_run_sync_query(
            device->header.conn, WAFFLE_GPU_OP_DEVICE_GET_ADAPTER_INFO,
            device->header.handle, 0u, NULL, &bytes, &len) != 0) {
        return WGPUStatus_Error;
    }
    WaffleGpuReader r = { bytes, (size_t)len, 0u, 0 };
    WaffleGpuQueryDeviceGetAdapterInfo out;
    WGPUStatus status = WGPUStatus_Error;
    if (waffle_gpu_decode_query_device_get_adapter_info(&r, &out)) {
        fill_adapter_info_from_decoded(&out.adapter_info, adapterInfo);
        status = out.returned;
    }
    free(bytes);
    return status;
}

WGPUFuture wgpuDeviceGetLostFuture(WGPUDevice device) {
    WGPUFuture out = { (device != NULL) ? device->lost_future_id : 0u };
    return out;
}

void wgpuDevicePushErrorScope(WGPUDevice device, WGPUErrorFilter filter) {
    if (device == NULL) return;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_device_push_error_scope(&ctx, device->header.handle, filter);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

WGPUFuture wgpuDevicePopErrorScope(WGPUDevice device, WGPUPopErrorScopeCallbackInfo callbackInfo) {
    WGPUFuture zero = { 0u };
    if (device == NULL) return zero;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_POP_ERROR_SCOPE, callbackInfo.mode,
        callbackInfo.userdata1, callbackInfo.userdata2
    );
    if (f == NULL) {
        waffle_wgpu_conn_unlock(conn);
        return zero;
    }
    f->cb.pop_error_scope = callbackInfo.callback;
    uint64_t fid = f->id;
    WGPUFuture out = { fid };
    if (conn->instance_retired) {
        waffle_wgpu_future_cancel_instance_retired(conn, f);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    uint32_t token = waffle_wgpu_wire_alloc_token(conn);
    if (conn->instance_retired) {
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    if (token == 0u) {
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)WGPUPopErrorScopeStatus_CallbackCancelled;
        res.extra_u32 = (uint32_t)WGPUErrorType_Unknown;
        waffle_wgpu_future_settle(conn, fid, &res);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) != 0) {
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)WGPUPopErrorScopeStatus_Error;
        res.extra_u32 = (uint32_t)WGPUErrorType_Unknown;
        waffle_wgpu_future_settle(conn, fid, &res);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_device_pop_error_scope(&ctx, token, device->header.handle);
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) {
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)WGPUPopErrorScopeStatus_CallbackCancelled;
        res.extra_u32 = (uint32_t)WGPUErrorType_Unknown;
        waffle_wgpu_future_settle(conn, fid, &res);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    (void)waffle_wgpu_wire_register(conn, token, WAFFLE_WIRE_OP_POP_ERROR_SCOPE, fid, NULL, NULL, NULL);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return out;
}

void wgpuDeviceDestroy(WGPUDevice device) {
    if (device == NULL) return;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    device->destroyed = 1u;
    /* Invalidate mapped-at-creation / write mappings on this device generation immediately
       so subsequent buffer unmap/release never emits 0x1003 after host device.destroy(). */
    waffle_wgpu_buffers_invalidate_device(conn, device->header.handle);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_device_destroy(&ctx, device->header.handle);
        (void)waffle_wgpu_pub_commit(conn, &writer, 1);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuDeviceSetLabel(WGPUDevice device, WGPUStringView label) {
    if (device == NULL) return;
    WaffleWgpuConnection *conn = device->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_device_set_label(&ctx, device->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuDeviceAddRef(WGPUDevice device) {
    if (device != NULL) waffle_wgpu_obj_add_ref(&device->header);
}

void wgpuDeviceRelease(WGPUDevice device) {
    if (device != NULL) waffle_wgpu_obj_release(&device->header);
}

/* ------------------------------------------------------------------------- */
/* Queue methods                                                             */
/* ------------------------------------------------------------------------- */
void wgpuQueueSubmit(WGPUQueue queue, size_t commandCount, WGPUCommandBuffer const *commands) {
    if (queue == NULL) return;
    if (commandCount > 0u && commands == NULL) return;
    WaffleWgpuConnection *conn = queue->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, commandCount * 8u + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_queue_submit(&ctx, queue->header.handle, commandCount, commands);
        (void)waffle_wgpu_pub_commit(conn, &writer, 1);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

WGPUFuture wgpuQueueOnSubmittedWorkDone(WGPUQueue queue, WGPUQueueWorkDoneCallbackInfo callbackInfo) {
    WGPUFuture zero = { 0u };
    if (queue == NULL) return zero;
    WaffleWgpuConnection *conn = queue->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleWgpuGuestFuture *f = waffle_wgpu_future_create(
        conn, WAFFLE_FUTURE_QUEUE_WORK_DONE, callbackInfo.mode,
        callbackInfo.userdata1, callbackInfo.userdata2
    );
    if (f == NULL) {
        waffle_wgpu_conn_unlock(conn);
        return zero;
    }
    f->cb.queue_work_done = callbackInfo.callback;
    uint64_t fid = f->id;
    WGPUFuture out = { fid };
    if (conn->instance_retired) {
        waffle_wgpu_future_cancel_instance_retired(conn, f);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }

    uint32_t token = waffle_wgpu_wire_alloc_token(conn);
    if (conn->instance_retired) {
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    if (token == 0u) {
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)WGPUQueueWorkDoneStatus_CallbackCancelled;
        waffle_wgpu_future_settle(conn, fid, &res);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, 64u, &writer) != 0) {
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)WGPUQueueWorkDoneStatus_Error;
        waffle_wgpu_future_settle(conn, fid, &res);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
    waffle_gpu_encode_call_queue_on_submitted_work_done(&ctx, token, queue->header.handle);
    if (waffle_wgpu_pub_commit(conn, &writer, 1) != 0) {
        WaffleWgpuFutureResult res;
        memset(&res, 0, sizeof(res));
        res.status_u32 = (uint32_t)WGPUQueueWorkDoneStatus_CallbackCancelled;
        waffle_wgpu_future_settle(conn, fid, &res);
        waffle_wgpu_conn_unlock_and_dispatch(conn);
        return out;
    }
    (void)waffle_wgpu_wire_register(conn, token, WAFFLE_WIRE_OP_QUEUE_WORK_DONE, fid, NULL, NULL, NULL);
    waffle_wgpu_conn_unlock_and_dispatch(conn);
    return out;
}

void wgpuQueueSetLabel(WGPUQueue queue, WGPUStringView label) {
    if (queue == NULL) return;
    WaffleWgpuConnection *conn = queue->header.conn;
    waffle_wgpu_conn_lock(conn);
    WaffleGpuWriter writer;
    if (waffle_wgpu_pub_begin(conn, waffle_wgpu_string_len(label) + 64u, &writer) == 0) {
        WaffleGpuEncodeContext ctx = { &writer, waffle_wgpu_resolve_handle_direct, NULL };
        waffle_gpu_encode_call_queue_set_label(&ctx, queue->header.handle, label);
        (void)waffle_wgpu_pub_commit(conn, &writer, 0);
    }
    waffle_wgpu_conn_unlock_and_dispatch(conn);
}

void wgpuQueueAddRef(WGPUQueue queue) {
    if (queue != NULL) waffle_wgpu_obj_add_ref(&queue->header);
}

void wgpuQueueRelease(WGPUQueue queue) {
    if (queue != NULL) waffle_wgpu_obj_release(&queue->header);
}
