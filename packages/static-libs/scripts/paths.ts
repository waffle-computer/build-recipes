import { resolve } from "node:path"

export const staticLibsPackageRoot = resolve(import.meta.dirname, "..")
export const repoRoot = resolve(staticLibsPackageRoot, "../..")
