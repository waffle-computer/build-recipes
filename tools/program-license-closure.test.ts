import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  WASI_THREADS_TARGET,
  readWasiLibcPin,
  runtimeBuildInputs,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  collectFamilySpdxClosure,
  familyLicensePolicy,
  SPDX_CLOSURE_SCHEMA,
} from "./program-license-closure.ts"
import { wasiLibcNotices } from "./program-notices.ts"
import { LICENSE_CATEGORY, LICENSE_POLICY } from "./program-spdx.ts"

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex")
}

function buildMockCargoMetadata(crateDir: string, extraCrateDir?: string) {
  const packages: Record<string, unknown>[] = [
    {
      id: "demo-root 0.1.0",
      name: "demo-root",
      version: "0.1.0",
      license: "MIT",
      source: null,
      manifest_path: join(crateDir, "Cargo.toml"),
    },
  ]
  const deps: Record<string, unknown>[] = []
  const nodes: Record<string, unknown>[] = [{ id: "demo-root 0.1.0", deps }]
  if (extraCrateDir) {
    packages.push({
      id: "thread-only-dep 1.2.3",
      name: "thread-only-dep",
      version: "1.2.3",
      license: "Apache-2.0",
      source: "registry+https://github.com/rust-lang/crates.io-index",
      manifest_path: join(extraCrateDir, "Cargo.toml"),
    })
    deps.push({ pkg: "thread-only-dep 1.2.3", dep_kinds: [{ kind: null }] })
    nodes.push({ id: "thread-only-dep 1.2.3", deps: [] })
  }
  return { packages, resolve: { nodes } }
}

describe("family SPDX license closure", () => {
  test("enforces fixed base permissive closure and explicit copyleft opt-in only for diffutils and git-wasi", () => {
    expect(familyLicensePolicy("coreutils")).toEqual({
      inBaseClosure: true,
      policy: LICENSE_POLICY.PERMISSIVE,
    })
    expect(familyLicensePolicy("grep")).toEqual({
      inBaseClosure: true,
      policy: LICENSE_POLICY.PERMISSIVE,
    })
    expect(familyLicensePolicy("awk")).toEqual({
      inBaseClosure: false,
      policy: LICENSE_POLICY.PERMISSIVE,
    })
    expect(familyLicensePolicy("diffutils")).toEqual({
      inBaseClosure: false,
      policy: LICENSE_POLICY.COPYLEFT_OPT_IN,
    })
    expect(familyLicensePolicy("git-wasi")).toEqual({
      inBaseClosure: false,
      policy: LICENSE_POLICY.COPYLEFT_OPT_IN,
    })
  })

  test("resolves texts strictly through admitted artifacts, derives wasi-libc from SDK pin, merges multi-target Cargo graphs, and rejects drift", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-spdx-closure-"))
    try {
      const licPath = join(scratch, "LICENSE")
      const noticesPath = join(scratch, "awk-NOTICES.txt")
      const wasmPath = join(scratch, "awk.wasm")
      const licText = "MIT License\n"
      const noticesText = wasiLibcNotices()
      const wasmBytes = Buffer.from("fake-wasm")
      writeFileSync(licPath, licText)
      writeFileSync(noticesPath, noticesText)
      writeFileSync(wasmPath, wasmBytes)

      const artifacts = [
        { path: "LICENSE", bytes: Buffer.byteLength(licText), sha256: sha256(licText) },
        { path: "awk.wasm", bytes: wasmBytes.byteLength, sha256: sha256(wasmBytes) },
        {
          path: "awk-NOTICES.txt",
          bytes: Buffer.byteLength(noticesText),
          sha256: sha256(noticesText),
        },
      ]

      const closure = collectFamilySpdxClosure({
        family: "awk",
        packageName: "awk",
        packageVersion: "0.0.1",
        declaredSpdx: "MIT",
        packageLicensePaths: ["LICENSE"],
        admittedRoot: scratch,
        artifacts,
        upstreams: [
          {
            name: "onetrueawk",
            version: "20250116",
            declaredSpdx: "Lucent Technologies permissive license",
            licenseTextPaths: ["LICENSE"],
          },
        ],
      })
      const libcPin = readWasiLibcPin(runtimeBuildInputs().root)
      const libcComp = closure.components.find((entry) => entry.role === "wasi-libc")
      expect(closure.schema).toBe(SPDX_CLOSURE_SCHEMA)
      expect(closure.category).toBe(LICENSE_CATEGORY.PERMISSIVE)
      expect(closure.selectedBranches).toContain("LicenseRef-Lucent-One-True-Awk")
      expect(libcComp?.version).toBe(`${libcPin.tag}+${libcPin.commit.slice(0, 12)}`)
      expect(libcComp?.source).toBe(libcPin.sourceUrl)

      // Rejects package license text that is NOT part of the admitted artifact inventory.
      writeFileSync(join(scratch, "OUTSIDE_LICENSE.txt"), "MIT\n")
      expect(() =>
        collectFamilySpdxClosure({
          family: "awk",
          packageName: "awk",
          packageVersion: "0.0.1",
          declaredSpdx: "MIT",
          packageLicensePaths: ["OUTSIDE_LICENSE.txt"],
          admittedRoot: scratch,
          artifacts,
        }),
      ).toThrow(/must be part of the admitted artifact inventory/)

      // Rejects admitted artifact whose on-disk hash drifted.
      expect(() =>
        collectFamilySpdxClosure({
          family: "awk",
          packageName: "awk",
          packageVersion: "0.0.1",
          declaredSpdx: "MIT",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts: [
            { path: "LICENSE", bytes: Buffer.byteLength(licText), sha256: "f".repeat(64) },
            artifacts[1]!,
            artifacts[2]!,
          ],
        }),
      ).toThrow(/sha256 drift/)

      // Multi-target Cargo graph merges thread-only dependencies into SPDX closure.
      const crateDir = join(scratch, "crate-root")
      const threadCrateDir = join(scratch, "crate-thread")
      mkdirSync(crateDir, { recursive: true })
      mkdirSync(threadCrateDir, { recursive: true })
      writeFileSync(join(crateDir, "LICENSE"), "MIT\n")
      writeFileSync(join(threadCrateDir, "LICENSE-APACHE"), "Apache 2.0\n")
      const metadataByTarget = new Map<WasiTarget, unknown>([
        [wasiTarget, buildMockCargoMetadata(crateDir)],
        [WASI_THREADS_TARGET, buildMockCargoMetadata(crateDir, threadCrateDir)],
      ])
      const multiTargetClosure = collectFamilySpdxClosure({
        family: "ripgrep",
        packageName: "ripgrep",
        packageVersion: "0.0.1",
        declaredSpdx: "MIT",
        packageLicensePaths: ["LICENSE"],
        admittedRoot: scratch,
        artifacts,
        cargoGraphs: [
          {
            manifestRoot: scratch,
            roots: ["demo-root"],
            targets: [wasiTarget, WASI_THREADS_TARGET],
            metadataByTarget,
          },
        ],
      })
      expect(multiTargetClosure.components.some((c) => c.name === "thread-only-dep")).toBe(true)

      // Base family rejects copyleft; opt-in family accepts GPL-3.0-or-later; GPL-2.0-only + Apache-2.0 rejected.
      expect(() =>
        collectFamilySpdxClosure({
          family: "grep",
          packageName: "grep",
          packageVersion: "0.0.1",
          declaredSpdx: "GPL-3.0-only",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts,
        }),
      ).toThrow(/no permitted SPDX branch/)

      const gplClosure = collectFamilySpdxClosure({
        family: "diffutils",
        packageName: "diffutils",
        packageVersion: "0.0.1",
        declaredSpdx: "MIT",
        packageLicensePaths: ["LICENSE"],
        admittedRoot: scratch,
        artifacts,
        upstreams: [
          {
            name: "diffutils",
            version: "3.10",
            declaredSpdx: "GPL-3.0-or-later",
            licenseTextPaths: ["LICENSE"],
          },
        ],
      })
      expect(gplClosure.category).toBe(LICENSE_CATEGORY.COPYLEFT)

      expect(() =>
        collectFamilySpdxClosure({
          family: "git-wasi",
          packageName: "git-wasi",
          packageVersion: "0.0.1",
          declaredSpdx: "MIT",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts,
          upstreams: [
            {
              name: "git",
              version: "2.49.0",
              declaredSpdx: "GPL-2.0-only",
              licenseTextPaths: ["LICENSE"],
            },
            {
              name: "incompatible-dep",
              version: "1.0.0",
              declaredSpdx: "Apache-2.0",
              licenseTextPaths: ["LICENSE"],
            },
          ],
        }),
      ).toThrow(/GPL-2\.0-only cannot be combined with/)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
