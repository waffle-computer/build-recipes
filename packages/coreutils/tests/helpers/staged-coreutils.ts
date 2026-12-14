import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { ProgramCatalog } from "@waffle-os/runtime/programs"
import {
  loadStagedProgramPackage,
  type StagedProgramSpec,
} from "../../../../tools/family-runtime-helpers.ts"

const packageRoot = resolve(import.meta.dirname, "../..")

interface PackageArtifactProgram {
  readonly id: string
  readonly path: string
  readonly aliases?: readonly string[]
  readonly symbols?: string
}

interface PackageArtifactsManifest {
  readonly programs: readonly PackageArtifactProgram[]
}

function manifestPrograms(): readonly StagedProgramSpec[] {
  const manifest = JSON.parse(
    readFileSync(resolve(packageRoot, "package-artifacts.json"), "utf8"),
  ) as PackageArtifactsManifest
  return manifest.programs.map((program) => ({
    id: program.id,
    path: program.path,
    aliases: program.aliases,
    ...(program.symbols ? { symbols: program.symbols } : {}),
  }))
}

export function loadCoreutilsPrograms(
  options: {
    readonly distDir?: string
    readonly only?: readonly string[]
  } = {},
): ProgramCatalog {
  const distDir = resolve(
    options.distDir ?? process.env.COREUTILS_DIST_DIR ?? resolve(packageRoot, "dist"),
  )
  const all = manifestPrograms()
  const selected = options.only
    ? all.filter((entry) => options.only!.includes(entry.id))
    : all.filter((entry) => existsSync(resolve(distDir, `${entry.id}.wasm`)))
  return loadStagedProgramPackage({
    name: "coreutils",
    distDir,
    programs: selected,
  })
}
