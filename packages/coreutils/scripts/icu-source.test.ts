import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import { cachedUpstreamArchiveFilename } from "../../../tools/offline/upstream-archives.ts"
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
  sha256Hex,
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

async function withEnvAndBlockedFetch<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const previousFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error("unexpected network fetch during offline provenance verification")
  }) as unknown as typeof globalThis.fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = previousFetch
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    assert.equal(fetchCalls, 0, "offline provenance verification must never invoke network fetch")
  }
}

test("vendored icu_collator_data matches pinned upstream crate archive and declared edits", async () => {
  await verifyIcuCollatorDataProvenance()
  verifyIcuDatetimeStub()
})

test("provenance verifier resolves from WAFFLE_UPSTREAM_ARCHIVE_DIR offline and rejects when absent", async () => {
  const sourceArchivePath = await verifyIcuCollatorDataProvenance()
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-icu-offline-test-"))
  const preparedArchives = resolve(scratch, "prepared-archives")
  const emptyArchiveDir = resolve(scratch, "empty-archives")
  const emptyCargoHome = resolve(scratch, "empty-cargo")
  const emptyLocalCache = resolve(scratch, "empty-local-cache")
  try {
    const pinnedFilename = cachedUpstreamArchiveFilename(
      icuCollatorDataProvenance.upstreamCrateSha256,
    )
    const preparedArchivePath = resolve(preparedArchives, pinnedFilename)
    for (const dir of [preparedArchives, emptyArchiveDir, emptyCargoHome, emptyLocalCache]) {
      mkdirSync(dir, { recursive: true })
    }
    copyFileSync(sourceArchivePath, preparedArchivePath)

    const resolved = await withEnvAndBlockedFetch(
      {
        ICU_COLLATOR_DATA_CRATE: undefined,
        WAFFLE_UPSTREAM_ARCHIVE_DIR: preparedArchives,
        CARGO_HOME: emptyCargoHome,
        CARGO_NET_OFFLINE: "true",
      },
      () => verifyIcuCollatorDataProvenance({ localCacheDir: emptyLocalCache }),
    )
    assert.equal(resolved, preparedArchivePath)

    await withEnvAndBlockedFetch(
      {
        ICU_COLLATOR_DATA_CRATE: undefined,
        WAFFLE_UPSTREAM_ARCHIVE_DIR: emptyArchiveDir,
        CARGO_HOME: emptyCargoHome,
        CARGO_NET_OFFLINE: "true",
      },
      async () => {
        await assert.rejects(
          () => verifyIcuCollatorDataProvenance({ localCacheDir: emptyLocalCache }),
          /Missing pre-downloaded coreutils\/icu-collator-data archive/,
        )
      },
    )

    await withEnvAndBlockedFetch(
      {
        ICU_COLLATOR_DATA_CRATE: sourceArchivePath,
        WAFFLE_UPSTREAM_ARCHIVE_DIR: emptyArchiveDir,
        CARGO_HOME: emptyCargoHome,
        CARGO_NET_OFFLINE: "true",
      },
      async () => {
        await assert.rejects(
          () => verifyIcuCollatorDataProvenance({ localCacheDir: emptyLocalCache }),
          /Missing pre-downloaded coreutils\/icu-collator-data archive/,
        )
      },
    )

    const resolvedOverStaleCrateEnv = await withEnvAndBlockedFetch(
      {
        ICU_COLLATOR_DATA_CRATE: resolve(scratch, "does-not-exist.crate"),
        WAFFLE_UPSTREAM_ARCHIVE_DIR: preparedArchives,
        CARGO_HOME: emptyCargoHome,
        CARGO_NET_OFFLINE: "true",
      },
      () => verifyIcuCollatorDataProvenance({ localCacheDir: emptyLocalCache }),
    )
    assert.equal(resolvedOverStaleCrateEnv, preparedArchivePath)

    await withEnvAndBlockedFetch(
      {
        ICU_COLLATOR_DATA_CRATE: undefined,
        WAFFLE_UPSTREAM_ARCHIVE_DIR: undefined,
        CARGO_HOME: emptyCargoHome,
        CARGO_NET_OFFLINE: "true",
      },
      async () => {
        await assert.rejects(
          () => verifyIcuCollatorDataProvenance({ localCacheDir: emptyLocalCache }),
          /Missing cached icu_collator_data-2\.4\.0\.crate under CARGO_NET_OFFLINE=true/,
        )
      },
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("provenance verifier rejects corrupted archive checksum, revision, repository, or digests", async () => {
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
          repository: "https://github.com/example/wrong-repo",
        },
      }),
    /upstream Cargo\.toml repository/,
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
})

test("provenance verifier rejects incomplete receipt inventories, bad partitions, and mutated provider bodies", async () => {
  const archivePath = await verifyIcuCollatorDataProvenance()

  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: { ...icuCollatorDataProvenance, upstreamFiles: {} },
      }),
    /upstreamFiles inventory/,
  )

  const partialUpstream = { ...icuCollatorDataProvenance.upstreamFiles }
  delete (partialUpstream as Record<string, string>)["data/collation_root_v1.rs.data"]
  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: { ...icuCollatorDataProvenance, upstreamFiles: partialUpstream },
      }),
    /upstreamFiles inventory/,
  )

  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: { ...icuCollatorDataProvenance, verbatimUpstreamFiles: [] },
      }),
    /verbatimUpstreamFiles must be non-empty/,
  )

  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: {
          ...icuCollatorDataProvenance,
          verbatimUpstreamFiles: icuCollatorDataProvenance.verbatimUpstreamFiles.slice(1),
        },
      }),
    /must partition files/,
  )

  await assert.rejects(
    () =>
      verifyIcuCollatorDataProvenance({
        crateArchivePath: archivePath,
        receipt: {
          ...icuCollatorDataProvenance,
          verbatimUpstreamFiles: icuCollatorDataProvenance.verbatimUpstreamFiles.concat([
            "Cargo.toml",
          ]),
        },
      }),
    /listed in both modifiedFiles and verbatimUpstreamFiles: Cargo\.toml/,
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
          verbatimUpstreamFiles: icuCollatorDataProvenance.verbatimUpstreamFiles.concat([
            "Cargo.toml",
          ]),
        },
      }),
    /undeclared modification outside modifiedFiles: Cargo\.toml/,
  )

  // Mutating executable provider code while leaving doc comments intact must fail exact body check.
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-icu-mutated-body-"))
  try {
    const vendorCopy = resolve(scratch, "icu-collator-data")
    cpSync(ICU_COLLATOR_DATA_DIR, vendorCopy, { recursive: true })
    const tailoringRelPath = "data/collation_tailoring_v1.rs.data"
    const tailoringAbsPath = resolve(vendorCopy, tailoringRelPath)
    const originalTailoring = readFileSync(tailoringAbsPath, "utf8")
    const mutatedTailoring = originalTailoring.replace(
      "DataErrorKind::IdentifierNotFound",
      "DataErrorKind::MarkerNotFound",
    )
    assert.notEqual(mutatedTailoring, originalTailoring)
    assert.ok(
      mutatedTailoring.includes("IdentifierNotFound"),
      "doc comment must still mention IdentifierNotFound to prove substring checks are insufficient",
    )
    writeFileSync(tailoringAbsPath, mutatedTailoring)

    await assert.rejects(
      () =>
        verifyIcuCollatorDataProvenance({
          crateArchivePath: archivePath,
          vendorDir: vendorCopy,
          receipt: {
            ...icuCollatorDataProvenance,
            files: {
              ...icuCollatorDataProvenance.files,
              [tailoringRelPath]: sha256Hex(mutatedTailoring),
            },
          },
        }),
      /does not match expected root-only transformation/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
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
