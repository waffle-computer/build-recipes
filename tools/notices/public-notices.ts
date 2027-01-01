import { basename } from "node:path"
import { expectedAssetBase, type KnownFamily } from "../release-schema.ts"

const SOURCE_SUMS = "SOURCE-SHA256SUMS"

function isNoticesFile(path: string): boolean {
  const base = basename(path)
  return base === "THIRD_PARTY_NOTICES.txt" || base.endsWith(".NOTICES.txt")
}

/** The name in a release of a file that a family's package admits. */
export function publicFilename(family: KnownFamily, path: string): string {
  return isNoticesFile(path) ? `${family}-NOTICES.txt` : basename(path)
}

/**
 * Where someone who has a program and its notices finds its source. The notices can't name the
 * archive itself, because its name has a hash over them.
 */
export function sourceDirections(family: KnownFamily, releaseTag: string | undefined): string {
  const sums = releaseTag ? `${expectedAssetBase(releaseTag)}${SOURCE_SUMS}` : SOURCE_SUMS
  return `# Source code

The complete source code of these programs is published next to them, free of charge:
the upstream archives, every change to them, the build recipe and the source of the C library.
It is the file ${family}-source-<SHA-256>.tar.gz. Its full name is in
${sums}
REBUILDING.md inside tells how to build the programs again.

`
}

/** The bytes in a release of a file that a family's package admits. */
export function publicBytes(
  family: KnownFamily,
  path: string,
  bytes: Uint8Array,
  releaseTag: string | undefined,
): Uint8Array {
  if (!isNoticesFile(path)) return bytes
  return Buffer.concat([Buffer.from(sourceDirections(family, releaseTag)), bytes])
}
