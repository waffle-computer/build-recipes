import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import {
  runtimeBuildInputs,
  wasiBuildConfiguration,
  wasiSysrootOutputs,
  wasiTarget,
  type WasiBuildRecipe,
} from "@waffle-os/runtime/tooling"

export const expectedSjljCompileFlags = [
  "-mllvm",
  "-wasm-enable-sjlj",
  "-mllvm",
  "-wasm-use-legacy-eh=false",
] as const

export const expectedSjljLinkFlags = [
  "-Wl,-mllvm,-wasm-enable-sjlj",
  "-Wl,-mllvm,-wasm-use-legacy-eh=false",
  "-lsetjmp",
] as const

export const expectedCLinkFlags = Array.from<string>(expectedSjljLinkFlags).concat("--no-wasm-opt")

export function writeFixtureSdk(sdk: string): void {
  mkdirSync(resolve(sdk, "bin"), { recursive: true })
  writeFileSync(resolve(sdk, "VERSION"), "34.0\nwasi-libc: 2e6fb9d8ee0c\n")
  writeFileSync(resolve(sdk, "bin/clang"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
}

export interface ReceiptedWasiRecipeOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly extraLibraries?: readonly string[]
}

export function createReceiptedWasiRecipe(options: ReceiptedWasiRecipeOptions = {}) {
  const configured = process.env.RUNNER_TEMP ?? tmpdir()
  const scratchParent = existsSync(configured) ? configured : tmpdir()
  mkdirSync(scratchParent, { recursive: true })
  const root = mkdtempSync(resolve(scratchParent, "waffle-wasi-recipe-"))
  const sdk = resolve(root, "sdk")
  writeFixtureSdk(sdk)
  const recipe: WasiBuildRecipe = {
    root,
    waffle: runtimeBuildInputs().root,
    env: { ...process.env, WAFFLE_DEV_SYSROOT: undefined, ...options.env, WASI_SDK_PATH: sdk },
  }
  const config = wasiBuildConfiguration(recipe, { profile: true })
  for (const rel of wasiSysrootOutputs(wasiTarget)) {
    const target = resolve(config.sysroot, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `fixture ${rel}`)
  }
  const outputsManifest = resolve(config.sysroot, "share", wasiTarget, "sysroot-outputs.txt")
  mkdirSync(dirname(outputsManifest), { recursive: true })
  writeFileSync(outputsManifest, `${wasiSysrootOutputs(wasiTarget).join("\n")}\n`)
  const libDir = resolve(config.sysroot, "lib", wasiTarget)
  mkdirSync(libDir, { recursive: true })
  for (const libraryName of options.extraLibraries ?? []) {
    writeFileSync(resolve(libDir, libraryName), `fixture ${libraryName}`)
  }
  writeFileSync(resolve(config.directory, "recipe.sha256"), config.identity)
  return {
    root,
    sdk,
    recipe,
    config,
    cleanup(): void {
      rmSync(root, { recursive: true, force: true })
    },
  }
}
