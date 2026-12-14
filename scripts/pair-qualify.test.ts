import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  pinnedRustToolchainChannel,
  sha256,
  verifyRecordedEnvironment,
  type RecordedToolchainEnvironment,
} from "../packages/findutils/scripts/xargs-artifact.ts"
import { runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import { PAIR_PEERS } from "./ci-plan.ts"
import { parsePairQualifyArgs, runPairQualification } from "./pair-qualify.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

function validRecordedEnvironment(): RecordedToolchainEnvironment {
  const sdk = runtimeBuildInputs()
  const libc = JSON.parse(readFileSync(resolve(sdk.root, "scripts/wasi-libc.json"), "utf8")) as {
    readonly tag: string
    readonly wasiSdkVersion: string
    readonly wasiSdkLibcRevision: string
    readonly sysroots: Record<string, { readonly sha256: string }>
  }
  const rustChannel = pinnedRustToolchainChannel(REPO_ROOT)
  return {
    sdkLockSha256: sha256(readFileSync(resolve(REPO_ROOT, "waffle-sdk.lock.json"))),
    runtimeVersion: sdk.version,
    wasiLibcTag: libc.tag,
    wasiLibcSysrootSha256: libc.sysroots["wasm32-wasip1"]!.sha256,
    sdkVersion: `${libc.wasiSdkVersion}\nwasi-libc: ${libc.wasiSdkLibcRevision}\n`,
    rustToolchain: rustChannel,
    rustcVersion: `rustc ${rustChannel} (deadbeef 2026-01-01)`,
    sysrootRecipe: "a".repeat(64),
    libcSha256: "b".repeat(64),
    processObjectSha256: "c".repeat(64),
  }
}

describe("pair-qualify CLI and receipt verification", () => {
  test("parses valid CLI options and rejects missing or unknown flags", () => {
    const parsed = parsePairQualifyArgs([
      "--bundles-dir",
      "/tmp/bundles",
      "--download-receipt",
      "/tmp/bundles/download-receipt.json",
      "--missing-peer",
      PAIR_PEERS.findutils,
      "--output",
      "/tmp/pair.json",
    ])
    expect(parsed.bundlesDir).toBe("/tmp/bundles")
    expect(parsed.downloadReceiptPath).toBe("/tmp/bundles/download-receipt.json")
    expect(parsed.missingPeer).toBe(PAIR_PEERS.findutils)
    expect(parsed.outputPath).toBe("/tmp/pair.json")

    expect(() => parsePairQualifyArgs([])).toThrow(/Missing --bundles-dir/)
    expect(() =>
      parsePairQualifyArgs(["--bundles-dir", "/tmp/bundles", "--missing-peer", "sed"]),
    ).toThrow(/Invalid --missing-peer/)
    expect(() => parsePairQualifyArgs(["--bundles-dir", "/tmp/bundles", "--unknown"])).toThrow(
      /Unknown argument/,
    )
  })

  test("verifyRecordedEnvironment validates lock, rust toolchain, and peer equality without invoking rustc or wasi-sdk", () => {
    const valid = validRecordedEnvironment()
    expect(verifyRecordedEnvironment(valid, REPO_ROOT)).toEqual(valid)
    expect(verifyRecordedEnvironment(valid, REPO_ROOT, valid)).toEqual(valid)

    expect(() =>
      verifyRecordedEnvironment({ ...valid, sdkLockSha256: "0".repeat(64) }, REPO_ROOT),
    ).toThrow(/sdkLockSha256/)
    expect(() =>
      verifyRecordedEnvironment({ ...valid, rustcVersion: "rustc 1.90.0 (stale)" }, REPO_ROOT),
    ).toThrow(/rustcVersion/)
    expect(() => verifyRecordedEnvironment({ ...valid, libcSha256: "not-hex" }, REPO_ROOT)).toThrow(
      /libcSha256/,
    )
    expect(() =>
      verifyRecordedEnvironment(valid, REPO_ROOT, { ...valid, libcSha256: "f".repeat(64) }),
    ).toThrow(/disagrees with peer bundle/)
  })

  test("rejects stale download receipt sha or missing bundle before running echo-wasi tests", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pair-qualify-test-"))
    try {
      const receiptPath = join(scratch, "download-receipt.json")
      writeFileSync(
        receiptPath,
        JSON.stringify({
          schema: "waffle-family-download-receipt/1",
          sha: "0".repeat(40),
          artifacts: [{ family: "coreutils" }, { family: "findutils" }],
        }),
      )
      expect(() =>
        runPairQualification({
          repoRoot: REPO_ROOT,
          bundlesDir: scratch,
          downloadReceiptPath: receiptPath,
          missingPeer: PAIR_PEERS.none,
        }),
      ).toThrow(/Download receipt sha does not match/)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
