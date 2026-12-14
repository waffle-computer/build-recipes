import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { verifyRustGuestExterns } from "./guest-abi.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

function readGuestSource(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), "utf8")
}

describe("guest Rust ABI declarations against installed @waffle-os/runtime", () => {
  test("verifies all 10 runtime_proc externs in packages/process-consumer/src/wasi.rs", () => {
    const source = readGuestSource("packages/process-consumer/src/wasi.rs")
    const declarations = verifyRustGuestExterns(source, "process-consumer", 10)
    expect(declarations.length).toBe(10)
    expect(declarations.every((decl) => decl.module === "runtime_proc")).toBe(true)
    expect(declarations.map((decl) => decl.importName)).toEqual([
      "spawn",
      "job_of",
      "wait_job",
      "kill",
      "kill_job",
      "poll",
      "interrupted",
      "fd_kind",
      "inherited_fd",
      "exec_access",
    ])
  })

  test("verifies runtime_proc, runtime_fs, and Preview 1 externs in packages/program-support/src/runtime/wasi.rs", () => {
    const source = readGuestSource("packages/program-support/src/runtime/wasi.rs")
    const declarations = verifyRustGuestExterns(source, "program-support", 18)
    expect(declarations.length).toBe(18)
    const modules = new Set(declarations.map((decl) => decl.module))
    expect(modules).toEqual(new Set(["runtime_proc", "runtime_fs", "wasi_snapshot_preview1"]))
  })

  test("rejects missing declarations, unknown host imports, unsupported Rust types, and signature drift", () => {
    expect(() => verifyRustGuestExterns("fn helper() {}", "empty", 1)).toThrow(
      /expected at least 1/,
    )

    const unknownImport = `
      #[link(wasm_import_module = "runtime_proc")]
      unsafe extern "C" {
        fn nonexistent_syscall(fd: u32) -> i32;
      }
    `
    expect(() => verifyRustGuestExterns(unknownImport, "unknown", 1)).toThrow(
      /unknown host import runtime_proc\.nonexistent_syscall/,
    )

    const unsupportedType = `
      #[link(wasm_import_module = "runtime_proc")]
      unsafe extern "C" {
        fn job_of(pid: f64) -> i32;
      }
    `
    expect(() => verifyRustGuestExterns(unsupportedType, "bad-type", 1)).toThrow(
      /Unsupported Rust Wasm ABI type: "f64"/,
    )

    const wrongSignature = `
      #[link(wasm_import_module = "runtime_proc")]
      unsafe extern "C" {
        fn job_of(pid: u64) -> i32;
      }
    `
    expect(() => verifyRustGuestExterns(wrongSignature, "mismatch", 1)).toThrow(
      /ABI mismatch for runtime_proc\.job_of/,
    )
  })
})
