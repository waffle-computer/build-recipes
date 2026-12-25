import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { defineProgramPackage, type ProgramCatalog } from "@waffle-os/runtime/programs"
import { validatePreparedProgram } from "@waffle-os/runtime/tooling"
import { PROGRAM_COPIES_SUFFIXES } from "./release-schema.ts"

export interface StagedProgramSpec {
  readonly id: string
  readonly path: string
  readonly aliases?: readonly string[]
  readonly argv0?: string
  readonly symbols?: string
}

/** Where the files of copies for `fork` are that the build has put beside the program. */
export function stagedCopies(
  wasmPath: string,
  address = (path: string): string => pathToFileURL(path).href,
): string[] {
  return PROGRAM_COPIES_SUFFIXES.map((suffix) => wasmPath.replace(/\.wasm$/, suffix))
    .filter((path) => existsSync(path))
    .map((path) => address(path))
}

export function loadStagedProgramPackage(options: {
  readonly name: string
  readonly distDir: string
  readonly programs: readonly StagedProgramSpec[]
  /** Where the runtime finds a file of copies. It is the file itself when omitted. */
  readonly copiesAddress?: (path: string) => string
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
        prepared: { ...validated.receipt, copies: stagedCopies(wasmPath, options.copiesAddress) },
      }
    }),
  })
}
