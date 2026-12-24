/* SPDX-License-Identifier: MIT */
#ifndef WINK_MIP_CENTRE_H
#define WINK_MIP_CENTRE_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * OpenGL centres the blend between two mip levels. With an anisotropy limit above 1 some drivers narrow
 * that blend and put it to one side in WebGPU. This draws the blend once and reads where its middle is.
 */
enum {
    WINK_MIP_CENTRE_STEPS = 256, /* per level */
    WINK_MIP_CENTRE_LIMITS = 16,
    WINK_MIP_CENTRE_KINDS = 3,
    WINK_MIP_CENTRE_REPEATS = 2,
    WINK_MIP_CENTRE_INTERVALS = 2,
    WINK_MIP_CENTRE_POINTS = WINK_MIP_CENTRE_INTERVALS * WINK_MIP_CENTRE_STEPS + 1,
    WINK_MIP_CENTRE_ROWS = WINK_MIP_CENTRE_LIMITS * WINK_MIP_CENTRE_KINDS * WINK_MIP_CENTRE_REPEATS
};

typedef struct WinkMipCentre WinkMipCentre;

/* Submits the draw. Does not wait. NULL when it cannot draw. The device's error scopes
 * must not be in use on another thread, so call it before anything else shares the device. */
WinkMipCentre *wink_mip_centre_begin(void *device);
/* Measures nothing: every limit above 1 gets `steps`. For tests, and to turn the correction off. */
WinkMipCentre *wink_mip_centre_fixed(int steps);
/* What to add to the LOD of a sample with this anisotropy limit, in 1/WINK_MIP_CENTRE_STEPS of a level.
 * The first call for a limit above 1 waits for the pixels; other threads that ask meanwhile wait for it.
 * 0 for limit 1, for NULL and when anything failed. */
int wink_mip_centre_steps(WinkMipCentre *centre, unsigned limit);
/* Never waits, also while the draw is pending. No other thread may use `centre` any more. */
void wink_mip_centre_destroy(WinkMipCentre *centre);

/* The reading alone, for tests. */
typedef struct WinkMipCentreReading {
    int16_t steps[WINK_MIP_CENTRE_LIMITS + 1]; /* by anisotropy limit; [0] and [1] are always 0 */
    const char *refused;                       /* why every limit is 0, or NULL */
    const char *why[WINK_MIP_CENTRE_LIMITS + 1]; /* why this limit is 0, or NULL */
} WinkMipCentreReading;

/* One line of pixels per row, `stride` floats apart, with two pixels per value. */
typedef struct WinkMipCentreRows {
    const float *texels;
    uint32_t stride;
} WinkMipCentreRows;

WinkMipCentreReading wink_mip_centre_read(WinkMipCentreRows rows);

/* How often this process waited for a draw's pixels, for tests. */
uint32_t wink_mip_centre_wait_count(void);

#ifdef __cplusplus
}
#endif

#endif /* WINK_MIP_CENTRE_H */
