import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import type { ProgramOptimizationLevel, WasiGuestVerification } from "@waffle-os/runtime/tooling"
import type { PackageSpdxClosure } from "../program-license-closure.ts"
import type { PublicArtifactSummary } from "../program-source-archive.ts"
import { LICENSE_CATEGORY, LICENSE_POLICY } from "../program-spdx.ts"
import { expectedMediaTypeForFilename } from "../release-schema.ts"
import { sha256Hex } from "../runtime-bootstrap.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../..")
const EVIDENCE_JSON_PATTERN = /\.(?:sizes|source)\.json$/

export function resolveAvailableWasiLibcArchiveDir(): string {
  const sdkArchives = resolve(REPO_ROOT, ".waffle-cache", "sdk", "archives")
  if (existsSync(sdkArchives)) return sdkArchives
  return resolve(REPO_ROOT, ".waffle-cache", "wasi-libc", "archives")
}

function publicFilename(family: string, relPath: string): string {
  const base = basename(relPath)
  if (base === "THIRD_PARTY_NOTICES.txt" || base.endsWith(".NOTICES.txt")) {
    return `${family}-NOTICES.txt`
  }
  return base
}

export function buildPublicAndSpdxForAdmitted(
  family: string,
  root: string,
  admittedFiles: readonly string[],
): { readonly publicArtifacts: PublicArtifactSummary[]; readonly spdx: PackageSpdxClosure } {
  const publicFiles = admittedFiles.filter((relPath) => !EVIDENCE_JSON_PATTERN.test(relPath))
  const publicArtifacts: PublicArtifactSummary[] = publicFiles.map((relPath) => {
    const filename = publicFilename(family, relPath)
    const bytes = readFileSync(resolve(root, relPath))
    const mediaType = expectedMediaTypeForFilename(filename)
    assert.ok(mediaType, `Unexpected public filename ${filename}`)
    return {
      path: filename,
      filename,
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      mediaType,
    }
  })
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
  }
  return { publicArtifacts, spdx }
}

interface FixtureStaging {
  readonly verification?: WasiGuestVerification
  readonly usualForks?: readonly string[]
  readonly optimizationLevel?: ProgramOptimizationLevel
}

export function stageFixtureWithNode(
  rawWasmPath: string,
  destWasmPath: string,
  { verification = {}, usualForks, optimizationLevel }: FixtureStaging = {},
): void {
  const nodeExec = execFileSync("which", ["node"], { encoding: "utf8" }).trim()
  const replayScript = resolve(REPO_ROOT, "tools", "offline", "replay-stage-program.ts")
  const runtimeDir = resolve(REPO_ROOT, "node_modules", "@waffle-os", "runtime")
  const specPath = `${destWasmPath}.spec.json`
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
  )
  try {
    execFileSync(nodeExec, [replayScript, specPath], { cwd: REPO_ROOT, stdio: "inherit" })
  } finally {
    rmSync(specPath, { force: true })
  }
}
