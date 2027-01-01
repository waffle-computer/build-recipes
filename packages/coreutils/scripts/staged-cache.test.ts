import assert from "node:assert/strict"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import { brotliCompressSync } from "node:zlib"
import {
  loadProgramPacking,
  loadWafflifyPreparation,
  stageProgram,
} from "@waffle-os/runtime/tooling"
import { sha256, sourceIdentity } from "../../../tools/program-locales/patch.ts"
import { programLocaleImplementation } from "../../../tools/program-locales/prepare.ts"
import { selectCatalogs } from "../../../tools/program-locales/selection.ts"
import { cappedWasiFixture, namedWasiFixture } from "../../../tools/program-symbols-fixture.ts"
import { checksumRevision } from "./prepare-checksum-source.ts"
import { utilitiesRevision } from "./prepare-utilities-source.ts"
import {
  populateCoreutilsSnapshot,
  restoreCoreutilsSnapshot,
  verifyCoreutilsSnapshot,
  type CoreutilsSnapshotOptions,
} from "./staged-cache.ts"

const preparation = await loadWafflifyPreparation()
const packing = await loadProgramPacking()

function buildLocaleProof(
  program: string,
  rawBytes: Uint8Array,
  ownedSource: { directory: string; revision: string; receiptSha256: string } | null,
) {
  const version = "0.13.0"
  const identity = sourceIdentity(version)
  const keys = selectCatalogs(program, version)
  const source = keys.map((key) => `        "${key}" => Some("catalog"),\n`).join("")
  return {
    program,
    selection: JSON.stringify({
      program,
      policy: "utility-and-common-English-only",
      implementation: programLocaleImplementation(),
      ownedSource,
      sources: [
        {
          version,
          source: ownedSource ? null : identity.source,
          buildScript: "/fixture/uucore/build.rs",
          buildScriptSha256: identity.buildScriptSha256,
          patchedBuildScriptSha256: "a".repeat(64),
          catalogs: keys.map((key) => {
            const entry = Object.entries(identity.catalogs).find(([name]) => name === key)
            assert.ok(entry, `Missing pinned catalog ${key}`)
            const catalog = entry[1]
            return { key, path: `/fixture/${catalog.path}`, sha256: catalog.sha256 }
          }),
        },
      ],
    }),
    originalGuest: { sha256: sha256(rawBytes) },
    generated: [{ version, keys, sha256: sha256(source), source }],
  }
}

function setupFixtureWorkspace(scratch: string) {
  const pkgRoot = resolve(scratch, "workspace/packages/coreutils")
  const releaseDir = resolve(scratch, "workspace/.build/coreutils/wasm32-wasip1/release")
  const checksumSourceDir = resolve(pkgRoot, "crates/checksums/.sources")
  const utilitiesSourceDir = resolve(pkgRoot, "crates/utilities/.sources")
  const snapshotDir = resolve(scratch, "disjoint-snapshot")
  mkdirSync(resolve(pkgRoot, "dist"), { recursive: true })
  mkdirSync(checksumSourceDir, { recursive: true })
  mkdirSync(utilitiesSourceDir, { recursive: true })
  mkdirSync(releaseDir, { recursive: true })

  const checksumReceipt = JSON.stringify({ revision: checksumRevision, files: [] }) + "\n"
  const utilitiesReceipt = JSON.stringify({ revision: utilitiesRevision, files: [] }) + "\n"
  writeFileSync(resolve(checksumSourceDir, "waffle-source.json"), checksumReceipt)
  writeFileSync(resolve(utilitiesSourceDir, "waffle-source.json"), utilitiesReceipt)

  const names = ["echo", "clear", "md5sum", "cat"] as const
  writeFileSync(
    resolve(pkgRoot, "package-artifacts.json"),
    JSON.stringify({
      files: [
        "dist/echo.wasm",
        "dist/echo-program.json",
        "dist/echo-symbols.json",
        "dist/clear.wasm",
        "dist/clear-program.json",
        "dist/md5sum.wasm",
        "dist/md5sum-program.json",
        "dist/cat.wasm",
        "dist/cat-program.json",
        "dist/THIRD_PARTY_NOTICES.txt",
      ],
    }),
  )

  const rawEcho = resolve(releaseDir, "echo.wasm")
  const rawClear = resolve(releaseDir, "clear.wasm")
  const rawMd5sum = resolve(releaseDir, "md5sum.wasm")
  const rawCat = resolve(releaseDir, "cat.wasm")
  const echoBytes = namedWasiFixture(["_start", "outer"])
  writeFileSync(rawEcho, echoBytes)
  writeFileSync(
    `${rawEcho}.locales.json`,
    JSON.stringify(buildLocaleProof("echo", echoBytes, null)),
  )
  writeFileSync(rawClear, cappedWasiFixture)
  writeFileSync(rawMd5sum, cappedWasiFixture)
  writeFileSync(
    `${rawMd5sum}.locales.json`,
    JSON.stringify(
      buildLocaleProof("md5sum", cappedWasiFixture, {
        directory: checksumSourceDir,
        revision: checksumRevision,
        receiptSha256: sha256(checksumReceipt),
      }),
    ),
  )
  writeFileSync(rawCat, cappedWasiFixture)
  writeFileSync(
    `${rawCat}.locales.json`,
    JSON.stringify(
      buildLocaleProof("cat", cappedWasiFixture, {
        directory: utilitiesSourceDir,
        revision: utilitiesRevision,
        receiptSha256: sha256(utilitiesReceipt),
      }),
    ),
  )

  stageProgram(rawEcho, resolve(pkgRoot, "dist/echo.wasm"), {}, undefined, {
    emitSymbols: true,
    emitReferences: false,
    prepare: packing(preparation, { id: "echo" }),
  })
  for (const [raw, name] of [
    [rawClear, "clear"],
    [rawMd5sum, "md5sum"],
    [rawCat, "cat"],
  ] as const) {
    stageProgram(raw, resolve(pkgRoot, `dist/${name}.wasm`), {}, undefined, {
      emitReferences: false,
      prepare: packing(preparation, { id: name }),
    })
  }
  writeFileSync(resolve(pkgRoot, "dist/THIRD_PARTY_NOTICES.txt"), "fresh notices\n")

  const options: CoreutilsSnapshotOptions = {
    pkgRoot,
    releaseDir,
    names,
    verifier: () => {},
    usesLocales: (name) => name !== "clear",
    checksumSourceDir,
    utilitiesSourceDir,
  }
  return { pkgRoot, releaseDir, snapshotDir, checksumSourceDir, utilitiesSourceDir, options }
}

test("populate and restore verify disjoint snapshots and clear stale workspace outputs", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-staged-"))
  try {
    const { pkgRoot, releaseDir, snapshotDir, options } = setupFixtureWorkspace(scratch)
    const populated = populateCoreutilsSnapshot(snapshotDir, options)
    assert.ok(populated.includes("dist/echo.wasm.gz"))
    assert.ok(populated.includes("dist/echo.wasm.br"))
    assert.ok(populated.includes("dist/md5sum.wasm.gz"))
    assert.ok(populated.includes("dist/cat.wasm.br"))
    assert.deepEqual(readdirSync(snapshotDir).toSorted(), ["dist", "raw"])
    assert.ok(!existsSync(resolve(snapshotDir, "dist/THIRD_PARTY_NOTICES.txt")))

    writeFileSync(resolve(releaseDir, "stale.wasm"), "stale")
    writeFileSync(resolve(pkgRoot, "dist/stale.wasm"), "stale")

    restoreCoreutilsSnapshot(snapshotDir, options)

    assert.ok(!existsSync(resolve(releaseDir, "stale.wasm")))
    assert.ok(!existsSync(resolve(pkgRoot, "dist/stale.wasm")))
    assert.ok(existsSync(resolve(releaseDir, "echo.wasm.locales.json")))
    assert.ok(existsSync(resolve(releaseDir, "md5sum.wasm.locales.json")))
    assert.ok(existsSync(resolve(releaseDir, "cat.wasm.locales.json")))
    assert.ok(!existsSync(resolve(releaseDir, "clear.wasm.locales.json")))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

function runNegativeRestoreCase(
  entry: { readonly label: string; readonly mutate: () => () => void; readonly pattern: RegExp },
  snapshotDir: string,
  sentinel: string,
  releaseDir: string,
  options: CoreutilsSnapshotOptions,
): void {
  const undo = entry.mutate()
  try {
    assert.throws(() => restoreCoreutilsSnapshot(snapshotDir, options), entry.pattern, entry.label)
    assert.ok(existsSync(sentinel), `${entry.label}: workspace modified before verification`)
    assert.ok(existsSync(resolve(releaseDir, "echo.wasm")))
  } finally {
    undo()
  }
}

function buildNegativeCases(
  snapshotDir: string,
  scratch: string,
  checksumSourceDir: string,
): readonly {
  readonly label: string
  readonly mutate: () => () => void
  readonly pattern: RegExp
}[] {
  return [
    {
      label: "missing raw wasm",
      mutate: () => {
        const target = resolve(snapshotDir, "raw/clear.wasm")
        const saved = readFileSync(target)
        rmSync(target)
        return () => writeFileSync(target, saved)
      },
      pattern: /inventory mismatch/,
    },
    {
      label: "missing locale proof",
      mutate: () => {
        const target = resolve(snapshotDir, "raw/echo.wasm.locales.json")
        const saved = readFileSync(target)
        rmSync(target)
        return () => writeFileSync(target, saved)
      },
      pattern: /inventory mismatch/,
    },
    {
      label: "extra raw file",
      mutate: () => {
        const target = resolve(snapshotDir, "raw/extra.wasm")
        writeFileSync(target, cappedWasiFixture)
        return () => rmSync(target, { force: true })
      },
      pattern: /inventory mismatch/,
    },
    {
      label: "unexpected symbols companion in dist/",
      mutate: () => {
        const target = resolve(snapshotDir, "dist/echo-symbols.json.br")
        const bytes = readFileSync(resolve(snapshotDir, "dist/echo-symbols.json"))
        writeFileSync(target, brotliCompressSync(bytes))
        return () => rmSync(target, { force: true })
      },
      pattern: /inventory mismatch/,
    },
    {
      label: "symlinked dist/echo.wasm pointing outside snapshot",
      mutate: () => {
        const target = resolve(snapshotDir, "dist/echo.wasm")
        const saved = readFileSync(target)
        const external = resolve(scratch, "external-echo.wasm")
        writeFileSync(external, saved)
        rmSync(target)
        symlinkSync(external, target)
        return () => {
          rmSync(target, { force: true })
          writeFileSync(target, saved)
          rmSync(external, { force: true })
        }
      },
      pattern: /must be a regular file/,
    },
    {
      label: "symlinked raw/ directory",
      mutate: () => {
        const rawDir = resolve(snapshotDir, "raw")
        const relocated = resolve(scratch, "relocated-raw")
        renameSync(rawDir, relocated)
        symlinkSync(relocated, rawDir)
        return () => {
          rmSync(rawDir, { force: true })
          renameSync(relocated, rawDir)
        }
      },
      pattern: /must be a real directory/,
    },
    {
      label: "dangling public symlink at snapshot root",
      mutate: () => {
        const target = resolve(snapshotDir, "public")
        symlinkSync(resolve(scratch, "does-not-exist"), target)
        return () => rmSync(target, { force: true })
      },
      pattern: /root must contain only dist\/ and raw\//,
    },
    {
      label: "snapshot caches THIRD_PARTY_NOTICES.txt",
      mutate: () => {
        const target = resolve(snapshotDir, "dist/THIRD_PARTY_NOTICES.txt")
        writeFileSync(target, "stale notices\n")
        return () => rmSync(target, { force: true })
      },
      pattern: /inventory mismatch/,
    },
    {
      label: "missing .gz companion",
      mutate: () => {
        const target = resolve(snapshotDir, "dist/clear.wasm.gz")
        const saved = readFileSync(target)
        rmSync(target)
        return () => writeFileSync(target, saved)
      },
      pattern: /inventory mismatch/,
    },
    {
      label: "raw wasm disagrees with staged receipt input",
      mutate: () => {
        const target = resolve(snapshotDir, "raw/clear.wasm")
        const saved = readFileSync(target)
        writeFileSync(target, namedWasiFixture(["_start", "outer"]))
        return () => writeFileSync(target, saved)
      },
      pattern: /raw guest does not match staged receipt input: clear/,
    },
    {
      label: "checksum locale proof records a different checkout root",
      mutate: () => {
        const target = resolve(snapshotDir, "raw/md5sum.wasm.locales.json")
        const saved = readFileSync(target, "utf8")
        const parsed = JSON.parse(saved) as Record<string, unknown>
        const selection = JSON.parse(String(parsed.selection)) as {
          implementation: unknown
          ownedSource: { directory: string; revision: string; receiptSha256: string }
        }
        selection.ownedSource.directory = `${checksumSourceDir}-other-checkout`
        parsed.selection = JSON.stringify(selection)
        writeFileSync(target, JSON.stringify(parsed))
        return () => writeFileSync(target, saved)
      },
      pattern: /Checksum locale source receipt changed/,
    },
    {
      label: "utilities locale proof records a mismatched source receipt",
      mutate: () => {
        const target = resolve(snapshotDir, "raw/cat.wasm.locales.json")
        const saved = readFileSync(target, "utf8")
        const parsed = JSON.parse(saved) as Record<string, unknown>
        const selection = JSON.parse(String(parsed.selection)) as {
          implementation: unknown
          ownedSource: { directory: string; revision: string; receiptSha256: string }
        }
        selection.ownedSource.receiptSha256 = "0".repeat(64)
        parsed.selection = JSON.stringify(selection)
        writeFileSync(target, JSON.stringify(parsed))
        return () => writeFileSync(target, saved)
      },
      pattern: /Utilities locale source receipt changed: cat/,
    },
  ]
}

test("incomplete, tampered, extra, symlinked, or locale-mismatched snapshots fail closed before touching workspace", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-staged-fail-"))
  try {
    const { pkgRoot, releaseDir, snapshotDir, checksumSourceDir, options } =
      setupFixtureWorkspace(scratch)
    populateCoreutilsSnapshot(snapshotDir, options)

    const sentinel = resolve(pkgRoot, "dist/sentinel.keep")
    writeFileSync(sentinel, "untouched")

    const cases = buildNegativeCases(snapshotDir, scratch, checksumSourceDir)
    for (const entry of cases) {
      runNegativeRestoreCase(entry, snapshotDir, sentinel, releaseDir, options)
    }

    assert.throws(
      () => verifyCoreutilsSnapshot(resolve(pkgRoot, "dist"), options),
      /must be disjoint/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

function corruptingLocaleCopy(source: string, destination: string): void {
  mkdirSync(dirname(destination), { recursive: true })
  if (destination.endsWith("echo.wasm.locales.json")) {
    writeFileSync(destination, '{"corrupted":true}\n')
    return
  }
  copyFileSync(source, destination)
}

test("corrupted locale sidecar copy during restore fails before promotion and preserves prior outputs", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-staged-locale-copy-"))
  try {
    const { pkgRoot, releaseDir, snapshotDir, options } = setupFixtureWorkspace(scratch)
    populateCoreutilsSnapshot(snapshotDir, options)

    const distDir = resolve(pkgRoot, "dist")
    const releaseSentinel = resolve(releaseDir, "prior-release.keep")
    const distSentinel = resolve(distDir, "prior-dist.keep")
    writeFileSync(releaseSentinel, "original-release")
    writeFileSync(distSentinel, "original-dist")

    assert.throws(
      () => restoreCoreutilsSnapshot(snapshotDir, { ...options, copyFile: corruptingLocaleCopy }),
      /staged locale proof differs from verified snapshot: echo/,
    )
    assert.equal(readFileSync(releaseSentinel, "utf8"), "original-release")
    assert.equal(readFileSync(distSentinel, "utf8"), "original-dist")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

function createFailAfterFirstRename(releaseDir: string, distDir: string) {
  let swappedRelease = false
  const renameDir = (from: string, to: string) => {
    if (to === releaseDir && from.includes("restore-stage")) {
      swappedRelease = true
      renameSync(from, to)
      return
    }
    if (to === distDir && from.includes("restore-stage")) {
      throw new Error("simulated failure after first promotion")
    }
    renameSync(from, to)
  }
  return { renameDir, didSwapRelease: () => swappedRelease }
}

test("restore rolls back every promoted directory if a failure occurs after the first swap", () => {
  const scratch = mkdtempSync(resolve(tmpdir(), "waffle-coreutils-staged-rollback-"))
  try {
    const { pkgRoot, releaseDir, snapshotDir, options } = setupFixtureWorkspace(scratch)
    populateCoreutilsSnapshot(snapshotDir, options)

    const distDir = resolve(pkgRoot, "dist")
    const releaseSentinel = resolve(releaseDir, "prior-release.keep")
    const distSentinel = resolve(distDir, "prior-dist.keep")
    writeFileSync(releaseSentinel, "original-release")
    writeFileSync(distSentinel, "original-dist")

    // Fail the staged->target swap for distDir AFTER releaseDir has already swapped.
    const { renameDir, didSwapRelease } = createFailAfterFirstRename(releaseDir, distDir)

    assert.throws(
      () => restoreCoreutilsSnapshot(snapshotDir, { ...options, renameDir }),
      /simulated failure after first promotion/,
    )
    assert.equal(
      didSwapRelease(),
      true,
      "expected first directory promotion to execute before failure",
    )
    assert.equal(readFileSync(releaseSentinel, "utf8"), "original-release")
    assert.equal(readFileSync(distSentinel, "utf8"), "original-dist")
    assert.ok(existsSync(resolve(releaseDir, "echo.wasm")))
    assert.ok(existsSync(resolve(distDir, "echo.wasm")))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
