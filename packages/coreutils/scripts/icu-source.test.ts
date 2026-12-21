import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import icuCollatorDataProvenance from "../vendor/icu-collator-data/provenance.json" with { type: "json" }
import { packageRoot, workspaceRoot } from "./build-config.ts"
import {
  assertTrimmedIcuBinary,
  ICU_COLLATOR_DATA_DIR,
  ICU_COLLATOR_DATA_LICENSE,
  ICU_CRATE_VERSION,
  ICU_DATETIME_DIR,
  ICU_DATETIME_STUB_LICENSE,
  ICU_TRIMMED_PROGRAM,
  verifyIcuCollatorDataProvenance,
  verifyIcuDatetimeStub,
} from "../tests/helpers/icu-provenance.ts"

const WASM_TARGET = "wasm32-wasip1"
const CARGO_METADATA_MAX_BUFFER = 32 * 1024 * 1024
const ZERO_SHA256 = "0".repeat(64)
const ZERO_GIT_SHA1 = "0".repeat(40)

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

test("vendored icu_collator_data matches pinned upstream crate archive and declared edits", async () => {
  await verifyIcuCollatorDataProvenance()
  verifyIcuDatetimeStub()
})

test("provenance verifier rejects corrupted archive checksum, revision, upstream digest, or undeclared edit", async () => {
  const archivePath = await verifyIcuCollatorDataProvenance()

  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: { ...icuCollatorDataProvenance, upstreamCrateSha256: ZERO_SHA256 },
      }),
    /archive SHA-256/,
  )

  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: { ...icuCollatorDataProvenance, revision: ZERO_GIT_SHA1 },
      }),
    /\.cargo_vcs_info\.json revision/,
  )

  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: {
          ...icuCollatorDataProvenance,
          upstreamFiles: {
            ...icuCollatorDataProvenance.upstreamFiles,
            "data/collation_root_v1.rs.data": ZERO_SHA256,
          },
        },
      }),
    /upstream archive digest: data\/collation_root_v1\.rs\.data/,
  )

  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: {
          ...icuCollatorDataProvenance,
          files: {
            ...icuCollatorDataProvenance.files,
            "data/collation_root_v1.rs.data": ZERO_SHA256,
          },
        },
      }),
    /vendored digest: data\/collation_root_v1\.rs\.data/,
  )

  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: {
          ...icuCollatorDataProvenance,
          modifiedFiles: icuCollatorDataProvenance.modifiedFiles.filter(
            (relPath) => relPath !== "Cargo.toml",
          ),
        },
      }),
    /undeclared modification outside modifiedFiles: Cargo\.toml/,
  )
})

test("root Cargo.toml patches and resolves vendored icu_collator_data and icu_datetime stub", () => {
  const rootManifest = readFileSync(resolve(workspaceRoot, "Cargo.toml"), "utf8")
  const metadata = readCargoMetadata()

  const expectedPatches = [
    {
      crate: "icu_collator_data",
      version: ICU_CRATE_VERSION,
      license: ICU_COLLATOR_DATA_LICENSE,
      patchPath: "packages/coreutils/vendor/icu-collator-data",
      dir: ICU_COLLATOR_DATA_DIR,
    },
    {
      crate: "icu_datetime",
      version: ICU_CRATE_VERSION,
      license: ICU_DATETIME_STUB_LICENSE,
      patchPath: "packages/coreutils/vendor/icu-datetime",
      dir: ICU_DATETIME_DIR,
    },
  ] as const

  for (const entry of expectedPatches) {
    const patchLine = `${entry.crate} = { path = "${entry.patchPath}" }`
    assert.ok(
      rootManifest.includes(patchLine),
      `Root Cargo.toml missing [patch.crates-io] entry: ${patchLine}`,
    )

    const resolved = metadata.packages.find(
      (pkg) => pkg.name === entry.crate && pkg.source === null,
    )
    assert.ok(resolved, `Cargo metadata did not resolve local patch for ${entry.crate}`)
    assert.equal(resolved.version, entry.version, `${entry.crate} resolved version`)
    assert.equal(resolved.license, entry.license, `${entry.crate} resolved license`)
    assert.equal(
      dirname(resolved.manifest_path),
      entry.dir,
      `${entry.crate} resolved manifest directory`,
    )
  }

  assert.equal(
    metadata.packages.some((pkg) => pkg.name === "icu_datetime_data"),
    false,
    "icu_datetime_data must not appear in workspace Cargo metadata",
  )
})

test("staged sort.wasm and ls.wasm omit tailoring, reordering, and world-calendar data", () => {
  for (const program of [ICU_TRIMMED_PROGRAM.SORT, ICU_TRIMMED_PROGRAM.LS]) {
    const wasmPath = resolve(packageRoot, "dist", `${program}.wasm`)
    if (!existsSync(wasmPath)) continue
    assertTrimmedIcuBinary(program, readFileSync(wasmPath))
  }
})
