import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  readWasiLibcPin,
  runtimeBuildInputs,
  WASI_THREADS_TARGET,
} from "@waffle-os/runtime/tooling";
import {
  admittedLicenseFilenamesForFamily,
  deriveUpstreamsFromSourceLock,
  FAMILY_LICENSE_METADATA,
} from "../family-spec.ts";
import { collectFamilySpdxClosure } from "../program-license-closure.ts";
import { LICENSE_CATEGORY, LICENSE_POLICY } from "../program-spdx.ts";
import { FAMILY } from "../release-schema.ts";
import { sha256Hex } from "../runtime-bootstrap.ts";
import { notices } from "../../packages/btop/scripts/notices.ts";
import { btopUpstreams, verifyBtopCxxLicenses, verifyBtopNotices } from "./btop.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const family = FAMILY.BTOP;
const root = join(repoRoot, "packages", family);
const libraries = ["libcxx", "libcxxabi", "libunwind"];

test("btop SPDX closure binds all shipped license texts, bundled sources and pinned LLVM libraries", () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-btop-spdx-"));
  try {
    const metadata = FAMILY_LICENSE_METADATA[family];
    const upstreams = deriveUpstreamsFromSourceLock(repoRoot, family);
    const files = metadata.packageLicenseFiles.concat(metadata.extraLicenseFiles);
    for (const file of files) {
      copyFileSync(join(root, file.sourceRelative), join(scratch, file.publicFilename));
    }
    writeFileSync(join(scratch, "btop.wasm"), "guest");
    writeFileSync(join(scratch, "btop-NOTICES.txt"), notices());
    const names = Array.from(admittedLicenseFilenamesForFamily(family));
    names.sort();
    const artifacts = names.concat("btop.wasm").map((path) => {
      const bytes = readFileSync(join(scratch, path));
      return { path, bytes: bytes.length, sha256: sha256Hex(bytes) };
    });
    const closure = collectFamilySpdxClosure({
      family,
      packageName: family,
      packageVersion: "0.0.0",
      declaredSpdx: metadata.declaredSpdx,
      packageLicensePaths: metadata.packageLicenseFiles.map((copy) => copy.publicFilename),
      admittedRoot: scratch,
      artifacts,
      upstreams,
    });
    expect(closure.category).toBe(LICENSE_CATEGORY.PERMISSIVE);
    expect(closure.policy).toBe(LICENSE_POLICY.PERMISSIVE);
    expect(closure.inBaseClosure).toBe(false);
    expect(closure.licenseTexts.map(({ path }) => path).toSorted()).toEqual(names);
    const byName = new Map(upstreams.map((entry) => [entry.name, entry]));
    expect(byName.get("btop")?.declaredSpdx).toBe("Apache-2.0");
    expect(byName.get("fmt")?.declaredSpdx).toBe("MIT");
    expect(byName.get("widecharwidth")?.declaredSpdx).toBe("CC0-1.0");
    expect(byName.get("Unicode")?.declaredSpdx).toBe("Unicode-3.0");
    const { llvmRevision } = readWasiLibcPin(runtimeBuildInputs().root);
    for (const library of libraries) {
      expect(byName.get(library)).toMatchObject({
        version: llvmRevision,
        declaredSpdx: "Apache-2.0 WITH LLVM-exception",
        licenseTextPaths: [`btop-license-${library}-LICENSE.txt`],
      });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("btop rejects missing or unaccounted C++ notice entries in its lock", () => {
  const lock = JSON.parse(readFileSync(join(root, "sources.lock.json"), "utf8"));
  lock.cxxNotices.other = "digest";
  expect(() => btopUpstreams(lock)).toThrow(/C\+\+ notice inventory/);
  delete lock.cxxNotices.other;
  delete lock.cxxNotices.libunwind;
  expect(() => btopUpstreams(lock)).toThrow(/C\+\+ notice inventory/);
});

test("btop tracked licenses must match the hydrated C++ sysroot", () => {
  const sysroot = mkdtempSync(join(tmpdir(), "waffle-btop-sysroot-"));
  try {
    const directory = join(sysroot, "share", WASI_THREADS_TARGET, "LICENSES");
    mkdirSync(directory, { recursive: true });
    for (const library of libraries) {
      const file = `${library}-LICENSE.TXT`;
      copyFileSync(join(root, "licenses", file), join(directory, file));
    }
    verifyBtopCxxLicenses(root, sysroot);
    writeFileSync(join(directory, "libunwind-LICENSE.TXT"), "different");
    expect(() => verifyBtopCxxLicenses(root, sysroot)).toThrow(/libunwind-LICENSE.TXT differs/);
  } finally {
    rmSync(sysroot, { recursive: true, force: true });
  }
});

test("the btop producer includes every tracked text and the compiled notices", () => {
  const text = notices();
  verifyBtopNotices(root, text);
  const compiled = readFileSync(join(root, "compiled-notices.txt"), "utf8");
  expect(() => verifyBtopNotices(root, text.replace(compiled, ""))).toThrow(
    /compiled source notices/,
  );
  const unicode = readFileSync(join(root, "licenses/Unicode-3.0.txt"), "utf8");
  expect(() => verifyBtopNotices(root, text.replace(unicode, ""))).toThrow(/Unicode-3.0.txt/);
});
