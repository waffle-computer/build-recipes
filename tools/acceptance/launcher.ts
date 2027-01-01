import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ProgramPackage } from "@waffle-os/runtime/programs";
import { LAUNCHER_PATH } from "./launch.ts";
import { compileTestGuest } from "./test-guest.ts";

let compiled: Uint8Array | undefined;

function compileLauncher(): Uint8Array {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-launcher-"));
  try {
    const output = join(scratch, "launcher.wasm");
    compileTestGuest(resolve(import.meta.dirname, "launcher.c"), output);
    return new Uint8Array(readFileSync(output));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The launcher that a session starts its programs with. It is compiled once in each test process. */
export function launcherPackage(): ProgramPackage {
  compiled ??= compileLauncher();
  const bytes = compiled;
  return {
    name: "acceptance-launcher",
    programs: [{ path: LAUNCHER_PATH, source: () => Promise.resolve(bytes) }],
  };
}
