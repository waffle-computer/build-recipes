import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { ProgramOptimizationLevel, WasiGuestVerification } from "@waffle-os/runtime/tooling";
import { publicBytes, publicFilename, type ReleasedSource } from "../notices/public-notices.ts";
import type { PackageSpdxClosure } from "../program-license-closure.ts";
import type { PublicArtifactSummary } from "../program-source-archive.ts";
import { LICENSE_CATEGORY, LICENSE_POLICY } from "../program-spdx.ts";
import { expectedMediaTypeForFilename, type KnownFamily } from "../release-schema.ts";
import { sha256Hex } from "../runtime-bootstrap.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const EVIDENCE_JSON_PATTERN = /\.(?:sizes|source)\.json$/;

export function resolveAvailableWasiLibcArchiveDir(): string {
  const sdkArchives = resolve(REPO_ROOT, ".waffle-cache", "sdk", "archives");
  if (existsSync(sdkArchives)) return sdkArchives;
  return resolve(REPO_ROOT, ".waffle-cache", "wasi-libc", "archives");
}

/**
 * A repository in `scratch` whose only commit has the files of this checkout, with its local edits. A
 * proof refuses a checkout with edits, and these tests also run in one.
 */
export function createSourceRepository(scratch: string) {
  const root = join(scratch, "repository");
  // The notices name the day of the commit, which must not change between two commits of a test.
  const env = { ...process.env, GIT_COMMITTER_DATE: "2026-01-01T12:00:00Z" };
  const git = (args: readonly string[]) => {
    const identity = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid"];
    return execFileSync("git", identity.concat(args), { cwd: root, encoding: "utf8", env }).trim();
  };
  const commit = (): string => {
    git(["commit", "--quiet", "--message", "Fixture"]);
    return git(["rev-parse", "HEAD"]);
  };
  mkdirSync(root);
  git(["init", "--quiet"]);
  git([`--git-dir=${join(root, ".git")}`, `--work-tree=${REPO_ROOT}`, "add", "--all", REPO_ROOT]);
  git(["checkout-index", "--all"]);
  return {
    root,
    git,
    firstCommit: commit(),
    commitEdits(): string {
      git(["add", "--update"]);
      return commit();
    },
  };
}

export function buildPublicAndSpdxForAdmitted(
  family: KnownFamily,
  root: string,
  admittedFiles: readonly string[],
  source: ReleasedSource,
): { readonly publicArtifacts: PublicArtifactSummary[]; readonly spdx: PackageSpdxClosure } {
  const publicFiles = admittedFiles.filter((relPath) => !EVIDENCE_JSON_PATTERN.test(relPath));
  const publicArtifacts: PublicArtifactSummary[] = publicFiles.map((relPath) => {
    const filename = publicFilename(family, relPath);
    const bytes = publicBytes(family, relPath, readFileSync(resolve(root, relPath)), source);
    const mediaType = expectedMediaTypeForFilename(filename);
    assert.ok(mediaType, `Unexpected public filename ${filename}`);
    return {
      path: filename,
      filename,
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      mediaType,
    };
  });
  const spdx: PackageSpdxClosure = {
    schema: "waffle-spdx-closure/1",
    policy: LICENSE_POLICY.PERMISSIVE,
    inBaseClosure: false,
    declaredSpdx: "MIT",
    selectedBranches: ["MIT"],
    effectiveSpdx: "MIT",
    category: LICENSE_CATEGORY.PERMISSIVE,
    licenseTexts: [{ path: "LICENSE", bytes: 4, sha256: sha256Hex(Buffer.from("MIT\n")) }],
    components: [
      {
        name: family,
        version: "0.0.0",
        role: "package",
        declaredSpdx: "MIT",
        selectedBranches: ["MIT"],
        effectiveSpdx: "MIT",
        category: LICENSE_CATEGORY.PERMISSIVE,
        licenseTexts: [{ path: "LICENSE", sha256: sha256Hex(Buffer.from("MIT\n")) }],
      },
    ],
    artifacts: publicArtifacts.map((item) => ({
      path: item.path,
      bytes: item.bytes,
      sha256: item.sha256,
      effectiveSpdx: "MIT",
      selectedBranches: ["MIT"],
      category: LICENSE_CATEGORY.PERMISSIVE,
      componentCount: 1,
    })),
  };
  return { publicArtifacts, spdx };
}

interface FixtureStaging {
  readonly verification?: WasiGuestVerification;
  readonly usualForks?: readonly string[];
  readonly optimizationLevel?: ProgramOptimizationLevel;
}

export function stageFixtureWithNode(
  rawWasmPath: string,
  destWasmPath: string,
  { verification = {}, usualForks, optimizationLevel }: FixtureStaging = {},
): void {
  const nodeExec = execFileSync("which", ["node"], { encoding: "utf8" }).trim();
  const replayScript = resolve(REPO_ROOT, "tools", "offline", "replay-stage-program.ts");
  const runtimeDir = resolve(REPO_ROOT, "node_modules", "@waffle-os", "runtime");
  const specPath = `${destWasmPath}.spec.json`;
  writeFileSync(
    specPath,
    JSON.stringify({
      runtimeDir,
      programs: [
        {
          id: basename(destWasmPath, ".wasm"),
          rawWasmPath,
          destWasmPath,
          verification,
          usualForks,
          optimizationLevel,
          emitSymbols: false,
        },
      ],
    }),
  );
  try {
    execFileSync(nodeExec, [replayScript, specPath], { cwd: REPO_ROOT, stdio: "inherit" });
  } finally {
    rmSync(specPath, { force: true });
  }
}
