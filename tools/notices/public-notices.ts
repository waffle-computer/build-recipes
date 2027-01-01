import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { readCommitBlobs } from "../program-source-archive.ts";
import { expectedAssetBase, type KnownFamily } from "../release-schema.ts";
import { requiredSourceInputsForFamily } from "../staged-cache/program-key.ts";

const SOURCE_SUMS = "SOURCE-SHA256SUMS";

/** The commit whose recipes built the programs, and the release that they are for. */
export interface ReleasedSource {
  readonly repoRoot: string;
  readonly sourceCommit: string;
  readonly releaseTag?: string | undefined;
}

function isNoticesFile(path: string): boolean {
  const base = basename(path);
  return base === "THIRD_PARTY_NOTICES.txt" || base.endsWith(".NOTICES.txt");
}

/** The name in a release of a file that a family's package admits. */
export function publicFilename(family: KnownFamily, path: string): string {
  return isNoticesFile(path) ? `${family}-NOTICES.txt` : basename(path);
}

/** The GPL wants every changed program to say that it was changed, and when. */
function changeStatement(family: KnownFamily, source: ReleasedSource): string {
  const { repoRoot, sourceCommit } = source;
  const { requiredTrees } = requiredSourceInputsForFamily(family);
  const patches = readCommitBlobs(repoRoot, sourceCommit, requiredTrees)
    .map((blob) => blob.path)
    .filter((path) => path.endsWith(".patch"));
  if (patches.length === 0) return "";
  const date = execFileSync("git", ["show", "-s", "--format=%cs", sourceCommit], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  return `
These programs are changed from the upstream releases. The patches, as of ${date}:
${patches.map((path) => `- ${path}`).join("\n")}
`;
}

/**
 * Where someone who has a program and its notices finds its source, and what was changed in it.
 * The notices can't name the archive itself, because its name has a hash over them.
 */
export function sourceDirections(family: KnownFamily, source: ReleasedSource): string {
  const { releaseTag } = source;
  const sums = releaseTag ? `${expectedAssetBase(releaseTag)}${SOURCE_SUMS}` : SOURCE_SUMS;
  return `# Source code

The complete source code of these programs is published next to them, free of charge:
the upstream archives, every change to them, the build recipe and the source of the C library.
It is the file ${family}-source-<SHA-256>.tar.gz. Its full name is in
${sums}
REBUILDING.md inside tells how to build the programs again.
${changeStatement(family, source)}
`;
}

/** Whoever has a program's notices must be able to find its source and our changes to it. */
export function assertNoticesNameSource(
  family: KnownFamily,
  notices: string,
  source: ReleasedSource,
): void {
  assert.ok(
    notices.startsWith(sourceDirections(family, source)),
    `${family}-NOTICES.txt does not open with the source and the changes of release ${String(source.releaseTag)}`,
  );
}

/** The bytes in a release of a file that a family's package admits. */
export function publicBytes(
  family: KnownFamily,
  path: string,
  bytes: Uint8Array,
  source: ReleasedSource,
): Uint8Array {
  if (!isNoticesFile(path)) return bytes;
  return Buffer.concat([Buffer.from(sourceDirections(family, source)), bytes]);
}
