import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, relative, resolve } from "node:path"
import { cargoHome } from "../../../../tools/offline/build-paths.ts"
import { cachedUpstreamArchiveFilename } from "../../../../tools/offline/upstream-archives.ts"
import { readPinnedUpstreamArchive } from "../../../../tools/runtime-bootstrap.ts"
import icuCollatorDataProvenance from "../../vendor/icu-collator-data/provenance.json" with { type: "json" }
import { packageRoot, workspaceRoot } from "../../scripts/build-config.ts"

export const ICU_COLLATOR_DATA_LICENSE = "Unicode-3.0"
export const ICU_COLLATOR_DATA_LICENSE_MARKER = "SPDX-License-Identifier: Unicode-3.0"
export const ICU_DATETIME_STUB_LICENSE = "MIT"
export const ICU_CRATE_VERSION = "2.4.0"

const PROVENANCE_FILENAME = "provenance.json"
const LICENSE_FILENAME = "LICENSE"
const MANIFEST_FILENAME = "Cargo.toml"
const VCS_INFO_FILENAME = ".cargo_vcs_info.json"
const UPSTREAM_ARCHIVE_DIR_ENV = "WAFFLE_UPSTREAM_ARCHIVE_DIR"
const CRATE_ARCHIVE_ENV = "ICU_COLLATOR_DATA_CRATE"
const CARGO_OFFLINE_ENV = "CARGO_NET_OFFLINE"
const ICU_COLLATOR_ARCHIVE_LABEL = "coreutils/icu-collator-data"

const MODIFIED_COLLATOR_FILE = {
  CARGO_TOML: "Cargo.toml",
  METADATA: "data/collation_metadata_v1.rs.data",
  DIACRITICS: "data/collation_diacritics_v1.rs.data",
  TAILORING: "data/collation_tailoring_v1.rs.data",
  REORDERING: "data/collation_reordering_v1.rs.data",
} as const

export const ICU_COLLATOR_DATA_DIR = resolve(packageRoot, "vendor/icu-collator-data")
export const ICU_DATETIME_DIR = resolve(packageRoot, "vendor/icu-datetime")

export const ICU_TRIMMED_PROGRAM = {
  SORT: "sort",
  LS: "ls",
} as const

export type IcuTrimmedProgram = (typeof ICU_TRIMMED_PROGRAM)[keyof typeof ICU_TRIMMED_PROGRAM]

export interface BinaryMarker {
  readonly label: string
  readonly bytes: Buffer
}

export const FORBIDDEN_COLLATOR_MARKERS: readonly BinaryMarker[] = [
  { label: "CollationTailoringV1 Han trie", bytes: Buffer.from("Han\xc3ist", "latin1") },
  { label: "CollationTailoringV1 compat attribute", bytes: Buffer.from("\x1ecompat", "latin1") },
  { label: "CollationTailoringV1 phonebk attribute", bytes: Buffer.from("\x1ephonebk", "latin1") },
  { label: "CollationTailoringV1 unihan attribute", bytes: Buffer.from("\x1eunihan", "latin1") },
  {
    label: "CollationReorderingV1 Cyrillic trie",
    bytes: Buffer.from("-Cyrl\x84hr\x85", "latin1"),
  },
  { label: "CollationMetadataV1 fr-CA entry", bytes: Buffer.from("-CA\x85", "latin1") },
  { label: "CollationTailoringV1 symbol", bytes: Buffer.from("CollationTailoringV1", "utf8") },
  { label: "CollationReorderingV1 symbol", bytes: Buffer.from("CollationReorderingV1", "utf8") },
]

export const FORBIDDEN_DATETIME_MARKERS: readonly BinaryMarker[] = [
  { label: "Hijri calendar month data", bytes: Buffer.from("Muharram", "utf8") },
  { label: "Hebrew calendar month data", bytes: Buffer.from("Tishri", "utf8") },
  { label: "Persian calendar month data", bytes: Buffer.from("Farvardin", "utf8") },
  { label: "Ethiopian calendar month data", bytes: Buffer.from("Meskerem", "utf8") },
  { label: "Coptic calendar month data", bytes: Buffer.from("Tout", "utf8") },
  { label: "Indian calendar month data", bytes: Buffer.from("Chaitra", "utf8") },
  { label: "icu_calendar_data symbol", bytes: Buffer.from("icu_calendar_data", "utf8") },
  { label: "icu_datetime_data symbol", bytes: Buffer.from("icu_datetime_data", "utf8") },
]

export function forbiddenMarkersForProgram(program: IcuTrimmedProgram): readonly BinaryMarker[] {
  if (program === ICU_TRIMMED_PROGRAM.SORT) {
    return FORBIDDEN_COLLATOR_MARKERS.concat(FORBIDDEN_DATETIME_MARKERS)
  }
  return FORBIDDEN_COLLATOR_MARKERS
}

export function assertTrimmedIcuBinary(program: IcuTrimmedProgram, bytes: Buffer): void {
  for (const marker of forbiddenMarkersForProgram(program)) {
    assert.equal(
      bytes.includes(marker.bytes),
      false,
      `${program}.wasm unexpectedly contains ${marker.label}`,
    )
  }
}

export interface IcuCollatorDataReceipt {
  readonly crate: string
  readonly version: string
  readonly archive: string
  readonly archiveBytes: number
  readonly upstreamCrateSha256: string
  readonly repository: string
  readonly revision: string
  readonly path: string
  readonly license: string
  readonly modifiedFiles: readonly string[]
  readonly verbatimUpstreamFiles: readonly string[]
  readonly upstreamFiles: Readonly<Record<string, string>>
  readonly files: Readonly<Record<string, string>>
}

interface ResolvedCrateArchive {
  readonly archivePath: string
  readonly archiveBytes: Uint8Array
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function listFilesRecursive(
  rootDirectory: string,
  currentDirectory = rootDirectory,
): string[] {
  const results: string[] = []
  for (const entry of readdirSync(currentDirectory, { withFileTypes: true })) {
    const fullPath = resolve(currentDirectory, entry.name)
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(rootDirectory, fullPath))
      continue
    }
    results.push(relative(rootDirectory, fullPath).replaceAll("\\", "/"))
  }
  return results.toSorted()
}

function findCachedCrateInCargoHome(archiveFilename: string): string | undefined {
  const cacheRoot = resolve(cargoHome(), "registry/cache")
  if (!existsSync(cacheRoot)) return undefined
  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = resolve(cacheRoot, entry.name, archiveFilename)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function readVerifiedCrateArchiveFile(
  archivePath: string,
  receipt: IcuCollatorDataReceipt,
): ResolvedCrateArchive {
  assert.ok(existsSync(archivePath), `Pinned crate archive not found: ${archivePath}`)
  const archiveBytes = readFileSync(archivePath)
  assert.equal(
    archiveBytes.byteLength,
    receipt.archiveBytes,
    `${receipt.crate} archive byte length`,
  )
  assert.equal(
    sha256Hex(archiveBytes),
    receipt.upstreamCrateSha256,
    `${receipt.crate} archive SHA-256`,
  )
  return { archivePath, archiveBytes }
}

async function resolveUpstreamCrateArchive(
  receipt: IcuCollatorDataReceipt,
  options: {
    readonly crateArchivePath?: string
    readonly localCacheDir?: string
  },
): Promise<ResolvedCrateArchive> {
  if (options.crateArchivePath !== undefined) {
    assert.ok(
      options.crateArchivePath.trim().length > 0,
      "crateArchivePath must be a non-empty file path when provided",
    )
    return readVerifiedCrateArchiveFile(options.crateArchivePath, receipt)
  }

  const upstreamArchiveDir = process.env[UPSTREAM_ARCHIVE_DIR_ENV]
  if (upstreamArchiveDir !== undefined) {
    const archiveBytes = readPinnedUpstreamArchive(upstreamArchiveDir, {
      sha256: receipt.upstreamCrateSha256,
      bytes: receipt.archiveBytes,
      label: ICU_COLLATOR_ARCHIVE_LABEL,
    })
    const archivePath = resolve(
      upstreamArchiveDir,
      cachedUpstreamArchiveFilename(receipt.upstreamCrateSha256),
    )
    return { archivePath, archiveBytes }
  }

  const configured = process.env[CRATE_ARCHIVE_ENV]
  if (configured !== undefined) {
    assert.ok(
      configured.trim().length > 0,
      `${CRATE_ARCHIVE_ENV} must be a non-empty file path when configured`,
    )
    return readVerifiedCrateArchiveFile(configured, receipt)
  }

  const archiveFilename = `${receipt.crate}-${receipt.version}.crate`
  const cargoCached = findCachedCrateInCargoHome(archiveFilename)
  if (cargoCached) return readVerifiedCrateArchiveFile(cargoCached, receipt)

  const localCacheDir = options.localCacheDir ?? resolve(workspaceRoot, ".waffle-cache/icu")
  const localCached = resolve(localCacheDir, archiveFilename)
  if (existsSync(localCached)) return readVerifiedCrateArchiveFile(localCached, receipt)

  assert.notEqual(
    process.env[CARGO_OFFLINE_ENV],
    "true",
    `Missing cached ${archiveFilename} under ${CARGO_OFFLINE_ENV}=true; prepare ${UPSTREAM_ARCHIVE_DIR_ENV} or set ${CRATE_ARCHIVE_ENV}`,
  )

  const response = await fetch(receipt.archive)
  assert.ok(response.ok, `Failed to download ${receipt.archive}: HTTP ${response.status}`)
  const downloaded = Buffer.from(await response.arrayBuffer())
  assert.equal(
    downloaded.byteLength,
    receipt.archiveBytes,
    `Downloaded ${archiveFilename} byte length mismatch`,
  )
  assert.equal(
    sha256Hex(downloaded),
    receipt.upstreamCrateSha256,
    `Downloaded ${archiveFilename} SHA-256 mismatch`,
  )
  mkdirSync(dirname(localCached), { recursive: true })
  const staging = `${localCached}.${process.pid}.tmp`
  writeFileSync(staging, downloaded)
  renameSync(staging, localCached)
  return { archivePath: localCached, archiveBytes: downloaded }
}

function findConstLine(source: string, constName: string): string {
  const prefix = `pub const ${constName}:`
  const match = source.split("\n").find((line) => line.includes(prefix))
  assert.ok(match, `Missing ${prefix} in upstream source`)
  return match.trim()
}

function buildRootOnlyProvider(spec: {
  readonly commentLabel: string
  readonly docSummary: string
  readonly macroName: string
  readonly markerType: string
  readonly constName: string
  readonly rootConstLine: string
}): string {
  return [
    "// @generated",
    `// Trimmed to root UCA ${spec.commentLabel} (und) for Waffle coreutils.`,
    `/// Implement \`DataProvider<${spec.markerType}>\` on the given struct using root-only`,
    `/// ${spec.docSummary}`,
    "#[doc(hidden)]",
    "#[macro_export]",
    `macro_rules! __${spec.macroName} {`,
    "    ($ provider : ty) => {",
    '        #[clippy::msrv = "1.88"]',
    "        const _: () = <$provider>::MUST_USE_MAKE_PROVIDER_MACRO;",
    '        #[clippy::msrv = "1.88"]',
    "        impl $provider {",
    `            ${spec.rootConstLine}`,
    "        }",
    '        #[clippy::msrv = "1.88"]',
    `        impl icu_provider::DataProvider<icu::collator::provider::${spec.markerType}> for $provider {`,
    `            fn load(&self, _req: icu_provider::DataRequest) -> Result<icu_provider::DataResponse<icu::collator::provider::${spec.markerType}>, icu_provider::DataError> {`,
    "                Ok(icu_provider::DataResponse {",
    `                    payload: icu_provider::DataPayload::from_static_ref(Self::${spec.constName}),`,
    "                    metadata: icu_provider::DataResponseMetadata::default(),",
    "                })",
    "            }",
    "        }",
    "    };",
    "    ($ provider : ty , ITER) => {",
    `        __${spec.macroName}!($provider);`,
    '        #[clippy::msrv = "1.88"]',
    `        impl icu_provider::IterableDataProvider<icu::collator::provider::${spec.markerType}> for $provider {`,
    "            fn iter_ids(&self) -> Result<std::collections::BTreeSet<icu_provider::DataIdentifierCow<'static>>, icu_provider::DataError> {",
    "                Ok([Default::default()].into_iter().collect())",
    "            }",
    "        }",
    "    };",
    "    ($ provider : ty , DRY) => {};",
    "    ($ provider : ty , DRY , ITER) => {",
    `        __${spec.macroName}!($provider, ITER);`,
    "    };",
    "}",
    "#[doc(inline)]",
    `pub use __${spec.macroName} as ${spec.macroName};`,
    "",
  ].join("\n")
}

function buildEmptyStubProvider(spec: {
  readonly commentHeader: string
  readonly macroName: string
  readonly markerType: string
  readonly metadataFlag: string
}): string {
  return [
    "// @generated",
    `// ${spec.commentHeader}`,
    `/// Implement \`DataProvider<${spec.markerType}>\` returning \`IdentifierNotFound\`.`,
    `/// Root-only \`CollationMetadataV1\` sets \`${spec.metadataFlag}=false\`, so LTO removes this path.`,
    "#[doc(hidden)]",
    "#[macro_export]",
    `macro_rules! __${spec.macroName} {`,
    "    ($ provider : ty) => {",
    '        #[clippy::msrv = "1.88"]',
    "        const _: () = <$provider>::MUST_USE_MAKE_PROVIDER_MACRO;",
    '        #[clippy::msrv = "1.88"]',
    `        impl icu_provider::DataProvider<icu::collator::provider::${spec.markerType}> for $provider {`,
    `            fn load(&self, req: icu_provider::DataRequest) -> Result<icu_provider::DataResponse<icu::collator::provider::${spec.markerType}>, icu_provider::DataError> {`,
    `                Err(icu_provider::DataErrorKind::IdentifierNotFound.with_req(<icu::collator::provider::${spec.markerType} as icu_provider::DataMarker>::INFO, req))`,
    "            }",
    "        }",
    "    };",
    "    ($ provider : ty , ITER) => {",
    `        __${spec.macroName}!($provider);`,
    '        #[clippy::msrv = "1.88"]',
    `        impl icu_provider::IterableDataProvider<icu::collator::provider::${spec.markerType}> for $provider {`,
    "            fn iter_ids(&self) -> Result<std::collections::BTreeSet<icu_provider::DataIdentifierCow<'static>>, icu_provider::DataError> {",
    "                Ok(std::collections::BTreeSet::new())",
    "            }",
    "        }",
    "    };",
    "    ($ provider : ty , DRY) => {};",
    "    ($ provider : ty , DRY , ITER) => {",
    `        __${spec.macroName}!($provider, ITER);`,
    "    };",
    "}",
    "#[doc(inline)]",
    `pub use __${spec.macroName} as ${spec.macroName};`,
    "",
  ].join("\n")
}

function expectedModifiedCollatorFile(relPath: string, upstreamText: string): string {
  if (relPath === MODIFIED_COLLATOR_FILE.CARGO_TOML) {
    return `${upstreamText.trimEnd()}\n\n[workspace]\n`
  }
  if (relPath === MODIFIED_COLLATOR_FILE.METADATA) {
    return buildRootOnlyProvider({
      commentLabel: "metadata",
      docSummary:
        "UCA metadata (`bits: 1u32`, `tailored=false`, `reordering=false`, `tailored_diacritics=false`).",
      macroName: "impl_collation_metadata_v1",
      markerType: "CollationMetadataV1",
      constName: "COLLATION_METADATA_V1_UND",
      rootConstLine: findConstLine(upstreamText, "COLLATION_METADATA_V1_UND"),
    })
  }
  if (relPath === MODIFIED_COLLATOR_FILE.DIACRITICS) {
    return buildRootOnlyProvider({
      commentLabel: "diacritics",
      docSummary: "UCA diacritics (`COLLATION_DIACRITICS_V1_UND`).",
      macroName: "impl_collation_diacritics_v1",
      markerType: "CollationDiacriticsV1",
      constName: "COLLATION_DIACRITICS_V1_UND",
      rootConstLine: findConstLine(upstreamText, "COLLATION_DIACRITICS_V1_UND"),
    })
  }
  if (relPath === MODIFIED_COLLATOR_FILE.TAILORING) {
    return buildEmptyStubProvider({
      commentHeader: "Tailoring tables omitted for root-only UCA collation in Waffle coreutils.",
      macroName: "impl_collation_tailoring_v1",
      markerType: "CollationTailoringV1",
      metadataFlag: "tailored",
    })
  }
  if (relPath === MODIFIED_COLLATOR_FILE.REORDERING) {
    return buildEmptyStubProvider({
      commentHeader:
        "Script reordering tables omitted for root-only UCA collation in Waffle coreutils.",
      macroName: "impl_collation_reordering_v1",
      markerType: "CollationReorderingV1",
      metadataFlag: "reordering",
    })
  }
  assert.fail(`Unexpected modified file in icu_collator_data: ${relPath}`)
}

function verifyModifiedCollatorFile(
  relPath: string,
  vendoredText: string,
  upstreamText: string,
): void {
  const expectedText = expectedModifiedCollatorFile(relPath, upstreamText)
  assert.equal(
    vendoredText,
    expectedText,
    `Vendored ${relPath} does not match expected root-only transformation`,
  )
}

function readManifestStringField(manifest: string, field: string, crateName: string): string {
  const pattern = new RegExp(`^${field} = "([^"\\n]+)"$`, "m")
  const match = pattern.exec(manifest)
  assert.ok(match?.[1], `${crateName} upstream ${MANIFEST_FILENAME} missing ${field} field`)
  return match[1]
}

function verifyReceiptInventoryAndPartition(
  vendorDir: string,
  receipt: IcuCollatorDataReceipt,
): {
  readonly expectedFiles: readonly string[]
  readonly modifiedSet: ReadonlySet<string>
} {
  const actualFiles = listFilesRecursive(vendorDir).filter((file) => file !== PROVENANCE_FILENAME)
  const expectedFiles = Object.keys(receipt.files)
  expectedFiles.sort()
  assert.ok(expectedFiles.length > 0, `${receipt.crate} files must be non-empty`)
  assert.deepEqual(actualFiles, expectedFiles, `${receipt.crate} file inventory`)

  const upstreamFileKeys = Object.keys(receipt.upstreamFiles)
  upstreamFileKeys.sort()
  assert.deepEqual(upstreamFileKeys, expectedFiles, `${receipt.crate} upstreamFiles inventory`)

  assert.ok(
    receipt.verbatimUpstreamFiles.length > 0,
    `${receipt.crate} verbatimUpstreamFiles must be non-empty`,
  )
  assert.ok(receipt.modifiedFiles.length > 0, `${receipt.crate} modifiedFiles must be non-empty`)

  const verbatimSet = new Set(receipt.verbatimUpstreamFiles)
  assert.equal(
    verbatimSet.size,
    receipt.verbatimUpstreamFiles.length,
    `${receipt.crate} verbatimUpstreamFiles contains duplicate entries`,
  )
  const modifiedSet = new Set(receipt.modifiedFiles)
  assert.equal(
    modifiedSet.size,
    receipt.modifiedFiles.length,
    `${receipt.crate} modifiedFiles contains duplicate entries`,
  )
  for (const relPath of modifiedSet) {
    assert.equal(
      verbatimSet.has(relPath),
      false,
      `${receipt.crate} file listed in both modifiedFiles and verbatimUpstreamFiles: ${relPath}`,
    )
  }

  const partitionedFiles = Array.from(receipt.verbatimUpstreamFiles).concat(receipt.modifiedFiles)
  partitionedFiles.sort()
  assert.deepEqual(
    partitionedFiles,
    expectedFiles,
    `${receipt.crate} verbatimUpstreamFiles and modifiedFiles must partition files`,
  )
  return { expectedFiles, modifiedSet }
}

function verifyExtractedArchiveAgainstReceipt(
  extractedRoot: string,
  vendorDir: string,
  receipt: IcuCollatorDataReceipt,
): void {
  const vcsRaw = readFileSync(resolve(extractedRoot, VCS_INFO_FILENAME), "utf8")
  const vcs = JSON.parse(vcsRaw) as { git?: { sha1?: string }; path_in_vcs?: string }
  assert.equal(vcs.git?.sha1, receipt.revision, `${receipt.crate} .cargo_vcs_info.json revision`)
  assert.equal(vcs.path_in_vcs, receipt.path, `${receipt.crate} .cargo_vcs_info.json path_in_vcs`)

  const upstreamManifest = readFileSync(resolve(extractedRoot, MANIFEST_FILENAME), "utf8")
  assert.equal(
    readManifestStringField(upstreamManifest, "name", receipt.crate),
    receipt.crate,
    `${receipt.crate} upstream Cargo.toml name`,
  )
  assert.equal(
    readManifestStringField(upstreamManifest, "version", receipt.crate),
    receipt.version,
    `${receipt.crate} upstream Cargo.toml version`,
  )
  assert.equal(
    readManifestStringField(upstreamManifest, "license", receipt.crate),
    receipt.license,
    `${receipt.crate} upstream Cargo.toml license`,
  )
  assert.equal(
    readManifestStringField(upstreamManifest, "repository", receipt.crate),
    receipt.repository,
    `${receipt.crate} upstream Cargo.toml repository`,
  )

  const { expectedFiles, modifiedSet } = verifyReceiptInventoryAndPartition(vendorDir, receipt)

  for (const relPath of expectedFiles) {
    const upstreamBytes = readFileSync(resolve(extractedRoot, relPath))
    assert.equal(
      sha256Hex(upstreamBytes),
      receipt.upstreamFiles[relPath],
      `${receipt.crate} upstream archive digest: ${relPath}`,
    )
    const vendoredBytes = readFileSync(resolve(vendorDir, relPath))
    assert.equal(
      sha256Hex(vendoredBytes),
      receipt.files[relPath],
      `${receipt.crate} vendored digest: ${relPath}`,
    )
    if (!modifiedSet.has(relPath)) {
      assert.ok(
        vendoredBytes.equals(upstreamBytes),
        `${receipt.crate} undeclared modification outside modifiedFiles: ${relPath}`,
      )
      continue
    }
    verifyModifiedCollatorFile(
      relPath,
      vendoredBytes.toString("utf8"),
      upstreamBytes.toString("utf8"),
    )
  }

  const licenseBytes = readFileSync(resolve(vendorDir, LICENSE_FILENAME))
  assert.ok(
    licenseBytes.toString("utf8").includes(ICU_COLLATOR_DATA_LICENSE_MARKER),
    `${receipt.crate} LICENSE must carry ${ICU_COLLATOR_DATA_LICENSE_MARKER}`,
  )
}

/**
 * Verifies vendored `icu_collator_data` reproducibly against the pinned upstream `.crate` archive:
 * archive byte length and SHA-256, `.cargo_vcs_info.json` commit/path, `Cargo.toml` metadata,
 * full receipt file partitioning, upstream file digests, verbatim root files, and exact declared
 * root-only provider bodies.
 */
export async function verifyIcuCollatorDataProvenance(
  options: {
    readonly receipt?: IcuCollatorDataReceipt
    readonly vendorDir?: string
    readonly crateArchivePath?: string
    readonly localCacheDir?: string
  } = {},
): Promise<string> {
  const receipt = options.receipt ?? icuCollatorDataProvenance
  const vendorDir = options.vendorDir ?? ICU_COLLATOR_DATA_DIR
  assert.equal(receipt.license, ICU_COLLATOR_DATA_LICENSE, `${receipt.crate} license`)

  const { archivePath, archiveBytes } = await resolveUpstreamCrateArchive(receipt, {
    crateArchivePath: options.crateArchivePath,
    localCacheDir: options.localCacheDir,
  })

  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-icu-collator-"))
  try {
    execFileSync("tar", ["-xzf", "-", "-C", scratch], { input: archiveBytes })
    const extractedRoot = resolve(scratch, `${receipt.crate}-${receipt.version}`)
    assert.ok(existsSync(extractedRoot), `Missing extracted directory: ${extractedRoot}`)
    verifyExtractedArchiveAgainstReceipt(extractedRoot, vendorDir, receipt)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return archivePath
}

const EXPECTED_DATETIME_STUB_FILES = ["Cargo.toml", "LICENSE", "src/lib.rs"] as const

/**
 * Verifies the minimal first-party `icu_datetime` English-fallback stub crate carries no copied
 * upstream sources, retains the MIT license text, and depends on no `icu_datetime_data`.
 */
export function verifyIcuDatetimeStub(vendorDir = ICU_DATETIME_DIR): void {
  const actualFiles = listFilesRecursive(vendorDir)
  assert.deepEqual(
    actualFiles,
    Array.from(EXPECTED_DATETIME_STUB_FILES),
    "icu-datetime stub file inventory",
  )

  const rootLicense = readFileSync(resolve(workspaceRoot, LICENSE_FILENAME))
  const stubLicense = readFileSync(resolve(vendorDir, LICENSE_FILENAME))
  assert.ok(
    stubLicense.equals(rootLicense),
    "icu-datetime stub LICENSE must match root MIT LICENSE",
  )

  const manifest = readFileSync(resolve(vendorDir, MANIFEST_FILENAME), "utf8")
  assert.match(manifest, /^name = "icu_datetime"$/m)
  assert.match(manifest, new RegExp(`^version = "${ICU_CRATE_VERSION}"$`, "m"))
  assert.match(manifest, new RegExp(`^license = "${ICU_DATETIME_STUB_LICENSE}"$`, "m"))
  assert.equal(manifest.includes("icu_datetime_data"), false, "stub must not depend on data crate")
}
