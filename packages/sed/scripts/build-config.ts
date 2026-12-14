import { resolve } from "node:path"
import { runtimeBuildInputs, wasiTarget, type WasiBuildRecipe } from "@waffle-os/runtime/tooling"

export const packageRoot = resolve(import.meta.dirname, "..")
export const workspaceRoot = resolve(packageRoot, "../..")
export const waffleSourceRoot = runtimeBuildInputs().root
export const targetDirectory = ".build/sed"
export const releaseDirectory = resolve(workspaceRoot, targetDirectory, wasiTarget, "release")
export const familyRecipe = {
  root: workspaceRoot,
  waffle: waffleSourceRoot,
} satisfies WasiBuildRecipe
