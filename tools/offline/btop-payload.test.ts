import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createDeterministicTarGz, runtimeBuildInputs } from "@waffle-os/runtime/tooling"
import {
  BTOP_CONFIG_MEMBER,
  BTOP_CONFIG_PATH,
  BTOP_HOME_DEFAULTS_FILENAME,
} from "../payloads/btop.ts"
import { describePayloadArchive } from "../payloads/archive.ts"
import { verifyReconstructedPathSet } from "../program-source-archive.ts"
import { FAMILY, FAMILY_PAYLOADS } from "../release-schema.ts"
import { prepareBtopPayloadReplay } from "./btop-payload.ts"

test("btop replay binds the sole admitted payload to the archived stock file and exact producer bytes", () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-btop-offline-"))
  try {
    const archived = join(scratch, "archived")
    const stock = join(archived, BTOP_CONFIG_PATH)
    mkdirSync(dirname(stock), { recursive: true })
    const bytes = readFileSync(
      resolve(import.meta.dirname, "../../packages/btop", BTOP_CONFIG_PATH),
    )
    writeFileSync(stock, bytes)
    const path = join("dist", BTOP_HOME_DEFAULTS_FILENAME)
    const file = join(scratch, path)
    mkdirSync(dirname(file))
    const runner = resolve(import.meta.dirname, "replay-stage-program.ts")
    const spec = join(scratch, "replay.json")
    const run = (payload: ReturnType<typeof prepareBtopPayloadReplay>) => {
      const runtimeDir = runtimeBuildInputs().root
      writeFileSync(spec, JSON.stringify({ runtimeDir, programs: [], payload }))
      execFileSync("node", [runner, spec])
    }
    run({ source: stock, member: BTOP_CONFIG_MEMBER, destination: file })
    const { descriptor } = describePayloadArchive(readFileSync(file), path)
    const digest = { bytes: descriptor.compressedBytes, sha256: descriptor.compressedSha256 }
    const admitted = {
      files: [path],
      fileDigests: new Map([[path, digest]]),
      payloads: [
        {
          ...FAMILY_PAYLOADS[FAMILY.BTOP][0]!,
          path,
          filename: BTOP_HOME_DEFAULTS_FILENAME,
          descriptor,
        },
      ],
    }
    const replayDir = join(scratch, "out")
    const expected = new Map<string, Uint8Array>()
    const prepare = () => prepareBtopPayloadReplay(scratch, admitted, archived, replayDir, expected)
    const replay = prepare()
    run(replay)
    verifyReconstructedPathSet(expected, replayDir)
    // Alter only the gzip timestamp. The tar still matches, but the public artifact must not drift.
    const recompressed = readFileSync(replay.destination)
    recompressed.writeUInt32LE(1, 4)
    writeFileSync(replay.destination, recompressed)
    expect(() => verifyReconstructedPathSet(expected, replayDir)).toThrow(/sha256 mismatch/)
    writeFileSync(stock, "changed")
    expect(prepare).toThrow(/Expected stock/)
    writeFileSync(stock, bytes)
    admitted.fileDigests.clear()
    expect(prepare).toThrow(/drifted since admission/)
    admitted.fileDigests.set(path, digest)
    writeFileSync(file, createDeterministicTarGz([{ path: "other.conf", bytes, mode: 0o644 }]))
    expect(prepare).toThrow(/must contain only the stock/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
