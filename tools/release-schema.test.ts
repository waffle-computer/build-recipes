import { describe, expect, test } from "bun:test"
import {
  BASE_FAMILIES,
  CANONICAL_FAMILIES,
  CANONICAL_PROGRAMS,
  CANONICAL_PROGRAM_COUNT,
  LICENSE_POLICY,
  MEDIA_TYPES,
  PYTHON_CONTRACT,
  RELEASE_OPERATIONS,
  RELEASE_SCHEMA_VERSION,
  REQUIRED_SYMBOL_PROGRAM_IDS,
  SOURCE_RECEIPT_SCHEMA,
  TAG_STATES,
  THREADED_PROGRAM_IDS,
  WASI_TARGETS,
  assertInstallPath,
  assertProgramId,
  assertSafeBasename,
  assertSafeRelativePath,
  expectedAssetBase,
  expectedMediaTypeForFilename,
  parseReleaseCatalogJson,
  validateBaseLicensePolicy,
  validateReleaseCatalog,
} from "./release-schema.ts"
import {
  SDK_LOCK_CONSTANTS,
  expectedRelayReleaseTag,
  expectedRuntimeTarballUrl,
} from "./sdk-lock.ts"

const COMMIT_KERNEL = "316cb4c15c99e46067de4e53582be2427bc2857a"
const COMMIT_RECIPES = "f7756441cba7c2125b5e653d0232c2951ac8598d"
const TREE_SHA = "1111111111111111111111111111111111111111"

function hex64(seed: number): string {
  return seed.toString(16).padStart(64, "0")
}

function makeProgramArtifacts(
  id: string,
  seed: number,
  options: { readonly symbols?: boolean } = {},
) {
  const artifacts = [
    {
      filename: `${id}.wasm`,
      path: `bin/${id}.wasm`,
      bytes: 1000 + seed,
      sha256: hex64(seed * 10 + 1),
      mediaType: MEDIA_TYPES.wasm,
    },
    {
      filename: `${id}.wasm.gz`,
      path: `bin/${id}.wasm.gz`,
      bytes: 500 + seed,
      sha256: hex64(seed * 10 + 2),
      mediaType: MEDIA_TYPES.gzip,
    },
    {
      filename: `${id}.wasm.br`,
      path: `bin/${id}.wasm.br`,
      bytes: 450 + seed,
      sha256: hex64(seed * 10 + 3),
      mediaType: MEDIA_TYPES.brotli,
    },
    {
      filename: `${id}-program.json`,
      path: `meta/${id}-program.json`,
      bytes: 200 + seed,
      sha256: hex64(seed * 10 + 4),
      mediaType: MEDIA_TYPES.json,
    },
  ]
  if (options.symbols) {
    artifacts.push({
      filename: `${id}-symbols.json`,
      path: `meta/${id}-symbols.json`,
      bytes: 150 + seed,
      sha256: hex64(seed * 10 + 5),
      mediaType: MEDIA_TYPES.json,
    })
  }
  return artifacts
}

function fixturePreparedReceipt(id: string): Record<string, unknown> {
  if (id === "git") return { profile: "supervised-thread", fork: "continuation" }
  if (id === "dash" || id === "bash" || id === "init") {
    return { profile: "ordinary", fork: "continuation" }
  }
  return { revision: 5, interruptRevision: 46 }
}

function makeFullCatalogFixture() {
  let seed = 1
  const families = CANONICAL_FAMILIES.map((family) => {
    const ids = CANONICAL_PROGRAMS[family]
    const artifacts: Array<Record<string, unknown>> = [
      {
        filename: `${family}-NOTICES.txt`,
        path: "NOTICES.txt",
        bytes: 128,
        sha256: hex64(seed * 100 + 9),
        mediaType: MEDIA_TYPES.text,
      },
    ]
    const programs = ids.map((id) => {
      seed += 1
      const needsSymbols = REQUIRED_SYMBOL_PROGRAM_IDS.has(id)
      const isThreaded = THREADED_PROGRAM_IDS.has(id)
      const isPython = id === PYTHON_CONTRACT.programId
      artifacts.push(...makeProgramArtifacts(id, seed, { symbols: needsSymbols }))
      return {
        id,
        target: isThreaded ? WASI_TARGETS.wasip1Threads : WASI_TARGETS.wasip1,
        path: `/usr/bin/${id}`,
        aliases: isPython ? [...PYTHON_CONTRACT.aliases] : [],
        ...(isPython ? { argv0: PYTHON_CONTRACT.argv0 } : {}),
        wasm: `${id}.wasm`,
        gzip: `${id}.wasm.gz`,
        brotli: `${id}.wasm.br`,
        derivation: `${id}-program.json`,
        prepared: fixturePreparedReceipt(id),
        ...(needsSymbols ? { symbols: `${id}-symbols.json` } : {}),
      }
    })

    if (family === "python") {
      artifacts.push(
        {
          filename: PYTHON_CONTRACT.producerFilename,
          path: `meta/${PYTHON_CONTRACT.producerFilename}`,
          bytes: 512,
          sha256: hex64(99001),
          mediaType: MEDIA_TYPES.json,
        },
        {
          filename: PYTHON_CONTRACT.stdlibFilename,
          path: `payload/${PYTHON_CONTRACT.stdlibFilename}`,
          bytes: 4_000_000,
          sha256: hex64(99002),
          mediaType: MEDIA_TYPES.gzip,
        },
      )
    }

    const sourceSha = hex64(seed * 1000 + 7)
    return {
      name: family,
      sourceDirectory: `packages/${family}`,
      sourceTree: TREE_SHA,
      waffleHostInterface: 8,
      programs,
      artifacts,
      spdx: { expression: "MIT" },
      correspondingSource: {
        schema: SOURCE_RECEIPT_SCHEMA,
        filename: `${family}-source-${sourceSha}.tar.gz`,
        bytes: 8192,
        sha256: sourceSha,
        manifestSha256: hex64(seed * 1000 + 8),
        sourceCommit: COMMIT_RECIPES,
        sourceTree: TREE_SHA,
      },
      ...(family === "python"
        ? {
            python: {
              producer: PYTHON_CONTRACT.producerFilename,
              stdlib: PYTHON_CONTRACT.stdlibFilename,
              descriptor: {
                revision: "3.15.2",
                argv0: PYTHON_CONTRACT.argv0,
                compressedBytes: 4_000_000,
                compressedSha256: hex64(99002),
                tarBytes: 16_000_000,
                payloadCount: 820,
                payloadBytes: 15_500_000,
              },
            },
          }
        : {}),
    }
  })

  return {
    schema: RELEASE_SCHEMA_VERSION,
    operation: RELEASE_OPERATIONS.publish as string,
    tag: "programs-v0.0.32",
    version: "0.0.32",
    sourceCommit: COMMIT_RECIPES,
    dirty: false,
    tagState: TAG_STATES.cleanAnnotated as string,
    assetBase: expectedAssetBase("programs-v0.0.32"),
    runtime: {
      name: SDK_LOCK_CONSTANTS.runtimePackageName,
      version: "0.0.181",
      url: expectedRuntimeTarballUrl("0.0.181"),
      bytes: 1_234_567,
      sha256: hex64(50001),
      waffleHostInterface: 8,
      commit: COMMIT_KERNEL,
    },
    wafflify: {
      target: SDK_LOCK_CONSTANTS.wafflifyTarget,
      tag: expectedRelayReleaseTag("0.0.181"),
      archive: {
        filename: SDK_LOCK_CONSTANTS.wafflifyFilename,
        bytes: 2_345_678,
        sha256: hex64(50002),
        mediaType: MEDIA_TYPES.gzip,
      },
      revision: 5,
      interruptRevision: 43,
    },
    licenseGate: { passed: true },
    baseFamilies: [...BASE_FAMILIES],
    families,
  }
}

describe("waffle-program-release/4 schema", () => {
  test("validates the exact 15-family 48-program catalog including distinct rg and rg-threads", () => {
    const raw = JSON.stringify(makeFullCatalogFixture())
    const catalog = parseReleaseCatalogJson(raw, { requireFullSet: true })
    const totalPrograms = catalog.families.reduce((sum, family) => sum + family.programs.length, 0)
    expect(catalog.families.length).toBe(15)
    expect(totalPrograms).toBe(CANONICAL_PROGRAM_COUNT)
    expect(catalog.sourceCommit).not.toBe(catalog.runtime.commit)
    const ripgrep = catalog.families.find((family) => family.name === "ripgrep")
    expect(ripgrep?.programs.map((program) => program.id)).toEqual(["rg", "rg-threads"])
    expect(ripgrep?.programs.map((program) => program.target)).toEqual([
      WASI_TARGETS.wasip1,
      WASI_TARGETS.wasip1Threads,
    ])
  })

  test("rejects unbound or disallowed extra artifacts in the reverse direction", () => {
    const badExtras = [
      { filename: "ghost.wasm", path: "bin/ghost.wasm", mediaType: MEDIA_TYPES.wasm },
      { filename: "awk-symbols.json", path: "meta/awk-symbols.json", mediaType: MEDIA_TYPES.json },
      { filename: "random.json", path: "meta/random.json", mediaType: MEDIA_TYPES.json },
      { filename: "random.txt", path: "meta/random.txt", mediaType: MEDIA_TYPES.text },
      {
        filename: "anything-LICENSE.bin",
        path: "meta/anything-LICENSE.bin",
        mediaType: MEDIA_TYPES.text,
      },
    ]
    for (const extra of badExtras) {
      const fixture = makeFullCatalogFixture()
      fixture.families[0]!.artifacts.push({
        ...extra,
        bytes: 123,
        sha256: hex64(88888),
      })
      expect(() => validateReleaseCatalog(fixture)).toThrow()
    }
  })

  test("enforces clean annotated tag, passing license gate, and full set for publish catalogs", () => {
    const dirtyPublish = makeFullCatalogFixture()
    dirtyPublish.dirty = true
    expect(() => validateReleaseCatalog(dirtyPublish)).toThrow(/dirty: true/)

    const untaggedPublish = makeFullCatalogFixture()
    untaggedPublish.tagState = TAG_STATES.untagged
    expect(() => validateReleaseCatalog(untaggedPublish)).toThrow(/clean-annotated/)

    const failedGatePublish = makeFullCatalogFixture()
    failedGatePublish.licenseGate = { passed: false }
    expect(() => validateReleaseCatalog(failedGatePublish)).toThrow(/licenseGate\.passed === true/)

    const partialPublish = makeFullCatalogFixture()
    partialPublish.families = partialPublish.families.slice(0, 1)
    expect(() => validateReleaseCatalog(partialPublish)).toThrow(
      /requires all 15 canonical families/,
    )

    const partialDryRun = makeFullCatalogFixture()
    partialDryRun.operation = RELEASE_OPERATIONS.dryRun
    partialDryRun.families = partialDryRun.families.slice(0, 1)
    expect(() => validateReleaseCatalog(partialDryRun)).not.toThrow()
  })

  test("enforces exact canonical programs, threaded targets, and Python contract", () => {
    const gitCatalog = makeFullCatalogFixture()
    const git = gitCatalog.families.find((family) => family.name === "git-wasi")!.programs[0]!
    git.target = WASI_TARGETS.wasip1
    expect(() => validateReleaseCatalog(gitCatalog)).toThrow(/must use target/)
    git.target = WASI_TARGETS.wasip1Threads
    for (const profile of ["ordinary", "shared", "supervised-thread"]) {
      Object.assign(git.prepared, { profile, fork: null })
      expect(() => validateReleaseCatalog(gitCatalog)).toThrow(/continuation fork/)
    }
    for (const continuationFamily of ["dash", "bash", "init"] as const) {
      const shellCatalog = makeFullCatalogFixture()
      const shell = shellCatalog.families.find((family) => family.name === continuationFamily)!
        .programs[0]!
      Object.assign(shell.prepared, { profile: "shared", fork: "continuation" })
      expect(() => validateReleaseCatalog(shellCatalog)).toThrow(/ordinary receipt/)
      Object.assign(shell.prepared, { profile: "ordinary", fork: null })
      expect(() => validateReleaseCatalog(shellCatalog)).toThrow(/continuation fork/)
    }
    const missingRgThreads = makeFullCatalogFixture()
    const ripgrep1 = missingRgThreads.families.find((family) => family.name === "ripgrep")!
    ripgrep1.programs = ripgrep1.programs.filter((program) => program.id !== "rg-threads")
    ripgrep1.artifacts = ripgrep1.artifacts.filter(
      (artifact) => !String(artifact.filename).startsWith("rg-threads"),
    )
    expect(() => validateReleaseCatalog(missingRgThreads)).toThrow(/exact canonical programs/)

    const wrongRgThreadsTarget = makeFullCatalogFixture()
    const ripgrep2 = wrongRgThreadsTarget.families.find((family) => family.name === "ripgrep")!
    ripgrep2.programs[1]!.target = WASI_TARGETS.wasip1
    expect(() => validateReleaseCatalog(wrongRgThreadsTarget)).toThrow(
      /must use target "wasm32-wasip1-threads"/,
    )

    const missingPythonAliases = makeFullCatalogFixture()
    const python1 = missingPythonAliases.families.find((family) => family.name === "python")!
    python1.programs[0]!.aliases = []
    expect(() => validateReleaseCatalog(missingPythonAliases)).toThrow(/aliases must equal/)

    const missingPythonArgv0 = makeFullCatalogFixture()
    const python2 = missingPythonArgv0.families.find((family) => family.name === "python")!
    delete python2.programs[0]!.argv0
    expect(() => validateReleaseCatalog(missingPythonArgv0)).toThrow(/argv0 must equal/)

    const emptyPythonDescriptor = makeFullCatalogFixture()
    const python3 = emptyPythonDescriptor.families.find((family) => family.name === "python")!
    python3.python = { ...python3.python!, descriptor: {} as never }
    expect(() => validateReleaseCatalog(emptyPythonDescriptor)).toThrow(/descriptor\.argv0/)

    const mismatchedStdlibBytes = makeFullCatalogFixture()
    const python4 = mismatchedStdlibBytes.families.find((family) => family.name === "python")!
    python4.python!.descriptor.compressedBytes = 4_000_001
    expect(() => validateReleaseCatalog(mismatchedStdlibBytes)).toThrow(/compressedBytes/)

    const mismatchedStdlibSha = makeFullCatalogFixture()
    const python5 = mismatchedStdlibSha.families.find((family) => family.name === "python")!
    python5.python!.descriptor.compressedSha256 = "b".repeat(64)
    expect(() => validateReleaseCatalog(mismatchedStdlibSha)).toThrow(/compressedSha256/)
  })

  test("maps allowed filenames to exact media types and rejects unknown suffixes", () => {
    expect(expectedMediaTypeForFilename("git.wasm")).toBe(MEDIA_TYPES.wasm)
    expect(expectedMediaTypeForFilename("git.wasm.gz")).toBe(MEDIA_TYPES.gzip)
    expect(expectedMediaTypeForFilename("git.wasm.br")).toBe(MEDIA_TYPES.brotli)
    expect(expectedMediaTypeForFilename("python-stdlib.tgz")).toBe(MEDIA_TYPES.gzip)
    expect(expectedMediaTypeForFilename("awk-program.json")).toBe(MEDIA_TYPES.json)
    expect(expectedMediaTypeForFilename("awk-NOTICES.txt")).toBe(MEDIA_TYPES.text)
    expect(expectedMediaTypeForFilename("awk-license-mit.txt")).toBe(MEDIA_TYPES.text)
    expect(expectedMediaTypeForFilename("SHA256SUMS")).toBe(MEDIA_TYPES.text)
    expect(expectedMediaTypeForFilename("random.json")).toBeNull()
    expect(expectedMediaTypeForFilename("random.txt")).toBeNull()
    expect(expectedMediaTypeForFilename("anything-LICENSE.bin")).toBeNull()
    expect(expectedMediaTypeForFilename("waffle-os-awk-0.0.1.tgz")).toBeNull()
  })

  test("rejects dot install leaves, duplicate logical paths, and mismatched sourceTree", () => {
    expect(() => assertInstallPath("/usr/bin/.", "install")).toThrow(/dot segment/)
    expect(() => assertInstallPath("/bin/..", "install")).toThrow()
    expect(() => assertSafeBasename("../evil.wasm", "file")).toThrow()
    expect(() => assertSafeBasename("dir/evil.wasm", "file")).toThrow()
    expect(() => assertSafeRelativePath("/etc/passwd", "path")).toThrow()
    expect(() => assertSafeRelativePath("a/../b", "path")).toThrow()
    expect(() => assertInstallPath("usr/bin/git", "install")).toThrow()
    expect(() => assertProgramId("Bad_ID", "id")).toThrow()

    const dupLogicalPath = makeFullCatalogFixture()
    dupLogicalPath.families[0]!.artifacts[2]!.path = dupLogicalPath.families[0]!.artifacts[1]!.path
    expect(() => validateReleaseCatalog(dupLogicalPath)).toThrow(/duplicate logical artifact path/)

    const mismatchedTree = makeFullCatalogFixture()
    mismatchedTree.families[0]!.correspondingSource.sourceTree = "2".repeat(40)
    expect(() => validateReleaseCatalog(mismatchedTree)).toThrow(/must match family\.sourceTree/)
  })

  test("rejects duplicate install aliases across families", () => {
    const fixture = makeFullCatalogFixture()
    const grepFamily = fixture.families.find((family) => family.name === "grep")
    if (!grepFamily) throw new Error("Missing grep family")
    grepFamily.programs[0]!.aliases = ["/usr/bin/python3"]
    expect(() => validateReleaseCatalog(fixture, { requireFullSet: true })).toThrow(
      /Duplicate install path or alias "\/usr\/bin\/python3"/,
    )
  })

  test("rejects undeclared artifact references and mismatched host interface", () => {
    const fixture = makeFullCatalogFixture()
    const awkFamily = fixture.families[0]!
    awkFamily.programs[0]!.brotli = "missing.wasm.br"
    expect(() => validateReleaseCatalog(fixture)).toThrow(/must equal "awk\.wasm\.br"/)

    const fixture2 = makeFullCatalogFixture()
    fixture2.families[0]!.artifacts = fixture2.families[0]!.artifacts.filter(
      (artifact) => artifact.filename !== "awk.wasm.br",
    )
    expect(() => validateReleaseCatalog(fixture2)).toThrow(/undeclared artifact "awk\.wasm\.br"/)

    const fixture3 = makeFullCatalogFixture()
    fixture3.families[0]!.waffleHostInterface = 9
    expect(() => validateReleaseCatalog(fixture3)).toThrow(/does not match runtime 8/)
  })

  test("enforces fixed base families and copyleft opt-in license policy", () => {
    expect(() =>
      validateBaseLicensePolicy([
        { family: "coreutils", category: LICENSE_POLICY.permissive, expression: "MIT" },
        { family: "bash", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-or-later" },
        {
          family: "dash",
          category: LICENSE_POLICY.copyleft,
          expression: "BSD-3-Clause AND GPL-2.0-or-later",
        },
        { family: "diffutils", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-or-later" },
        { family: "git-wasi", category: LICENSE_POLICY.copyleft, expression: "GPL-2.0-only" },
      ]),
    ).not.toThrow()

    expect(() =>
      validateBaseLicensePolicy([
        { family: "coreutils", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-only" },
      ]),
    ).toThrow(/Base family "coreutils" cannot carry copyleft/)

    expect(() =>
      validateBaseLicensePolicy([
        { family: "tar", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-only" },
      ]),
    ).toThrow(/not an approved copyleft opt-in/)

    expect(() => validateBaseLicensePolicy([], ["coreutils", "findutils"])).toThrow(
      /fixed 5-family base set/,
    )
  })
})
