/**
 * Counts what Wink lost while it drew, by the lines it prints.
 *
 * Wink logs a warning or an error when it can't do what was asked: a draw, dispatch, copy, blit or
 * clear that doesn't happen, or an object that couldn't be made. So each of these lines counts, and
 * a message nobody has seen before counts too. Only a line with one of the phrases below does not,
 * because the work still happens after it: with a coarser edge or filter, or in the last cases with
 * a weaker order of memory accesses or depth tests than OpenGL asks for.
 *
 * Wink prints most of these messages once per process. The count says how many kinds of loss a
 * process reported, not how many draws are missing.
 *
 * A message can follow other output on the same line, so the pattern looks at nothing before it.
 */
const PROBLEM = /wink(?:-gl)?: (?:(?:warning|error): |WebGPU device lost).*/g

const STILL_DONE = [
  /** glPolygonMode's lines or points are drawn as filled triangles. */
  "; drawn filled",
  /** Lines or points that should be wider. */
  "drawn one pixel wide",
  "lines stay one pixel wide",
  /** A smooth line without its soft edge. */
  "this line is drawn aliased",
  "filtering dropped to nearest",
  "depth24 precision probe failed; falling back",
  /** Fragments that a depth test should stop early can still write to a buffer or an image. */
  "early_fragment_tests with",
  "a memoryBarrier ",
  /** The shader reads zeros from a buffer that the program didn't bind. */
  "has no buffer bound; bound mask",
  /** Printed when the screen is made, before anything is drawn. */
  "no unpacker for it -- captures",
  "vertex formats have no capture unpacker",
] as const

/** The lines of a log where Wink reports lost work. */
export function lostWork(log: string): readonly string[] {
  return Array.from(log.matchAll(PROBLEM), ([line]) => line).filter(
    (line) => !STILL_DONE.some((phrase) => line.includes(phrase)),
  )
}
