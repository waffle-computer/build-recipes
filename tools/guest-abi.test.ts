import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { verifyRustGuestExterns, type ExpectedExternBinding } from "./guest-abi.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

function readGuestSource(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), "utf8")
}

const PROCESS_CONSUMER_BINDINGS: readonly ExpectedExternBinding[] = [
  { module: "runtime_proc", importName: "spawn", rustName: "spawn" },
  { module: "runtime_proc", importName: "job_of", rustName: "job_of" },
  { module: "runtime_proc", importName: "wait_job", rustName: "wait_job" },
  { module: "runtime_proc", importName: "kill", rustName: "kill" },
  { module: "runtime_proc", importName: "kill_job", rustName: "kill_job" },
  { module: "runtime_proc", importName: "poll", rustName: "poll" },
  { module: "runtime_proc", importName: "interrupted", rustName: "interrupted" },
  { module: "runtime_proc", importName: "fd_kind", rustName: "fd_kind" },
  { module: "runtime_proc", importName: "inherited_fd", rustName: "inherited_fd" },
  { module: "runtime_proc", importName: "exec_access", rustName: "exec_access" },
]

const PROGRAM_SUPPORT_BINDINGS: readonly ExpectedExternBinding[] = [
  { module: "runtime_proc", importName: "pipe", rustName: "proc_pipe" },
  { module: "runtime_proc", importName: "fd_kind", rustName: "proc_fd_kind" },
  { module: "runtime_proc", importName: "dup", rustName: "proc_dup" },
  { module: "runtime_proc", importName: "read", rustName: "proc_read" },
  { module: "runtime_proc", importName: "write", rustName: "proc_write" },
  { module: "runtime_proc", importName: "poll", rustName: "proc_poll" },
  { module: "runtime_proc", importName: "interrupted", rustName: "proc_interrupted" },
  { module: "runtime_proc", importName: "signal", rustName: "proc_signal" },
  { module: "runtime_proc", importName: "inherited_fd", rustName: "proc_inherited_fd" },
  {
    module: "runtime_fs",
    importName: "path_open_cooperative",
    rustName: "fs_path_open_cooperative",
  },
  { module: "runtime_fs", importName: "fd_reopen_alias", rustName: "fs_fd_reopen_alias" },
  {
    module: "runtime_fs",
    importName: "path_permissions_get",
    rustName: "fs_path_permissions_get",
  },
  { module: "wasi_snapshot_preview1", importName: "fd_close", rustName: "fd_close" },
  { module: "wasi_snapshot_preview1", importName: "fd_readdir", rustName: "fd_readdir" },
  { module: "wasi_snapshot_preview1", importName: "fd_prestat_get", rustName: "fd_prestat_get" },
  {
    module: "wasi_snapshot_preview1",
    importName: "fd_prestat_dir_name",
    rustName: "fd_prestat_dir_name",
  },
  {
    module: "wasi_snapshot_preview1",
    importName: "path_create_directory",
    rustName: "path_create_directory",
  },
  {
    module: "wasi_snapshot_preview1",
    importName: "path_filestat_get",
    rustName: "path_filestat_get",
  },
]

describe("guest Rust ABI declarations against installed @waffle-os/runtime", () => {
  test("verifies all 10 exact runtime_proc bindings in packages/process-consumer/src/wasi.rs", () => {
    const source = readGuestSource("packages/process-consumer/src/wasi.rs")
    const declarations = verifyRustGuestExterns(
      source,
      "process-consumer",
      PROCESS_CONSUMER_BINDINGS,
    )
    expect(declarations.length).toBe(10)
  })

  test("verifies all 18 exact runtime_proc, runtime_fs, and Preview 1 bindings in packages/program-support/src/runtime/wasi.rs", () => {
    const source = readGuestSource("packages/program-support/src/runtime/wasi.rs")
    const declarations = verifyRustGuestExterns(source, "program-support", PROGRAM_SUPPORT_BINDINGS)
    expect(declarations.length).toBe(18)
  })

  test("ignores commented-out declarations and rejects duplicate imports, unparsed statements, unknown imports, and type drift", () => {
    const commentedOut = `
      /*
      #[link(wasm_import_module = "runtime_proc")]
      unsafe extern "C" {
        fn job_of(pid: u32) -> i32;
      }
      */
      #[link(wasm_import_module = "runtime_proc")]
      unsafe extern "C" {
        // fn dup(fd: u32) -> i32;
        fn job_of(pid: u32) -> i32;
      }
    `
    expect(() =>
      verifyRustGuestExterns(commentedOut, "commented", [
        { module: "runtime_proc", importName: "dup", rustName: "dup" },
        { module: "runtime_proc", importName: "job_of", rustName: "job_of" },
      ]),
    ).toThrow(/expected exact 2 extern declarations, found 1/)

    const duplicateLinkName = readGuestSource(
      "packages/program-support/src/runtime/wasi.rs",
    ).replace('#[link_name = "dup"]', '#[link_name = "fd_kind"]')
    expect(() =>
      verifyRustGuestExterns(duplicateLinkName, "dup-link", PROGRAM_SUPPORT_BINDINGS),
    ).toThrow(/duplicate host import declaration runtime_proc\.fd_kind/)

    const unparsedStmt = `
      #[link(wasm_import_module = "runtime_proc")]
      unsafe extern "C" {
        static BAD_ITEM: i32;
      }
    `
    expect(() => verifyRustGuestExterns(unparsedStmt, "unparsed", [])).toThrow(
      /Unparsed declaration/,
    )

    const unknownImport = `
      #[link(wasm_import_module = "runtime_proc")]
      unsafe extern "C" {
        fn nonexistent_syscall(fd: u32) -> i32;
      }
    `
    expect(() => verifyRustGuestExterns(unknownImport, "unknown", [])).toThrow(
      /unknown host import runtime_proc\.nonexistent_syscall/,
    )

    const unsupportedType = `
      #[link(wasm_import_module = "runtime_proc")]
      unsafe extern "C" {
        fn job_of(pid: f64) -> i32;
      }
    `
    expect(() => verifyRustGuestExterns(unsupportedType, "bad-type", [])).toThrow(
      /Unsupported Rust Wasm ABI type: "f64"/,
    )

    const wrongSignature = `
      #[link(wasm_import_module = "runtime_proc")]
      unsafe extern "C" {
        fn job_of(pid: u64) -> i32;
      }
    `
    expect(() => verifyRustGuestExterns(wrongSignature, "mismatch", [])).toThrow(
      /ABI mismatch for runtime_proc\.job_of/,
    )

    const extraWhitespaceBlock = `${readGuestSource("packages/process-consumer/src/wasi.rs")}
      #[link( wasm_import_module = "runtime_proc" )]
      unsafe extern "C" {
        fn dup(fd: u32) -> i32;
      }
    `
    expect(() =>
      verifyRustGuestExterns(extraWhitespaceBlock, "extra-whitespace", PROCESS_CONSUMER_BINDINGS),
    ).toThrow(/expected exact 10 extern declarations, found 11/)

    const unmatchedLinkBlock = `
      #[link(wasm_import_module = "runtime_proc", kind = "dylib")]
      unsafe extern "C" {
        fn job_of(pid: u32) -> i32;
      }
    `
    expect(() => verifyRustGuestExterns(unmatchedLinkBlock, "unmatched-link", [])).toThrow(
      /Unparsed #\[link\(\.\.\.\)\] attribute/,
    )
  })
})
