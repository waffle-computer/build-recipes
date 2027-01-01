import { FAMILY, type KnownFamily } from "./release-schema.ts"

/** Families that `cargo waffle` of the locked runtime compiles, together with the standard library. */
const RUST_SDK_FAMILIES: ReadonlySet<KnownFamily> = new Set([FAMILY.XAN])

export function usesRustSdk(family: KnownFamily): boolean {
  return RUST_SDK_FAMILIES.has(family)
}

/** What the SDK builds the standard library from. Its patches are in the archive of the runtime. */
export const RUST_SDK_LIBRARY = {
  version: "nightly-2026-09-15",
  commit: "574ff7d98bd6d037e5236a8453029173b32631fd",
  archive: {
    label: "rust-src nightly-2026-09-15",
    url: "https://static.rust-lang.org/dist/2026-09-15/rust-src-nightly.tar.xz",
    sha256: "dee5c574fab79b4b45aa24f7260613977d820e62013a7923647c066c10bdaec5",
    bytes: 5_927_464,
  },
} as const
