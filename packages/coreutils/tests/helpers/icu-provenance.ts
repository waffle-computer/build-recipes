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
import { homedir, tmpdir } from "node:os"
import { dirname, relative, resolve } from "node:path"
import icuCollatorDataProvenance from "../../vendor/icu-collator-data/provenance.json" with { type: "json" }
import { packageRoot, workspaceRoot } from "../../scripts/build-config.ts"

export const ICU_COLLATOR_DATA_LICENSE = "Unicode-3.0"
export const ICU_COLLATOR_DATA_LICENSE_MARKER = "SPDX-License-Identifier: Unicode-3.0"
export const ICU_DATETIME_STUB_LICENSE = "MIT"
export const ICU_CRATE_VERSION = "2.4.0"

const PROVENANCE_FILENAME = "provenance.json"
const LICENSE_FILENAME = "LICENSE"
const VCS_INFO_FILENAME = ".cargo_vcs_info.json"
const CRATE_ARCHIVE_ENV = "ICU_COLLATOR_DATA_CRATE"
const CARGO_OFFLINE_ENV = "CARGO_NET_OFFLINE"
const CRATES_IO_DOWNLOAD_BASE = "https://static.crates.io/crates"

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
  const cargoHome = process.env.CARGO_HOME ?? resolve(homedir(), ".cargo")
  const cacheRoot = resolve(cargoHome, "registry/cache")
  if (!existsSync(cacheRoot)) return undefined
  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = resolve(cacheRoot, entry.name, archiveFilename)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

async function resolveUpstreamCrateArchive(
  receipt: IcuCollatorDataReceipt,
  explicitPath?: string,
): Promise<string> {
  const configured = explicitPath ?? process.env[CRATE_ARCHIVE_ENV]
  if (configured) {
    assert.ok(existsSync(configured), `Pinned crate archive not found: ${configured}`)
    return configured
  }

  const archiveFilename = `${receipt.crate}-${receipt.version}.crate`
  const cargoCached = findCachedCrateInCargoHome(archiveFilename)
  if (cargoCached) return cargoCached

  const localCached = resolve(workspaceRoot, ".waffle-cache/icu", archiveFilename)
  if (existsSync(localCached)) return localCached

  assert.notEqual(
    process.env[CARGO_OFFLINE_ENV],
    "true",
    `Missing cached ${archiveFilename} under ${CARGO_OFFLINE_ENV}=true; set ${CRATE_ARCHIVE_ENV}`,
  )

  const url = `${CRATES_IO_DOWNLOAD_BASE}/${receipt.crate}/${archiveFilename}`
  const response = await fetch(url)
  assert.ok(response.ok, `Failed to download ${url}: HTTP ${response.status}`)
  const downloaded = Buffer.from(await response.arrayBuffer())
  assert.equal(
    sha256Hex(downloaded),
    receipt.upstreamCrateSha256,
    `Downloaded ${archiveFilename} SHA-256 mismatch`,
  )
  mkdirSync(dirname(localCached), { recursive: true })
  const staging = `${localCached}.${process.pid}.tmp`
  writeFileSync(staging, downloaded)
  renameSync(staging, localCached)
  return localCached
}

function findConstLine(source: string, constName: string): string {
  const prefix = `pub const ${constName}:`
  const match = source.split("\n").find((line) => line.includes(prefix))
  assert.ok(match, `Missing ${prefix} in upstream source`)
  return match
}

function verifyModifiedCollatorFile(
  relPath: string,
  vendoredText: string,
  upstreamText: string,
): void {
  if (relPath === "Cargo.toml") {
    assert.equal(
      vendoredText,
      `${upstreamText.trimEnd()}\n\n[workspace]\n`,
      "Vendored Cargo.toml must equal upstream Cargo.toml plus [workspace]",
    )
    return
  }
  if (relPath === "data/collation_diacritics_v1.rs.data") {
    const rootLine = findConstLine(upstreamText, "COLLATION_DIACRITICS_V1_UND")
    assert.ok(
      vendoredText.includes(rootLine),
      "Vendored collation_diacritics_v1.rs.data must keep verbatim upstream COLLATION_DIACRITICS_V1_UND",
    )
    assert.equal(vendoredText.includes("ZeroTrieSimpleAscii"), false, `${relPath} must omit trie`)
    return
  }
  if (relPath === "data/collation_metadata_v1.rs.data") {
    const rootLine = findConstLine(upstreamText, "COLLATION_METADATA_V1_UND")
    assert.ok(
      vendoredText.includes(rootLine),
      "Vendored collation_metadata_v1.rs.data must keep verbatim upstream COLLATION_METADATA_V1_UND",
    )
    assert.equal(vendoredText.includes("ZeroTrieSimpleAscii"), false, `${relPath} must omit trie`)
    return
  }
  assert.ok(
    relPath === "data/collation_tailoring_v1.rs.data" ||
      relPath === "data/collation_reordering_v1.rs.data",
    `Unexpected modified file in icu_collator_data: ${relPath}`,
  )
  assert.ok(
    vendoredText.includes("IdentifierNotFound"),
    `${relPath} must stub DataProvider with IdentifierNotFound`,
  )
  assert.equal(vendoredText.includes("ZeroTrieSimpleAscii"), false, `${relPath} must omit trie`)
  assert.equal(vendoredText.includes("const VALUES:"), false, `${relPath} must omit VALUES table`)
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

  for (const [relPath, expectedUpstreamDigest] of Object.entries(receipt.upstreamFiles)) {
    const upstreamBytes = readFileSync(resolve(extractedRoot, relPath))
    assert.equal(
      sha256Hex(upstreamBytes),
      expectedUpstreamDigest,
      `${receipt.crate} upstream archive digest: ${relPath}`,
    )
  }

  const modifiedSet = new Set(receipt.modifiedFiles)
  const actualFiles = listFilesRecursive(vendorDir).filter((file) => file !== PROVENANCE_FILENAME)
  const expectedFiles = Object.keys(receipt.files).toSorted()
  assert.deepEqual(actualFiles, expectedFiles, `${receipt.crate} file inventory`)

  for (const [relPath, expectedDigest] of Object.entries(receipt.files)) {
    const vendoredBytes = readFileSync(resolve(vendorDir, relPath))
    assert.equal(
      sha256Hex(vendoredBytes),
      expectedDigest,
      `${receipt.crate} vendored digest: ${relPath}`,
    )
    const upstreamBytes = readFileSync(resolve(extractedRoot, relPath))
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
 * archive SHA-256, `.cargo_vcs_info.json` commit/path, upstream file digests, verbatim root files,
 * and exact declared root-only modifications.
 */
export async function verifyIcuCollatorDataProvenance(
  options: {
    readonly receipt?: IcuCollatorDataReceipt
    readonly vendorDir?: string
    readonly crateArchivePath?: string
  } = {},
): Promise<string> {
  const receipt = options.receipt ?? icuCollatorDataProvenance
  const vendorDir = options.vendorDir ?? ICU_COLLATOR_DATA_DIR
  assert.equal(receipt.license, ICU_COLLATOR_DATA_LICENSE, `${receipt.crate} license`)

  const archivePath = await resolveUpstreamCrateArchive(receipt, options.crateArchivePath)
  const archiveBytes = readFileSync(archivePath)
  assert.equal(
    sha256Hex(archiveBytes),
    receipt.upstreamCrateSha256,
    `${receipt.crate} archive SHA-256`,
  )

  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-icu-collator-"))
  try {
    execFileSync("tar", ["-xzf", archivePath, "-C", scratch])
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

  const manifest = readFileSync(resolve(vendorDir, "Cargo.toml"), "utf8")
  assert.match(manifest, /^name = "icu_datetime"$/m)
  assert.match(manifest, new RegExp(`^version = "${ICU_CRATE_VERSION}"$`, "m"))
  assert.match(manifest, new RegExp(`^license = "${ICU_DATETIME_STUB_LICENSE}"$`, "m"))
  assert.equal(manifest.includes("icu_datetime_data"), false, "stub must not depend on data crate")
}
