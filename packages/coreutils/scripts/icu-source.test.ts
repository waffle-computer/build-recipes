import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { test } from "node:test"
import icuCollatorDataProvenance from "../vendor/icu-collator-data/provenance.json" with { type: "json" }
import icuDatetimeProvenance from "../vendor/icu-datetime/provenance.json" with { type: "json" }
import { packageRoot, workspaceRoot } from "./build-config.ts"

const EXPECTED_LICENSE = "Unicode-3.0"
const EXPECTED_LICENSE_MARKER = "SPDX-License-Identifier: Unicode-3.0"
const PROVENANCE_FILENAME = "provenance.json"
const LICENSE_FILENAME = "LICENSE"
const WASM_TARGET = "wasm32-wasip1"
const CARGO_METADATA_MAX_BUFFER = 32 * 1024 * 1024

const VENDORED_CRATES = [
  {
    vendorRelPath: "vendor/icu-collator-data",
    patchPath: "packages/coreutils/vendor/icu-collator-data",
    provenance: icuCollatorDataProvenance,
    verbatimUpstreamFiles: icuCollatorDataProvenance.verbatimUpstreamFiles,
  },
  {
    vendorRelPath: "vendor/icu-datetime",
    patchPath: "packages/coreutils/vendor/icu-datetime",
    provenance: icuDatetimeProvenance,
    verbatimUpstreamFiles: [LICENSE_FILENAME] as readonly string[],
  },
] as const

interface BinaryMarker {
  readonly label: string
  readonly bytes: Buffer
}

const FORBIDDEN_COLLATOR_MARKERS: readonly BinaryMarker[] = [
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

const FORBIDDEN_DATETIME_MARKERS: readonly BinaryMarker[] = [
  { label: "Hijri calendar month data", bytes: Buffer.from("Muharram", "utf8") },
  { label: "Hebrew calendar month data", bytes: Buffer.from("Tishri", "utf8") },
  { label: "Persian calendar month data", bytes: Buffer.from("Farvardin", "utf8") },
  { label: "Ethiopian calendar month data", bytes: Buffer.from("Meskerem", "utf8") },
  { label: "Coptic calendar month data", bytes: Buffer.from("Tout", "utf8") },
  { label: "Indian calendar month data", bytes: Buffer.from("Chaitra", "utf8") },
  { label: "icu_calendar_data symbol", bytes: Buffer.from("icu_calendar_data", "utf8") },
  { label: "icu_datetime_data symbol", bytes: Buffer.from("icu_datetime_data", "utf8") },
]

const ICU_BINARY_CHECKS = [
  {
    program: "sort",
    markers: FORBIDDEN_COLLATOR_MARKERS.concat(FORBIDDEN_DATETIME_MARKERS),
  },
  {
    program: "ls",
    markers: FORBIDDEN_COLLATOR_MARKERS,
  },
] as const

interface CargoMetadataPackage {
  readonly name: string
  readonly version: string
  readonly source: string | null
  readonly license: string | null
  readonly manifest_path: string
}

interface CargoMetadata {
  readonly packages: readonly CargoMetadataPackage[]
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function listFilesRecursive(rootDirectory: string, currentDirectory = rootDirectory): string[] {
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

function readCargoMetadata(): CargoMetadata {
  const raw = execFileSync(
    "cargo",
    [
      "metadata",
      "--offline",
      "--locked",
      "--format-version",
      "1",
      "--filter-platform",
      WASM_TARGET,
    ],
    {
      cwd: workspaceRoot,
      encoding: "utf8",
      maxBuffer: CARGO_METADATA_MAX_BUFFER,
    },
  )
  return JSON.parse(raw) as CargoMetadata
}

function verifyVendoredReceipt(entry: (typeof VENDORED_CRATES)[number]): void {
  const directory = resolve(packageRoot, entry.vendorRelPath)
  const { provenance } = entry
  assert.equal(provenance.license, EXPECTED_LICENSE, `${provenance.crate} license`)

  const licenseBytes = readFileSync(resolve(directory, LICENSE_FILENAME))
  assert.ok(
    licenseBytes.toString("utf8").includes(EXPECTED_LICENSE_MARKER),
    `${provenance.crate} LICENSE must carry ${EXPECTED_LICENSE_MARKER}`,
  )

  const actualFiles = listFilesRecursive(directory).filter((file) => file !== PROVENANCE_FILENAME)
  const expectedFiles = Object.keys(provenance.files).toSorted()
  assert.deepEqual(actualFiles, expectedFiles, `${provenance.crate} file inventory`)

  for (const [relPath, expectedDigest] of Object.entries(provenance.files)) {
    const actualDigest = sha256(readFileSync(resolve(directory, relPath)))
    assert.equal(actualDigest, expectedDigest, `${provenance.crate} digest: ${relPath}`)
  }

  const upstreamFiles: Readonly<Record<string, string>> = provenance.upstreamFiles
  for (const relPath of entry.verbatimUpstreamFiles) {
    const expectedUpstream = upstreamFiles[relPath]
    assert.ok(expectedUpstream, `${provenance.crate} missing upstream digest for ${relPath}`)
    const actualDigest = sha256(readFileSync(resolve(directory, relPath)))
    assert.equal(actualDigest, expectedUpstream, `${provenance.crate} verbatim match: ${relPath}`)
  }
}

test("vendored ICU4X crates match their provenance receipts and Unicode-3.0 licenses", () => {
  for (const entry of VENDORED_CRATES) {
    verifyVendoredReceipt(entry)
  }
})

test("root Cargo.toml patches and resolves both vendored ICU4X crates", () => {
  const rootManifest = readFileSync(resolve(workspaceRoot, "Cargo.toml"), "utf8")
  const metadata = readCargoMetadata()
  for (const entry of VENDORED_CRATES) {
    const { crate, version } = entry.provenance
    const patchLine = `${crate} = { path = "${entry.patchPath}" }`
    assert.ok(
      rootManifest.includes(patchLine),
      `Root Cargo.toml missing [patch.crates-io] entry: ${patchLine}`,
    )

    const resolved = metadata.packages.find((pkg) => pkg.name === crate && pkg.source === null)
    assert.ok(resolved, `Cargo metadata did not resolve local patch for ${crate}`)
    assert.equal(resolved.version, version, `${crate} resolved version`)
    assert.equal(resolved.license, EXPECTED_LICENSE, `${crate} resolved license`)
    assert.equal(
      dirname(resolved.manifest_path),
      resolve(packageRoot, entry.vendorRelPath),
      `${crate} resolved manifest directory`,
    )
  }
})

test("staged sort.wasm and ls.wasm omit tailoring, reordering, and world-calendar data", () => {
  for (const binaryCheck of ICU_BINARY_CHECKS) {
    const wasmPath = resolve(packageRoot, "dist", `${binaryCheck.program}.wasm`)
    if (!existsSync(wasmPath)) continue
    const bytes = readFileSync(wasmPath)
    for (const marker of binaryCheck.markers) {
      assert.equal(
        bytes.includes(marker.bytes),
        false,
        `${binaryCheck.program}.wasm unexpectedly contains ${marker.label}`,
      )
    }
  }
})
