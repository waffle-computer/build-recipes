import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  runtimeBuildInputs,
  stageProgram,
  verifyWasiGuest,
  wasiBuildEnvironment,
  wasiTarget,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"
import { withRustPathMaps } from "../../../tools/offline/build-paths.ts"
import {
  prepareProgramLocales,
  programLocaleCargoCommand,
} from "../../../tools/program-locales/prepare.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { verifyXargsSource } from "./xargs-source.ts"

export const packageRoot = resolve(import.meta.dirname, "..")
export const workspaceRoot = resolve(packageRoot, "../..")
export const targetDirectory = ".build/findutils"
export const releaseDirectory = resolve(workspaceRoot, targetDirectory, wasiTarget, "release")
export const familyRecipe = {
  root: workspaceRoot,
  waffle: runtimeBuildInputs().root,
} satisfies WasiBuildRecipe
export const programNames = ["find", "xargs"] as const

export type Execute = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "inherit" },
) => unknown

export interface FindutilsBuildOptions {
  readonly programs?: readonly (typeof programNames)[number][]
  readonly recipe?: WasiBuildRecipe
  readonly execute?: Execute
  readonly verifier?: typeof verifyWasiGuest
  readonly locales?: typeof prepareProgramLocales
}

export function buildFindutils(options: FindutilsBuildOptions = {}) {
  verifyXargsSource(packageRoot)
  const programs = options.programs ?? programNames
  const recipe = options.recipe ?? familyRecipe
  const execute = options.execute ?? execFileSync
  const verifier = options.verifier ?? verifyWasiGuest
  for (const name of programs) {
    const env = (options.locales ?? prepareProgramLocales)({
      root: workspaceRoot,
      program: name,
      env: withRustPathMaps(wasiBuildEnvironment(recipe, targetDirectory, { profile: true })),
    })
    const buildArgs = [
      "build",
      "--locked",
      "--release",
      "--target",
      wasiTarget,
      "--manifest-path",
      resolve(packageRoot, "Cargo.toml"),
      "-j2",
      "-p",
      "waffle-findutils-source",
      "--bin",
      name,
    ]
    const [command, args] = programLocaleCargoCommand(
      env,
      resolve(workspaceRoot, targetDirectory),
      name,
      buildArgs,
    )
    execute(command, args, { cwd: workspaceRoot, env, stdio: "inherit" })
  }
  for (const name of programs) {
    verifier(resolve(releaseDirectory, `${name}.wasm`), { profile: "shared" })
  }
}

export async function stageFindutils(
  programs: readonly (typeof programNames)[number][] = programNames,
) {
  await withPinnedProgramPreparation((prepare) => {
    for (const name of programs) {
      const destination = resolve(packageRoot, "dist", `${name}.wasm`)
      mkdirSync(resolve(destination, ".."), { recursive: true })
      stageProgram(
        resolve(releaseDirectory, `${name}.wasm`),
        destination,
        { profile: "shared" },
        undefined,
        {
          prepare: prepare(name),
          emitReferences: false,
        },
      )
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  buildFindutils()
  await stageFindutils()
}
