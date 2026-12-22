/** Folders whose names also occur in the paths of ordinary programs. */
export const SHORT_BUILD_ROOTS = ["/src", "/etc", "/"] as const

/** What a clean program may name: Rust's own sources, guest files, URLs and mapped build paths. */
export const CLEAN_PROGRAM_TEXT = [
  "/rustc/4a4ef493e3a1488c6e321570238084b38948f6db/library/core/src/str/lossy.rs",
  "/etc/init.toml",
  "/usr/lib/python3.13/site-packages/tools/run.py",
  "https://example.org/packages/index.html",
  "waffle-recipes/packages/wink/.build/src/dawn/src/tint/utils/ice/ice.h",
  "cargo-home/registry/src/index.crates.io-1949cf8c6b5b557f/clap-4.6.7/src/lib.rs",
].join("\0")
