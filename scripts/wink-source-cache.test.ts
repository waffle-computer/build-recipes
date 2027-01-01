import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureAtomicPinnedSourceCache,
  isPinnedSourceCacheValid,
  resolvePinnedSourceCache,
} from "../packages/wink/scripts/common.ts";

/** The tests start other processes, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const prefix = "mesa-wink";
const pins = [{ name: "mesaWink", repository: "fixture", revision: "a" }];
const childTimeoutMs = 30_000;

test("a publisher killed after quarantine leaves the source cache repairable", () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "wink-interrupted-"));
  try {
    const { dir } = resolvePinnedSourceCache(cacheDir, prefix, pins);
    mkdirSync(dir);
    const common = join(import.meta.dir, "../packages/wink/scripts/common.ts");
    const script = `
      import { ensureAtomicPinnedSourceCache } from ${JSON.stringify(common)}
      ensureAtomicPinnedSourceCache({
        ...${JSON.stringify({ cacheDir, prefix, pins })},
        populate() {},
        onAfterQuarantine() { process.kill(process.pid, "SIGKILL") },
      })
    `;
    const child = spawnSync(process.execPath, ["-e", script], { timeout: childTimeoutMs });
    expect(child.error).toBeUndefined();
    expect(child.signal).toBe("SIGKILL");
    expect(existsSync(dir)).toBe(false);

    const repaired = ensureAtomicPinnedSourceCache({
      cacheDir,
      prefix,
      pins,
      populate: (stage) => writeFileSync(join(stage, "source"), "repaired"),
    });
    expect(repaired).toBe(dir);
    expect(isPinnedSourceCacheValid(dir, pins)).toBe(true);
    expect(readFileSync(join(dir, "source"), "utf8")).toBe("repaired");
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
}, 60_000);
