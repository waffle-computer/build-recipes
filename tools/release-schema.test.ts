import { describe, expect, test } from "bun:test"
import { BLENDER_LICENSE_METADATA } from "./family-spec.ts"
import {
  BASE_FAMILIES,
  BLENDER_CONTRACT,
  BLENDER_PROGRAM_ID,
  BLENDER_RESOURCES_MOUNT_PATH,
  BLENDER_RESOURCES_PAYLOAD,
  CANONICAL_FAMILIES,
  CANONICAL_PROGRAMS,
  CANONICAL_PROGRAM_COUNT,
  COPYLEFT_OPT_IN_FAMILIES,
  expandRequiredProviderFamilies,
  FAMILY,
  FAMILY_GROUPS,
  FAMILY_PAYLOADS,
  FAMILY_PAYLOAD_REQUIRES,
  LICENSE_POLICY,
  MEDIA_TYPES,
  ORDINARY_CONTINUATION_PROGRAM_IDS,
  PYTHON_CONTRACT,
  PYTHON_STDLIB_PAYLOAD,
  payloadFilename,
  RELEASE_FAMILIES,
  RELEASE_OPERATIONS,
  RELEASE_SCHEMA_VERSION,
  REQUIRED_SYMBOL_PROGRAM_IDS,
  SHELL_FAMILIES,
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
  validateReleaseFamily,
  releaseWasmFile,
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

function makeCopiesArtifacts(filename: string, index: number) {
  const { wasm, gzip, brotli } = releaseWasmFile(filename)
  return [
    { filename: wasm, mediaType: MEDIA_TYPES.wasm },
    { filename: gzip, mediaType: MEDIA_TYPES.gzip },
    { filename: brotli, mediaType: MEDIA_TYPES.brotli },
  ].map((file, encoding) => ({
    ...file,
    path: `bin/${file.filename}`,
    bytes: 100,
    sha256: hex64(98000 + index * 10 + encoding),
  }))
}

function fixturePreparedReceipt(id: string): Record<string, unknown> {
  if (id === "btop") return { profile: "supervised-thread", fork: null }
  if (id === "git") return { profile: "supervised-thread", fork: "continuation" }
  if (ORDINARY_CONTINUATION_PROGRAM_IDS.has(id)) {
    return { profile: "ordinary", fork: "continuation" }
  }
  return { revision: 5, interruptRevision: 46 }
}

type PayloadFixture = {
  name: string
  filename: string
  mountPath: string
  descriptor: {
    compressedBytes: number
    compressedSha256: string
    tarBytes: number
    payloadCount: number
    payloadBytes: number
  }
}

function addPayloadFixture(
  artifacts: Array<Record<string, unknown>>,
  family: string,
  name: string,
  mountPath: string,
  seed: number,
  sizes = {
    compressedBytes: 4_000_000,
    tarBytes: 16_000_000,
    payloadCount: 820,
    payloadBytes: 15_500_000,
  },
): PayloadFixture {
  const filename = payloadFilename(family, name)
  artifacts.push({
    filename,
    path: `payload/${filename}`,
    bytes: sizes.compressedBytes,
    sha256: hex64(seed),
    mediaType: MEDIA_TYPES.gzip,
  })
  return {
    name,
    filename,
    mountPath,
    descriptor: { ...sizes, compressedSha256: hex64(seed) },
  }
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
        wasm: `${id}.wasm`,
        gzip: `${id}.wasm.gz`,
        brotli: `${id}.wasm.br`,
        copies: [] as Array<{ wasm: string; gzip: string; brotli: string }>,
        derivation: `${id}-program.json`,
        prepared: fixturePreparedReceipt(id),
        ...(needsSymbols ? { symbols: `${id}-symbols.json` } : {}),
      }
    })

    const payloads: PayloadFixture[] = []
    if (family === FAMILY.BTOP) {
      payloads.push(
        addPayloadFixture(artifacts, family, "home-defaults", "/etc/skel", 99003, {
          compressedBytes: 162,
          tarBytes: 2048,
          payloadCount: 1,
          payloadBytes: 88,
        }),
      )
    }
    if (family === FAMILY.FASTFETCH) {
      payloads.push(
        addPayloadFixture(artifacts, family, "config", "/etc/xdg/fastfetch", 99004, {
          compressedBytes: 300,
          tarBytes: 7680,
          payloadCount: 1,
          payloadBytes: 6112,
        }),
      )
    }
    if (family === FAMILY.FILE) {
      payloads.push(addPayloadFixture(artifacts, family, "magic", "/usr/share/misc", 99005))
    }
    if (family === "python") {
      artifacts.push({
        filename: "python-build.json",
        path: "meta/python-build.json",
        bytes: 512,
        sha256: hex64(99001),
        mediaType: MEDIA_TYPES.json,
      })
      payloads.push(addPayloadFixture(artifacts, family, PYTHON_STDLIB_PAYLOAD, "/", 99002))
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
      payloads,
      requires: [] as Array<Record<string, unknown>>,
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
    shellFamilies: [...SHELL_FAMILIES],
    families,
  }
}

describe("release catalog schema", () => {
  test("validates the full catalog including distinct rg and rg-threads", () => {
    const raw = JSON.stringify(makeFullCatalogFixture())
    const catalog = parseReleaseCatalogJson(raw, { requireFullSet: true })
    const totalPrograms = catalog.families.reduce((sum, family) => sum + family.programs.length, 0)
    expect(catalog.families.length).toBe(CANONICAL_FAMILIES.length)
    expect(totalPrograms).toBe(CANONICAL_PROGRAM_COUNT)
    const diffutils = catalog.families.find((family) => family.name === FAMILY.DIFFUTILS)
    expect(diffutils?.programs.map((program) => program.id)).toEqual([
      "cmp",
      "diff",
      "diff3",
      "sdiff",
    ])
    expect(catalog.sourceCommit).not.toBe(catalog.runtime.commit)
    const ripgrep = catalog.families.find((family) => family.name === "ripgrep")
    expect(ripgrep?.programs.map((program) => program.id)).toEqual(["rg", "rg-threads"])
    expect(ripgrep?.programs.map((program) => program.target)).toEqual([
      WASI_TARGETS.wasip1,
      WASI_TARGETS.wasip1Threads,
    ])
  })

  test("binds the files of copies for fork to their program, the usual ones first", () => {
    const fixture = makeFullCatalogFixture()
    const git = fixture.families.find((family) => family.name === FAMILY.GIT_WASI)!
    const program = git.programs[0]!
    const names = ["git.fork.wasm", "git.fork-rest.wasm"]
    git.artifacts.push(...names.flatMap(makeCopiesArtifacts))
    expect(() => validateReleaseCatalog(fixture)).toThrow(/git\.fork/)
    program.copies = names.map(releaseWasmFile)
    const parsed = validateReleaseCatalog(fixture)
    const parsedGit = parsed.families.find((family) => family.name === FAMILY.GIT_WASI)!
    expect(parsedGit.programs[0]!.copies).toEqual(names.map(releaseWasmFile))

    program.copies = names.toReversed().map(releaseWasmFile)
    expect(() => validateReleaseCatalog(fixture)).toThrow(/copies\[0\]\.wasm must equal/)
    program.copies = names.concat("git.fork-more.wasm").map(releaseWasmFile)
    expect(() => validateReleaseCatalog(fixture)).toThrow(/at most 2 files/)
    program.copies = [{ ...releaseWasmFile("git.fork.wasm"), gzip: "git.wasm.gz" }]
    expect(() => validateReleaseCatalog(fixture)).toThrow(/copies\[0\]\.gzip must equal/)
    Object.assign(program, { copies: undefined })
    expect(() => validateReleaseCatalog(fixture)).toThrow(/copies must be an array/)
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
      /requires all \d+ canonical families/,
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
    for (const id of ["dash", "bash", "file", "find", "xargs", "init", "diff3", "sdiff"]) {
      const forkCatalog = makeFullCatalogFixture()
      const program = forkCatalog.families
        .flatMap((family) => family.programs)
        .find((candidate) => candidate.id === id)!
      Object.assign(program.prepared, { profile: "shared", fork: "continuation" })
      expect(() => validateReleaseCatalog(forkCatalog)).toThrow(/ordinary receipt/)
      Object.assign(program.prepared, { profile: "ordinary", fork: null })
      expect(() => validateReleaseCatalog(forkCatalog)).toThrow(/continuation fork/)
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
  })

  test("requires btop's sole threaded command and stock home-defaults descriptor", () => {
    const btop = makeFullCatalogFixture().families.find((family) => family.name === FAMILY.BTOP)!
    const program = btop.programs[0]!
    const payload = btop.payloads[0]!
    expect(validateReleaseFamily(btop).programs).toEqual([program])
    for (const change of [
      { path: "/bin/btop" },
      { aliases: ["/bin/btop"] },
      { target: WASI_TARGETS.wasip1 },
      { prepared: { profile: "ordinary", fork: null } },
      { prepared: { profile: "supervised-thread", fork: "continuation" } },
    ]) {
      expect(() =>
        validateReleaseFamily({ ...btop, programs: [{ ...program, ...change }] }),
      ).toThrow(/btop/)
    }
    const validate = (payloads: PayloadFixture[]) => validateReleaseFamily({ ...btop, payloads })
    expect(() => validate([])).toThrow(/stock home-defaults/)
    expect(() => validate([payload, payload])).toThrow(/duplicate payload/)
    expect(() => validate([{ ...payload, mountPath: "/" }])).toThrow(/stock home-defaults/)
    for (const change of [{ payloadCount: 2 }, { tarBytes: 3072 }, { payloadBytes: 89 }]) {
      const descriptor = { ...payload.descriptor, ...change }
      expect(() => validate([{ ...payload, descriptor }])).toThrow(/stock home-defaults/)
    }
    const requires = [{ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD }]
    expect(() => validateReleaseFamily({ ...btop, requires })).toThrow(/stock home-defaults/)
  })

  test("binds generic payloads any family declares to gzip artifacts and descriptors", () => {
    const python = (fixture: ReturnType<typeof makeFullCatalogFixture>) =>
      fixture.families.find((family) => family.name === "python")!

    const valid = validateReleaseCatalog(makeFullCatalogFixture(), { requireFullSet: true })
    const stdlib = valid.families.find((family) => family.name === "python")!.payloads
    expect(stdlib.map((payload) => [payload.name, payload.filename, payload.mountPath])).toEqual([
      [PYTHON_STDLIB_PAYLOAD, "python-stdlib.tgz", "/"],
    ])

    const jqPayload = makeFullCatalogFixture()
    const jq = jqPayload.families.find((family) => family.name === "jq")!
    jq.payloads.push(addPayloadFixture(jq.artifacts, "jq", "modules", "/usr/share/jq", 77001))
    const jqCatalog = validateReleaseCatalog(jqPayload)
    expect(jqCatalog.families.find((family) => family.name === "jq")!.payloads[0]!.filename).toBe(
      "jq-modules.tgz",
    )

    const undeclaredArchive = makeFullCatalogFixture()
    const jq2 = undeclaredArchive.families.find((family) => family.name === "jq")!
    addPayloadFixture(jq2.artifacts, "jq", "modules", "/usr/share/jq", 77001)
    expect(() => validateReleaseCatalog(undeclaredArchive)).toThrow(/unbound or disallowed/)

    const wrongFilename = makeFullCatalogFixture()
    python(wrongFilename).payloads[0]!.filename = "stdlib.tgz"
    expect(() => validateReleaseCatalog(wrongFilename)).toThrow(/must equal "python-stdlib\.tgz"/)

    const missingArtifact = makeFullCatalogFixture()
    python(missingArtifact).artifacts = python(missingArtifact).artifacts.filter(
      (artifact) => artifact.filename !== "python-stdlib.tgz",
    )
    expect(() => validateReleaseCatalog(missingArtifact)).toThrow(/undeclared artifact/)

    const emptyDescriptor = makeFullCatalogFixture()
    python(emptyDescriptor).payloads[0]!.descriptor = {} as never
    expect(() => validateReleaseCatalog(emptyDescriptor)).toThrow(/descriptor\.compressedBytes/)

    const legacyDescriptor = makeFullCatalogFixture()
    Object.assign(python(legacyDescriptor).payloads[0]!.descriptor, { revision: "a".repeat(40) })
    expect(() => validateReleaseCatalog(legacyDescriptor)).toThrow(/unknown field "revision"/)

    const mismatchedBytes = makeFullCatalogFixture()
    python(mismatchedBytes).payloads[0]!.descriptor.compressedBytes = 4_000_001
    expect(() => validateReleaseCatalog(mismatchedBytes)).toThrow(/compressedBytes/)

    const mismatchedSha = makeFullCatalogFixture()
    python(mismatchedSha).payloads[0]!.descriptor.compressedSha256 = "b".repeat(64)
    expect(() => validateReleaseCatalog(mismatchedSha)).toThrow(/compressedSha256/)

    for (const mountPath of ["usr/lib", "/usr/lib/", "/usr/../etc", "/usr//lib", ""]) {
      const badMount = makeFullCatalogFixture()
      python(badMount).payloads[0]!.mountPath = mountPath
      expect(() => validateReleaseCatalog(badMount)).toThrow(/mountPath/)
    }

    const duplicate = makeFullCatalogFixture()
    python(duplicate).payloads.push({ ...python(duplicate).payloads[0]! })
    expect(() => validateReleaseCatalog(duplicate)).toThrow(/duplicate payload "stdlib"/)

    const legacyBinding = makeFullCatalogFixture()
    Object.assign(python(legacyBinding), { python: { stdlib: "python-stdlib.tgz" } })
    expect(() => validateReleaseCatalog(legacyBinding)).toThrow(/unknown field "python"/)

    const missingPayloads = makeFullCatalogFixture()
    delete (missingPayloads.families[0] as { payloads?: unknown }).payloads
    expect(() => validateReleaseCatalog(missingPayloads)).toThrow(/payloads must be an array/)
  })

  test("resolves cross-family payload requirements inside the catalog", () => {
    const requiring = makeFullCatalogFixture()
    const jq = requiring.families.find((family) => family.name === "jq")!
    jq.requires.push({ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD })
    const catalog = validateReleaseCatalog(requiring, { requireFullSet: true })
    expect(catalog.families.find((family) => family.name === "jq")!.requires).toEqual([
      { family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD },
    ])

    const withoutPython = makeFullCatalogFixture()
    withoutPython.operation = RELEASE_OPERATIONS.dryRun
    withoutPython.families = withoutPython.families.filter((family) => family.name !== "python")
    withoutPython.families
      .find((family) => family.name === "jq")!
      .requires.push({ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD })
    expect(() => validateReleaseCatalog(withoutPython)).toThrow(
      /requires payload "python\/stdlib", which this catalog does not declare/,
    )

    const unknownPayload = makeFullCatalogFixture()
    unknownPayload.families
      .find((family) => family.name === "jq")!
      .requires.push({ family: FAMILY.PYTHON, payload: "resources" })
    expect(() => validateReleaseCatalog(unknownPayload)).toThrow(/python\/resources/)

    const selfRequire = makeFullCatalogFixture()
    selfRequire.families
      .find((family) => family.name === "python")!
      .requires.push({ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD })
    expect(() => validateReleaseCatalog(selfRequire)).toThrow(/own payloads are implicit/)

    const nonCanonical = makeFullCatalogFixture()
    nonCanonical.families[0]!.requires.push({ family: "nope", payload: "x" })
    expect(() => validateReleaseCatalog(nonCanonical)).toThrow(/not a canonical family/)

    const badPayloadName = makeFullCatalogFixture()
    badPayloadName.families
      .find((family) => family.name === "jq")!
      .requires.push({ family: FAMILY.PYTHON, payload: "../stdlib" })
    expect(() => validateReleaseCatalog(badPayloadName)).toThrow(/not a valid payload name/)

    const duplicate = makeFullCatalogFixture()
    const jq2 = duplicate.families.find((family) => family.name === "jq")!
    jq2.requires.push(
      { family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD },
      { family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD },
    )
    expect(() => validateReleaseCatalog(duplicate)).toThrow(/duplicate requirement/)
  })

  test("maps allowed filenames to exact media types and rejects unknown suffixes", () => {
    expect(expectedMediaTypeForFilename("git.wasm")).toBe(MEDIA_TYPES.wasm)
    expect(expectedMediaTypeForFilename("git.wasm.gz")).toBe(MEDIA_TYPES.gzip)
    expect(expectedMediaTypeForFilename("git.wasm.br")).toBe(MEDIA_TYPES.brotli)
    expect(expectedMediaTypeForFilename("python-stdlib.tgz")).toBe(MEDIA_TYPES.gzip)
    expect(expectedMediaTypeForFilename("blender-resources.tgz")).toBe(MEDIA_TYPES.gzip)
    expect(expectedMediaTypeForFilename("python-build.json")).toBe(MEDIA_TYPES.json)
    expect(expectedMediaTypeForFilename("awk-program.json")).toBe(MEDIA_TYPES.json)
    expect(expectedMediaTypeForFilename("awk-NOTICES.txt")).toBe(MEDIA_TYPES.text)
    expect(expectedMediaTypeForFilename("awk-license-mit.txt")).toBe(MEDIA_TYPES.text)
    expect(expectedMediaTypeForFilename("SHA256SUMS")).toBe(MEDIA_TYPES.text)
    expect(expectedMediaTypeForFilename("random.json")).toBeNull()
    expect(expectedMediaTypeForFilename("random.txt")).toBeNull()
    expect(expectedMediaTypeForFilename("anything-LICENSE.bin")).toBeNull()
    expect(expectedMediaTypeForFilename("waffle-os-awk-0.0.1.tgz")).toBeNull()
    expect(expectedMediaTypeForFilename("Python-Stdlib.tgz")).toBeNull()
  })

  test("rejects dot install leaves, duplicate logical paths, and mismatched sourceTree", () => {
    expect(() => assertInstallPath("/usr/bin/.", "install")).toThrow(/dot segment/)
    expect(() => assertInstallPath("/bin/..", "install")).toThrow()
    expect(() => assertSafeBasename("../evil.wasm", "file")).toThrow()
    expect(() => assertSafeBasename("dir/evil.wasm", "file")).toThrow()
    expect(() => assertSafeRelativePath("/etc/passwd", "path")).toThrow()
    expect(() => assertSafeRelativePath("a/../b", "path")).toThrow()
    expect(() => assertInstallPath("usr/bin/git", "install")).toThrow()
    expect(() => assertInstallPath("/libexec/lessecho", "install")).toThrow()
    expect(assertInstallPath("/usr/libexec/lessecho", "install")).toBe("/usr/libexec/lessecho")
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
        { family: "findutils", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-or-later" },
        { family: "git-wasi", category: LICENSE_POLICY.copyleft, expression: "GPL-2.0-only" },
        { family: FAMILY.GREP, category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-or-later" },
        { family: "gzip", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-or-later" },
        { family: "less", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-or-later" },
        { family: "make", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-or-later" },
        { family: "patch", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-or-later" },
        { family: "sed", category: LICENSE_POLICY.copyleft, expression: "GPL-3.0-or-later" },
        { family: "tree", category: LICENSE_POLICY.copyleft, expression: "GPL-2.0-or-later" },
        { family: "yq", category: LICENSE_POLICY.copyleft, expression: "MPL-2.0" },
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

    expect(COPYLEFT_OPT_IN_FAMILIES).toContain(FAMILY.BLENDER)
  })

  test("puts every canonical family in its groups and lists exactly those in the catalog", () => {
    const grouped = Object.keys(FAMILY_GROUPS)
    grouped.sort()
    expect(grouped).toEqual([...CANONICAL_FAMILIES])
    expect(BASE_FAMILIES).toEqual([FAMILY.COREUTILS, FAMILY.RIPGREP])
    expect(SHELL_FAMILIES).toContain(FAMILY.FINDUTILS)
    expect(BASE_FAMILIES).not.toContain(FAMILY.GREP)
    expect(SHELL_FAMILIES).toContain(FAMILY.GREP)
    expect(SHELL_FAMILIES).not.toContain(FAMILY.RIPGREP)
    expect(SHELL_FAMILIES).toContain(FAMILY.BASH)
    expect(SHELL_FAMILIES).toContain(FAMILY.DASH)

    const fixture = makeFullCatalogFixture()
    const parsed = validateReleaseCatalog(fixture)
    expect(parsed.baseFamilies).toEqual(BASE_FAMILIES)
    expect(parsed.shellFamilies).toEqual(SHELL_FAMILIES)
    for (const group of ["baseFamilies", "shellFamilies"] as const) {
      const exact = new RegExp(`${group} must be exactly`)
      const families = fixture[group]
      const wrong = [
        families.slice(1),
        families.toReversed(),
        families.concat(FAMILY.JQ),
        [families.join()],
      ]
      for (const list of wrong) {
        expect(() => validateReleaseCatalog({ ...fixture, [group]: list })).toThrow(exact)
      }
      expect(() => validateReleaseCatalog({ ...fixture, [group]: undefined })).toThrow(
        `${group} must be an array`,
      )
    }
  })

  test("declares blender v5 payloads, python/stdlib requirement, provider closure, and strict validation", () => {
    expect(FAMILY_PAYLOADS[FAMILY.BLENDER]).toEqual([
      { name: BLENDER_RESOURCES_PAYLOAD, mountPath: BLENDER_RESOURCES_MOUNT_PATH },
    ])
    expect(FAMILY_PAYLOAD_REQUIRES[FAMILY.BLENDER]).toEqual([
      { family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD },
    ])
    expect(expandRequiredProviderFamilies([FAMILY.BLENDER])).toEqual([
      FAMILY.BLENDER,
      FAMILY.PYTHON,
    ])
    expect(RELEASE_FAMILIES).toContain(FAMILY.BLENDER)
    expect(CANONICAL_FAMILIES).not.toContain(FAMILY.BLENDER)

    const { packageLicenseFiles, extraLicenseFiles } = BLENDER_LICENSE_METADATA
    const licenses = packageLicenseFiles
      .concat(extraLicenseFiles)
      .map(({ sourceRelative, publicFilename }, index) => ({
        filename: publicFilename,
        path: sourceRelative,
        bytes: 1024,
        sha256: hex64(910 + index),
        mediaType: MEDIA_TYPES.text,
      }))
    const makeBlenderFamily = () => {
      const artifacts: Array<Record<string, unknown>> = [
        ...licenses,
        {
          filename: "blender-NOTICES.txt",
          path: "dist/THIRD_PARTY_NOTICES.txt",
          bytes: 4096,
          sha256: hex64(902),
          mediaType: MEDIA_TYPES.text,
        },
        ...makeProgramArtifacts(BLENDER_PROGRAM_ID, 900),
      ]
      const payloads: PayloadFixture[] = [
        addPayloadFixture(
          artifacts,
          FAMILY.BLENDER,
          BLENDER_RESOURCES_PAYLOAD,
          BLENDER_RESOURCES_MOUNT_PATH,
          901,
        ),
      ]
      const sourceSha = hex64(903)
      return {
        name: FAMILY.BLENDER,
        sourceDirectory: "packages/blender",
        sourceTree: TREE_SHA,
        waffleHostInterface: 8,
        programs: [
          {
            id: BLENDER_PROGRAM_ID,
            target: WASI_TARGETS.wasip1Threads,
            path: BLENDER_CONTRACT.installPath as string,
            aliases: [] as string[],
            wasm: "blender.wasm",
            gzip: "blender.wasm.gz",
            brotli: "blender.wasm.br",
            copies: [],
            derivation: "blender-program.json",
            prepared: { profile: "supervised-thread", fork: null },
          },
        ],
        artifacts,
        spdx: { schema: "waffle-spdx-closure/1", family: FAMILY.BLENDER, category: "copyleft" },
        correspondingSource: {
          schema: SOURCE_RECEIPT_SCHEMA,
          filename: `blender-source-${sourceSha}.tar.gz`,
          bytes: 65536,
          sha256: sourceSha,
          manifestSha256: hex64(904),
          sourceCommit: COMMIT_RECIPES,
          sourceTree: TREE_SHA,
        },
        payloads,
        requires: [{ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD }] as Array<{
          family: string
          payload: string
        }>,
      }
    }

    const validBlender = validateReleaseFamily(makeBlenderFamily())
    expect(validBlender.name).toBe(FAMILY.BLENDER)
    expect(validBlender.requires).toEqual([
      { family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD },
    ])

    // The canonical catalog with blender validates cleanly in RELEASE_FAMILIES order.
    const full = makeFullCatalogFixture()
    const withBlender = {
      ...full,
      families: [...full.families, makeBlenderFamily()].toSorted((a, b) =>
        a.name.localeCompare(b.name),
      ),
    }
    expect(validateReleaseCatalog(withBlender, { requireFullSet: true }).families).toHaveLength(
      CANONICAL_FAMILIES.length + 1,
    )

    // Subset catalog with blender without python fails closed.
    expect(() =>
      validateReleaseCatalog({
        ...full,
        operation: RELEASE_OPERATIONS.dryRun,
        families: [makeBlenderFamily()],
      }),
    ).toThrow(/requires payload "python\/stdlib"/)

    // Wrong install path or missing python/stdlib requirement fails closed.
    const wrongPath = makeBlenderFamily()
    wrongPath.programs[0]!.path = "/bin/blender"
    expect(() => validateReleaseFamily(wrongPath)).toThrow(/must install at \/usr\/bin\/blender/)

    const missingRequires = makeBlenderFamily()
    missingRequires.requires = []
    expect(() => validateReleaseFamily(missingRequires)).toThrow(
      /blender requires only the resources payload/,
    )
  })
})
