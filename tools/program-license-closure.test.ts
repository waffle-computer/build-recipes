import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  WASI_THREADS_TARGET,
  readWasiLibcPin,
  runtimeBuildInputs,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  FAMILY_LICENSE_METADATA,
  FIRST_PARTY_FAMILIES,
  ONBOARDED_FAMILIES_LIST,
  admittedLicenseFilenamesForFamily,
  deriveUpstreamsFromSourceLock,
  licenseFileSourcePath,
} from "./family-spec.ts"
import { DIFFUTILS_PROGRAM_IDS, FAMILY } from "./release-schema.ts"
import {
  collectFamilySpdxClosure,
  familyLicensePolicy,
  SPDX_CLOSURE_SCHEMA,
  SPDX_COMPONENT_ROLE,
} from "./program-license-closure.ts"
import { blenderComponents, readBlenderLock } from "./notices/blender.ts"
import {
  goStdVersion,
  rustStdNotices,
  rustStdVersion,
  systemLibraryNotices,
  wasiLibcNotices,
} from "./notices/library-notices.ts"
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
      id: "webpki-roots 1.0.10",
      name: "webpki-roots",
      version: "1.0.10",
      license: "CDLA-Permissive-2.0",
      source: "registry+https://github.com/rust-lang/crates.io-index",
      manifest_path: join(extraCrateDir, "Cargo.toml"),
    })
    deps.push({ pkg: "webpki-roots 1.0.10", dep_kinds: [{ kind: null }] })
    nodes.push({ id: "webpki-roots 1.0.10", deps: [] })
  }
  return { packages, resolve: { nodes } }
}

function assertInvalidCargoNoticesRejected(
  scratch: string,
  baseArtifacts: readonly {
    readonly path: string
    readonly bytes: number
    readonly sha256: string
  }[],
  metadataByTarget: ReadonlyMap<WasiTarget, unknown>,
  invalidNotices: readonly (readonly [string, string])[],
): void {
  for (const [noticeName, noticeBody] of invalidNotices) {
    expect(() =>
      collectFamilySpdxClosure({
        family: "ripgrep",
        packageName: "ripgrep",
        packageVersion: "0.0.1",
        declaredSpdx: "MIT",
        packageLicensePaths: ["LICENSE"],
        admittedRoot: scratch,
        artifacts: baseArtifacts.concat([
          {
            path: noticeName,
            bytes: Buffer.byteLength(noticeBody),
            sha256: sha256(noticeBody),
          },
        ]),
        cargoGraphs: [{ manifestRoot: scratch, roots: ["demo-root"], metadataByTarget }],
      }),
    ).toThrow(
      /admitted notices missing exact section or license text for Cargo crate webpki-roots@1\.0\.10/,
    )
  }
}

describe("family SPDX license closure", () => {
  test("enforces fixed base permissive closure and explicit copyleft opt-in", () => {
    expect(familyLicensePolicy("coreutils")).toEqual({
      inBaseClosure: true,
      policy: LICENSE_POLICY.PERMISSIVE,
    })
    expect(familyLicensePolicy(FAMILY.GREP)).toEqual({
      inBaseClosure: false,
      policy: LICENSE_POLICY.COPYLEFT_OPT_IN,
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
    expect(familyLicensePolicy("xan")).toEqual({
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

      // Multi-target Cargo graph requires canonical ripgrep inventory, both targets, and admitted notice text.
      const crateDir = join(scratch, "crate-root")
      const threadCrateDir = join(scratch, "crate-thread")
      mkdirSync(crateDir, { recursive: true })
      mkdirSync(threadCrateDir, { recursive: true })
      const demoLicenseText = "MIT Demo Root License Text"
      const agreementTitle = "Community Data License Agreement - Permissive - Version 2.0"
      const threadLicenseText = agreementTitle + "\n\nFixture agreement terms"
      writeFileSync(join(crateDir, "LICENSE"), `${demoLicenseText}\n`)
      writeFileSync(join(threadCrateDir, "LICENSE"), `${threadLicenseText}\n`)
      const metadataByTarget = new Map<WasiTarget, unknown>([
        [wasiTarget, buildMockCargoMetadata(crateDir)],
        [WASI_THREADS_TARGET, buildMockCargoMetadata(crateDir, threadCrateDir)],
      ])

      const rgWasm = Buffer.from("fake-rg")
      const rgThreadsWasm = Buffer.from("fake-rg-threads")
      const rgCompleteNotice = [
        "# Third-party notices",
        `## demo-root 0.1.0 / LICENSE\n\n${demoLicenseText}`,
        `## webpki-roots 1.0.10 / LICENSE\n\n${threadLicenseText}`,
        rustStdNotices(),
        wasiLibcNotices(),
      ].join("\n\n")
      const rgTitleOnlyNotice = rgCompleteNotice.replace(threadLicenseText, agreementTitle)
      const rgMissingThreadNotice = [
        "# Third-party notices",
        `## demo-root 0.1.0 / LICENSE\n\n${demoLicenseText}`,
        rustStdNotices(),
        wasiLibcNotices(),
      ].join("\n\n")
      const rgWrongVersionPrefixNotice = [
        "# Third-party notices",
        `## demo-root 0.1.0 / LICENSE\n\n${demoLicenseText}`,
        `## webpki-roots 1.0.100 / LICENSE\n\n${threadLicenseText}`,
        rustStdNotices(),
        wasiLibcNotices(),
      ].join("\n\n")
      const rgMisplacedTextNotice = [
        "# Third-party notices",
        `## demo-root 0.1.0 / LICENSE\n\n${demoLicenseText}`,
        "## webpki-roots 1.0.10 / LICENSE\n",
        `## unrelated-crate 9.9.9 / LICENSE\n\n${threadLicenseText}`,
        rustStdNotices(),
        wasiLibcNotices(),
      ].join("\n\n")
      writeFileSync(join(scratch, "rg.wasm"), rgWasm)
      writeFileSync(join(scratch, "rg-threads.wasm"), rgThreadsWasm)
      writeFileSync(join(scratch, "ripgrep-NOTICES.txt"), rgCompleteNotice)
      writeFileSync(join(scratch, "ripgrep-partial-NOTICES.txt"), rgMissingThreadNotice)
      writeFileSync(join(scratch, "ripgrep-title-NOTICES.txt"), rgTitleOnlyNotice)
      writeFileSync(join(scratch, "ripgrep-version-NOTICES.txt"), rgWrongVersionPrefixNotice)
      writeFileSync(join(scratch, "ripgrep-misplaced-NOTICES.txt"), rgMisplacedTextNotice)

      const rgArtifacts = [
        { path: "LICENSE", bytes: Buffer.byteLength(licText), sha256: sha256(licText) },
        { path: "rg.wasm", bytes: rgWasm.byteLength, sha256: sha256(rgWasm) },
        { path: "rg-threads.wasm", bytes: rgThreadsWasm.byteLength, sha256: sha256(rgThreadsWasm) },
        {
          path: "ripgrep-NOTICES.txt",
          bytes: Buffer.byteLength(rgCompleteNotice),
          sha256: sha256(rgCompleteNotice),
        },
      ]

      // Rejects ripgrep closure when given awk's inventory instead of rg + rg-threads.
      expect(() =>
        collectFamilySpdxClosure({
          family: "ripgrep",
          packageName: "ripgrep",
          packageVersion: "0.0.1",
          declaredSpdx: "MIT",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts,
          cargoGraphs: [{ manifestRoot: scratch, roots: ["demo-root"], metadataByTarget }],
        }),
      ).toThrow(/Wasm inventory disagrees with canonical programs/)

      // Rejects ripgrep Cargo graph that omits the required threads target or passes empty targets.
      expect(() =>
        collectFamilySpdxClosure({
          family: "ripgrep",
          packageName: "ripgrep",
          packageVersion: "0.0.1",
          declaredSpdx: "MIT",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts: rgArtifacts,
          cargoGraphs: [
            {
              manifestRoot: scratch,
              roots: ["demo-root"],
              targets: [wasiTarget],
              metadataByTarget,
            },
          ],
        }),
      ).toThrow(/must cover all required family targets/)
      expect(() =>
        collectFamilySpdxClosure({
          family: "ripgrep",
          packageName: "ripgrep",
          packageVersion: "0.0.1",
          declaredSpdx: "MIT",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts: rgArtifacts,
          cargoGraphs: [
            { manifestRoot: scratch, roots: ["demo-root"], targets: [], metadataByTarget },
          ],
        }),
      ).toThrow(/targets must be non-empty/)

      // Rejects missing section, version-prefix mismatch (1.0.100 vs 1.0.10), and empty section borrowing another crate's text.
      assertInvalidCargoNoticesRejected(
        scratch,
        [rgArtifacts[0]!, rgArtifacts[1]!, rgArtifacts[2]!],
        metadataByTarget,
        [
          ["ripgrep-partial-NOTICES.txt", rgMissingThreadNotice],
          ["ripgrep-title-NOTICES.txt", rgTitleOnlyNotice],
          ["ripgrep-version-NOTICES.txt", rgWrongVersionPrefixNotice],
          ["ripgrep-misplaced-NOTICES.txt", rgMisplacedTextNotice],
        ],
      )

      // Defaulting targets derives both targets for ripgrep and binds Cargo texts to the admitted notice.
      const multiTargetClosure = collectFamilySpdxClosure({
        family: "ripgrep",
        packageName: "ripgrep",
        packageVersion: "0.0.1",
        declaredSpdx: "MIT",
        packageLicensePaths: ["LICENSE"],
        admittedRoot: scratch,
        artifacts: rgArtifacts,
        cargoGraphs: [{ manifestRoot: scratch, roots: ["demo-root"], metadataByTarget }],
      })
      const rustStd = multiTargetClosure.components.find(
        (component) => component.role === SPDX_COMPONENT_ROLE.RUST_STD,
      )
      expect(rustStd?.version).toBe(rustStdVersion())
      expect(rustStd?.licenseTexts.map((entry) => entry.path)).toEqual(["ripgrep-NOTICES.txt"])

      // Rejects a Rust family whose notices cover its crates and wasi-libc but not the Rust library.
      const withoutRustStd = rgCompleteNotice.replace(rustStdNotices(), "")
      writeFileSync(join(scratch, "ripgrep-no-std-NOTICES.txt"), withoutRustStd)
      expect(() =>
        collectFamilySpdxClosure({
          family: "ripgrep",
          packageName: "ripgrep",
          packageVersion: "0.0.1",
          declaredSpdx: "MIT",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts: rgArtifacts.slice(0, 3).concat([
            {
              path: "ripgrep-no-std-NOTICES.txt",
              bytes: Buffer.byteLength(withoutRustStd),
              sha256: sha256(withoutRustStd),
            },
          ]),
          cargoGraphs: [{ manifestRoot: scratch, roots: ["demo-root"], metadataByTarget }],
        }),
      ).toThrow(/lacks the rust-std notice for/)
      const threadDep = multiTargetClosure.components.find((c) => c.name === "webpki-roots")
      expect(threadDep?.selectedBranches).toEqual(["CDLA-Permissive-2.0"])
      expect(threadDep?.licenseTexts).toEqual([
        { path: "ripgrep-NOTICES.txt", sha256: sha256(rgCompleteNotice) },
      ])

      // Base family rejects copyleft; opt-in family accepts GPL-3.0-or-later; GPL-2.0-only + Apache-2.0 rejected.
      const diffutilsPrograms = DIFFUTILS_PROGRAM_IDS.map((id) => `${id}.wasm`)
      for (const name of diffutilsPrograms) writeFileSync(join(scratch, name), wasmBytes)
      writeFileSync(join(scratch, "git.wasm"), wasmBytes)
      const familyArtifacts = (wasmNames: readonly string[]) =>
        [artifacts[0]!, artifacts[2]!].concat(
          wasmNames.map((name) => ({
            path: name,
            bytes: wasmBytes.byteLength,
            sha256: sha256(wasmBytes),
          })),
        )

      expect(() =>
        collectFamilySpdxClosure({
          family: FAMILY.RIPGREP,
          packageName: FAMILY.RIPGREP,
          packageVersion: "0.0.1",
          declaredSpdx: "GPL-3.0-only",
          packageLicensePaths: ["LICENSE"],
          admittedRoot: scratch,
          artifacts: rgArtifacts,
          cargoGraphs: [{ manifestRoot: scratch, roots: ["demo-root"], metadataByTarget }],
        }),
      ).toThrow(/no permitted SPDX branch/)

      const gplClosure = collectFamilySpdxClosure({
        family: "diffutils",
        packageName: "diffutils",
        packageVersion: "0.0.1",
        declaredSpdx: "MIT",
        packageLicensePaths: ["LICENSE"],
        admittedRoot: scratch,
        artifacts: familyArtifacts(diffutilsPrograms),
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
          artifacts: familyArtifacts(["git.wasm"]),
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

  test("derives valid upstream license declarations and existing license files for all onboarded families and blender", () => {
    const repoRoot = resolve(import.meta.dirname, "..")
    for (const family of ONBOARDED_FAMILIES_LIST) {
      assertFamilyLicenseMetadataValid(repoRoot, family)
    }
    assertFamilyLicenseMetadataValid(repoRoot, FAMILY.BLENDER)
  })

  test("dash admitted license bundle and notices include full canonical GPL-2.0 text beyond the Debian pointer", () => {
    const repoRoot = resolve(import.meta.dirname, "..")
    const dashMeta = FAMILY_LICENSE_METADATA[FAMILY.DASH]
    const admittedNames = admittedLicenseFilenamesForFamily(FAMILY.DASH)
    expect(admittedNames.has("dash-license-LICENSE.GPL-2.0-or-later.txt")).toBe(true)

    const gplEntry = dashMeta.packageLicenseFiles.find(
      (entry) => entry.publicFilename === "dash-license-LICENSE.GPL-2.0-or-later.txt",
    )
    expect(gplEntry).toBeDefined()
    const gplText = readFileSync(
      join(repoRoot, "packages", FAMILY.DASH, gplEntry!.sourceRelative),
      "utf8",
    )
    expect(gplText).toContain("GNU GENERAL PUBLIC LICENSE")
    expect(gplText).toContain("Version 2, June 1991")
    expect(gplText).toContain("TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION")
    expect(gplText).toContain("END OF TERMS AND CONDITIONS")
    expect(gplText).not.toContain("/usr/share/common-licenses/GPL")

    const dashUpstreams = deriveUpstreamsFromSourceLock(repoRoot, FAMILY.DASH)
    expect(dashUpstreams[0]?.licenseTextPaths).toContain(
      "dash-license-LICENSE.GPL-2.0-or-later.txt",
    )

    const scratch = mkdtempSync(join(tmpdir(), "waffle-dash-spdx-"))
    try {
      const wasmBytes = Buffer.from("fake-dash-wasm")
      const noticesText = [
        "# Third-party notices",
        "## GNU General Public License Version 2 (GPL-2.0-or-later)",
        gplText,
        wasiLibcNotices(),
      ].join("\n\n")
      writeFileSync(join(scratch, "dash.wasm"), wasmBytes)
      writeFileSync(join(scratch, "dash-NOTICES.txt"), noticesText)
      const artifacts: {
        readonly path: string
        readonly bytes: number
        readonly sha256: string
      }[] = [
        { path: "dash.wasm", bytes: wasmBytes.byteLength, sha256: sha256(wasmBytes) },
        {
          path: "dash-NOTICES.txt",
          bytes: Buffer.byteLength(noticesText),
          sha256: sha256(noticesText),
        },
      ]
      for (const file of dashMeta.packageLicenseFiles.concat(dashMeta.extraLicenseFiles)) {
        const bytes = readFileSync(join(repoRoot, "packages", FAMILY.DASH, file.sourceRelative))
        writeFileSync(join(scratch, file.publicFilename), bytes)
        artifacts.push({
          path: file.publicFilename,
          bytes: bytes.byteLength,
          sha256: sha256(bytes),
        })
      }
      const closure = collectFamilySpdxClosure({
        family: FAMILY.DASH,
        packageName: FAMILY.DASH,
        packageVersion: "0.0.1",
        declaredSpdx: dashMeta.declaredSpdx,
        packageLicensePaths: dashMeta.packageLicenseFiles.map((entry) => entry.publicFilename),
        admittedRoot: scratch,
        artifacts,
        upstreams: dashUpstreams,
      })
      expect(closure.category).toBe(LICENSE_CATEGORY.COPYLEFT)
      expect(
        closure.licenseTexts.some((t) => t.path === "dash-license-LICENSE.GPL-2.0-or-later.txt"),
      ).toBe(true)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

function assertFamilyLicenseMetadataValid(
  repoRoot: string,
  family: (typeof ONBOARDED_FAMILIES_LIST)[number] | typeof FAMILY.BLENDER,
): void {
  const metadata = FAMILY_LICENSE_METADATA[family]
  expect(metadata.declaredSpdx.length).toBeGreaterThan(0)
  for (const file of metadata.packageLicenseFiles.concat(metadata.extraLicenseFiles)) {
    expect(existsSync(licenseFileSourcePath(repoRoot, family, file))).toBe(true)
  }
  const upstreams = deriveUpstreamsFromSourceLock(repoRoot, family)
  if (family !== FAMILY.BLENDER && FIRST_PARTY_FAMILIES.has(family)) {
    expect(upstreams.length).toBe(0)
    return
  }
  expect(upstreams.length).toBeGreaterThan(0)
  for (const upstream of upstreams) {
    expect(upstream.name.length).toBeGreaterThan(0)
    expect(upstream.version.length).toBeGreaterThan(0)
    expect(upstream.declaredSpdx.length).toBeGreaterThan(0)
    expect(upstream.licenseTextPaths.length).toBeGreaterThan(0)
  }
}

test("grep declares GNU grep and its statically linked PCRE2", () => {
  const components = deriveUpstreamsFromSourceLock(resolve(import.meta.dirname, ".."), FAMILY.GREP)
  expect(components.map(({ name }) => name)).toEqual(["GNU grep", "PCRE2"])
  expect(components[0]?.declaredSpdx).toContain("GPL-3.0-or-later")
  expect(components[1]?.declaredSpdx).toBe("BSD-3-Clause WITH PCRE2-exception")
})

test("blender SPDX closure derives all 50 locked components from blenderComponents() and matches sources.lock.json", () => {
  const repoRoot = resolve(import.meta.dirname, "..")
  const allComponents = blenderComponents(repoRoot)
  const upstreams = deriveUpstreamsFromSourceLock(repoRoot, FAMILY.BLENDER)
  expect(allComponents.length).toBe(50)
  expect(upstreams.length).toBe(49)
  expect(
    upstreams
      .map(({ name }) => name)
      .concat("wasi-libc")
      .toSorted(),
  ).toEqual(allComponents.map(({ name }) => name).toSorted())
  for (const required of [
    "blender",
    "cpython",
    "webgpu-headers",
    "Inter",
    "Noto Fonts",
    "DejaVu Sans Mono",
    "requests",
    "mesaWink",
    "dawn",
    "libepoxy",
    "wayland",
    "manifold",
    "openimageio",
  ]) {
    expect(upstreams.some((entry) => entry.name === required)).toBe(true)
  }

  const scratch = mkdtempSync(join(tmpdir(), "waffle-blender-spdx-"))
  try {
    const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const noticesText = `${wasiLibcNotices()}\n`
    writeFileSync(join(scratch, "blender.wasm"), wasmBytes)
    writeFileSync(join(scratch, "blender-NOTICES.txt"), noticesText)
    const meta = FAMILY_LICENSE_METADATA[FAMILY.BLENDER]
    const artifacts: {
      readonly path: string
      readonly bytes: number
      readonly sha256: string
    }[] = [
      { path: "blender.wasm", bytes: wasmBytes.byteLength, sha256: sha256(wasmBytes) },
      {
        path: "blender-NOTICES.txt",
        bytes: Buffer.byteLength(noticesText),
        sha256: sha256(noticesText),
      },
    ]
    for (const file of meta.packageLicenseFiles.concat(meta.extraLicenseFiles)) {
      const bytes = readFileSync(licenseFileSourcePath(repoRoot, FAMILY.BLENDER, file))
      writeFileSync(join(scratch, file.publicFilename), bytes)
      artifacts.push({
        path: file.publicFilename,
        bytes: bytes.byteLength,
        sha256: sha256(bytes),
      })
    }
    const options = {
      family: FAMILY.BLENDER,
      packageName: FAMILY.BLENDER,
      packageVersion: "0.0.0",
      declaredSpdx: meta.declaredSpdx,
      packageLicensePaths: meta.packageLicenseFiles.map((entry) => entry.publicFilename),
      admittedRoot: scratch,
      artifacts,
      upstreams,
    }
    const closure = collectFamilySpdxClosure(options)
    expect(closure.category).toBe(LICENSE_CATEGORY.COPYLEFT)
    expect(closure.components.length).toBe(51)
    expect(closure.effectiveSpdx).toBe(readBlenderLock(repoRoot).spdxClosure)

    // The combined expression would be identical if another dependency claimed the grant.
    const misdeclared = upstreams.map((component) =>
      component.name === "libpng"
        ? { ...component, declaredSpdx: `${component.declaredSpdx} AND BSD-4.3TAHOE` }
        : component,
    )
    expect(() => collectFamilySpdxClosure({ ...options, upstreams: misdeclared })).toThrow(
      /blender upstream libpng: .*disallowed: BSD-4\.3TAHOE/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

/** The closure of yq with one notices file, which every module and Go's library share. */
function goClosure(root: string, notices: string) {
  const repoRoot = resolve(import.meta.dirname, "..")
  const meta = FAMILY_LICENSE_METADATA[FAMILY.YQ]
  const texts = meta.packageLicenseFiles.map((file) => [
    file.publicFilename,
    readFileSync(licenseFileSourcePath(repoRoot, FAMILY.YQ, file), "utf8"),
  ])
  const files = texts.concat([
    ["yq.wasm", "fake-yq"],
    ["yq-NOTICES.txt", notices],
  ]) as [string, string][]
  for (const [path, text] of files) writeFileSync(join(root, path), text)
  return collectFamilySpdxClosure({
    family: FAMILY.YQ,
    packageName: FAMILY.YQ,
    packageVersion: "0.0.0",
    declaredSpdx: meta.declaredSpdx,
    packageLicensePaths: meta.packageLicenseFiles.map((file) => file.publicFilename),
    admittedRoot: root,
    artifacts: files.map(([path, text]) => ({
      path,
      bytes: Buffer.byteLength(text),
      sha256: sha256(text),
    })),
    upstreams: deriveUpstreamsFromSourceLock(repoRoot, FAMILY.YQ),
  })
}

test("a Go program links Go's library and its modules, and no wasi-libc", () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-go-spdx-"))
  try {
    const closure = goClosure(root, systemLibraryNotices(FAMILY.YQ))
    const versions = new Map(closure.components.map(({ role, version }) => [role, version]))
    expect(versions.get(SPDX_COMPONENT_ROLE.GO_STD)).toBe(goStdVersion())
    expect(versions.has(SPDX_COMPONENT_ROLE.WASI_LIBC)).toBe(false)
    const hcl = closure.components.find(({ name }) => name === "github.com/hashicorp/hcl/v2")
    expect(hcl?.category).toBe(LICENSE_CATEGORY.COPYLEFT)
    expect(closure.category).toBe(LICENSE_CATEGORY.COPYLEFT)
    expect(() => goClosure(root, wasiLibcNotices())).toThrow(/lacks the go-std notice/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
