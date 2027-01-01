import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { blenderComponentDeclarations } from "./notices/blender.ts"
import { BTOP_LICENSE_METADATA, btopUpstreams } from "./notices/btop.ts"
import { compiledSourcesGate, isCompiledFamily } from "./notices/compiled-sources.ts"
import { LINKED_LIBRARY, systemLibrary } from "./notices/library-notices.ts"
import { goModuleUrl, type GoSourceLock } from "./offline/go-archives.ts"
import { FixtureName } from "./threads/git-fixtures.ts"
import type { UpstreamLicenseDeclaration } from "./program-license-closure.ts"
import { FAMILY, type KnownFamily, type WasiTargetName } from "./release-schema.ts"
import {
  FAMILY_STATIC_LIBRARIES,
  readStaticLibraryLock,
  staticLibraryPublicLicenseFilename,
  trackedLicensePath,
} from "./static-libraries.ts"

export const ONBOARDED_FAMILIES_LIST = [
  FAMILY.AWK,
  FAMILY.BASH,
  FAMILY.BINUTILS,
  FAMILY.BTOP,
  FAMILY.COREUTILS,
  FAMILY.DASH,
  FAMILY.DIFFUTILS,
  FAMILY.FASTFETCH,
  FAMILY.FILE,
  FAMILY.FINDUTILS,
  FAMILY.GIT_WASI,
  FAMILY.GREP,
  FAMILY.GZIP,
  FAMILY.HOSTCTL,
  FAMILY.INIT,
  FAMILY.JQ,
  FAMILY.LESS,
  FAMILY.LIBARCHIVE,
  FAMILY.MAKE,
  FAMILY.PATCH,
  FAMILY.PYTHON,
  FAMILY.RIPGREP,
  FAMILY.SED,
  FAMILY.SQLITE3,
  FAMILY.TAR,
  FAMILY.TREE,
  FAMILY.UTIL_LINUX,
  FAMILY.XAN,
  FAMILY.YQ,
] as const

export type OnboardedFamily = (typeof ONBOARDED_FAMILIES_LIST)[number]

export const FIRST_PARTY_FAMILIES: ReadonlySet<OnboardedFamily> = new Set([
  FAMILY.HOSTCTL,
  FAMILY.INIT,
])

export const QUALIFICATION_MODE = {
  FULL: "full",
  STAGED_CACHE_RESTORE: "staged-cache-restore",
  PARTIAL_SKIP_BUILD: "partial-skip-build",
} as const

export type QualificationMode = (typeof QUALIFICATION_MODE)[keyof typeof QUALIFICATION_MODE]

export interface PackageInventoryProgram {
  readonly id: string
  readonly target: WasiTargetName
  readonly path: string
  readonly aliases: readonly string[]
  readonly symbols?: string
}

export interface PackageInventoryManifest {
  readonly files: readonly string[]
  readonly programs: readonly PackageInventoryProgram[]
}

export const LICENSE_SOURCE_ROOT = {
  PACKAGE: "package",
  REPOSITORY: "repository",
} as const

export type LicenseSourceRoot = (typeof LICENSE_SOURCE_ROOT)[keyof typeof LICENSE_SOURCE_ROOT]

export interface LicenseFileCopy {
  /** Path under the family package, or under the repository for `sourceRoot: REPOSITORY`. */
  readonly sourceRelative: string
  readonly publicFilename: string
  readonly sourceRoot?: LicenseSourceRoot
}

export function licenseFileSourcePath(
  repoRoot: string,
  family: KnownFamily,
  copy: LicenseFileCopy,
): string {
  const base =
    copy.sourceRoot === LICENSE_SOURCE_ROOT.REPOSITORY
      ? repoRoot
      : join(repoRoot, "packages", family)
  return resolve(base, copy.sourceRelative)
}

const SPEC_REPO_ROOT = resolve(import.meta.dirname, "..")

/** License texts of the packages/static-libs libraries a family links, from their tracked copies. */
function staticLibraryLicenseCopies(family: OnboardedFamily): readonly LicenseFileCopy[] {
  const libraries = FAMILY_STATIC_LIBRARIES[family] ?? []
  if (libraries.length === 0) return []
  const lock = readStaticLibraryLock(SPEC_REPO_ROOT)
  return libraries.flatMap((library) =>
    lock[library].licenses.map((license) => ({
      sourceRelative: trackedLicensePath(library, license),
      publicFilename: staticLibraryPublicLicenseFilename(family, library, license),
      sourceRoot: LICENSE_SOURCE_ROOT.REPOSITORY,
    })),
  )
}

function staticLibraryUpstreams(
  repoRoot: string,
  family: OnboardedFamily,
): readonly UpstreamLicenseDeclaration[] {
  const libraries = FAMILY_STATIC_LIBRARIES[family] ?? []
  if (libraries.length === 0) return []
  const lock = readStaticLibraryLock(repoRoot)
  return libraries.map((library) => ({
    name: lock[library].name,
    version: lock[library].version,
    declaredSpdx: lock[library].spdx,
    licenseTextPaths: lock[library].licenses.map((license) =>
      staticLibraryPublicLicenseFilename(family, library, license),
    ),
  }))
}

export interface FamilyLicenseMetadata {
  readonly declaredSpdx: string
  readonly packageLicenseFiles: readonly LicenseFileCopy[]
  readonly extraLicenseFiles: readonly LicenseFileCopy[]
}

export const BLENDER_LICENSE_METADATA: FamilyLicenseMetadata = {
  declaredSpdx: "GPL-3.0-or-later",
  packageLicenseFiles: [
    { sourceRelative: "LICENSE", publicFilename: "blender-license-LICENSE.txt" },
    { sourceRelative: "licenses/COPYING.txt", publicFilename: "blender-license-COPYING.txt" },
  ],
  extraLicenseFiles: [
    {
      sourceRelative: "licenses/release-license-license.md.txt",
      publicFilename: "blender-license-release-license-license.md.txt",
    },
  ],
}

export const FAMILY_LICENSE_METADATA: Readonly<Record<KnownFamily, FamilyLicenseMetadata>> = {
  awk: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [{ sourceRelative: "LICENSE", publicFilename: "awk-license-LICENSE.txt" }],
    extraLicenseFiles: [
      {
        sourceRelative: "licenses/plan9port-rune-LICENSE.txt",
        publicFilename: "awk-license-plan9port-rune-LICENSE.txt",
      },
    ],
  },
  bash: {
    declaredSpdx: "GPL-3.0-or-later AND LGPL-2.1-or-later",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "bash-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.bash",
        publicFilename: "bash-license-LICENSE.bash.txt",
      },
    ],
    extraLicenseFiles: [
      {
        sourceRelative: "licenses/LICENSE.readline",
        publicFilename: "bash-license-LICENSE.readline.txt",
      },
      {
        sourceRelative: "licenses/LICENSE.LGPL-2.1.txt",
        publicFilename: "bash-license-LICENSE.LGPL-2.1.txt",
      },
    ],
  },
  [FAMILY.BINUTILS]: {
    declaredSpdx:
      "GPL-3.0-or-later AND GPL-2.0-or-later AND LGPL-2.1-or-later AND LGPL-2.0-or-later AND BSD-3-Clause AND Zlib",
    packageLicenseFiles: [
      { sourceRelative: "licenses/GPL-3.0.txt", publicFilename: "binutils-license-GPL-3.0.txt" },
    ],
    // libiberty's files keep the license their own header names, and the DWARF headers add the GCC exception.
    extraLicenseFiles: [
      "GPL-2.0.txt",
      "GCC-exception-3.1.txt",
      "LGPL-2.1.txt",
      "LGPL-2.0.txt",
      "zlib.txt",
    ].map((name) => ({
      sourceRelative: `licenses/${name}`,
      publicFilename: `binutils-license-${name}`,
    })),
  },
  [FAMILY.BLENDER]: BLENDER_LICENSE_METADATA,
  [FAMILY.BTOP]: BTOP_LICENSE_METADATA,
  coreutils: {
    declaredSpdx:
      "MIT AND X11-distribute-modifications-variant AND BSD-3-Clause AND BSD-4-Clause-UC",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "coreutils-license-LICENSE.txt" },
    ],
    extraLicenseFiles: [
      {
        sourceRelative: "clear/LICENSE.ncurses",
        publicFilename: "coreutils-license-LICENSE.ncurses.txt",
      },
    ],
  },
  [FAMILY.DASH]: {
    declaredSpdx: "BSD-3-Clause AND GPL-2.0-or-later",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "dash-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.dash",
        publicFilename: "dash-license-LICENSE.dash.txt",
      },
      {
        sourceRelative: "licenses/LICENSE.GPL-2.0-or-later.txt",
        publicFilename: "dash-license-LICENSE.GPL-2.0-or-later.txt",
      },
    ],
    extraLicenseFiles: [],
  },
  diffutils: {
    declaredSpdx:
      "MIT AND GPL-3.0-or-later AND GPL-2.0-or-later AND LGPL-3.0-or-later AND LGPL-2.1-or-later AND LGPL-2.0-or-later",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "diffutils-license-LICENSE.txt" },
      { sourceRelative: "LICENSE.gnu", publicFilename: "diffutils-license-LICENSE.gnu.txt" },
    ],
    // Gnulib files keep the license their own header names.
    extraLicenseFiles: [
      "LICENSE.GPL-2.0.txt",
      "LICENSE.LGPL-2.0.txt",
      "LICENSE.LGPL-2.1.txt",
      "LICENSE.LGPL-3.0.txt",
    ].map((name) => ({
      sourceRelative: `licenses/${name}`,
      publicFilename: `diffutils-license-${name}`,
    })),
  },
  [FAMILY.FASTFETCH]: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [
      {
        sourceRelative: "licenses/fastfetch.txt",
        publicFilename: "fastfetch-license-fastfetch.txt",
      },
    ],
    extraLicenseFiles: [
      { sourceRelative: "licenses/yyjson.txt", publicFilename: "fastfetch-license-yyjson.txt" },
    ],
  },
  [FAMILY.FILE]: {
    declaredSpdx: "BSD-2-Clause AND LicenseRef-Do-Whatever-You-Want",
    packageLicenseFiles: [
      { sourceRelative: "licenses/file.txt", publicFilename: "file-license-file.txt" },
    ],
    extraLicenseFiles: staticLibraryLicenseCopies(FAMILY.FILE),
  },
  [FAMILY.FINDUTILS]: {
    declaredSpdx:
      "MIT AND GPL-3.0-or-later AND GPL-2.0-or-later AND LGPL-3.0-or-later AND LGPL-2.1-or-later AND LGPL-2.0-or-later AND BSD-3-Clause",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "findutils-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.GPL-3.0.txt",
        publicFilename: "findutils-license-LICENSE.GPL-3.0.txt",
      },
    ],
    // Gnulib files keep the license their own header names.
    extraLicenseFiles: ["GPL-2.0", "LGPL-3.0", "LGPL-2.1", "LGPL-2.0"].map((name) => ({
      sourceRelative: `licenses/LICENSE.${name}.txt`,
      publicFilename: `findutils-license-LICENSE.${name}.txt`,
    })),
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
    extraLicenseFiles: staticLibraryLicenseCopies(FAMILY.GIT_WASI),
  },
  [FAMILY.GZIP]: {
    declaredSpdx:
      "MIT AND GPL-3.0-or-later AND LGPL-3.0-or-later AND LGPL-2.1-or-later AND LGPL-2.0-or-later",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "gzip-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.GPL-3.0.txt",
        publicFilename: "gzip-license-LICENSE.GPL-3.0.txt",
      },
    ],
    // Gnulib files keep the license their own header names.
    extraLicenseFiles: ["LGPL-3.0", "LGPL-2.1", "LGPL-2.0"].map((name) => ({
      sourceRelative: `licenses/LICENSE.${name}.txt`,
      publicFilename: `gzip-license-LICENSE.${name}.txt`,
    })),
  },
  [FAMILY.GREP]: {
    declaredSpdx:
      "MIT AND GPL-3.0-or-later AND GPL-2.0-or-later AND LGPL-3.0-or-later AND LGPL-2.1-or-later AND LGPL-2.0-or-later AND BSD-3-Clause AND BSD-3-Clause WITH PCRE2-exception",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "grep-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.GPL-3.0.txt",
        publicFilename: "grep-license-LICENSE.GPL-3.0.txt",
      },
    ],
    extraLicenseFiles: ["GPL-2.0", "LGPL-3.0", "LGPL-2.1", "LGPL-2.0", "PCRE2"].map((name) => ({
      sourceRelative: `licenses/LICENSE.${name}.txt`,
      publicFilename: `grep-license-LICENSE.${name}.txt`,
    })),
  },
  [FAMILY.HOSTCTL]: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "hostctl-license-LICENSE.txt" },
    ],
    extraLicenseFiles: [],
  },
  [FAMILY.INIT]: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "init-license-LICENSE.txt" },
    ],
    extraLicenseFiles: [],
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
  [FAMILY.LESS]: {
    declaredSpdx:
      "GPL-3.0-or-later AND X11-distribute-modifications-variant AND BSD-3-Clause AND BSD-4-Clause-UC",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "less-license-LICENSE.txt" },
    ],
    extraLicenseFiles: [],
  },
  [FAMILY.LIBARCHIVE]: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "libarchive-license-LICENSE.txt" },
    ],
    extraLicenseFiles: [
      {
        sourceRelative: "licenses/LICENSE.libarchive",
        publicFilename: "libarchive-license-LICENSE.libarchive.txt",
      },
    ].concat(staticLibraryLicenseCopies(FAMILY.LIBARCHIVE)),
  },
  [FAMILY.MAKE]: {
    declaredSpdx: "MIT AND GPL-3.0-or-later AND LGPL-2.0-or-later AND LGPL-2.1-or-later",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "make-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.GPL-3.0.txt",
        publicFilename: "make-license-LICENSE.GPL-3.0.txt",
      },
    ],
    // Gnulib files keep the license their own header names.
    extraLicenseFiles: ["LGPL-2.0", "LGPL-2.1"].map((name) => ({
      sourceRelative: `licenses/LICENSE.${name}.txt`,
      publicFilename: `make-license-LICENSE.${name}.txt`,
    })),
  },
  [FAMILY.PATCH]: {
    declaredSpdx:
      "MIT AND GPL-3.0-or-later AND LGPL-3.0-or-later AND LGPL-2.1-or-later AND LGPL-2.0-or-later",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "patch-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.GPL-3.0.txt",
        publicFilename: "patch-license-LICENSE.GPL-3.0.txt",
      },
    ],
    // Gnulib files keep the license their own header names.
    extraLicenseFiles: ["LGPL-3.0", "LGPL-2.1", "LGPL-2.0"].map((name) => ({
      sourceRelative: `licenses/LICENSE.${name}.txt`,
      publicFilename: `patch-license-LICENSE.${name}.txt`,
    })),
  },
  python: {
    declaredSpdx: "MIT AND PSF-2.0",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "python-license-LICENSE.txt" },
    ],
    extraLicenseFiles: [
      {
        sourceRelative: "third-party/cpython/LICENSE",
        publicFilename: "python-license-cpython-LICENSE.txt",
      },
    ].concat(staticLibraryLicenseCopies(FAMILY.PYTHON)),
  },
  ripgrep: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [
      {
        sourceRelative: "LICENSE.integration",
        publicFilename: "ripgrep-license-LICENSE.integration.txt",
      },
    ],
    extraLicenseFiles: [],
  },
  [FAMILY.SED]: {
    declaredSpdx:
      "MIT AND GPL-3.0-or-later AND GPL-2.0-or-later AND LGPL-3.0-or-later AND LGPL-2.1-or-later AND LGPL-2.0-or-later",
    packageLicenseFiles: [
      { sourceRelative: "LICENSE", publicFilename: "sed-license-LICENSE.txt" },
      {
        sourceRelative: "licenses/LICENSE.GPL-3.0.txt",
        publicFilename: "sed-license-LICENSE.GPL-3.0.txt",
      },
    ],
    // Gnulib files keep the license their own header names.
    extraLicenseFiles: ["GPL-2.0", "LGPL-3.0", "LGPL-2.1", "LGPL-2.0"].map((name) => ({
      sourceRelative: `licenses/LICENSE.${name}.txt`,
      publicFilename: `sed-license-LICENSE.${name}.txt`,
    })),
  },
  [FAMILY.SQLITE3]: {
    declaredSpdx: "BSD-3-Clause AND blessing",
    packageLicenseFiles: [
      { sourceRelative: "licenses/sqlite.txt", publicFilename: "sqlite3-license-sqlite.txt" },
    ],
    extraLicenseFiles: [
      { sourceRelative: "licenses/fpfmt.txt", publicFilename: "sqlite3-license-fpfmt.txt" },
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
    ].concat(staticLibraryLicenseCopies(FAMILY.TAR)),
  },
  [FAMILY.TREE]: {
    declaredSpdx: "GPL-2.0-or-later AND LGPL-2.1-or-later",
    packageLicenseFiles: [
      { sourceRelative: "licenses/LICENSE.tree", publicFilename: "tree-license-LICENSE.tree.txt" },
    ],
    extraLicenseFiles: [
      {
        sourceRelative: "licenses/LICENSE.LGPL-2.1.txt",
        publicFilename: "tree-license-LICENSE.LGPL-2.1.txt",
      },
    ],
  },
  [FAMILY.UTIL_LINUX]: {
    declaredSpdx: "BSD-4-Clause-UC AND GPL-2.0-or-later AND LGPL-2.1-or-later",
    packageLicenseFiles: [
      {
        sourceRelative: "licenses/GPL-2.0-or-later.txt",
        publicFilename: "util-linux-license-GPL-2.0-or-later.txt",
      },
    ],
    extraLicenseFiles: [
      {
        sourceRelative: "licenses/BSD-4-Clause-UC.txt",
        publicFilename: "util-linux-license-BSD-4-Clause-UC.txt",
      },
      {
        sourceRelative: "licenses/LGPL-2.1-or-later.txt",
        publicFilename: "util-linux-license-LGPL-2.1-or-later.txt",
      },
    ],
  },
  [FAMILY.XAN]: {
    // The program as a whole. The crate `namedlock` is under the GPL 2 or later, others are under the Apache License
    // alone, and only version 3 allows both.
    declaredSpdx: "GPL-3.0-or-later",
    packageLicenseFiles: [
      { sourceRelative: "licenses/GPL-3.0.txt", publicFilename: "xan-license-GPL-3.0.txt" },
    ],
    // Upstream's own code.
    extraLicenseFiles: [
      { sourceRelative: "licenses/UNLICENSE.txt", publicFilename: "xan-license-UNLICENSE.txt" },
      { sourceRelative: "licenses/MIT.txt", publicFilename: "xan-license-MIT.txt" },
    ],
  },
  [FAMILY.YQ]: {
    declaredSpdx: "MIT",
    packageLicenseFiles: [
      { sourceRelative: "licenses/LICENSE.yq", publicFilename: "yq-license-LICENSE.yq.txt" },
    ],
    extraLicenseFiles: [],
  },
}

export const FAMILY_BUILD_GATES: Readonly<Record<KnownFamily, readonly string[]>> = {
  awk: ["awk:build", "awk:notices"],
  bash: ["bash:prepare", "bash:native", "bash:build", "bash:notices"],
  [FAMILY.BINUTILS]: ["binutils:prepare", "binutils:build", "binutils:notices"],
  [FAMILY.BLENDER]: ["blender:test-data", "blender:install", "blender:stage"],
  [FAMILY.BTOP]: ["btop:prepare", "btop:build", "btop:notices"],
  coreutils: [
    "coreutils:native-checksum-oracle",
    "coreutils:build:clear",
    "coreutils:build:echo",
    "coreutils:build:utilities",
    "coreutils:build:checksums",
    "coreutils:build:remaining",
    "coreutils:notices",
  ],
  dash: ["dash:prepare", "dash:native", "dash:build", "dash:notices"],
  diffutils: ["diffutils:native-oracle", "diffutils:build", "diffutils:notices"],
  [FAMILY.FASTFETCH]: ["fastfetch:prepare", "fastfetch:build", "fastfetch:notices"],
  [FAMILY.FILE]: ["file:prepare", "file:build", "file:notices"],
  [FAMILY.FINDUTILS]: ["findutils:prepare", "findutils:build", "findutils:notices"],
  "git-wasi": ["git-wasi:prepare", "git-wasi:native", "git-wasi:build", "git-wasi:notices"],
  [FAMILY.GREP]: ["grep:prepare", "grep:build", "grep:notices"],
  [FAMILY.GZIP]: ["gzip:prepare", "gzip:build", "gzip:notices"],
  hostctl: ["hostctl:build", "hostctl:notices"],
  init: ["init:build", "init:notices"],
  jq: ["jq:prepare", "jq:build:native", "jq:build", "jq:notices"],
  [FAMILY.LESS]: ["less:prepare", "less:build", "less:notices"],
  [FAMILY.LIBARCHIVE]: ["libarchive:prepare", "libarchive:build", "libarchive:notices"],
  [FAMILY.MAKE]: ["make:prepare", "make:build", "make:notices"],
  [FAMILY.PATCH]: ["patch:prepare", "patch:build", "patch:notices"],
  python: ["python:prepare", "python:build", "python:notices"],
  ripgrep: [
    "ripgrep:prepare",
    "ripgrep:fetch",
    "ripgrep:build",
    "ripgrep:build:threads",
    "ripgrep:notices",
  ],
  [FAMILY.SED]: ["sed:prepare", "sed:build", "sed:notices"],
  [FAMILY.SQLITE3]: ["sqlite3:prepare", "sqlite3:build", "sqlite3:notices"],
  tar: ["tar:prepare", "tar:native", "tar:build", "tar:notices"],
  [FAMILY.TREE]: ["tree:prepare", "tree:build", "tree:notices"],
  [FAMILY.UTIL_LINUX]: ["util-linux:prepare", "util-linux:build", "util-linux:notices"],
  [FAMILY.XAN]: ["xan:prepare", "xan:build", "xan:notices"],
  [FAMILY.YQ]: ["yq:prepare", "yq:build", "yq:notices"],
}

export const FAMILY_VERIFY_GATES: Readonly<Record<KnownFamily, readonly string[]>> = {
  awk: [
    "awk:test:source",
    "awk:test:oracle",
    "awk:test:wasm",
    "awk:test:wasi",
    "awk:test:artifacts",
    "awk:typecheck",
  ],
  bash: ["bash:test:source", "bash:typecheck", "bash:test:wasi"],
  [FAMILY.BINUTILS]: ["binutils:test:source", "binutils:test:wasi", "binutils:typecheck"],
  [FAMILY.BLENDER]: [
    "blender:test:unit",
    "blender:test:limits",
    "blender:test:core",
    "blender:test:corpus",
    "blender:typecheck",
  ],
  [FAMILY.BTOP]: ["btop:test:source", "btop:test:wasi", "btop:typecheck"],
  coreutils: [
    "coreutils:test:build-routes",
    "coreutils:test:native",
    "coreutils:test:clear:wasi",
    "coreutils:test:date:wasi",
    "coreutils:test:sleep:wasi",
    "coreutils:test:nl:wasi",
    "coreutils:test:ls:wasi",
    "coreutils:test:checksums:wasi",
    "coreutils:test:utilities:wasi",
    "coreutils:test:unmodified:wasi",
    "coreutils:test:cwd:wasi",
    "coreutils:typecheck",
  ],
  dash: ["dash:test:source", "dash:typecheck", "dash:test:wasi"],
  diffutils: [
    "diffutils:test:source",
    "diffutils:test",
    "diffutils:test:wasi",
    "diffutils:typecheck",
  ],
  [FAMILY.FASTFETCH]: ["fastfetch:test:source", "fastfetch:test:wasi", "fastfetch:typecheck"],
  [FAMILY.FILE]: ["file:test:source", "file:test:wasi", "file:typecheck"],
  [FAMILY.FINDUTILS]: ["findutils:test:source", "findutils:test:wasi", "findutils:typecheck"],
  "git-wasi": [
    "git-wasi:test:source",
    "git-wasi:typecheck",
    "git-wasi:test:wasi:local",
    "git-wasi:test:wasi:foreground",
    "git-wasi:test:wasi:threaded",
    "git-wasi:test:wasi:threaded-foreground",
    "git-wasi:test:wasi:fetch-stress",
    "git-wasi:test:wasi:usual-forks",
  ],
  [FAMILY.GREP]: ["grep:test:source", "grep:test:wasi", "grep:typecheck"],
  [FAMILY.GZIP]: ["gzip:test:source", "gzip:test:wasi", "gzip:typecheck"],
  hostctl: ["hostctl:test:native", "hostctl:typecheck", "hostctl:test:wasi"],
  init: ["init:test:native", "init:typecheck", "init:test:wasi"],
  jq: [
    "jq:test:source",
    "jq:test:oracle",
    "jq:test",
    "jq:test:upstream",
    "jq:test:wasi",
    "jq:typecheck",
  ],
  [FAMILY.LESS]: ["less:test:source", "less:test:wasi", "less:typecheck"],
  [FAMILY.LIBARCHIVE]: ["libarchive:test:source", "libarchive:test:wasi", "libarchive:typecheck"],
  [FAMILY.MAKE]: ["make:test:source", "make:test:wasi", "make:typecheck"],
  [FAMILY.PATCH]: ["patch:test:source", "patch:test:wasi", "patch:typecheck"],
  python: [
    "python:test:unit",
    "python:test:composition",
    "python:test:build",
    "python:test:node",
    "python:test:network",
    "python:build:libpython",
    "python:test:embedding",
    "python:typecheck",
  ],
  ripgrep: ["ripgrep:test:source", "ripgrep:test:wasi", "ripgrep:typecheck"],
  sed: ["sed:test:source", "sed:test:wasi", "sed:typecheck"],
  [FAMILY.SQLITE3]: ["sqlite3:test:source", "sqlite3:test:wasi", "sqlite3:typecheck"],
  tar: ["tar:test:native", "tar:test:source", "tar:typecheck", "tar:test:wasi"],
  [FAMILY.TREE]: ["tree:test:source", "tree:test:wasi", "tree:typecheck"],
  [FAMILY.UTIL_LINUX]: ["util-linux:test:source", "util-linux:test:wasi", "util-linux:typecheck"],
  [FAMILY.XAN]: ["xan:test:source", "xan:test:wasi", "xan:typecheck"],
  [FAMILY.YQ]: ["yq:test:source", "yq:test:wasi", "yq:typecheck"],
}

export const FAMILY_RESTORE_GATES: Readonly<Record<OnboardedFamily, readonly string[]>> = {
  awk: ["awk:staged-cache:restore", "awk:notices"],
  bash: ["bash:staged-cache:restore", "bash:prepare", "bash:notices"],
  [FAMILY.BINUTILS]: ["binutils:staged-cache:restore", "binutils:prepare", "binutils:notices"],
  [FAMILY.BTOP]: ["btop:staged-cache:restore", "btop:prepare", "btop:notices"],
  coreutils: [
    "coreutils:staged-cache:restore",
    "coreutils:native-checksum-oracle",
    "coreutils:notices",
  ],
  dash: ["dash:staged-cache:restore", "dash:prepare", "dash:notices"],
  diffutils: ["diffutils:staged-cache:restore", "diffutils:native-oracle", "diffutils:notices"],
  [FAMILY.FASTFETCH]: ["fastfetch:staged-cache:restore", "fastfetch:prepare", "fastfetch:notices"],
  [FAMILY.FILE]: ["file:staged-cache:restore", "file:prepare", "file:notices"],
  [FAMILY.FINDUTILS]: ["findutils:staged-cache:restore", "findutils:prepare", "findutils:notices"],
  "git-wasi": ["git-wasi:staged-cache:restore", "git-wasi:prepare", "git-wasi:notices"],
  [FAMILY.GREP]: ["grep:staged-cache:restore", "grep:prepare", "grep:notices"],
  [FAMILY.GZIP]: ["gzip:staged-cache:restore", "gzip:prepare", "gzip:notices"],
  hostctl: ["hostctl:staged-cache:restore", "hostctl:notices"],
  init: ["init:staged-cache:restore", "init:notices"],
  jq: ["jq:staged-cache:restore", "jq:prepare", "jq:build:native", "jq:notices"],
  [FAMILY.LESS]: ["less:staged-cache:restore", "less:prepare", "less:notices"],
  [FAMILY.LIBARCHIVE]: [
    "libarchive:staged-cache:restore",
    "libarchive:prepare",
    "libarchive:notices",
  ],
  [FAMILY.MAKE]: ["make:staged-cache:restore", "make:prepare", "make:notices"],
  [FAMILY.PATCH]: ["patch:staged-cache:restore", "patch:prepare", "patch:notices"],
  python: ["python:staged-cache:restore", "python:prepare", "python:notices"],
  ripgrep: ["ripgrep:staged-cache:restore", "ripgrep:prepare", "ripgrep:fetch", "ripgrep:notices"],
  [FAMILY.SED]: ["sed:staged-cache:restore", "sed:prepare", "sed:notices"],
  [FAMILY.SQLITE3]: ["sqlite3:staged-cache:restore", "sqlite3:prepare", "sqlite3:notices"],
  tar: ["tar:staged-cache:restore", "tar:prepare", "tar:notices"],
  [FAMILY.TREE]: ["tree:staged-cache:restore", "tree:prepare", "tree:notices"],
  [FAMILY.UTIL_LINUX]: [
    "util-linux:staged-cache:restore",
    "util-linux:prepare",
    "util-linux:notices",
  ],
  [FAMILY.XAN]: ["xan:staged-cache:restore", "xan:prepare", "xan:notices"],
  [FAMILY.YQ]: ["yq:staged-cache:restore", "yq:prepare", "yq:notices"],
}

export const FAMILY_EXTRA_EVIDENCE_FILES: Readonly<Record<KnownFamily, readonly string[]>> = {
  awk: ["dist/awk.sizes.json"],
  bash: ["dist/bash.sizes.json", "dist/bash.source.json"],
  [FAMILY.BINUTILS]: ["dist/strings.sizes.json"],
  [FAMILY.BLENDER]: [],
  [FAMILY.BTOP]: ["dist/btop.sizes.json"],
  coreutils: [],
  dash: ["dist/dash.sizes.json", "dist/dash.source.json"],
  diffutils: ["dist/diffutils.sizes.json"],
  [FAMILY.FASTFETCH]: ["dist/fastfetch.sizes.json"],
  [FAMILY.FILE]: ["dist/file.sizes.json"],
  [FAMILY.FINDUTILS]: ["dist/findutils.sizes.json"],
  "git-wasi": ["dist/git.sizes.json", "dist/git.source.json"],
  [FAMILY.GREP]: ["dist/grep.sizes.json"],
  [FAMILY.GZIP]: ["dist/gzip.sizes.json"],
  hostctl: [],
  init: [],
  jq: ["dist/jq.sizes.json"],
  [FAMILY.LESS]: ["dist/less.sizes.json"],
  [FAMILY.LIBARCHIVE]: ["dist/libarchive.sizes.json"],
  [FAMILY.MAKE]: ["dist/make.sizes.json"],
  [FAMILY.PATCH]: ["dist/patch.sizes.json"],
  python: [],
  ripgrep: [],
  [FAMILY.SED]: ["dist/sed.sizes.json"],
  [FAMILY.SQLITE3]: ["dist/sqlite3.sizes.json"],
  tar: ["dist/tar.sizes.json", "dist/tar.source.json"],
  [FAMILY.TREE]: ["dist/tree.sizes.json"],
  [FAMILY.UTIL_LINUX]: ["dist/util-linux.sizes.json"],
  [FAMILY.XAN]: ["dist/xan.sizes.json"],
  [FAMILY.YQ]: ["dist/yq.sizes.json"],
}

const GIT_BROWSER_HELPERS = [
  { id: FixtureName.CLEAN, path: "/usr/bin/clean-fixture", aliases: ["/usr/bin/smudge-fixture"] },
  { id: FixtureName.MASK, path: "/usr/bin/mask-fixture", aliases: [] },
  { id: FixtureName.SHELL, path: "/bin/sh", aliases: [] },
  { id: FixtureName.HOOK, path: "/hooks/pre-commit", aliases: [] },
].map((helper) => ({ ...helper, evidence: `evidence/${helper.id}.wasm` }))

export function browserHelpers(family: KnownFamily) {
  return family === FAMILY.GIT_WASI ? GIT_BROWSER_HELPERS : []
}

export function assertBrowserHelperFetches(
  families: readonly KnownFamily[],
  fetches: unknown,
): void {
  for (const { evidence } of families.flatMap(browserHelpers)) {
    assert.ok(
      Array.isArray(fetches) && fetches.includes(`/${evidence}`),
      `Missing browser fetch for ${evidence}`,
    )
  }
}

export function requiredColdEvidencePathsForFamily(family: KnownFamily): readonly string[] {
  const extra = FAMILY_EXTRA_EVIDENCE_FILES[family].map(
    (rel) => `evidence/${rel.split("/").pop()!}`,
  )
  const paths = ["evidence/source-receipt.json", "evidence/spdx.json"].concat(extra)
  paths.sort()
  return paths
}

export function admittedLicenseFilenamesForFamily(family: KnownFamily): ReadonlySet<string> {
  const meta = FAMILY_LICENSE_METADATA[family]
  const names = meta.packageLicenseFiles
    .concat(meta.extraLicenseFiles)
    .map((entry) => entry.publicFilename)
    .concat([`${family}-NOTICES.txt`])
  return new Set(names)
}

export function isOnboardedFamily(family: KnownFamily): family is OnboardedFamily {
  return (ONBOARDED_FAMILIES_LIST as readonly string[]).includes(family)
}

export function requiredGatesForFamily(
  family: KnownFamily,
  mode: QualificationMode = QUALIFICATION_MODE.FULL,
): readonly string[] {
  let build: readonly string[] = []
  if (mode === QUALIFICATION_MODE.FULL) {
    build = FAMILY_BUILD_GATES[family].concat(
      isCompiledFamily(family) ? [compiledSourcesGate(family)] : [],
    )
  } else if (mode === QUALIFICATION_MODE.STAGED_CACHE_RESTORE) {
    assert.ok(
      isOnboardedFamily(family),
      `Family ${family} does not support ${QUALIFICATION_MODE.STAGED_CACHE_RESTORE}`,
    )
    build = FAMILY_RESTORE_GATES[family]
  }
  const offlineProof =
    mode === QUALIFICATION_MODE.PARTIAL_SKIP_BUILD ? [] : [`${family}:offline-source-and-parity`]
  return ["sdk-lock-and-cli"].concat(
    build,
    FAMILY_VERIFY_GATES[family],
    [`${family}:linked-imports`, `${family}:admission`, `${family}:spdx-closure`],
    offlineProof,
  )
}

export function readFamilyInventory(
  repoRoot: string,
  family: KnownFamily,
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

interface RustRecipeLock {
  readonly upstream: string
  readonly revision: string
}

interface CoreutilsFileOpsLock {
  readonly repository: string
  readonly revision: string
}

interface CoreutilsClearLock {
  readonly upstream: { readonly name: string; readonly version: string }
  readonly license: { readonly spdx: string }
}

interface PythonProvenanceLock {
  readonly tag: string
  readonly peeled_commit: string
  readonly release: string
}

function readPackageJsonFile(repoRoot: string, family: KnownFamily, relPath: string): unknown {
  return JSON.parse(readFileSync(join(repoRoot, "packages", family, relPath), "utf8"))
}

function deriveRustRecipeUpstreams(
  repoRoot: string,
  family: "coreutils" | "ripgrep",
): readonly UpstreamLicenseDeclaration[] {
  if (family === FAMILY.COREUTILS) {
    const uutils = readPackageJsonFile(
      repoRoot,
      FAMILY.COREUTILS,
      "provenance/file-operations.source.json",
    ) as CoreutilsFileOpsLock
    const ncurses = readPackageJsonFile(
      repoRoot,
      FAMILY.COREUTILS,
      "provenance/clear.source.json",
    ) as CoreutilsClearLock
    return [
      {
        name: "uutils/coreutils",
        version: uutils.revision,
        declaredSpdx: "MIT",
        licenseTextPaths: ["coreutils-NOTICES.txt"],
      },
      {
        name: ncurses.upstream.name,
        version: ncurses.upstream.version,
        declaredSpdx: ncurses.license.spdx,
        licenseTextPaths: ["coreutils-license-LICENSE.ncurses.txt", "coreutils-NOTICES.txt"],
      },
    ]
  }
  const recipe = readPackageJsonFile(repoRoot, family, "build-recipe.json") as RustRecipeLock
  return [
    {
      name: recipe.upstream,
      version: recipe.revision,
      declaredSpdx: "MIT OR Unlicense",
      licenseTextPaths: ["ripgrep-NOTICES.txt"],
    },
  ]
}

/** Upstreams a family ships: its own source lock plus the static libraries it links. */
export function deriveUpstreamsFromSourceLock(
  repoRoot: string,
  family: KnownFamily,
): readonly UpstreamLicenseDeclaration[] {
  if (family === FAMILY.BLENDER) return deriveBlenderUpstreams(repoRoot)
  return familyOwnUpstreams(repoRoot, family).concat(staticLibraryUpstreams(repoRoot, family))
}

function deriveBlenderUpstreams(repoRoot: string): readonly UpstreamLicenseDeclaration[] {
  return blenderComponentDeclarations(repoRoot)
    .filter((component) => component.name !== "wasi-libc")
    .map((component) => ({
      name: component.name,
      version: component.version,
      declaredSpdx: component.spdx,
      licenseTextPaths: component.licenseTextPaths,
    }))
}

function isRustRecipeFamily(family: OnboardedFamily) {
  return family === FAMILY.COREUTILS || family === FAMILY.RIPGREP
}

/** A Go program and the modules its executable contains. The notices file has every module's texts. */
function goUpstreams(
  { upstream, modules }: GoSourceLock,
  licenseTextPaths: readonly string[],
  notices: string,
): readonly UpstreamLicenseDeclaration[] {
  const program = {
    name: upstream.name,
    version: upstream.version,
    declaredSpdx: upstream.spdx,
    source: upstream.archive.url,
    licenseTextPaths: licenseTextPaths.concat(notices),
  }
  return [program].concat(
    modules.map((module) => ({
      name: module.path,
      version: module.version,
      declaredSpdx: module.spdx,
      source: goModuleUrl(module),
      licenseTextPaths: [notices],
    })),
  )
}

function pythonUpstreams(repoRoot: string): readonly UpstreamLicenseDeclaration[] {
  const provenance = readPackageJsonFile(
    repoRoot,
    FAMILY.PYTHON,
    "third-party/cpython/provenance.json",
  ) as PythonProvenanceLock
  assert.ok(
    typeof provenance.tag === "string" &&
      provenance.tag.length > 0 &&
      typeof provenance.peeled_commit === "string" &&
      provenance.peeled_commit.length >= 12,
    "Invalid packages/python/third-party/cpython/provenance.json",
  )
  return [
    {
      name: "cpython",
      version: `${provenance.tag}+${provenance.peeled_commit.slice(0, 12)}`,
      declaredSpdx: "PSF-2.0",
      licenseTextPaths: ["python-license-cpython-LICENSE.txt", "python-NOTICES.txt"],
    },
  ]
}

function familyOwnUpstreams(
  repoRoot: string,
  family: OnboardedFamily,
): readonly UpstreamLicenseDeclaration[] {
  if (FIRST_PARTY_FAMILIES.has(family)) return []
  if (family === FAMILY.PYTHON) return pythonUpstreams(repoRoot)
  if (isRustRecipeFamily(family)) {
    return deriveRustRecipeUpstreams(repoRoot, family)
  }
  const raw = readPackageJsonFile(repoRoot, family, "sources.lock.json")
  if (family === FAMILY.BTOP) return btopUpstreams(raw)
  if (family === FAMILY.FASTFETCH) {
    const { upstream } = raw as typeof import("../packages/fastfetch/sources.lock.json")
    const { yyjson } = upstream.bundled
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.spdx,
        source: upstream.archive.url,
        licenseTextPaths: ["fastfetch-license-fastfetch.txt", "fastfetch-NOTICES.txt"],
      },
      {
        name: "yyjson",
        version: yyjson.version,
        declaredSpdx: yyjson.spdx,
        source: upstream.archive.url,
        licenseTextPaths: ["fastfetch-license-yyjson.txt"],
      },
    ]
  }
  if (family === FAMILY.LESS) {
    const { upstream, terminfo } = raw as typeof import("../packages/less/sources.lock.json")
    const ncurses = readPackageJsonFile(
      repoRoot,
      FAMILY.COREUTILS,
      "provenance/clear.source.json",
    ) as CoreutilsClearLock
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.spdx,
        source: upstream.archive,
        licenseTextPaths: ["less-license-LICENSE.txt", "less-NOTICES.txt"],
      },
      {
        name: ncurses.upstream.name,
        version: ncurses.upstream.version,
        declaredSpdx: terminfo.spdx,
        licenseTextPaths: ["less-NOTICES.txt"],
      },
    ]
  }
  if (family === FAMILY.TREE) {
    const { upstream } = raw as typeof import("../packages/tree/sources.lock.json")
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.spdx,
        source: upstream.archive.url,
        licenseTextPaths: [
          "tree-license-LICENSE.tree.txt",
          "tree-license-LICENSE.LGPL-2.1.txt",
          "tree-NOTICES.txt",
        ],
      },
    ]
  }
  if (family === FAMILY.XAN) {
    const { upstream } = raw as typeof import("../packages/xan/sources.lock.json")
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.spdx,
        source: upstream.archive.url,
        licenseTextPaths: ["xan-license-UNLICENSE.txt", "xan-license-MIT.txt", "xan-NOTICES.txt"],
      },
    ]
  }
  if (systemLibrary(family) === LINKED_LIBRARY.GO_STD) {
    const license = `${family}-license-LICENSE.${family}.txt`
    return goUpstreams(raw as GoSourceLock, [license], `${family}-NOTICES.txt`)
  }
  if (family === "awk") {
    const lock = raw as SingleUpstreamLock
    const rune = lock.upstream.bundled?.["plan9port-rune"]
    assert.ok(rune, "awk sources.lock.json must declare bundled plan9port-rune")
    return [
      {
        name: lock.upstream.name,
        version: lock.upstream.version,
        declaredSpdx: lock.upstream.license,
        licenseTextPaths: ["awk-license-LICENSE.txt"],
      },
      {
        name: rune.name,
        version: rune.version,
        declaredSpdx: rune.license,
        licenseTextPaths: ["awk-license-plan9port-rune-LICENSE.txt"],
      },
    ]
  }
  if (family === FAMILY.BASH) {
    const lock = raw as MultiUpstreamLock
    const bash = lock.upstream.bash
    assert.ok(bash, "bash sources.lock.json must declare bash upstream")
    return [
      {
        name: bash.name,
        version: bash.version,
        declaredSpdx: bash.spdx,
        licenseTextPaths: [
          "bash-license-LICENSE.bash.txt",
          "bash-license-LICENSE.readline.txt",
          "bash-license-LICENSE.LGPL-2.1.txt",
          "bash-NOTICES.txt",
        ],
      },
    ]
  }
  if (family === FAMILY.BINUTILS) {
    const { upstream } = raw as typeof import("../packages/binutils/sources.lock.json")
    const { zlib } = upstream.bundled
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.license,
        licenseTextPaths: [
          "binutils-license-GPL-3.0.txt",
          "binutils-license-GPL-2.0.txt",
          "binutils-license-GCC-exception-3.1.txt",
          "binutils-license-LGPL-2.1.txt",
          "binutils-license-LGPL-2.0.txt",
          "binutils-NOTICES.txt",
        ],
      },
      {
        name: zlib.name,
        version: zlib.version,
        declaredSpdx: zlib.license,
        source: upstream.archive,
        licenseTextPaths: ["binutils-license-zlib.txt"],
      },
    ]
  }
  if (family === FAMILY.DASH) {
    const lock = raw as MultiUpstreamLock
    const dash = lock.upstream.dash
    assert.ok(dash, "dash sources.lock.json must declare dash upstream")
    return [
      {
        name: dash.name,
        version: dash.version,
        declaredSpdx: dash.spdx,
        licenseTextPaths: [
          "dash-license-LICENSE.dash.txt",
          "dash-license-LICENSE.GPL-2.0-or-later.txt",
          "dash-NOTICES.txt",
        ],
      },
    ]
  }
  if (family === FAMILY.FILE) {
    const { file } = (raw as typeof import("../packages/file/sources.lock.json")).upstream
    return [
      {
        name: file.name,
        version: file.version,
        declaredSpdx: file.spdx,
        source: file.archive,
        licenseTextPaths: ["file-license-file.txt", "file-NOTICES.txt"],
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
        licenseTextPaths: ["diffutils-license-LICENSE.gnu.txt"].concat(
          FAMILY_LICENSE_METADATA[family].extraLicenseFiles.map(
            ({ publicFilename }) => publicFilename,
          ),
        ),
      },
    ]
  }
  if (family === FAMILY.FINDUTILS) {
    const { upstream } = raw as SingleUpstreamLock
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.license,
        licenseTextPaths: ["GPL-3.0", "GPL-2.0", "LGPL-3.0", "LGPL-2.1", "LGPL-2.0"]
          .map((name) => `findutils-license-LICENSE.${name}.txt`)
          .concat("findutils-NOTICES.txt"),
      },
    ]
  }
  if (family === "git-wasi") {
    const lock = raw as MultiUpstreamLock
    const git = lock.upstream.git
    assert.ok(git, "git-wasi sources.lock.json must declare the git upstream")
    return [
      {
        name: git.name,
        version: git.version,
        declaredSpdx: git.spdx,
        licenseTextPaths: ["git-wasi-license-LICENSE.git.txt"],
      },
    ]
  }
  if (family === FAMILY.GREP) {
    const { grep, pcre2 } = (raw as typeof import("../packages/grep/sources.lock.json")).upstream
    return [grep, pcre2].map(({ name, version, license, archive, licenseFiles }) => ({
      name,
      version,
      declaredSpdx: license,
      source: archive,
      licenseTextPaths: licenseFiles
        .map((id) => `grep-license-LICENSE.${id}.txt`)
        .concat("grep-NOTICES.txt"),
    }))
  }
  if (family === FAMILY.GZIP) {
    const { upstream } = raw as SingleUpstreamLock
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.license,
        licenseTextPaths: ["GPL-3.0", "LGPL-3.0", "LGPL-2.1", "LGPL-2.0"].map(
          (name) => `gzip-license-LICENSE.${name}.txt`,
        ),
      },
    ]
  }
  if (family === FAMILY.SED) {
    const { upstream } = raw as SingleUpstreamLock
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.license,
        licenseTextPaths: ["GPL-3.0", "GPL-2.0", "LGPL-3.0", "LGPL-2.1", "LGPL-2.0"].map(
          (name) => `sed-license-LICENSE.${name}.txt`,
        ),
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
  if (family === FAMILY.MAKE) {
    const { upstream } = raw as SingleUpstreamLock
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.license,
        licenseTextPaths: ["GPL-3.0", "LGPL-2.0", "LGPL-2.1"].map(
          (name) => `make-license-LICENSE.${name}.txt`,
        ),
      },
    ]
  }
  if (family === FAMILY.PATCH) {
    const { upstream } = raw as SingleUpstreamLock
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.license,
        licenseTextPaths: ["GPL-3.0", "LGPL-3.0", "LGPL-2.1", "LGPL-2.0"].map(
          (name) => `patch-license-LICENSE.${name}.txt`,
        ),
      },
    ]
  }
  if (family === FAMILY.SQLITE3) {
    const lock = raw as SingleUpstreamLock
    const fpfmt = lock.upstream.bundled?.fpfmt
    assert.ok(fpfmt, "sqlite3 sources.lock.json must declare bundled fpfmt")
    return [
      {
        name: lock.upstream.name,
        version: lock.upstream.version,
        declaredSpdx: lock.upstream.license,
        licenseTextPaths: ["sqlite3-license-sqlite.txt"],
      },
      {
        name: fpfmt.name,
        version: fpfmt.version,
        declaredSpdx: fpfmt.license,
        licenseTextPaths: ["sqlite3-license-fpfmt.txt"],
      },
    ]
  }
  if (family === FAMILY.UTIL_LINUX) {
    const { upstream } = raw as typeof import("../packages/util-linux/sources.lock.json")
    return [
      {
        name: upstream.name,
        version: upstream.version,
        declaredSpdx: upstream.spdx,
        source: upstream.archive.url,
        licenseTextPaths: [
          "util-linux-license-BSD-4-Clause-UC.txt",
          "util-linux-license-GPL-2.0-or-later.txt",
          "util-linux-license-LGPL-2.1-or-later.txt",
          "util-linux-NOTICES.txt",
        ],
      },
    ]
  }
  const lock = raw as MultiUpstreamLock
  const libarchive = lock.upstream.libarchive
  assert.ok(libarchive, `${family} sources.lock.json must declare the libarchive upstream`)
  return [
    {
      name: libarchive.name,
      version: libarchive.version,
      declaredSpdx: libarchive.spdx,
      licenseTextPaths: [`${family}-license-LICENSE.libarchive.txt`, `${family}-NOTICES.txt`],
    },
  ]
}
