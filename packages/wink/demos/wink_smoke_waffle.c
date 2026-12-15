/* SPDX-License-Identifier: MIT */
/*
 * Waffle harness around upstream MercuryWorkshop/mesa-wink wink/test/wink_smoke.c.
 * Runs the unmodified upstream suite verbatim and records exact Wasm linear memory
 * pages, WebGPU uncaptured error counts, and device-lost status for qualification.
 */
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#include "wink.h"
#include "wink_waffle.h"

#define main wink_smoke_upstream_main
#include "wink_smoke.c"
#undef main

int main(void) {
    size_t mem_init_pages = __builtin_wasm_memory_size(0);
    wink_waffle_reset_error_count();
    wink_waffle_reset_device_lost();

    int failed = wink_smoke_upstream_main();

    size_t mem_peak_pages = __builtin_wasm_memory_size(0);
    uint32_t wgpu_errors = wink_waffle_webgpu_error_count();
    int device_lost = wink_waffle_unexpected_device_lost();

    printf(
        "WAFFLE_SMOKE_SUMMARY failed=%d webgpu_errors=%u device_lost=%d "
        "mem_init_pages=%zu mem_peak_pages=%zu\n",
        failed,
        wgpu_errors,
        device_lost,
        mem_init_pages,
        mem_peak_pages
    );
    fflush(stdout);
    return failed;
}
