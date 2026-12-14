import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { WASI_THREADS_TARGET, wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"
import { LICENSE_CATEGORY, LICENSE_POLICY } from "./program-spdx.ts"
import {
  buildCorrespondingSourceArchive,
  prepareExtractedOfflineBuild,
  verifyReconstructedPathSet,
} from "./program-source-archive.ts"
import { readCommittedSdkLock, sha256Hex } from "./runtime-bootstrap.ts"
import {
  createPinnedWafflifyPreparation,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "./wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const SDK_CACHE_DIR = join(REPO_ROOT, ".waffle-cache", "sdk")

function minimalGuest(): Uint8Array {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
    0x01, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x0a, 0x01, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72,
    0x74, 0x00, 0x00, 0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,
  ])
}

describe("corresponding source archives and offline replay", () => {
  test("packages locked deps, preserves distinct recipes vs kernel commits, enforces dual sysroots, and replays archived Wasm parity", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: SDK_CACHE_DIR })
    const resolved = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir: SDK_CACHE_DIR })
    const scratch = mkdtempSync(join(tmpdir(), "waffle-source-archive-test-"))
    try {
      const wafflifyArchivePath = join(
        SDK_CACHE_DIR,
        "archives",
        `${lock.wafflify.sha256}-${lock.wafflify.filename}`,
      )
      const wafflifyArchiveBytes = readFileSync(wafflifyArchivePath)
      const recipesCommit = "1".repeat(40)
      const recipesTree = "2".repeat(40)
      expect(recipesCommit).not.toBe(lock.runtime.kernelCommit)

      const fakeSpdx = {
        schema: "waffle-spdx-closure/1" as const,
        policy: LICENSE_POLICY.PERMISSIVE,
        inBaseClosure: true,
        declaredSpdx: "MIT",
        selectedBranches: ["MIT"],
        effectiveSpdx: "MIT",
        category: LICENSE_CATEGORY.PERMISSIVE,
        licenseTexts: [],
        components: [],
        artifacts: [],
      }

      // Rejects self-referencing sums/catalogs in publicArtifacts.
      expect(() =>
        buildCorrespondingSourceArchive({
          repoRoot: REPO_ROOT,
          family: "ripgrep",
          assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
          sourceCommit: recipesCommit,
          sourceTree: recipesTree,
          lock,
          runtimeTarballBytes: sdk.tarball.archiveBytes,
          wafflifyArchiveBytes,
          targets: [wasiTarget, WASI_THREADS_TARGET],
          spdx: fakeSpdx,
          publicArtifacts: [
            {
              path: "catalog.json",
              filename: "catalog.json",
              bytes: 10,
              sha256: "a".repeat(64),
              mediaType: "application/json",
            },
          ],
          trackedPaths: ["waffle-sdk.lock.json"],
        }),
      ).toThrow(/must exclude catalog\.json/)

      const built = buildCorrespondingSourceArchive({
        repoRoot: REPO_ROOT,
        family: "ripgrep",
        assetBase: "https://packages.waffleos.dev/v1/program-releases/programs-v0.0.32/",
        sourceCommit: recipesCommit,
        sourceTree: recipesTree,
        lock,
        runtimeTarballBytes: sdk.tarball.archiveBytes,
        wafflifyArchiveBytes,
        targets: [wasiTarget, WASI_THREADS_TARGET],
        spdx: fakeSpdx,
        publicArtifacts: [
          {
            path: "rg.wasm",
            filename: "rg.wasm",
            bytes: 128,
            sha256: "b".repeat(64),
            mediaType: "application/wasm",
          },
        ],
        trackedPaths: ["waffle-sdk.lock.json", "package.json"],
      })
      expect(built.receipt.sourceCommit).toBe(recipesCommit)
      expect(built.receipt.kernelCommit).toBe(lock.runtime.kernelCommit)
      expect(built.receipt.archiveUrl).toContain(built.receipt.archiveSha256)

      // Prepare mock dual sysroots for wasiTarget and WASI_THREADS_TARGET.
      const sysrootOrdinary = join(scratch, "sysroot-ordinary")
      const sysrootThreads = join(scratch, "sysroot-threads")
      mkdirSync(join(sysrootOrdinary, "lib", wasiTarget), { recursive: true })
      mkdirSync(join(sysrootThreads, "lib", WASI_THREADS_TARGET), { recursive: true })

      // Rejects missing threads sysroot and swapped target sysroots.
      expect(() =>
        prepareExtractedOfflineBuild({
          archiveBytes: built.archiveBytes,
          receipt: built.receipt,
          lock,
          sysrootsByTarget: new Map<WasiTarget, string>([[wasiTarget, sysrootOrdinary]]),
        }),
      ).toThrow(/missing sysroot for target wasm32-wasip1-threads/)

      expect(() =>
        prepareExtractedOfflineBuild({
          archiveBytes: built.archiveBytes,
          receipt: built.receipt,
          lock,
          sysrootsByTarget: new Map<WasiTarget, string>([
            [wasiTarget, sysrootThreads],
            [WASI_THREADS_TARGET, sysrootOrdinary],
          ]),
        }),
      ).toThrow(/swapped target/)

      // Hydrate offline build cleanly and replay archived Wasm preparation vs native CLI.
      const hydrated = prepareExtractedOfflineBuild({
        archiveBytes: built.archiveBytes,
        receipt: built.receipt,
        lock,
        sysrootsByTarget: new Map<WasiTarget, string>([
          [wasiTarget, sysrootOrdinary],
          [WASI_THREADS_TARGET, sysrootThreads],
        ]),
        expectedPaths: built.receipt.includedPaths,
      })
      try {
        const archivedWasmPrep = await hydrated.loadArchivedWafflifyWasm()
        const nativePrep = createPinnedWafflifyPreparation(resolved.executablePath, sdk.tooling, {
          expectedBinarySha256: resolved.binarySha256,
        })
        const guest = minimalGuest()
        const nativeOut = nativePrep.prepare(guest)
        const wasmOut = archivedWasmPrep.prepare(guest)
        expect(sha256Hex(nativeOut.bytes)).toBe(sha256Hex(wasmOut.bytes))
        expect(nativeOut.operation.receipt).toEqual(wasmOut.operation.receipt)

        // verifyReconstructedPathSet rejects omitted paths.
        const outDir = join(scratch, "reconstructed")
        mkdirSync(outDir, { recursive: true })
        writeFileSync(join(outDir, "a.wasm"), Buffer.from("aaa"))
        writeFileSync(join(outDir, "b.wasm"), Buffer.from("bbb"))
        const expectedMap = new Map<string, Uint8Array>([
          ["a.wasm", Buffer.from("aaa")],
          ["b.wasm", Buffer.from("bbb")],
        ])
        verifyReconstructedPathSet(expectedMap, outDir, ["a.wasm", "b.wasm"])
        expect(() => verifyReconstructedPathSet(expectedMap, outDir, ["a.wasm"])).toThrow(
          /without omissions/,
        )
      } finally {
        hydrated.dispose()
      }
    } finally {
      resolved.dispose()
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 60_000)
})
