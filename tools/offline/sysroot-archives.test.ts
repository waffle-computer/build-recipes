import { expect, test } from "bun:test";
import {
  createDeterministicTarGz,
  readWasiLibcPin,
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
} from "@waffle-os/runtime/tooling";
import { FAMILY } from "../release-schema.ts";
import { sha256Hex } from "../runtime-bootstrap.ts";
import { verifiedSysrootFiles } from "./sysroot-archives.ts";

const target = WASI_THREADS_TARGET;
const pin = readWasiLibcPin(runtimeBuildInputs().root);
const libc = `sysroot/lib/${target}/libc.a`;
const libcxx = `sysroot/lib/${target}/eh/libc++.a`;

function archive(path: string) {
  return createDeterministicTarGz([{ path, mode: 0o644, bytes: Buffer.from(path) }]);
}

function fixture(path = libcxx) {
  const c = archive(libc);
  const cxx = archive(path);
  const sysroots = { ...pin.sysroots, [target]: { ...pin.sysroots[target], sha256: sha256Hex(c) } };
  const cxxSysroots = {
    ...pin.cxxSysroots,
    [target]: { ...pin.cxxSysroots[target], sha256: sha256Hex(cxx) },
  };
  return {
    sdk: { ...pin, sysroots, cxxSysroots },
    archives: {
      sysrootArchivesByTarget: new Map([[target, c]]),
      cxxSysrootArchivesByTarget: new Map([[target, cxx]]),
    },
  };
}

test("only btop requires the pinned C++ overlay on its threaded C sysroot", () => {
  const { sdk, archives } = fixture();
  const files = verifiedSysrootFiles(FAMILY.BTOP, target, sdk, archives);
  expect(files.get(`lib/${target}/libc.a`)?.toString()).toBe(libc);
  expect(files.get(`lib/${target}/eh/libc++.a`)?.toString()).toBe(libcxx);
  expect(verifiedSysrootFiles(FAMILY.GIT_WASI, target, sdk, archives).size).toBe(1);
  archives.cxxSysrootArchivesByTarget.clear();
  expect(() => verifiedSysrootFiles(FAMILY.BTOP, target, sdk, archives)).toThrow(/missing C\+\+/);
  archives.cxxSysrootArchivesByTarget.set(target, archive(libc));
  expect(() => verifiedSysrootFiles(FAMILY.BTOP, target, sdk, archives)).toThrow(
    /archived SDK pin/,
  );
});

test("even pinned C++ files must stay inside the sysroot and cannot replace C files", () => {
  const load = (path: string) => {
    const { sdk, archives } = fixture(path);
    return verifiedSysrootFiles(FAMILY.BTOP, target, sdk, archives);
  };
  expect(() => load(libc)).toThrow(/would overwrite/);
  expect(() => load("other/include/header")).toThrow(/unexpected entry outside/);
});
