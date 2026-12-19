// SPDX-License-Identifier: MIT
#ifndef WINK_THREADED_MAP_TEST_H
#define WINK_THREADED_MAP_TEST_H

#include <stdbool.h>

#include "wink.h"

/* `mine` is current on the calling thread and stays so; `others` and
 * `offscreen` are current on none. Needs OpenGL 4.3. */
bool run_threaded_map_model(wink_context *mine, wink_context *others, wink_surface *offscreen);

#endif
