import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createDeterministicTarGz, runtimeBuildInputs } from "@waffle-os/runtime/tooling";
import { configFilename } from "../payloads/stock-config.ts";
import { describePayloadArchive } from "../payloads/archive.ts";
import { verifyReconstructedPathSet } from "../program-source-archive.ts";
import { STOCK_CONFIGS, FAMILY_PAYLOADS, FAMILY } from "../release-schema.ts";
import { prepareConfigReplay } from "./config-payload.ts";

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

test.each([FAMILY.BTOP, FAMILY.FASTFETCH] as const)(
  "%s replay binds the sole admitted payload to the archived stock file and exact producer bytes",
  (family) => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-config-offline-"));
    try {
      const archived = join(scratch, "archived");
      const stock = join(archived, STOCK_CONFIGS[family].source);
      mkdirSync(dirname(stock), { recursive: true });
      const bytes = readFileSync(
        resolve(import.meta.dirname, "../../packages", family, STOCK_CONFIGS[family].source),
      );
      writeFileSync(stock, bytes);
      const path = join("dist", configFilename(family));
      const file = join(scratch, path);
      mkdirSync(dirname(file));
      const runner = resolve(import.meta.dirname, "replay-stage-program.ts");
      const spec = join(scratch, "replay.json");
      const run = (payload: ReturnType<typeof prepareConfigReplay>) => {
        const runtimeDir = runtimeBuildInputs().root;
        writeFileSync(spec, JSON.stringify({ runtimeDir, programs: [], payload }));
        execFileSync("node", [runner, spec]);
      };
      run({ source: stock, member: STOCK_CONFIGS[family].member, destination: file });
      const { descriptor } = describePayloadArchive(readFileSync(file), path);
      const digest = { bytes: descriptor.compressedBytes, sha256: descriptor.compressedSha256 };
      const admitted = {
        files: [path],
        fileDigests: new Map([[path, digest]]),
        payloads: [
          {
            ...FAMILY_PAYLOADS[family][0]!,
            path,
            filename: configFilename(family),
            descriptor,
          },
        ],
      };
      const replayDir = join(scratch, "out");
      const expected = new Map<string, Uint8Array>();
      const prepare = () =>
        prepareConfigReplay(family, scratch, admitted, archived, replayDir, expected);
      const replay = prepare();
      run(replay);
      verifyReconstructedPathSet(expected, replayDir);
      // Alter only the gzip timestamp. The tar still matches, but the public artifact must not drift.
      const recompressed = readFileSync(replay.destination);
      recompressed.writeUInt32LE(1, 4);
      writeFileSync(replay.destination, recompressed);
      expect(() => verifyReconstructedPathSet(expected, replayDir)).toThrow(/sha256 mismatch/);
      writeFileSync(stock, "changed");
      expect(prepare).toThrow(/Expected stock/);
      writeFileSync(stock, bytes);
      admitted.fileDigests.clear();
      expect(prepare).toThrow(/drifted since admission/);
      admitted.fileDigests.set(path, digest);
      writeFileSync(file, createDeterministicTarGz([{ path: "other.conf", bytes, mode: 0o644 }]));
      expect(prepare).toThrow(/must contain only the stock/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
