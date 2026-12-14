import { resolve } from "node:path"
import { runtimeBuildInputs, type WasiBuildRecipe } from "@waffle-os/runtime/tooling"

export const packageRoot = resolve(import.meta.dirname, "..")
export const workspaceRoot = resolve(packageRoot, "../..")
export const waffleSourceRoot = runtimeBuildInputs().root
export const targetDirectory = ".build/ripgrep"
export const targetRoot = resolve(workspaceRoot, targetDirectory)
export const familyRecipe = {
  root: workspaceRoot,
  waffle: waffleSourceRoot,
} satisfies WasiBuildRecipe
