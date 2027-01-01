/**
 * Link flags for a build that uses libtool. It drops or refuses an object file among the flags of a static library, so
 * each goes straight to `wasm-ld`.
 */
export function libtoolLinkFlags(flags: readonly string[]): string[] {
  return flags.map((flag) => (flag.endsWith(".o") ? `-Wl,${flag}` : flag))
}
