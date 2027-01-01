/** The shortest build folders allowed. Their last names also occur in the paths of clean programs. */
export const SHORT_BUILD_ROOTS = ["/work/src", "/work/etc", "/work/wink"] as const;

/** What a clean program may name: Rust's own sources, guest files, URLs and mapped build paths. */
export const CLEAN_PROGRAM_TEXT = [
  "/rustc/4a4ef493e3a1488c6e321570238084b38948f6db/library/core/src/str/lossy.rs",
  "/etc/init.toml",
  "/usr/lib/python3.13/site-packages/tools/run.py",
  "https://example.org/packages/index.html",
  "waffle-recipes/packages/wink/.build/src/dawn/src/tint/utils/ice/ice.h",
  "cargo-home/registry/src/index.crates.io-1949cf8c6b5b557f/clap-4.6.7/src/lib.rs",
].join("\0");

/** A Wasm module whose only data is `text`, so the byte before it is the length of `text`. */
export function moduleWithData(text: string): Uint8Array {
  const segment = [0x01, 0x00, 0x41, 0x00, 0x0b, text.length];
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01];
  const size = segment.length + text.length;
  return Buffer.concat([Buffer.from(header.concat(0x0b, size, segment)), Buffer.from(text)]);
}
