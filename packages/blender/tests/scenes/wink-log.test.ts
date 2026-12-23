import assert from "node:assert/strict"
import { test } from "bun:test"
import { lostWork } from "./wink-log.ts"

/** One line for each way Wink says that a draw, dispatch, copy, blit, clear or object was lost. */
const LOST = [
  "wink-gl: warning: draw declined (viewport covers no pixels) 0.0,0.0 0.0x0.0 fb=128x128",
  "wink-gl: warning: draw dropped (fragment slot 3 cannot share slot 1's sampler)",
  "wink-gl: warning: draw refused (vertex shader declares 2 inputs at 0x3 with no vertex elements bound)",
  "wink-gl: warning: logic op declined (targets=2 format=none); only a single 8-bit unorm colour target is served",
  "wink-gl: warning: index range past the buffer: offset=0 start=0 count=6 size=4 width0=12 uploaded=0 mode=4 whose=application gs_rast=0 tess_rast=0",
  "wink-gl: warning: could not stage the draw parameters",
  "wink-gl: warning: no texture for fragment slot 0 (dim=2 type=2)",
  "wink-gl: warning: vertex storage block 0 is written; WGSL has no writable storage in the vertex stage",
  "wink-gl: warning: framebuffer fetch snapshot failed for RT0",
  "wink-gl: warning: early_fragment_tests depth/stencil view failed",
  "wink-gl: error: draw objects pipeline=failed view=ok encoder=ok bind=ok",
  "wink-gl: error: draw objects pipeline=ok view=failed encoder=ok bind=ok",
  "wink-gl: error: draw objects pipeline=ok view=ok encoder=failed bind=ok",
  "wink-gl: error: draw objects pipeline=ok view=ok encoder=ok bind=failed",
  "wink-gl: error: beginRenderPass returned NULL: 1 colour attachment, occlusion=no, depth=yes",
  "wink-gl: warning: geometry draw declined (primitive restart)",
  "wink-gl: warning: tessellated draw declined (could not build the control variant)",
  "wink-gl: warning: atomic-result replay declined (no shader or no vertex elements)",
  "wink-gl: warning: gl_PrimitiveID declined (restart); it will read 0 for this draw",
  "wink-gl: warning: instance divisor expansion of 67108865 bytes declined",
  "wink-gl: warning: capture declined (topology 14, 3 vertices)",
  "wink-gl: warning: transform feedback records nothing for this draw (no capture variant; first attribute is none)",
  "wink-gl: warning: dispatch declined (11 storage buffers, the device takes 10 per stage)",
  "wink-gl: warning: indirect dispatch could not read its argument buffer",
  "wink-gl: warning: geometry vertex capture declined (more bindings than one group holds)",
  "wink-gl: warning: fragment shader declined (no free varying location to carry gl_PrimitiveID)",
  "wink-gl: warning: vertex shader declined (no view for a sampled slot)",
  "wink-gl: warning: could not build a vertex shader variant (interpolation, viewport, attribute unpack or integer sampling)",
  "wink-gl: warning: no geometry variant for a texture buffer (failed)",
  "wink-gl: error: shader rejected: gex_wgpu needs one entry point",
  "wink-gl: error: gather shader failed to compile: unknown",
  "wink-gl: warning: copy declined (a z32_float copy must take the whole subresource; asked for 1x1 at 0,0 of a 4x4 level into 0,0 of a 4x4 one)",
  "wink-gl: warning: copy region refused (source is a buffer) dst_target=2 src_target=0",
  "wink-gl: warning: buffer copy refused: 6 bytes 0 -> 0 of 16/16",
  "wink-gl: warning: texture_subdata refused level=9/1 usage=0x0 box=0,0,0 4x4x1",
  "wink-gl: warning: no memory to convert r16_unorm upload",
  "wink-gl: warning: texture_map declined (staging) level=0 usage=0x1 box=0,0,0 4x4x1 target=2 format=9",
  "wink-gl: warning: buffer map refused (range past the end) target=0 level=0",
  "wink-gl: warning: no pipeline to convert 16-bit normalized texels; they keep their last values",
  "wink-gl: warning: more than 16 packed shader images in one pass; the rest are not copied back",
  "wink-gl: warning: blit declined (no sampler view for the source: z24x8_unorm as r32_float, target 2, level 0 of 1)",
  "wink-gl: warning: resolve refused: r32_uint is an integer format, which WebGPU cannot resolve",
  "wink-gl: warning: multisample resolve of z24_unorm_s8_uint keeps depth and drops stencil",
  "wink-gl: warning: depth resolve pass did not begin",
  "wink-gl: error: depth resolve command buffer failed",
  "wink-gl: warning: colour target 4 dropped: r32g32b32a32_float costs 16 (align 4), 64 already spent of 64 bytes per sample",
  "wink-gl: warning: sampler view refused (shape or format) format=rgtc1_snorm texture=rgtc1_unorm",
  "wink-gl: warning: vertex elements refused: n=17 elements=1",
  "wink-gl: warning: buffer resource refused: width0=0 (the device takes 4294967295) bind=0x10",
  "wink-gl: warning: present dropped (no current context) screen=0x10 resource=0x20",
  "wink-gl: warning: first refusal at gex_wgpu_draw_vbo_inner:56991",
  "wink-gl: warning: also refused at gex_wgpu_launch_grid:30373",
  "wink-gl: warning: declined at gex_wgpu_gs_draw_slice:42976",
  "wink: WebGPU device lost (reason=1): the GPU process ended",
  "wink-gl: warning: a message that nobody has written yet",
]

/** The work happens after these, or was never asked for. */
const NOT_LOST = [
  "wink-gl: warning: unfilled draw declined (topology 4 mode 1); drawn filled",
  "wink-gl: warning: lines drawn one pixel wide (the vertex stage could not be captured)",
  "wink-gl: warning: points drawn one pixel wide (no quad shader)",
  "wink-gl: warning: could not build the wide-line quad shader; lines stay one pixel wide",
  "wink-gl: warning: GL_LINE_SMOOTH found no colour output to modulate; this line is drawn aliased",
  "wink-gl: warning: depth texture read as an ordinary one on slot 0; filtering dropped to nearest",
  "wink-gl: warning: depth24 precision probe failed; falling back to float depth comparison until probe succeeds",
  "wink-gl: warning: early_fragment_tests with storage writes on a writable multisampled depth/stencil attachment cannot be snapshotted in WebGPU; side effects of rejected fragments may still happen",
  "wink-gl: warning: early_fragment_tests with user discard and writable depth/stencil: WebGPU late discard may suppress depth/stencil updates for discarded fragments",
  "wink-gl: warning: early_fragment_tests with writable depth/stencil on an indirect/restarted draw uses a single pre-draw snapshot; intra-draw overdraw may still execute side effects",
  "wink: warning: a memoryBarrier outside a compute shader is dropped; WGSL has no barrier in that stage",
  "wink: warning: a memoryBarrier inside control flow is dropped; WGSL has no standalone memory barrier and a control barrier would need uniform control flow",
  "wink-gl: warning: fragment storage block 2 (of 3) has no buffer bound; bound mask 0x3",
  "wink-gl: warning: vertex format r8g8b8_unorm is advertised but the transform feedback capture has no unpacker for it -- captures of a shader reading it will record nothing",
  "wink-gl: warning: 3 vertex formats have no capture unpacker",
  "wink-gl: debug: render target refused y8_u8v8_420_unorm target=2 samples=0/0 bind=0x2 allowed=0x8 (unmapped format)",
  "gex-wgpu: ntv boolean source is 32-bit for b2b1 src 0; passed through for the op to convert",
  "Warning: Region could not be drawn!",
]

test("every warning and error of Wink counts as lost work", () => {
  for (const line of LOST) assert.deepEqual(lostWork(`Blender\n${line}\nSaved\n`), [line])
  assert.deepEqual(lostWork(LOST.join("\n")), LOST)
})

test("a message counts after output that did not end its line", () => {
  const line = "wink-gl: warning: dispatch declined (grid 70000x1x1 exceeds device limit 65535)"
  assert.deepEqual(lostWork(`progress7${line}\n`), [line])
})

test("a line does not count when the work still happens", () => {
  assert.deepEqual(lostWork(NOT_LOST.join("\n")), [])
})
