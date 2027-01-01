import assert from "node:assert/strict";

/** The commands in `packages/coreutils/crates/unmodified`, which run uutils without changes. */
export const unmodifiedCoreutils = [
  "base64",
  "basename",
  "comm",
  "dirname",
  "ln",
  "nproc",
  "od",
  "paste",
  "readlink",
  "realpath",
  "rmdir",
  "tac",
  "tee",
  "truncate",
] as const;

const gitUtilities = new Set<string>([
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
  "sleep",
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
  ...unmodifiedCoreutils,
]);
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
]);
const registryUtilities = new Set(["sort", "uniq"]);
const commonOnly = new Set(["clear", "which", "find", "xargs", "sed"]);
const registryCommonOnly = new Set(["find", "xargs", "sed"]);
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
]);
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
]);

export const UUCORE_VERSION = {
  REGISTRY: "0.12.0",
  GIT: "0.13.0",
} as const;

export type UucoreVersion = (typeof UUCORE_VERSION)[keyof typeof UUCORE_VERSION];

export interface ExpectedProgramLocalePolicy {
  readonly versions: readonly UucoreVersion[];
  readonly requiresOwnedSource: boolean;
}

export function expectedProgramLocalePolicy(program: string): ExpectedProgramLocalePolicy {
  if (sharedCoreutilsManifest.has(program)) {
    return {
      versions: [UUCORE_VERSION.REGISTRY, UUCORE_VERSION.GIT],
      requiresOwnedSource: false,
    };
  }
  if (registryCommonOnly.has(program)) {
    return { versions: [UUCORE_VERSION.REGISTRY], requiresOwnedSource: false };
  }
  if (gitUtilities.has(program)) {
    return {
      versions: [UUCORE_VERSION.GIT],
      requiresOwnedSource: ownedCoreutils.has(program),
    };
  }
  throw new Error(`Program ${program} does not have a pinned uucore locale policy`);
}

export function selectCatalogs(program: string, version: string): string[] {
  assert.ok(
    gitUtilities.has(program) || registryUtilities.has(program) || commonOnly.has(program),
    `Unknown program locale policy: ${program}`,
  );
  assert.ok(
    version === UUCORE_VERSION.REGISTRY || version === UUCORE_VERSION.GIT,
    `Unsupported uucore: ${version}`,
  );
  const utilities = version === UUCORE_VERSION.GIT ? gitUtilities : registryUtilities;
  const common = ["uucore/en-US.ftl", "uucore-errors/en-US.ftl"];
  if (!utilities.has(program)) return common;
  const shared = checksumCommon.has(program) ? ["checksum_common/en-US.ftl"] : [];
  return common.concat([`${program}/en-US.ftl`], shared);
}

export function usesProgramCatalogs(program: string): boolean {
  return gitUtilities.has(program) || registryUtilities.has(program);
}
