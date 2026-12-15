import { createRuntime } from "@waffle-os/runtime"
import assert from "node:assert/strict"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { defineProgramPackage, type ProgramCatalog } from "@waffle-os/runtime/programs"
import { validatePreparedProgram } from "@waffle-os/runtime/tooling"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const NODE_MODULES_ROOT = `${realpathSync(resolve(REPO_ROOT, "node_modules"))}${sep}`

export const RUNTIME_WORKER = {
  FS: "fs",
  PREVIEW1: "preview1",
  NOTIFICATION: "notification",
  PROCESS_OWNER: "process-owner",
} as const

export type RuntimeWorkerKind = (typeof RUNTIME_WORKER)[keyof typeof RUNTIME_WORKER]

export function runtimeWorkerPath(kind: RuntimeWorkerKind): string {
  const specifier = `@waffle-os/runtime/workers/${kind}`
  const resolved = realpathSync(Bun.resolveSync(specifier, REPO_ROOT))
  assert.ok(
    resolved.startsWith(NODE_MODULES_ROOT),
    `Resolved worker "${specifier}" escaped checkout node_modules: ${resolved}`,
  )
  return resolved
}

export function runtimeWorkerUrl(kind: RuntimeWorkerKind): URL {
  return pathToFileURL(runtimeWorkerPath(kind))
}

export interface StagedProgramSpec {
  readonly id: string
  readonly path: string
  readonly aliases?: readonly string[]
  readonly argv0?: string
  readonly symbols?: string
}

export function loadStagedProgramPackage(options: {
  readonly name: string
  readonly distDir: string
  readonly programs: readonly StagedProgramSpec[]
}): ProgramCatalog {
  const distRoot = resolve(options.distDir)
  return defineProgramPackage({
    name: options.name,
    programs: options.programs.map((program) => {
      const wasmPath = resolve(distRoot, `${program.id}.wasm`)
      const derivationPath = resolve(distRoot, `${program.id}-program.json`)
      const wasmBytes = readFileSync(wasmPath)
      const derivation: unknown = JSON.parse(readFileSync(derivationPath, "utf8"))
      const symbolsFile = program.symbols ?? `${program.id}-symbols.json`
      const symbolsPath = resolve(distRoot, symbolsFile)
      const symbolBytes = existsSync(symbolsPath) ? readFileSync(symbolsPath) : undefined
      const validated = validatePreparedProgram(derivation, wasmBytes, undefined, symbolBytes)
      return {
        path: program.path,
        ...(program.aliases ? { aliases: Array.from(program.aliases) } : {}),
        ...(program.argv0 ? { argv0: program.argv0 } : {}),
        wasm: pathToFileURL(wasmPath),
        prepared: validated.receipt,
      }
    }),
  })
}

export function programThreadRuntime() {
  return createRuntime({
    workers: {
      fs: runtimeWorkerUrl(RUNTIME_WORKER.FS),
      preview1: runtimeWorkerUrl(RUNTIME_WORKER.PREVIEW1),
      notification: runtimeWorkerUrl(RUNTIME_WORKER.NOTIFICATION),
    },
    filesystem: { storage: "memory" },
    observeOperations: true,
  })
}
