import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test } from "bun:test"
import {
  cargoNoticeSections,
  rustStdLicenseTexts,
  rustStdVersion,
  verifyWasiLibcNotices,
  wasiLibcLicenseTexts,
} from "./program-notices.ts"

const repoRoot = resolve(import.meta.dirname, "..")

test("the tracked Rust library notices belong to the pinned toolchain", () => {
  const toolchain = readFileSync(resolve(repoRoot, "rust-toolchain.toml"), "utf8")
  assert.equal(/^channel = "(.+)"$/m.exec(toolchain)?.[1], rustStdVersion())
})

test("every tracked library notice is listed once", () => {
  for (const [library, notices] of [
    ["rust-std", rustStdLicenseTexts()],
    ["wasi-libc", wasiLibcLicenseTexts()],
  ] as const) {
    const tracked = readdirSync(resolve(repoRoot, "tools/licenses", library))
    assert.equal(tracked.length, notices.length + 1, `${library} texts plus its list`)
    assert.equal(new Set(notices.map((notice) => notice.path)).size, notices.length, library)
  }
})

test("a wasi-libc notice that no longer matches its source is rejected", () => {
  assert.throws(
    () => verifyWasiLibcNotices(() => Buffer.from("changed\n".repeat(1000))),
    /wasi-libc notice differs from its pin/,
  )
})

const REGISTRY = "registry+https://github.com/rust-lang/crates.io-index"

function withCrate(
  files: Readonly<Record<string, string>>,
  run: (pkg: (name: string, source: string | null) => Record<string, unknown>) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "crate-notices-"))
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    run((name, source) => ({
      name,
      version: "1.0.0",
      source,
      manifest_path: join(root, "Cargo.toml"),
    }))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("a downloaded crate's notices include the licenses of code it bundles", () => {
  const files = {
    "Cargo.toml": "",
    "LICENSE-MIT": "crate",
    COPYRIGHT: "holders",
    "bundled/COPYING": "bundled",
    "src/tables/LICENSE-UNICODE": "tables",
    "src/license.rs": "code",
    ".cache/LICENSE": "hidden",
    "fuzz/Cargo.toml": "",
    "fuzz/LICENSE": "another crate",
  }
  withCrate(files, (pkg) => {
    const headings = (source: string | null) =>
      cargoNoticeSections(pkg("example", source)).map(({ heading }) => heading)
    const root = ["example 1.0.0 / COPYRIGHT", "example 1.0.0 / LICENSE-MIT"]
    assert.deepEqual(
      headings(REGISTRY),
      root.concat([
        "example 1.0.0 / bundled/COPYING",
        "example 1.0.0 / src/tables/LICENSE-UNICODE",
      ]),
    )
    assert.deepEqual(headings(null), root)
  })
})

test("a notice kept only in a crate's source must match its pin", () => {
  const files = {
    "Cargo.toml": "",
    LICENSE: "crate",
    "src/mpsc/queue.rs": "// changed\n".repeat(100),
  }
  withCrate(files, (pkg) => {
    assert.throws(
      () => cargoNoticeSections(pkg("futures-channel", REGISTRY)),
      /futures-channel 1\.0\.0 notice differs from its pin: src\/mpsc\/queue\.rs/,
    )
  })
})
