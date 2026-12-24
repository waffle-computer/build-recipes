import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { ensureCppWasiConfig, packageRoot, WASI_THREADS_COMPILE_FLAGS } from "../scripts/common.ts"

interface WasiUnitInputs {
  readonly includeDirs?: readonly string[]
  /** In link order. */
  readonly archives: readonly string[]
}

const NODE_RUNNER = [
  'import { readFileSync } from "node:fs";',
  'import { WASI } from "node:wasi";',
  'const wasi = new WASI({ version: "preview1", args: ["wink_unit"] });',
  "const mod = await WebAssembly.compile(readFileSync(process.argv[2]));",
  'const imports = { ...wasi.getImportObject(), wasi: { "thread-spawn": () => -1 } };',
  "for (const { module, name } of WebAssembly.Module.imports(mod)) {",
  "  imports[module] ??= {};",
  "  imports[module][name] ??= () => { throw new Error(`The unit called ${module}.${name}`); };",
  "}",
  "const inst = await WebAssembly.instantiate(mod, imports);",
  "wasi.start(inst);",
].join("\n")

/**
 * Links `tests/<name>.cpp` with the archives and returns what it prints under Node, without a GPU.
 * Waffle's own host calls, which libc declares, throw when the unit makes one.
 */
export function runWasiUnit(name: string, inputs: WasiUnitInputs): string {
  const { cfg, env } = ensureCppWasiConfig(WASI_THREADS_TARGET)
  const base = process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir()
  const dir = mkdtempSync(join(base, `${name.replaceAll("_", "-")}-`))
  try {
    const wasmPath = join(dir, `${name}.wasm`)
    const runnerPath = join(dir, "run.mjs")
    execFileSync(
      join(cfg.sdk, "bin/clang++"),
      [
        `--target=${WASI_THREADS_TARGET}`,
        `--sysroot=${cfg.sysroot}`,
        "-std=c++20",
        "-O1",
        "-fno-exceptions",
        "-fno-rtti",
      ].concat(
        WASI_THREADS_COMPILE_FLAGS,
        (inputs.includeDirs ?? []).map((path) => `-I${path}`),
        join(packageRoot, `tests/${name}.cpp`),
        inputs.archives,
        "-lwasi-emulated-getpid",
        "-Wl,--gc-sections",
        "-Wl,--max-memory=268435456",
        "-Wl,-z,stack-size=4194304",
        "-o",
        wasmPath,
      ),
      { env, stdio: "inherit" },
    )
    writeFileSync(runnerPath, NODE_RUNNER)
    return execFileSync("node", ["--no-warnings", runnerPath, wasmPath], { encoding: "utf8" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function extractBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start)
  assert.ok(from >= 0, `Missing marker ${start} in output:\n${text}`)
  const bodyStart = from + start.length
  const to = text.indexOf(end, bodyStart)
  assert.ok(to >= 0, `Missing marker ${end} in output:\n${text}`)
  return text.slice(bodyStart, to).trim()
}
