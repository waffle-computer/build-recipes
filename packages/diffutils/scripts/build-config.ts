import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { runtimeBuildInputs, type WasiBuildRecipe } from "@waffle-os/runtime/tooling"
import { pinnedArchive } from "../../../tools/offline/upstream-archives.ts"
import { FAMILY } from "../../../tools/release-schema.ts"

export interface SourceLock {
  readonly upstream: {
    readonly version: string
    readonly archive: string
    readonly archiveSha256: string
    readonly archiveBytes: number
    readonly license: string
  }
}

export const packageRoot = resolve(import.meta.dirname, "..")
export const sourceLock: SourceLock = JSON.parse(
  readFileSync(resolve(packageRoot, "sources.lock.json"), "utf8"),
)
export const upstreamArchive = pinnedArchive(FAMILY.DIFFUTILS, sourceLock.upstream)
export const workspaceRoot = resolve(packageRoot, "../..")
export const source = resolve(packageRoot, ".sources/diffutils")
export const buildDirectory = resolve(packageRoot, ".build/build")
export const releaseDirectory = resolve(buildDirectory, "src")
export const familyRecipe = {
  root: workspaceRoot,
  waffle: runtimeBuildInputs().root,
} satisfies WasiBuildRecipe

// Both builds resolve the pager in the shell's PATH, independent of the build machine.
export const configureOptions = [
  "--disable-nls",
  "--disable-rpath",
  "--without-libiconv-prefix",
  "--without-libintl-prefix",
  "ac_cv_path_PR_PROGRAM=pr",
]
