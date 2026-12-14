import { describe, expect, test } from "bun:test"
import {
  BASE_FAMILIES,
  CANONICAL_FAMILIES,
  LICENSE_POLICY,
  MEDIA_TYPES,
  RELEASE_OPERATIONS,
  RELEASE_SCHEMA_VERSION,
  SOURCE_RECEIPT_SCHEMA,
  TAG_STATES,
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
  type CanonicalFamily,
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

function makeFullCatalogFixture() {
  let seed = 1
  const commandSpec: Readonly<Record<CanonicalFamily, readonly string[]>> = {
    awk: ["awk"],
    coreutils: [
      "basename",
      "cat",
      "chmod",
      "clear",
      "cp",
      "cut",
      "date",
      "dd",
      "df",
      "dirname",
      "du",
      "echo",
      "env",
      "head",
      "ln",
      "ls",
      "md5sum",
      "mkdir",
      "mktemp",
      "mv",
      "nl",
      "realpath",
      "rm",
      "sha1sum",
      "sha256sum",
      "sleep",
      "sort",
      "stat",
      "tail",
      "tee",
      "touch",
      "tr",
      "uname",
      "uniq",
      "wc",
      "which",
    ],
    diffutils: ["cmp", "diff"],
    findutils: ["find", "xargs"],
    "git-wasi": ["git"],
    grep: ["grep"],
    jq: ["jq"],
    python: ["python"],
    ripgrep: ["rg", "rg-threads"],
    sed: ["sed"],
    tar: ["tar"],
  }

  const families = CANONICAL_FAMILIES.map((family) => {
    const ids = commandSpec[family]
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
      const isEcho = id === "echo"
      const isThreaded = id === "dd" || id === "rg-threads"
      const isPython = id === "python"
      for (const item of makeProgramArtifacts(id, seed, { symbols: isEcho })) {
        artifacts.push(item)
      }
      return {
        id,
        target: isThreaded ? WASI_TARGETS.wasip1Threads : WASI_TARGETS.wasip1,
        path: `/usr/bin/${id}`,
        aliases: isPython ? ["/usr/bin/python3", "/bin/python3"] : [],
        ...(isPython ? { argv0: "/cross-build/wasm32-wasip1/python.wasm" } : {}),
        wasm: `${id}.wasm`,
        gzip: `${id}.wasm.gz`,
        brotli: `${id}.wasm.br`,
        derivation: `${id}-program.json`,
        prepared: { revision: 5, interruptRevision: 43 },
        ...(isEcho ? { symbols: `${id}-symbols.json` } : {}),
      }
    })

    if (family === "python") {
      artifacts.push(
        {
          filename: "python-build.json",
          path: "meta/python-build.json",
          bytes: 512,
          sha256: hex64(99001),
          mediaType: MEDIA_TYPES.json,
        },
        {
          filename: "python-stdlib.tgz",
          path: "payload/python-stdlib.tgz",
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
              producer: "python-build.json",
              stdlib: "python-stdlib.tgz",
              descriptor: { revision: "3.15.2", argv0: "/cross-build/wasm32-wasip1/python.wasm" },
            },
          }
        : {}),
    }
  })

  return {
    schema: RELEASE_SCHEMA_VERSION,
    operation: RELEASE_OPERATIONS.publish,
    tag: "programs-v0.0.32",
    version: "0.0.32",
    sourceCommit: COMMIT_RECIPES,
    dirty: false,
    tagState: TAG_STATES.cleanAnnotated,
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
  test("validates a complete 11-family catalog with distinct rg and rg-threads", () => {
    const raw = JSON.stringify(makeFullCatalogFixture())
    const catalog = parseReleaseCatalogJson(raw, { requireFullSet: true })
    expect(catalog.families.length).toBe(11)
    expect(catalog.sourceCommit).not.toBe(catalog.runtime.commit)
    const ripgrep = catalog.families.find((family) => family.name === "ripgrep")
    expect(ripgrep?.programs.map((program) => program.id)).toEqual(["rg", "rg-threads"])
    expect(ripgrep?.programs.map((program) => program.path)).toEqual([
      "/usr/bin/rg",
      "/usr/bin/rg-threads",
    ])
  })

  test("maps allowed filenames to exact media types and rejects unknown suffixes", () => {
    expect(expectedMediaTypeForFilename("git.wasm")).toBe(MEDIA_TYPES.wasm)
    expect(expectedMediaTypeForFilename("git.wasm.gz")).toBe(MEDIA_TYPES.gzip)
    expect(expectedMediaTypeForFilename("git.wasm.br")).toBe(MEDIA_TYPES.brotli)
    expect(expectedMediaTypeForFilename("python-stdlib.tgz")).toBe(MEDIA_TYPES.gzip)
    expect(expectedMediaTypeForFilename("awk-program.json")).toBe(MEDIA_TYPES.json)
    expect(expectedMediaTypeForFilename("awk-NOTICES.txt")).toBe(MEDIA_TYPES.text)
    expect(expectedMediaTypeForFilename("SHA256SUMS")).toBe(MEDIA_TYPES.text)
    expect(expectedMediaTypeForFilename("waffle-os-awk-0.0.1.tgz")).toBeNull()
  })

  test("rejects path traversal, unsafe basenames, and invalid install paths", () => {
    expect(() => assertSafeBasename("../evil.wasm", "file")).toThrow()
    expect(() => assertSafeBasename("dir/evil.wasm", "file")).toThrow()
    expect(() => assertSafeRelativePath("/etc/passwd", "path")).toThrow()
    expect(() => assertSafeRelativePath("a/../b", "path")).toThrow()
    expect(() => assertInstallPath("usr/bin/git", "install")).toThrow()
    expect(() => assertProgramId("Bad_ID", "id")).toThrow()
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

  test("rejects subset catalogs when requireFullSet is true", () => {
    const fixture = makeFullCatalogFixture()
    fixture.families = fixture.families.slice(0, 3)
    expect(() => validateReleaseCatalog(fixture, { requireFullSet: true })).toThrow(
      /requires all 11 canonical families/,
    )
  })
})
