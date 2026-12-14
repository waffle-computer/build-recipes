import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { UpstreamLicenseDeclaration } from "./program-license-closure.ts"
import type { CanonicalFamily, WasiTargetName } from "./release-schema.ts"

export const SLICE_2B3_FAMILIES = ["awk", "diffutils", "git-wasi", "grep", "jq", "tar"] as const
export type OnboardedFamily = (typeof SLICE_2B3_FAMILIES)[number]

export const QUALIFICATION_MODE = {
  FULL: "full",
  PARTIAL_SKIP_BUILD: "partial-skip-build",
} as const

export type QualificationMode = (typeof QUALIFICATION_MODE)[keyof typeof QUALIFICATION_MODE]

export interface PackageInventoryProgram {
  readonly id: string
  readonly target: WasiTargetName
  readonly path: string
  readonly aliases: readonly string[]
  readonly argv0?: string
}

export interface PackageInventoryManifest {
  readonly files: readonly string[]
  readonly programs: readonly PackageInventoryProgram[]
}

export interface LicenseFileCopy {
  readonly sourceRelative: string
  readonly publicFilename: string
}

export interface FamilyLicenseMetadata {
  readonly declaredSpdx: string
  readonly packageLicenseFiles: readonly LicenseFileCopy[]
  readonly extraLicenseFiles: readonly LicenseFileCopy[]
}

export const FAMILY_LICENSE_METADATA: Readonly<Record<OnboardedFamily, FamilyLicenseMetadata>> = {
  awk: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [{ sourceRelative: "LICENSE", publicFilename: "awk-license-LICENSE.txt" }],
    extraLicenseFiles: [],
  },
  diffutils: {
    declaredSpdx: "MIT AND GPL-3.0-or-later",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "diffutils-license-LICENSE.txt" },
      { sourceRelative: "LICENSE.gnu", publicFilename: "diffutils-license-LICENSE.gnu.txt" },
    ],
    extraLicenseFiles: [],
  },
  "git-wasi": {
    declaredSpdx: "GPL-2.0-only",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "git-wasi-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.git",
        publicFilename: "git-wasi-license-LICENSE.git.txt",
      },
    ],
    extraLicenseFiles: [
      {
        sourceRelative: "licenses/LICENSE.zlib",
        publicFilename: "git-wasi-license-LICENSE.zlib.txt",
      },
    ],
  },
  grep: {
    declaredSpdx: "MIT AND BSD-2-Clause",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "grep-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.freebsd-grep",
        publicFilename: "grep-license-LICENSE.freebsd-grep.txt",
      },
    ],
    extraLicenseFiles: [
      {
        sourceRelative: "licenses/wasi-libc-fts-musl-fts-COPYING.txt",
        publicFilename: "grep-license-wasi-libc-fts-musl-fts-COPYING.txt",
      },
    ],
  },
  jq: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "jq-license-LICENSE.txt" },
      { sourceRelative: "LICENSE.jq", publicFilename: "jq-license-LICENSE.jq.txt" },
    ],
    extraLicenseFiles: [
      {
        sourceRelative: "licenses/oniguruma-COPYING.txt",
        publicFilename: "jq-license-oniguruma-COPYING.txt",
      },
    ],
  },
  tar: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [{ sourceRelative: "LICENSE", publicFilename: "tar-license-LICENSE.txt" }],
    extraLicenseFiles: [
      {
        sourceRelative: "licenses/LICENSE.libarchive",
        publicFilename: "tar-license-LICENSE.libarchive.txt",
      },
      {
        sourceRelative: "licenses/LICENSE.zlib",
        publicFilename: "tar-license-LICENSE.zlib.txt",
      },
    ],
  },
}

export const FAMILY_BUILD_GATES: Readonly<Record<OnboardedFamily, readonly string[]>> = {
  awk: ["awk:build", "awk:notices"],
  diffutils: ["diffutils:native-oracle", "diffutils:build", "diffutils:notices"],
  "git-wasi": ["git-wasi:prepare", "git-wasi:native", "git-wasi:build", "git-wasi:notices"],
  grep: ["grep:build:native", "grep:build"],
  jq: ["jq:prepare", "jq:build:native", "jq:build", "jq:notices"],
  tar: ["tar:prepare", "tar:native", "tar:build", "tar:notices"],
}

export const FAMILY_VERIFY_GATES: Readonly<Record<OnboardedFamily, readonly string[]>> = {
  awk: [
    "awk:test:source",
    "awk:test:oracle",
    "awk:test:wasm",
    "awk:test:wasi",
    "awk:test:artifacts",
    "awk:typecheck",
  ],
  diffutils: [
    "diffutils:test:source",
    "diffutils:test",
    "diffutils:test:wasi",
    "diffutils:typecheck",
  ],
  "git-wasi": ["git-wasi:test:source", "git-wasi:typecheck", "git-wasi:test:wasi"],
  grep: ["grep:test:build-route", "grep:test:native", "grep:test:wasi", "grep:typecheck"],
  jq: [
    "jq:test:source",
    "jq:test:oracle",
    "jq:test",
    "jq:test:upstream",
    "jq:test:wasi",
    "jq:typecheck",
  ],
  tar: ["tar:test:native", "tar:test:source", "tar:typecheck", "tar:test:wasi"],
}

export function isOnboardedFamily(family: CanonicalFamily): family is OnboardedFamily {
  return (SLICE_2B3_FAMILIES as readonly string[]).includes(family)
}

export function requiredGatesForFamily(
  family: OnboardedFamily,
  mode: QualificationMode = QUALIFICATION_MODE.FULL,
): readonly string[] {
  const build = mode === QUALIFICATION_MODE.FULL ? FAMILY_BUILD_GATES[family] : []
  return ["sdk-lock-and-cli"].concat(build, FAMILY_VERIFY_GATES[family], [
    `${family}:linked-imports`,
    `${family}:admission`,
    `${family}:spdx-closure`,
  ])
}

export function readFamilyInventory(
  repoRoot: string,
  family: CanonicalFamily,
): PackageInventoryManifest {
  const inventoryPath = join(repoRoot, "packages", family, "package-artifacts.json")
  return JSON.parse(readFileSync(inventoryPath, "utf8")) as PackageInventoryManifest
}

interface SingleUpstreamLock {
  readonly upstream: {
    readonly name: string
    readonly version: string
    readonly license: string
    readonly bundled?: Readonly<
      Record<
        string,
        {
          readonly name: string
          readonly version: string
          readonly license: string
        }
      >
    >
  }
}

interface MultiUpstreamLock {
  readonly upstream: Readonly<
    Record<
      string,
      {
        readonly name: string
        readonly version: string
        readonly spdx: string
      }
    >
  >
}

function readSourceLockJson(repoRoot: string, family: OnboardedFamily): unknown {
  return JSON.parse(readFileSync(join(repoRoot, "packages", family, "sources.lock.json"), "utf8"))
}

export function deriveUpstreamsFromSourceLock(
  repoRoot: string,
  family: OnboardedFamily,
): readonly UpstreamLicenseDeclaration[] {
  const raw = readSourceLockJson(repoRoot, family)
  if (family === "awk") {
    const lock = raw as SingleUpstreamLock
    return [
      {
        name: lock.upstream.name,
        version: lock.upstream.version,
        declaredSpdx: lock.upstream.license,
        licenseTextPaths: ["awk-license-LICENSE.txt"],
      },
    ]
  }
  if (family === "diffutils") {
    const lock = raw as SingleUpstreamLock
    return [
      {
        name: lock.upstream.name,
        version: lock.upstream.version,
        declaredSpdx: lock.upstream.license,
        licenseTextPaths: ["diffutils-license-LICENSE.gnu.txt"],
      },
    ]
  }
  if (family === "git-wasi") {
    const lock = raw as MultiUpstreamLock
    const git = lock.upstream.git
    const zlib = lock.upstream.zlib
    assert.ok(git && zlib, "git-wasi sources.lock.json must declare git and zlib upstreams")
    return [
      {
        name: git.name,
        version: git.version,
        declaredSpdx: git.spdx,
        licenseTextPaths: ["git-wasi-license-LICENSE.git.txt"],
      },
      {
        name: zlib.name,
        version: zlib.version,
        declaredSpdx: zlib.spdx,
        licenseTextPaths: ["git-wasi-license-LICENSE.zlib.txt"],
      },
    ]
  }
  if (family === "grep") {
    const lock = raw as SingleUpstreamLock
    const fts = lock.upstream.bundled?.["wasi-libc-fts"]
    assert.ok(fts, "grep sources.lock.json must declare bundled wasi-libc-fts")
    return [
      {
        name: lock.upstream.name,
        version: lock.upstream.version,
        declaredSpdx: lock.upstream.license,
        licenseTextPaths: ["grep-license-LICENSE.freebsd-grep.txt"],
      },
      {
        name: fts.name,
        version: fts.version,
        declaredSpdx: fts.license,
        licenseTextPaths: ["grep-license-wasi-libc-fts-musl-fts-COPYING.txt"],
      },
    ]
  }
  if (family === "jq") {
    const lock = raw as SingleUpstreamLock
    const onig = lock.upstream.bundled?.oniguruma
    assert.ok(onig, "jq sources.lock.json must declare bundled oniguruma")
    return [
      {
        name: lock.upstream.name,
        version: lock.upstream.version,
        declaredSpdx: lock.upstream.license,
        licenseTextPaths: ["jq-license-LICENSE.jq.txt"],
      },
      {
        name: onig.name,
        version: onig.version,
        declaredSpdx: onig.license,
        licenseTextPaths: ["jq-license-oniguruma-COPYING.txt"],
      },
    ]
  }
  const lock = raw as MultiUpstreamLock
  const libarchive = lock.upstream.libarchive
  const zlib = lock.upstream.zlib
  assert.ok(libarchive && zlib, "tar sources.lock.json must declare libarchive and zlib upstreams")
  return [
    {
      name: libarchive.name,
      version: libarchive.version,
      declaredSpdx: libarchive.spdx,
      licenseTextPaths: ["tar-license-LICENSE.libarchive.txt"],
    },
    {
      name: zlib.name,
      version: zlib.version,
      declaredSpdx: zlib.spdx,
      licenseTextPaths: ["tar-license-LICENSE.zlib.txt"],
    },
  ]
}
