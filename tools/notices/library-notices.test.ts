import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { LINKED_LIBRARY, rustStdVersion, verifyLibraryNotices } from "./library-notices.ts"

const repoRoot = resolve(import.meta.dirname, "../..")
/** Reads thousands of newly installed files. The cap only stops a hang. */
const RUST_SOURCES_TIMEOUT_MS = 60_000

function rustLibrarySource(): string {
  const sysroot = execFileSync("rustc", ["--print", "sysroot"], { cwd: repoRoot, encoding: "utf8" })
  return join(sysroot.trim(), "lib/rustlib/src/rust/library")
}

test("the tracked Rust library notices belong to the pinned toolchain", () => {
  const toolchain = readFileSync(resolve(repoRoot, "rust-toolchain.toml"), "utf8")
  expect(/^channel = "(.+)"$/m.exec(toolchain)?.[1]).toBe(rustStdVersion())
})

// CI installs the component. Elsewhere: rustup component add rust-src
test.skipIf(!process.env.CI && !existsSync(rustLibrarySource()))(
  "the tracked Rust library notices match its sources",
  () => verifyLibraryNotices(LINKED_LIBRARY.RUST_STD, rustLibrarySource()),
  RUST_SOURCES_TIMEOUT_MS,
)

test("a library source with a notice the tracked file lacks is rejected", () => {
  const root = mkdtempSync(join(tmpdir(), "library-notices-"))
  try {
    writeFileSync(join(root, "new.c"), "/* Copyright 2030 Someone */\n")
    expect(() => verifyLibraryNotices(LINKED_LIBRARY.WASI_LIBC, root)).toThrow(
      /The notices in the sources of wasi-libc changed/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
