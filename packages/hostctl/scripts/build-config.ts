import { resolve } from "node:path"
import { runtimeBuildInputs, wasiTarget, type WasiBuildRecipe } from "@waffle-os/runtime/tooling"

export const packageRoot = resolve(import.meta.dirname, "..")
export const workspaceRoot = resolve(packageRoot, "../..")
export const targetDirectory = ".build/hostctl"
export const targetRoot = resolve(workspaceRoot, targetDirectory)
export const releaseDirectory = resolve(targetRoot, wasiTarget, "release")

export const familyRecipe = {
  root: workspaceRoot,
  target: wasiTarget,
  waffle: runtimeBuildInputs().root,
} satisfies WasiBuildRecipe
