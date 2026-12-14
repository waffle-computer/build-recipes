import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  createDeterministicTarGz,
  loadWafflifyPreparation,
  runtimeBuildInputs,
  wasiCommandPath,
} from "@waffle-os/runtime/tooling"
import {
  createPinnedWafflifyPreparation,
  readCommittedSdkLock,
  resolvePinnedWafflifyCli,
  sha256Hex,
  verifyInstalledSdkAgainstLock,
  verifyWafflifyArchiveBytes,
  verifyWafflifyBinaryAbi,
} from "./wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")
const FAKE_ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(128, 0)])

function encodeU32(value: number): number[] {
  const bytes: number[] = []
  let current = value >>> 0
  do {
    let byte = current & 0x7f
    current >>>= 7
    if (current !== 0) byte |= 0x80
    bytes.push(byte)
  } while (current !== 0)
  return bytes
}

function encodeName(text: string): number[] {
  const raw = Array.from(Buffer.from(text, "utf8"))
  return encodeU32(raw.length).concat(raw)
}

function wasmSection(id: number, payload: readonly number[]): number[] {
  return [id].concat(encodeU32(payload.length), payload)
}

function wasmBody(instructions: readonly number[]): number[] {
  const body = [0x00].concat(instructions, [0x0b])
  return encodeU32(body.length).concat(body)
}

// Minimal valid WASI Preview 1 module calling clock_time_get(0, 0, 0) (ordinary profile).
function minimalWasiClockGuest(): Uint8Array {
  const bytes = [
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...wasmSection(1, [0x02, 0x60, 0x03, 0x7f, 0x7e, 0x7f, 0x01, 0x7f, 0x60, 0x00, 0x00]),
    ...wasmSection(
      2,
      [0x01].concat(
        encodeName("wasi_snapshot_preview1"),
        encodeName("clock_time_get"),
        [0x00, 0x00],
      ),
    ),
    ...wasmSection(3, [0x01, 0x01]),
    ...wasmSection(5, [0x01, 0x01, 0x01, 0x04]),
    ...wasmSection(
      7,
      [0x02].concat(encodeName("memory"), [0x02, 0x00], encodeName("_start"), [0x00, 0x01]),
    ),
    ...wasmSection(
      10,
      [0x01].concat(wasmBody([0x41, 0x00, 0x42, 0x00, 0x41, 0x00, 0x10, 0x00, 0x1a])),
    ),
  ]
  return new Uint8Array(bytes)
}

// Minimal valid Wasm module with imported shared memory (selects supervised-thread profile).
function minimalSupervisedGuest(): Uint8Array {
  const bytes = [
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...wasmSection(1, [0x01, 0x60, 0x00, 0x00]),
    ...wasmSection(
      2,
      [0x01].concat(encodeName("env"), encodeName("memory"), [0x02, 0x03, 0x01, 0x04]),
    ),
    ...wasmSection(3, [0x01, 0x00]),
    ...wasmSection(
      7,
      [0x02].concat(encodeName("memory"), [0x02, 0x00], encodeName("_start"), [0x00, 0x00]),
    ),
    ...wasmSection(10, [0x01, 0x02, 0x00, 0x0b]),
  ]
  return new Uint8Array(bytes)
}

function makeArchiveFixture(
  entries: ReadonlyArray<{
    readonly path: string
    readonly content: Buffer
    readonly mode?: number
  }>,
): Uint8Array {
  return createDeterministicTarGz(
    entries.map((entry) => ({
      path: entry.path,
      bytes: entry.content,
      mode: entry.mode ?? 0o644,
    })),
  )
}

describe("waffle-sdk.lock.json verification and wafflify CLI resolver", () => {
  test("verifies the committed waffle-sdk.lock.json against installed @waffle-os/runtime", () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const verified = verifyInstalledSdkAgainstLock(REPO_ROOT, lock)
    expect(verified.inputs.version).toBe(lock.runtime.version)
    expect(verified.inputs.waffleHostInterface).toBe(lock.runtime.waffleHostInterface)
    expect(verified.inputs.transformer.commit).toBe(lock.runtime.kernelCommit)
    expect(verified.inputs.revision).toBe(lock.wafflify.revision)
    expect(verified.inputs.interruptRevision).toBe(lock.wafflify.interruptRevision)
  })

  test("rejects mismatched runtime commit, host interface, and revisions", () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const inputs = runtimeBuildInputs()

    expect(() =>
      verifyInstalledSdkAgainstLock(REPO_ROOT, {
        ...lock,
        runtime: { ...lock.runtime, kernelCommit: "0".repeat(40) },
      }),
    ).toThrow(/transformer commit/)

    expect(() =>
      verifyInstalledSdkAgainstLock(REPO_ROOT, {
        ...lock,
        runtime: { ...lock.runtime, waffleHostInterface: inputs.waffleHostInterface + 1 },
      }),
    ).toThrow(/waffleHostInterface/)

    expect(() =>
      verifyInstalledSdkAgainstLock(REPO_ROOT, {
        ...lock,
        wafflify: { ...lock.wafflify, revision: inputs.revision + 1 },
      }),
    ).toThrow(/wafflify revision/)

    expect(() =>
      verifyInstalledSdkAgainstLock(REPO_ROOT, {
        ...lock,
        wafflify: { ...lock.wafflify, interruptRevision: inputs.interruptRevision + 1 },
      }),
    ).toThrow(/interruptRevision/)
  })

  test("rejects tampered archive length, sha256, extra members, and non-ELF binary", () => {
    const lock = readCommittedSdkLock(REPO_ROOT)

    const goodArchive = makeArchiveFixture([
      { path: "LICENSE", content: Buffer.from("MIT\n") },
      { path: "dependency-licenses.txt", content: Buffer.from("licenses\n") },
      { path: "wafflify", content: FAKE_ELF, mode: 0o755 },
    ])
    const goodLock = {
      ...lock,
      wafflify: {
        ...lock.wafflify,
        bytes: goodArchive.byteLength,
        sha256: sha256Hex(goodArchive),
      },
    }
    expect(verifyWafflifyArchiveBytes(goodArchive, goodLock).size).toBe(3)

    expect(() =>
      verifyWafflifyArchiveBytes(goodArchive, {
        ...goodLock,
        wafflify: { ...goodLock.wafflify, bytes: goodArchive.byteLength + 1 },
      }),
    ).toThrow(/archive size/)

    expect(() =>
      verifyWafflifyArchiveBytes(goodArchive, {
        ...goodLock,
        wafflify: { ...goodLock.wafflify, sha256: "f".repeat(64) },
      }),
    ).toThrow(/archive sha256/)

    const extraMember = makeArchiveFixture([
      { path: "LICENSE", content: Buffer.from("MIT\n") },
      { path: "dependency-licenses.txt", content: Buffer.from("licenses\n") },
      { path: "extra.txt", content: Buffer.from("nope\n") },
      { path: "wafflify", content: FAKE_ELF, mode: 0o755 },
    ])
    expect(() =>
      verifyWafflifyArchiveBytes(extraMember, {
        ...lock,
        wafflify: {
          ...lock.wafflify,
          bytes: extraMember.byteLength,
          sha256: sha256Hex(extraMember),
        },
      }),
    ).toThrow(/exact members/)

    const nonElf = makeArchiveFixture([
      { path: "LICENSE", content: Buffer.from("MIT\n") },
      { path: "dependency-licenses.txt", content: Buffer.from("licenses\n") },
      {
        path: "wafflify",
        content: Buffer.from("#!/bin/sh\necho hi\n".padEnd(80, " ")),
        mode: 0o755,
      },
    ])
    expect(() =>
      verifyWafflifyArchiveBytes(nonElf, {
        ...lock,
        wafflify: {
          ...lock.wafflify,
          bytes: nonElf.byteLength,
          sha256: sha256Hex(nonElf),
        },
      }),
    ).toThrow(/not an ELF executable/)
  })

  test("resolves pinned native wafflify CLI, matches SDK Wasm preparation byte-for-byte, and runs Node WASI command with fixed clock", async () => {
    const lock = readCommittedSdkLock(REPO_ROOT)
    const cacheDir = join(REPO_ROOT, ".waffle-cache", "sdk")
    const resolved = await resolvePinnedWafflifyCli(lock, { cacheDir })
    try {
      expect(existsSync(resolved.executablePath)).toBe(true)
      const abi = verifyWafflifyBinaryAbi(resolved.executablePath)
      expect(abi.abi_revision).toBeGreaterThan(0)
      expect(abi.fork_profile).toBe("continuation")

      const ordinaryGuest = minimalWasiClockGuest()
      const supervisedGuest = minimalSupervisedGuest()
      const nativePrep = createPinnedWafflifyPreparation(resolved.executablePath)
      const wasmPrep = await loadWafflifyPreparation()

      for (const [expectedProfile, guestBytes] of [
        ["ordinary", ordinaryGuest],
        ["supervised-thread", supervisedGuest],
      ] as const) {
        const nativeOut = nativePrep.prepare(guestBytes)
        const wasmOut = wasmPrep.prepare(guestBytes)
        expect(nativeOut.operation.receipt.profile).toBe(expectedProfile)
        expect(Buffer.compare(Buffer.from(nativeOut.bytes), Buffer.from(wasmOut.bytes))).toBe(0)
        expect(nativeOut.operation.receipt).toEqual(wasmOut.operation.receipt)
      }

      const runner = wasiCommandPath()
      expect(existsSync(runner)).toBe(true)
      const scratch = mkdtempSync(join(tmpdir(), "waffle-clock-guest-"))
      try {
        const guestPath = join(scratch, "clock.wasm")
        writeFileSync(guestPath, ordinaryGuest)
        execFileSync(
          "node",
          [runner, "--clock-realtime-ns", "1700000000000000000", "--require-clock-read", guestPath],
          { encoding: "utf8" },
        )
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    } finally {
      resolved.dispose()
    }
  }, 60_000)
})
