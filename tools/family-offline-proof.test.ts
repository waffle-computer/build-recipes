import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import { stageProgram } from "@waffle-os/runtime/tooling"
import { FAMILY } from "./release-schema.ts"
import { verifyFamilyOfflineProof } from "./family-offline-proof.ts"
import { admitProgramArtifacts } from "./program-admission.ts"
import type { PackageSpdxClosure } from "./program-license-closure.ts"
import { wasiLibcNotices } from "./program-notices.ts"
import { LICENSE_CATEGORY, LICENSE_POLICY } from "./program-spdx.ts"
import { readCommittedSdkLock, sha256Hex } from "./runtime-bootstrap.ts"
import {
  defaultSdkCacheDir,
  verifyAndLoadInstalledSdk,
  withPinnedWafflifyPreparation,
} from "./wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

function minimalGuest(): Uint8Array {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
    0x01, 0x00, 0x05, 0x05, 0x01, 0x01, 0x01, 0x80, 0x20, 0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d,
    0x6f, 0x72, 0x79, 0x02, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x0a, 0x04,
    0x01, 0x02, 0x00, 0x0b,
  ])
}

function buildMinimalSpdx(publicArtifact: {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}): PackageSpdxClosure {
  return {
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
        name: "python",
        version: "0.0.0",
        role: "package",
        declaredSpdx: "MIT",
        selectedBranches: ["MIT"],
        effectiveSpdx: "MIT",
        category: LICENSE_CATEGORY.PERMISSIVE,
        licenseTexts: [{ path: "LICENSE", sha256: sha256Hex(Buffer.from("MIT\n")) }],
      },
    ],
    artifacts: [
      {
        path: publicArtifact.path,
        bytes: publicArtifact.bytes,
        sha256: publicArtifact.sha256,
        effectiveSpdx: "MIT",
        selectedBranches: ["MIT"],
        category: LICENSE_CATEGORY.PERMISSIVE,
        componentCount: 1,
      },
    ],
  }
}

describe("verifyFamilyOfflineProof", () => {
  test("rejects missing or empty Python upstream archive before hydrating", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
      cacheDir: defaultSdkCacheDir(REPO_ROOT),
    })
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim()
    const scratch = mkdtempSync(join(tmpdir(), "waffle-offline-proof-python-"))
    try {
      const emptyArchiveDir = join(scratch, "empty-archives")
      mkdirSync(emptyArchiveDir, { recursive: true })
      const rawWasm = join(scratch, "awk.wasm")
      writeFileSync(rawWasm, minimalGuest())
      const distDir = join(scratch, "dist")
      mkdirSync(distDir, { recursive: true })
      await withPinnedWafflifyPreparation((prepare) => {
        stageProgram(rawWasm, join(distDir, "awk.wasm"), {}, undefined, {
          prepare,
          emitReferences: false,
        })
      })
      const notices = wasiLibcNotices()
      writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), notices)
      const admitted = admitProgramArtifacts(scratch, {
        family: FAMILY.AWK,
        requireCompanions: true,
        files: ["dist/awk.wasm", "dist/awk-program.json", "dist/THIRD_PARTY_NOTICES.txt"],
      })
      const wasmBytes = readFileSync(join(distDir, "awk.wasm"))
      const pub = {
        path: "awk.wasm",
        filename: "awk.wasm",
        bytes: wasmBytes.byteLength,
        sha256: sha256Hex(wasmBytes),
        mediaType: "application/wasm",
      }
      const spdx = buildMinimalSpdx(pub)

      // Omitting WAFFLE_UPSTREAM_ARCHIVE_DIR for python must fail closed.
      await assert.rejects(
        verifyFamilyOfflineProof({
          repoRoot: REPO_ROOT,
          family: FAMILY.PYTHON,
          packageRoot: scratch,
          sourceCommit: commit,
          lock,
          sdk,
          spdx,
          publicArtifacts: [pub],
          admitted,
          rawRoutes: [{ routeId: "python-cpython-c", wasmPath: rawWasm }],
          upstreamArchiveDir: undefined,
        }),
        /requires WAFFLE_UPSTREAM_ARCHIVE_DIR/,
      )

      // Empty archive directory missing the CPython upstream tarball must fail closed.
      await assert.rejects(
        verifyFamilyOfflineProof({
          repoRoot: REPO_ROOT,
          family: FAMILY.PYTHON,
          packageRoot: scratch,
          sourceCommit: commit,
          lock,
          sdk,
          spdx,
          publicArtifacts: [pub],
          admitted,
          rawRoutes: [{ routeId: "python-cpython-c", wasmPath: rawWasm }],
          upstreamArchiveDir: emptyArchiveDir,
        }),
        /Missing pre-downloaded cpython archive/,
      )
      expect(admitted.programs).toHaveLength(1)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)
})
