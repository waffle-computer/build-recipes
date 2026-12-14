import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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

  test("computes permissive and copyleft-opt-in closures from admitted raw objects and rejects policy/compatibility drift", () => {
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
        {
          path: "awk.wasm",
          bytes: wasmBytes.byteLength,
          sha256: sha256(wasmBytes),
          diskPath: wasmPath,
        },
        {
          path: "awk-NOTICES.txt",
          bytes: Buffer.byteLength(noticesText),
          sha256: sha256(noticesText),
          diskPath: noticesPath,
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
        wasiLibcVersion: "2e6fb9d8ee0c",
      })
      expect(closure.schema).toBe(SPDX_CLOSURE_SCHEMA)
      expect(closure.category).toBe(LICENSE_CATEGORY.PERMISSIVE)
      expect(closure.selectedBranches).toContain("LicenseRef-Lucent-One-True-Awk")
      expect(closure.components.some((entry) => entry.role === "wasi-libc")).toBe(true)

      // Base family must reject copyleft.
      expect(() =>
        collectFamilySpdxClosure({
          family: "grep",
          packageName: "grep",
          packageVersion: "0.0.1",
          declaredSpdx: "GPL-3.0-only",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts,
          wasiLibcVersion: "2e6fb9d8ee0c",
        }),
      ).toThrow(/no permitted SPDX branch/)

      // Copyleft opt-in family accepts GPL-3.0-or-later.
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
        wasiLibcVersion: "2e6fb9d8ee0c",
      })
      expect(gplClosure.category).toBe(LICENSE_CATEGORY.COPYLEFT)

      // GPL-2.0-only combined with Apache-2.0 must fail compatibility check.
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
          wasiLibcVersion: "2e6fb9d8ee0c",
        }),
      ).toThrow(/GPL-2\.0-only cannot be combined with/)

      // Missing wasi-libc notice text must fail when shipping Wasm.
      const badNoticePath = join(scratch, "bad-NOTICES.txt")
      writeFileSync(badNoticePath, "incomplete notices\n")
      expect(() =>
        collectFamilySpdxClosure({
          family: "awk",
          packageName: "awk",
          packageVersion: "0.0.1",
          declaredSpdx: "MIT",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts: [
            artifacts[0]!,
            {
              path: "bad-NOTICES.txt",
              bytes: 19,
              sha256: sha256("incomplete notices\n"),
              diskPath: badNoticePath,
            },
          ],
          wasiLibcVersion: "2e6fb9d8ee0c",
        }),
      ).toThrow(/lacks the wasi-libc notice/)

      // Missing license text file must fail.
      const emptyDir = join(scratch, "empty")
      mkdirSync(emptyDir)
      expect(() =>
        collectFamilySpdxClosure({
          family: "awk",
          packageName: "awk",
          packageVersion: "0.0.1",
          declaredSpdx: "MIT",
          packageLicensePaths: ["MISSING.txt"],
          admittedRoot: emptyDir,
          artifacts: [],
          wasiLibcVersion: "2e6fb9d8ee0c",
        }),
      ).toThrow(/Missing license text/)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
