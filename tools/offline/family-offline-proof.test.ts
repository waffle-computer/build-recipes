import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import { rawRoutesForFamily } from "../../scripts/build-family.ts"
import { readFamilyInventory } from "../family-spec.ts"
import { admitProgramArtifacts, type AdmittedFamilyResult } from "../program-admission.ts"
import type { PackageSpdxClosure } from "../program-license-closure.ts"
import { wasiLibcNotices } from "../notices/library-notices.ts"
import type { PublicArtifactSummary } from "../program-source-archive.ts"
import { LICENSE_CATEGORY, LICENSE_POLICY } from "../program-spdx.ts"
import {
  CANONICAL_FAMILIES,
  CANONICAL_PROGRAM_COUNT,
  expectedMediaTypeForFilename,
  FAMILY,
} from "../release-schema.ts"
import { readCommittedSdkLock, sha256Hex } from "../runtime-bootstrap.ts"
import type { WaffleSdkLock } from "../sdk-lock.ts"
import {
  defaultSdkCacheDir,
  verifyAndLoadInstalledSdk,
  type VerifiedInstalledSdk,
} from "../wafflify-cli.ts"
import {
  OFFLINE_REBUILD_ENV_VALUES,
  resolveRawWasmPathForProgram,
  verifyFamilyOfflineProof,
  type OfflineRawRebuildContext,
} from "./family-offline-proof.ts"
import { appendNodeRequireOption, createOfflineCommandRunner } from "./offline-raw-rebuild.ts"
import { UPSTREAM_ARCHIVE_FAMILIES } from "./upstream-archives.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../..")
const EVIDENCE_JSON_PATTERN = /\.(?:sizes|source)\.json$/

function minimalGuest(): Uint8Array {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
    0x01, 0x00, 0x05, 0x05, 0x01, 0x01, 0x01, 0x80, 0x20, 0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d,
    0x6f, 0x72, 0x79, 0x02, 0x00, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, 0x0a, 0x04,
    0x01, 0x02, 0x00, 0x0b,
  ])
}

function resolveAvailableWasiLibcArchiveDir(): string {
  const sdkArchives = resolve(REPO_ROOT, ".waffle-cache", "sdk", "archives")
  if (existsSync(sdkArchives)) return sdkArchives
  return resolve(REPO_ROOT, ".waffle-cache", "wasi-libc", "archives")
}

function publicFilename(family: string, relPath: string): string {
  const base = basename(relPath)
  if (base === "THIRD_PARTY_NOTICES.txt" || base.endsWith(".NOTICES.txt")) {
    return `${family}-NOTICES.txt`
  }
  return base
}

function buildPublicAndSpdxForAdmitted(
  family: string,
  root: string,
  admittedFiles: readonly string[],
): { readonly publicArtifacts: PublicArtifactSummary[]; readonly spdx: PackageSpdxClosure } {
  const publicFiles = admittedFiles.filter((relPath) => !EVIDENCE_JSON_PATTERN.test(relPath))
  const publicArtifacts: PublicArtifactSummary[] = publicFiles.map((relPath) => {
    const filename = publicFilename(family, relPath)
    const bytes = readFileSync(resolve(root, relPath))
    const mediaType = expectedMediaTypeForFilename(filename)
    assert.ok(mediaType, `Unexpected public filename ${filename}`)
    return {
      path: filename,
      filename,
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      mediaType,
    }
  })
  const spdx: PackageSpdxClosure = {
    schema: "waffle-spdx-closure/1",
    policy: LICENSE_POLICY.PERMISSIVE,
    inBaseClosure: false,
    declaredSpdx: "MIT",
    selectedBranches: ["MIT"],
    effectiveSpdx: "MIT",
    category: LICENSE_CATEGORY.PERMISSIVE,
    licenseTexts: [{ path: "LICENSE", bytes: 4, sha256: sha256Hex(Buffer.from("MIT\n")) }],
    components: [
      {
        name: family,
        version: "0.0.0",
        role: "package",
        declaredSpdx: "MIT",
        selectedBranches: ["MIT"],
        effectiveSpdx: "MIT",
        category: LICENSE_CATEGORY.PERMISSIVE,
        licenseTexts: [{ path: "LICENSE", sha256: sha256Hex(Buffer.from("MIT\n")) }],
      },
    ],
    artifacts: publicArtifacts.map((item) => ({
      path: item.path,
      bytes: item.bytes,
      sha256: item.sha256,
      effectiveSpdx: "MIT",
      selectedBranches: ["MIT"],
      category: LICENSE_CATEGORY.PERMISSIVE,
      componentCount: 1,
    })),
  }
  return { publicArtifacts, spdx }
}

function stageFixtureWithNode(rawWasmPath: string, destWasmPath: string): void {
  const nodeExec = execFileSync("which", ["node"], { encoding: "utf8" }).trim()
  const replayScript = resolve(REPO_ROOT, "tools", "offline", "replay-stage-program.ts")
  const runtimeDir = resolve(REPO_ROOT, "node_modules", "@waffle-os", "runtime")
  const specPath = `${destWasmPath}.spec.json`
  writeFileSync(
    specPath,
    JSON.stringify({
      runtimeDir,
      programs: [
        {
          id: basename(destWasmPath, ".wasm"),
          rawWasmPath,
          destWasmPath,
          verification: {},
          emitSymbols: false,
        },
      ],
    }),
  )
  try {
    execFileSync(nodeExec, [replayScript, specPath], { cwd: REPO_ROOT, stdio: "inherit" })
  } finally {
    rmSync(specPath, { force: true })
  }
}

async function assertArchiveAndCiFailuresClosed(params: {
  readonly scratch: string
  readonly rawWasm: string
  readonly emptyArchiveDir: string
  readonly emptyLibcDir: string
  readonly commit: string
  readonly lock: WaffleSdkLock
  readonly sdk: VerifiedInstalledSdk
  readonly spdx: PackageSpdxClosure
  readonly publicArtifacts: readonly PublicArtifactSummary[]
  readonly admitted: AdmittedFamilyResult
}): Promise<void> {
  for (const family of UPSTREAM_ARCHIVE_FAMILIES) {
    await assert.rejects(
      verifyFamilyOfflineProof({
        repoRoot: REPO_ROOT,
        family,
        packageRoot: params.scratch,
        sourceCommit: params.commit,
        lock: params.lock,
        sdk: params.sdk,
        spdx: params.spdx,
        publicArtifacts: params.publicArtifacts,
        admitted: params.admitted,
        rawRoutes: rawRoutesForFamily(family),
        wasiLibcArchiveDir: params.emptyLibcDir,
        upstreamArchiveDir: undefined,
      }),
      new RegExp(`Offline proof for ${family} requires WAFFLE_UPSTREAM_ARCHIVE_DIR`),
    )
    await assert.rejects(
      verifyFamilyOfflineProof({
        repoRoot: REPO_ROOT,
        family,
        packageRoot: params.scratch,
        sourceCommit: params.commit,
        lock: params.lock,
        sdk: params.sdk,
        spdx: params.spdx,
        publicArtifacts: params.publicArtifacts,
        admitted: params.admitted,
        rawRoutes: rawRoutesForFamily(family),
        wasiLibcArchiveDir: params.emptyLibcDir,
        upstreamArchiveDir: params.emptyArchiveDir,
      }),
      /Missing pre-downloaded .* archive in WAFFLE_UPSTREAM_ARCHIVE_DIR/,
    )
  }

  // Token-free CI must still fail closed when wasi-libc cache is missing on non-archive families.
  await assert.rejects(
    verifyFamilyOfflineProof({
      repoRoot: REPO_ROOT,
      family: FAMILY.AWK,
      packageRoot: params.scratch,
      sourceCommit: params.commit,
      lock: params.lock,
      sdk: params.sdk,
      spdx: params.spdx,
      publicArtifacts: params.publicArtifacts,
      admitted: params.admitted,
      rawRoutes: [{ routeId: "awk-onetrueawk-c", wasmPath: params.rawWasm }],
      wasiLibcArchiveDir: params.emptyLibcDir,
    }),
    /Missing pre-cached wasi-libc archive/,
  )
}

async function withGithubActionsEnv(fn: () => Promise<void>): Promise<void> {
  const prevGh = process.env.GITHUB_ACTIONS
  process.env.GITHUB_ACTIONS = "true"
  try {
    await fn()
  } finally {
    if (prevGh === undefined) delete process.env.GITHUB_ACTIONS
    else process.env.GITHUB_ACTIONS = prevGh
  }
}

function countVerifiedFamilyRoutes(family: (typeof CANONICAL_FAMILIES)[number]): number {
  const inventory = readFamilyInventory(REPO_ROOT, family)
  const rawRoutes = rawRoutesForFamily(family)
  const resolvedPaths = new Set<string>()
  for (const program of inventory.programs) {
    const wasmPath = resolveRawWasmPathForProgram(family, program.id, program.target, rawRoutes)
    expect(wasmPath.length).toBeGreaterThan(0)
    resolvedPaths.add(wasmPath)
  }
  expect(resolvedPaths.size).toBe(inventory.programs.length)
  return inventory.programs.length
}

async function runUpstreamArchiveFailureCheck(): Promise<void> {
  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
    cacheDir: defaultSdkCacheDir(REPO_ROOT),
  })
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim()
  const scratch = mkdtempSync(join(tmpdir(), "waffle-offline-proof-upstream-"))
  try {
    const emptyArchiveDir = join(scratch, "empty-archives")
    const emptyLibcDir = join(scratch, "empty-libc")
    mkdirSync(emptyArchiveDir, { recursive: true })
    mkdirSync(emptyLibcDir, { recursive: true })
    const rawWasm = join(scratch, "awk.wasm")
    writeFileSync(rawWasm, minimalGuest())
    const distDir = join(scratch, "dist")
    mkdirSync(distDir, { recursive: true })
    stageFixtureWithNode(rawWasm, join(distDir, "awk.wasm"))
    writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices())
    const admitted = admitProgramArtifacts(scratch, {
      family: FAMILY.AWK,
      requireCompanions: true,
      files: ["dist/awk.wasm", "dist/awk-program.json", "dist/THIRD_PARTY_NOTICES.txt"],
    })
    const { publicArtifacts, spdx } = buildPublicAndSpdxForAdmitted(
      FAMILY.AWK,
      scratch,
      admitted.files,
    )
    await withGithubActionsEnv(() =>
      assertArchiveAndCiFailuresClosed({
        scratch,
        rawWasm,
        emptyArchiveDir,
        emptyLibcDir,
        commit,
        lock,
        sdk,
        spdx,
        publicArtifacts,
        admitted,
      }),
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function runExactParityAndDriftChecks(): Promise<void> {
  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
    cacheDir: defaultSdkCacheDir(REPO_ROOT),
  })
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim()
  const wasiLibcArchiveDir = resolveAvailableWasiLibcArchiveDir()
  const scratch = mkdtempSync(join(tmpdir(), "waffle-offline-proof-parity-"))
  try {
    const rawWasm = join(scratch, "awk.wasm")
    writeFileSync(rawWasm, minimalGuest())
    const distDir = join(scratch, "dist")
    const evidenceDir = join(scratch, "evidence")
    mkdirSync(distDir, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })
    stageFixtureWithNode(rawWasm, join(distDir, "awk.wasm"))
    const noticesText = wasiLibcNotices()
    const sizesJson = `${JSON.stringify({ schemaVersion: 1, strippedBytes: 42 })}\n`
    const lockBytes = readFileSync(resolve(REPO_ROOT, "packages/awk/sources.lock.json"))
    writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), noticesText)
    writeFileSync(join(distDir, "awk.sizes.json"), sizesJson)
    writeFileSync(join(distDir, "awk.source.json"), lockBytes)
    copyFileSync(join(distDir, "awk.sizes.json"), join(evidenceDir, "awk.sizes.json"))
    copyFileSync(join(distDir, "awk.source.json"), join(evidenceDir, "awk.source.json"))

    const admitted = admitProgramArtifacts(scratch, {
      family: FAMILY.AWK,
      requireCompanions: true,
      requireWasiLibcNotice: true,
      files: [
        "dist/awk.wasm",
        "dist/awk-program.json",
        "dist/awk.sizes.json",
        "dist/awk.source.json",
        "dist/THIRD_PARTY_NOTICES.txt",
      ],
    })
    const { publicArtifacts, spdx } = buildPublicAndSpdxForAdmitted(
      FAMILY.AWK,
      scratch,
      admitted.files,
    )
    const baseOptions = {
      repoRoot: REPO_ROOT,
      family: FAMILY.AWK,
      packageRoot: scratch,
      sourceCommit: commit,
      lock,
      sdk,
      spdx,
      publicArtifacts,
      admitted,
      rawRoutes: [{ routeId: "awk-onetrueawk-c", wasmPath: rawWasm }],
      evidenceDir,
      wasiLibcArchiveDir,
      verificationOverride: {},
    }

    // 1. Clean exact byte-for-byte replay including bound awk.sizes.json and awk.source.json.
    const ok = await verifyFamilyOfflineProof(baseOptions)
    expect(ok.replayedPrograms).toEqual(["awk"])
    expect(ok.verifiedOutputCount).toBe(admitted.files.length)

    // 2. Omitting a companion from replayed programs must fail (never masked by copying expectedDir).
    const firstProgram = admitted.programs[0]!
    const omittedProgramAdmitted = {
      ...admitted,
      programs: [
        {
          ...firstProgram,
          companions: firstProgram.companions.filter((item) => !item.path.endsWith(".gz")),
        },
      ],
    }
    await assert.rejects(
      verifyFamilyOfflineProof({ ...baseOptions, admitted: omittedProgramAdmitted }),
      /Reconstructed output directory files must match/,
    )

    // 3. 1-byte encoded gzip header drift (identical decoded wasm) must fail exact replay parity.
    const gzPath = join(distDir, "awk.wasm.gz")
    const originalGz = readFileSync(gzPath)
    const driftedGz = Buffer.from(originalGz)
    driftedGz[9] = driftedGz[9] === 0x03 ? 0x00 : 0x03 // gzip OS byte: same decompressed bytes!
    writeFileSync(gzPath, driftedGz)
    const driftedPublic = buildPublicAndSpdxForAdmitted(FAMILY.AWK, scratch, admitted.files)
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        publicArtifacts: driftedPublic.publicArtifacts,
        spdx: driftedPublic.spdx,
      }),
      /Reconstructed sha256 mismatch for dist\/awk\.wasm\.gz/,
    )
    writeFileSync(gzPath, originalGz)

    // 4. Valid-JSON evidence drift after admission ({} replacing awk.sizes.json) must fail.
    writeFileSync(join(distDir, "awk.sizes.json"), "{}\n")
    await assert.rejects(
      verifyFamilyOfflineProof(baseOptions),
      /Evidence byte length drifted since admission for dist\/awk\.sizes\.json/,
    )
    writeFileSync(join(distDir, "awk.sizes.json"), sizesJson)

    // 5. Omitted evidence file in bundle evidenceDir must fail.
    rmSync(join(evidenceDir, "awk.sizes.json"))
    await assert.rejects(
      verifyFamilyOfflineProof(baseOptions),
      /Bundled evidence directory missing admitted evidence file awk\.sizes\.json/,
    )
    copyFileSync(join(distDir, "awk.sizes.json"), join(evidenceDir, "awk.sizes.json"))

    // 6. Forged valid-JSON *.source.json (even admitted as {}) must fail against hydrated sources.lock.json.
    writeFileSync(join(distDir, "awk.source.json"), "{}\n")
    writeFileSync(join(evidenceDir, "awk.source.json"), "{}\n")
    const forgedSourceAdmitted = admitProgramArtifacts(scratch, {
      family: FAMILY.AWK,
      requireCompanions: true,
      requireWasiLibcNotice: true,
      files: [
        "dist/awk.wasm",
        "dist/awk-program.json",
        "dist/awk.sizes.json",
        "dist/awk.source.json",
        "dist/THIRD_PARTY_NOTICES.txt",
      ],
    })
    await assert.rejects(
      verifyFamilyOfflineProof({ ...baseOptions, admitted: forgedSourceAdmitted }),
      /Source evidence dist\/awk\.source\.json differs from hydrated packages\/awk\/sources\.lock\.json/,
    )
    writeFileSync(join(distDir, "awk.source.json"), lockBytes)
    copyFileSync(join(distDir, "awk.source.json"), join(evidenceDir, "awk.source.json"))

    // 7. Pass-through notice drift against admitted publicArtifacts must fail.
    writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), `${noticesText}\n# drifted\n`)
    await assert.rejects(
      verifyFamilyOfflineProof(baseOptions),
      /Public artifact byte length mismatch for awk-NOTICES\.txt/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function assertOfflineRebuildContext(context: OfflineRawRebuildContext): void {
  expect(context.family).toBe(FAMILY.AWK)
  expect(context.hydratedRoot).not.toBe(REPO_ROOT)
  expect(existsSync(join(context.packageRoot, "sources.lock.json"))).toBe(true)
  expect(existsSync(join(context.packageRoot, "dist"))).toBe(false)
  expect(context.sysroots.has("wasm32-wasip1")).toBe(true)
  expect(context.upstreamArchiveDir).toBeUndefined()
  expect(context.programs).toEqual([
    { programId: "awk", routeId: "awk-onetrueawk-c", target: "wasm32-wasip1" },
  ])
  expect(process.cwd()).toBe(realpathSync(context.hydratedRoot))
  expect(context.env.WAFFLE_OFFLINE).toBe(OFFLINE_REBUILD_ENV_VALUES.WAFFLE_OFFLINE)
  expect(context.env.CARGO_NET_OFFLINE).toBe(OFFLINE_REBUILD_ENV_VALUES.CARGO_NET_OFFLINE)
  expect(context.env.npm_config_offline).toBe(OFFLINE_REBUILD_ENV_VALUES.NPM_CONFIG_OFFLINE)
  expect(context.env.GITHUB_TOKEN).toBeUndefined()
  expect(context.env.GH_TOKEN).toBeUndefined()
  expect(process.env.WAFFLE_OFFLINE).toBe(OFFLINE_REBUILD_ENV_VALUES.WAFFLE_OFFLINE)
  assert.throws(
    () => globalThis.fetch("https://example.invalid/should-not-fetch"),
    /Offline raw rebuild refused network fetch/,
  )
}

interface IndependentFixtureServer {
  readonly url: string
  readonly hitLogPath: string
  readonly stop: () => Promise<void>
}

function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve()
  return new Promise((done) => {
    child.once("exit", () => done())
    child.kill("SIGTERM")
  })
}

function startIndependentFixtureServer(scratchDir: string): Promise<IndependentFixtureServer> {
  const hitLogPath = join(scratchDir, "fixture-server-hits.log")
  writeFileSync(hitLogPath, "", "utf8")
  const serverScript = [
    "const fs = require('node:fs');",
    "const http = require('node:http');",
    "const hitLogPath = process.argv[1];",
    "const server = http.createServer((req, res) => {",
    "  fs.appendFileSync(hitLogPath, (req.url || '/') + '\\n');",
    "  res.writeHead(200, { 'content-type': 'text/plain' });",
    "  res.end('fixture-ok');",
    "});",
    "server.listen(0, '127.0.0.1', () => {",
    "  const addr = server.address();",
    "  process.stdout.write(`http://127.0.0.1:${addr.port}/probe\\n`);",
    "});",
  ].join("\n")
  const child = spawn("node", ["-e", serverScript, hitLogPath], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  return new Promise((resolvePromise, reject) => {
    let stdout = ""
    let stderr = ""
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.once("error", reject)
    child.once("exit", (code) => {
      if (!stdout.includes("\n")) {
        reject(new Error(`Fixture server exited early (${String(code)}): ${stderr}`))
      }
    })
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
      const newline = stdout.indexOf("\n")
      if (newline === -1) return
      const url = stdout.slice(0, newline).trim()
      resolvePromise({ url, hitLogPath, stop: () => stopChildProcess(child) })
    })
  })
}

function runRelativeInputSubprocess(
  context: OfflineRawRebuildContext,
  relativeInputPath: string,
  rawBytes: Uint8Array,
): { readonly routeId: string; readonly wasmPath: string } {
  const rebuiltPath = join(context.outputDir, "awk.wasm")
  const buildScript = [
    "const fs = require('node:fs');",
    "fs.readFileSync(process.argv[1]);",
    "fs.writeFileSync(process.argv[2], Buffer.from(process.argv[3], 'base64'));",
  ].join(" ")
  context.runOfflineCommand("node", [
    "-e",
    buildScript,
    relativeInputPath,
    rebuiltPath,
    Buffer.from(rawBytes).toString("base64"),
  ])
  return { routeId: "awk-onetrueawk-c", wasmPath: rebuiltPath }
}

function assertNodeOptionsWorksWithSpacedDir(scratch: string): void {
  const spacedDir = join(scratch, "dir with spaces")
  mkdirSync(spacedDir, { recursive: true })
  const guardPath = join(spacedDir, "guard.cjs")
  writeFileSync(guardPath, "globalThis.__WAFFLE_SPACED_GUARD__ = 'loaded';\n", "utf8")
  const nodeOptions = appendNodeRequireOption("--max-old-space-size=512", guardPath)
  const check = spawnSync(
    "node",
    ["-e", "process.stdout.write(String(globalThis.__WAFFLE_SPACED_GUARD__))"],
    {
      env: { ...process.env, NODE_OPTIONS: nodeOptions },
      encoding: "utf8",
    },
  )
  expect(check.status).toBe(0)
  expect(check.stdout).toBe("loaded")
}

async function runOfflineIsolationSubchecks(
  baseOptions: Omit<Parameters<typeof verifyFamilyOfflineProof>[0], "rawRoutes" | "rebuildRaw">,
  scratch: string,
  rawWasm: string,
  rawBytes: Uint8Array,
): Promise<void> {
  const checkoutRoutes = [{ routeId: "awk-onetrueawk-c", wasmPath: rawWasm }]

  // 1. Failing network namespace probe must fail closed BEFORE running rebuildRaw or any command.
  let invokedRebuild = false
  await assert.rejects(
    verifyFamilyOfflineProof({
      ...baseOptions,
      rawRoutes: checkoutRoutes,
      probeNetworkNamespace: () => ({ ok: false, detail: "mocked unshare unavailable" }),
      rebuildRaw: () => {
        invokedRebuild = true
        return []
      },
    }),
    /requires Linux network namespace isolation/,
  )
  expect(invokedRebuild).toBe(false)

  const sentinelFile = join(scratch, "must-not-run-sentinel")
  const runner = createOfflineCommandRunner({
    defaultCwd: scratch,
    env: process.env,
    probeNetworkNamespace: () => ({ ok: false, detail: "mocked unshare unavailable" }),
  })
  assert.throws(
    () =>
      runner("node", [
        "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(sentinelFile)}, 'ran')`,
      ]),
    /requires Linux network namespace isolation/,
  )
  expect(existsSync(sentinelFile)).toBe(false)

  // 2. Spaced guard paths in NODE_OPTIONS must remain quoted and loadable alongside existing options.
  assertNodeOptionsWorksWithSpacedDir(scratch)

  // 3. Independent HTTP server positive control, then verify BOTH Node preload and non-Node namespace isolation.
  const fixtureServer = await startIndependentFixtureServer(scratch)
  try {
    const control = await fetch(fixtureServer.url)
    expect(control.status).toBe(200)
    expect(await control.text()).toBe("fixture-ok")
    writeFileSync(fixtureServer.hitLogPath, "", "utf8")

    await verifyFamilyOfflineProof({
      ...baseOptions,
      rawRoutes: checkoutRoutes,
      rebuildRaw: (context) => {
        const nodeFetchScript = `fetch(${JSON.stringify(fixtureServer.url)}).then(() => process.exit(0), (e) => { process.stderr.write(String(e)); process.exit(42); })`
        const directChild = spawnSync("node", ["-e", nodeFetchScript], {
          cwd: context.hydratedRoot,
          env: context.env,
          encoding: "utf8",
        })
        expect(directChild.status).not.toBe(0)
        expect(directChild.stderr).toContain("Offline raw rebuild refused child network access")

        // Non-Node tool (python3, unaffected by NODE_OPTIONS) must still fail inside Linux network namespace.
        const pythonFetch = `import urllib.request; urllib.request.urlopen(${JSON.stringify(fixtureServer.url)})`
        assert.throws(
          () => context.runOfflineCommand("python3", ["-c", pythonFetch]),
          /Network is unreachable|URLError|Command failed/,
        )
        return [runRelativeInputSubprocess(context, "packages/awk/sources.lock.json", rawBytes)]
      },
    })
    expect(readFileSync(fixtureServer.hitLogPath, "utf8")).toBe("")
  } finally {
    await fixtureServer.stop()
  }

  // 4. Replacing outputDir with a symlink to checkout scratch must fail root containment.
  await assert.rejects(
    verifyFamilyOfflineProof({
      ...baseOptions,
      rawRoutes: checkoutRoutes,
      rebuildRaw: (context) => {
        rmSync(context.outputDir, { recursive: true, force: true })
        symlinkSync(scratch, context.outputDir)
        return [
          { routeId: "awk-onetrueawk-c", wasmPath: join(context.outputDir, "checkout-awk.wasm") },
        ]
      },
    }),
    /root directory must not be a symlink/,
  )

  // 5. expectedBytes must be enforced even when expectedSha256 is omitted.
  await assert.rejects(
    verifyFamilyOfflineProof({
      ...baseOptions,
      rawRoutes: [
        {
          routeId: "awk-onetrueawk-c",
          wasmPath: rawWasm,
          expectedBytes: rawBytes.byteLength + 7,
        },
      ],
      rebuildRaw: (context) => [
        runRelativeInputSubprocess(context, "packages/awk/sources.lock.json", rawBytes),
      ],
    }),
    /Rebuilt raw Wasm byte length mismatch for awk\/awk/,
  )
}

async function runOfflineRawRebuildChecks(): Promise<void> {
  const lock = readCommittedSdkLock(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, {
    cacheDir: defaultSdkCacheDir(REPO_ROOT),
  })
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim()
  const wasiLibcArchiveDir = resolveAvailableWasiLibcArchiveDir()
  const scratch = mkdtempSync(join(tmpdir(), "waffle-offline-proof-rebuild-"))
  try {
    const rawBytes = minimalGuest()
    const expectedRawSha = sha256Hex(rawBytes)
    const rawWasm = join(scratch, "checkout-awk.wasm")
    writeFileSync(rawWasm, rawBytes)

    const distDir = join(scratch, "dist")
    const evidenceDir = join(scratch, "evidence")
    const warmCacheDir = join(scratch, "warm-staged-cache")
    mkdirSync(distDir, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })
    mkdirSync(warmCacheDir, { recursive: true })

    stageFixtureWithNode(rawWasm, join(distDir, "awk.wasm"))
    copyFileSync(join(distDir, "awk.wasm"), join(warmCacheDir, "awk.wasm"))
    copyFileSync(join(distDir, "awk-program.json"), join(warmCacheDir, "awk-program.json"))

    const noticesText = wasiLibcNotices()
    const sizesJson = `${JSON.stringify({ schemaVersion: 1, strippedBytes: 42 })}\n`
    const lockBytes = readFileSync(resolve(REPO_ROOT, "packages/awk/sources.lock.json"))
    writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), noticesText)
    writeFileSync(join(distDir, "awk.sizes.json"), sizesJson)
    writeFileSync(join(distDir, "awk.source.json"), lockBytes)
    copyFileSync(join(distDir, "awk.sizes.json"), join(evidenceDir, "awk.sizes.json"))
    copyFileSync(join(distDir, "awk.source.json"), join(evidenceDir, "awk.source.json"))

    const admitted = admitProgramArtifacts(scratch, {
      family: FAMILY.AWK,
      requireCompanions: true,
      requireWasiLibcNotice: true,
      files: [
        "dist/awk.wasm",
        "dist/awk-program.json",
        "dist/awk.sizes.json",
        "dist/awk.source.json",
        "dist/THIRD_PARTY_NOTICES.txt",
      ],
    })
    const { publicArtifacts, spdx } = buildPublicAndSpdxForAdmitted(
      FAMILY.AWK,
      scratch,
      admitted.files,
    )
    const baseOptions = {
      repoRoot: REPO_ROOT,
      family: FAMILY.AWK,
      packageRoot: scratch,
      sourceCommit: commit,
      lock,
      sdk,
      spdx,
      publicArtifacts,
      admitted,
      evidenceDir,
      wasiLibcArchiveDir,
      verificationOverride: {},
    }

    // 1. Delete the checkout's raw Wasm path completely; rebuildRaw must rebuild from the hydrated
    //    source tree, verify raw digest, and feed rebuilt bytes into staging parity without reading checkout raw Wasm.
    rmSync(rawWasm)
    expect(existsSync(rawWasm)).toBe(false)
    const rebuiltOk = await verifyFamilyOfflineProof({
      ...baseOptions,
      rawRoutes: [
        {
          routeId: "awk-onetrueawk-c",
          wasmPath: rawWasm,
          expectedSha256: expectedRawSha,
          expectedBytes: rawBytes.byteLength,
        },
      ],
      rebuildRaw: (context) => {
        assertOfflineRebuildContext(context)
        const archivedLock = readFileSync(join(context.packageRoot, "sources.lock.json"))
        expect(sha256Hex(archivedLock)).toBe(sha256Hex(lockBytes))
        const rebuiltPath = join(context.outputDir, "awk.wasm")
        writeFileSync(rebuiltPath, rawBytes)
        return [{ routeId: "awk-onetrueawk-c", wasmPath: rebuiltPath }]
      },
    })
    expect(existsSync(rawWasm)).toBe(false)
    expect(rebuiltOk.replayedPrograms).toEqual(["awk"])
    expect(rebuiltOk.rebuiltRawPrograms).toEqual([
      {
        programId: "awk",
        routeId: "awk-onetrueawk-c",
        target: "wasm32-wasip1",
        bytes: rawBytes.byteLength,
        sha256: expectedRawSha,
      },
    ])
    expect(rebuiltOk.verifiedOutputCount).toBe(admitted.files.length)

    // Restore checkout raw Wasm + warm staged cache + an unarchived checkout source file.
    writeFileSync(rawWasm, rawBytes)
    const unarchivedSourceName = "required-unarchived-input.c"
    writeFileSync(join(scratch, unarchivedSourceName), "int main(void) { return 0; }\n")
    expect(existsSync(join(warmCacheDir, "awk.wasm"))).toBe(true)
    expect(existsSync(rawWasm)).toBe(true)

    const checkoutRoutes = [{ routeId: "awk-onetrueawk-c", wasmPath: rawWasm }]

    // 2. Returning the checkout raw path or symlinking to it must fail containment checks.
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        rawRoutes: checkoutRoutes,
        rebuildRaw: () => [{ routeId: "awk-onetrueawk-c", wasmPath: rawWasm }],
      }),
      /must reside inside the hydrated archive or offline output directory/,
    )
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        rawRoutes: checkoutRoutes,
        rebuildRaw: (context) => {
          const linkPath = join(context.outputDir, "awk.wasm")
          symlinkSync(rawWasm, linkPath)
          return [{ routeId: "awk-onetrueawk-c", wasmPath: linkPath }]
        },
      }),
      /must not be a symlink/,
    )

    // 3. Exercise the same relative-path subprocess command with an archived input (pass) and with an
    //    unarchived input that exists ONLY in the caller's cwd (must fail even with warm cache & checkout Wasm).
    const callerDir = join(scratch, "caller-cwd")
    mkdirSync(callerDir, { recursive: true })
    writeFileSync(join(callerDir, unarchivedSourceName), "int main(void) { return 0; }\n")
    const originalCwd = process.cwd()
    process.chdir(callerDir)
    try {
      expect(existsSync(unarchivedSourceName)).toBe(true)
      await assert.rejects(
        verifyFamilyOfflineProof({
          ...baseOptions,
          rawRoutes: checkoutRoutes,
          rebuildRaw: (context) => [
            runRelativeInputSubprocess(context, unarchivedSourceName, rawBytes),
          ],
        }),
        /ENOENT/,
      )
    } finally {
      process.chdir(originalCwd)
    }

    await runOfflineIsolationSubchecks(baseOptions, scratch, rawWasm, rawBytes)

    // 4. Diverged rebuilt raw bytes (same length 1-byte mutation and length change) must fail clearly.
    const sameLengthMutated = Uint8Array.from(rawBytes)
    sameLengthMutated[sameLengthMutated.byteLength - 1] =
      (sameLengthMutated[sameLengthMutated.byteLength - 1]! ^ 0x01) & 0xff
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        rawRoutes: checkoutRoutes,
        rebuildRaw: (context) => {
          const rebuiltPath = join(context.outputDir, "awk.wasm")
          writeFileSync(rebuiltPath, sameLengthMutated)
          return [{ routeId: "awk-onetrueawk-c", wasmPath: rebuiltPath }]
        },
      }),
      /Rebuilt raw Wasm sha256 mismatch for awk\/awk/,
    )

    const longerMutated = new Uint8Array(rawBytes.byteLength + 1)
    longerMutated.set(rawBytes, 0)
    await assert.rejects(
      verifyFamilyOfflineProof({
        ...baseOptions,
        rawRoutes: checkoutRoutes,
        rebuildRaw: (context) => {
          const rebuiltPath = join(context.outputDir, "awk.wasm")
          writeFileSync(rebuiltPath, longerMutated)
          return [{ routeId: "awk-onetrueawk-c", wasmPath: rebuiltPath }]
        },
      }),
      /Rebuilt raw Wasm byte length mismatch for awk\/awk/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

describe("verifyFamilyOfflineProof", () => {
  test("only resolves Git through the threaded raw link", () => {
    const routes = rawRoutesForFamily(FAMILY.GIT_WASI)
    expect(
      resolveRawWasmPathForProgram(FAMILY.GIT_WASI, "git", "wasm32-wasip1-threads", routes),
    ).toEndWith("/wasm32-wasip1-threads/release/git.wasm")
    expect(() =>
      resolveRawWasmPathForProgram(FAMILY.GIT_WASI, "git", "wasm32-wasip1", routes),
    ).toThrow(/Missing linked route/)
  })

  test("resolves a distinct raw route for every canonical program in each family", () => {
    let totalPrograms = 0
    for (const family of CANONICAL_FAMILIES) {
      totalPrograms += countVerifiedFamilyRoutes(family)
    }
    expect(totalPrograms).toBe(CANONICAL_PROGRAM_COUNT)
  })

  test(
    "rejects missing upstream archives for all archive-backed families before reading libc cache",
    runUpstreamArchiveFailureCheck,
    60_000,
  )

  test(
    "verifies exact byte parity on Node replay and rejects gzip drift, omitted outputs, and evidence drift",
    runExactParityAndDriftChecks,
    90_000,
  )

  test(
    "rebuilds raw Wasm strictly from hydrated archived sources and rejects missing inputs, checkout leaks, and raw digest drift",
    runOfflineRawRebuildChecks,
    90_000,
  )
})
