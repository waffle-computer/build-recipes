/* SPDX-License-Identifier: Zlib */
#include "SDL_internal.h"

#ifndef SDL_waylandwink_h_
#define SDL_waylandwink_h_

#ifdef SDL_VIDEO_OPENGL_WINK

#include "../SDL_sysvideo.h"

typedef struct SDL_WindowData SDL_WindowData;

extern void Wayland_Wink_SetDefaultProfileConfig(SDL_VideoDevice *_this);
extern bool Wayland_Wink_LoadLibrary(SDL_VideoDevice *_this, const char *path);
extern SDL_FunctionPointer Wayland_Wink_GetProcAddress(SDL_VideoDevice *_this, const char *proc);
extern void Wayland_Wink_UnloadLibrary(SDL_VideoDevice *_this);
extern SDL_GLContext Wayland_Wink_CreateContext(SDL_VideoDevice *_this, SDL_Window *window);
extern bool Wayland_Wink_MakeCurrent(SDL_VideoDevice *_this, SDL_Window *window, SDL_GLContext context);
extern bool Wayland_Wink_SetSwapInterval(SDL_VideoDevice *_this, int interval);
extern bool Wayland_Wink_GetSwapInterval(SDL_VideoDevice *_this, int *interval);
extern bool Wayland_Wink_SwapWindow(SDL_VideoDevice *_this, SDL_Window *window);
extern bool Wayland_Wink_DestroyContext(SDL_VideoDevice *_this, SDL_GLContext context);

extern void Wayland_Wink_MarkResizePending(SDL_WindowData *data);
extern bool Wayland_Wink_CommitPendingResize(SDL_WindowData *data);
extern void Wayland_Wink_DestroyWindowSurface(SDL_WindowData *data);

#endif /* SDL_VIDEO_OPENGL_WINK */

#endif /* SDL_waylandwink_h_ */
