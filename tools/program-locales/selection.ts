import assert from "node:assert/strict"

const gitUtilities = new Set([
  "cat",
  "echo",
  "head",
  "ls",
  "env",
  "cut",
  "mkdir",
  "seq",
  "tail",
  "tr",
  "wc",
  "touch",
  "rm",
  "cp",
  "mv",
  "nl",
  "date",
  "dd",
  "b2sum",
  "cksum",
  "md5sum",
  "sha1sum",
  "sha224sum",
  "sha256sum",
  "sha384sum",
  "sha512sum",
  "sum",
])
// Every checksum utility except legacy sum also reads the shared checksum messages.
const checksumCommon = new Set([
  "b2sum",
  "cksum",
  "md5sum",
  "sha1sum",
  "sha224sum",
  "sha256sum",
  "sha384sum",
  "sha512sum",
])
const registryUtilities = new Set(["sort", "uniq"])
const commonOnly = new Set(["clear", "which", "find", "xargs", "sed"])
const registryCommonOnly = new Set(["find", "xargs", "sed"])
const sharedCoreutilsManifest = new Set([
  "env",
  "ls",
  "sort",
  "uniq",
  "nl",
  "touch",
  "rm",
  "cp",
  "mv",
  "which",
])
const ownedCoreutils = new Set([
  "b2sum",
  "cksum",
  "md5sum",
  "sha1sum",
  "sha224sum",
  "sha256sum",
  "sha384sum",
  "sha512sum",
  "sum",
  "cat",
  "mkdir",
  "seq",
  "tail",
  "head",
  "dd",
])

export type UucoreVersion = "0.12.0" | "0.13.0"

export interface ExpectedProgramLocalePolicy {
  readonly versions: readonly UucoreVersion[]
  readonly requiresOwnedSource: boolean
}

export function expectedProgramLocalePolicy(program: string): ExpectedProgramLocalePolicy {
  if (sharedCoreutilsManifest.has(program)) {
    return { versions: ["0.12.0", "0.13.0"], requiresOwnedSource: false }
  }
  if (registryCommonOnly.has(program)) {
    return { versions: ["0.12.0"], requiresOwnedSource: false }
  }
  if (gitUtilities.has(program)) {
    return { versions: ["0.13.0"], requiresOwnedSource: ownedCoreutils.has(program) }
  }
  throw new Error(`Program ${program} does not have a pinned uucore locale policy`)
}

export function selectCatalogs(program: string, version: string): string[] {
  assert.ok(
    gitUtilities.has(program) || registryUtilities.has(program) || commonOnly.has(program),
    `Unknown program locale policy: ${program}`,
  )
  assert.ok(version === "0.12.0" || version === "0.13.0", `Unsupported uucore: ${version}`)
  const utilities = version === "0.13.0" ? gitUtilities : registryUtilities
  const common = ["uucore/en-US.ftl", "uucore-errors/en-US.ftl"]
  if (!utilities.has(program)) return common
  const shared = checksumCommon.has(program) ? ["checksum_common/en-US.ftl"] : []
  return common.concat([`${program}/en-US.ftl`], shared)
}

export function usesProgramCatalogs(program: string): boolean {
  return gitUtilities.has(program) || registryUtilities.has(program)
}
