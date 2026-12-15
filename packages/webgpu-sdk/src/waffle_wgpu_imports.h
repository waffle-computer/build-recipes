#ifndef WAFFLE_WGPU_IMPORTS_H
#define WAFFLE_WGPU_IMPORTS_H

#include <stdint.h>

#ifdef __wasm__
#define WAFFLE_WASM_IMPORT(mod, fn) __attribute__((import_module(mod), import_name(fn)))
#else
#define WAFFLE_WASM_IMPORT(mod, fn)
#endif

WAFFLE_WASM_IMPORT("runtime_gpu", "open")
extern int32_t waffle_runtime_gpu_open(uint32_t flags, uint32_t *out_conn_id);

WAFFLE_WASM_IMPORT("runtime_gpu", "append")
extern int32_t waffle_runtime_gpu_append(uint32_t conn_id, const void *data, uint32_t length);

WAFFLE_WASM_IMPORT("runtime_gpu", "completions")
extern int32_t waffle_runtime_gpu_completions(
    uint32_t conn_id,
    void *dst,
    uint32_t dst_length,
    int64_t timeout_ns,
    uint32_t *out_written
);

WAFFLE_WASM_IMPORT("runtime_gpu", "payload")
extern int32_t waffle_runtime_gpu_payload(
    uint32_t conn_id,
    const void *handle,
    void *dst,
    uint32_t dst_length
);

WAFFLE_WASM_IMPORT("runtime_gpu", "close")
extern int32_t waffle_runtime_gpu_close(uint32_t conn_id);

#endif /* WAFFLE_WGPU_IMPORTS_H */
