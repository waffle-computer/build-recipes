import assert from "node:assert/strict"
import { execFileSync, spawnSync, type SpawnSyncOptions } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import type { WasiTarget } from "@waffle-os/runtime/tooling"
import type { OnboardedFamily } from "../family-spec.ts"
import {
  findLinkedRoute,
  LINKED_ARTIFACTS,
  resolveCanonicalCommandForRoute,
} from "../linked-artifacts.ts"
import type { AdmittedFamilyResult } from "../program-admission.ts"
import { sha256Hex } from "../runtime-bootstrap.ts"
import type { PinnedUpstreamArchive } from "./upstream-archives.ts"

const HEX_64 = /^[0-9a-f]{64}$/

const OFFLINE_ENV_KEYS = {
  WAFFLE_OFFLINE: "WAFFLE_OFFLINE",
  CARGO_NET_OFFLINE: "CARGO_NET_OFFLINE",
  NPM_CONFIG_OFFLINE: "npm_config_offline",
  UPSTREAM_ARCHIVE_DIR: "WAFFLE_UPSTREAM_ARCHIVE_DIR",
  TMPDIR: "TMPDIR",
  GITHUB_TOKEN: "GITHUB_TOKEN",
  GH_TOKEN: "GH_TOKEN",
  NO_PROXY: "NO_PROXY",
  NO_PROXY_LOWER: "no_proxy",
  HTTP_PROXY: "HTTP_PROXY",
  HTTPS_PROXY: "HTTPS_PROXY",
  ALL_PROXY: "ALL_PROXY",
  HTTP_PROXY_LOWER: "http_proxy",
  HTTPS_PROXY_LOWER: "https_proxy",
  ALL_PROXY_LOWER: "all_proxy",
  NODE_OPTIONS: "NODE_OPTIONS",
} as const

const OFFLINE_GUARD_FILENAME = "waffle-offline-network-guard.cjs"
const OFFLINE_NETWORK_ERROR = "Offline raw rebuild refused child network access"
const UNSHARE_COMMAND = "unshare"
const UNSHARE_NET_ARGS: readonly string[] = ["-r", "-n", "--"]

let cachedUnshareNetAvailable: boolean | undefined

function supportsLinuxNetworkNamespace(): boolean {
  if (cachedUnshareNetAvailable !== undefined) return cachedUnshareNetAvailable
  if (process.platform !== "linux") {
    cachedUnshareNetAvailable = false
    return false
  }
  const probe = spawnSync(UNSHARE_COMMAND, UNSHARE_NET_ARGS.concat("true"), { stdio: "ignore" })
  cachedUnshareNetAvailable = probe.status === 0
  return cachedUnshareNetAvailable
}

function writeOfflineNetworkGuard(scratchDir: string): string {
  const guardPath = join(scratchDir, OFFLINE_GUARD_FILENAME)
  const source = [
    "'use strict';",
    `const msg = ${JSON.stringify(OFFLINE_NETWORK_ERROR)};`,
    "const fail = (op) => { throw new Error(msg + ': ' + op); };",
    "globalThis.fetch = (input) => fail('fetch ' + String(input));",
    "const http = require('node:http');",
    "const https = require('node:https');",
    "const net = require('node:net');",
    "const tls = require('node:tls');",
    "const dgram = require('node:dgram');",
    "http.request = () => fail('http.request');",
    "http.get = () => fail('http.get');",
    "https.request = () => fail('https.request');",
    "https.get = () => fail('https.get');",
    "net.connect = () => fail('net.connect');",
    "net.createConnection = () => fail('net.createConnection');",
    "net.Socket.prototype.connect = function connect() { fail('net.Socket.connect'); };",
    "tls.connect = () => fail('tls.connect');",
    "dgram.createSocket = () => fail('dgram.createSocket');",
    "",
  ].join("\n")
  writeFileSync(guardPath, source, "utf8")
  return guardPath
}

function appendNodeRequireOption(existing: string | undefined, guardPath: string): string {
  const flag = `--require=${guardPath}`
  if (!existing || existing.trim().length === 0) return flag
  if (existing.includes(flag)) return existing
  return `${existing} ${flag}`
}

export const OFFLINE_REBUILD_ENV_VALUES = {
  WAFFLE_OFFLINE: "1",
  CARGO_NET_OFFLINE: "true",
  NPM_CONFIG_OFFLINE: "true",
  PROXY_BLACKHOLE: "http://127.0.0.1:0",
} as const

const STRIPPED_ENV_KEYS = [
  OFFLINE_ENV_KEYS.GITHUB_TOKEN,
  OFFLINE_ENV_KEYS.GH_TOKEN,
  OFFLINE_ENV_KEYS.NO_PROXY,
  OFFLINE_ENV_KEYS.NO_PROXY_LOWER,
] as const

const PROXY_ENV_KEYS = [
  OFFLINE_ENV_KEYS.HTTP_PROXY,
  OFFLINE_ENV_KEYS.HTTPS_PROXY,
  OFFLINE_ENV_KEYS.ALL_PROXY,
  OFFLINE_ENV_KEYS.HTTP_PROXY_LOWER,
  OFFLINE_ENV_KEYS.HTTPS_PROXY_LOWER,
  OFFLINE_ENV_KEYS.ALL_PROXY_LOWER,
] as const

export interface RawRouteInput {
  readonly routeId: string
  readonly wasmPath: string
  readonly commandName?: string
  readonly expectedSha256?: string
  readonly expectedBytes?: number
}

export interface OfflineRebuildProgramTarget {
  readonly programId: string
  readonly routeId: string
  readonly target: WasiTarget
}

export interface OfflineRawRebuildContext {
  readonly family: OnboardedFamily
  readonly hydratedRoot: string
  readonly packageRoot: string
  readonly runtimeDir: string
  readonly wafflifyArchivePath: string
  readonly sysroots: ReadonlyMap<WasiTarget, string>
  readonly upstreamArchiveDir?: string
  readonly upstreamArchives: readonly PinnedUpstreamArchive[]
  readonly outputDir: string
  readonly scratchDir: string
  readonly programs: readonly OfflineRebuildProgramTarget[]
  readonly env: NodeJS.ProcessEnv
  readonly runOfflineCommand: (
    command: string,
    args: readonly string[],
    options?: Pick<SpawnSyncOptions, "cwd" | "stdio" | "timeout">,
  ) => string
}

export type OfflineRawRebuildCallback = (
  context: OfflineRawRebuildContext,
) => Promise<readonly RawRouteInput[]> | readonly RawRouteInput[]

export interface RebuiltRawArtifactSummary {
  readonly programId: string
  readonly routeId: string
  readonly target: WasiTarget
  readonly bytes: number
  readonly sha256: string
}

export interface VerifiedOfflineRawRebuild {
  readonly rawWasmPathByProgram: ReadonlyMap<string, string>
  readonly rebuiltRawPrograms: readonly RebuiltRawArtifactSummary[]
  readonly offlineEnv: NodeJS.ProcessEnv
}

export function stripTokens(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env }
  delete cleaned[OFFLINE_ENV_KEYS.GITHUB_TOKEN]
  delete cleaned[OFFLINE_ENV_KEYS.GH_TOKEN]
  return cleaned
}

function offlineEnvPatch(params: {
  readonly tmpDir: string
  readonly upstreamArchiveDir?: string
  readonly nodeOptions?: string
}): Readonly<Record<string, string | undefined>> {
  const patch: Record<string, string | undefined> = {
    [OFFLINE_ENV_KEYS.WAFFLE_OFFLINE]: OFFLINE_REBUILD_ENV_VALUES.WAFFLE_OFFLINE,
    [OFFLINE_ENV_KEYS.CARGO_NET_OFFLINE]: OFFLINE_REBUILD_ENV_VALUES.CARGO_NET_OFFLINE,
    [OFFLINE_ENV_KEYS.NPM_CONFIG_OFFLINE]: OFFLINE_REBUILD_ENV_VALUES.NPM_CONFIG_OFFLINE,
    [OFFLINE_ENV_KEYS.TMPDIR]: params.tmpDir,
    [OFFLINE_ENV_KEYS.UPSTREAM_ARCHIVE_DIR]: params.upstreamArchiveDir,
    ...(params.nodeOptions !== undefined
      ? { [OFFLINE_ENV_KEYS.NODE_OPTIONS]: params.nodeOptions }
      : {}),
  }
  for (const key of STRIPPED_ENV_KEYS) {
    patch[key] = undefined
  }
  for (const key of PROXY_ENV_KEYS) {
    patch[key] = OFFLINE_REBUILD_ENV_VALUES.PROXY_BLACKHOLE
  }
  return patch
}

export function buildOfflineRebuildEnv(
  baseEnv: NodeJS.ProcessEnv,
  params: {
    readonly tmpDir: string
    readonly upstreamArchiveDir?: string
    readonly networkGuardPath?: string
  },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = stripTokens(baseEnv)
  const nodeOptions = params.networkGuardPath
    ? appendNodeRequireOption(env[OFFLINE_ENV_KEYS.NODE_OPTIONS], params.networkGuardPath)
    : undefined
  const patch = offlineEnvPatch({
    tmpDir: params.tmpDir,
    upstreamArchiveDir: params.upstreamArchiveDir,
    nodeOptions,
  })
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

function applyProcessEnvPatch(
  patch: Readonly<Record<string, string | undefined>>,
): Map<string, string | undefined> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(patch)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return previous
}

function restoreProcessEnv(previous: ReadonlyMap<string, string | undefined>): void {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function formatFetchTarget(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

async function runWithOfflineGuards<T>(
  hydratedRoot: string,
  patch: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const previousCwd = process.cwd()
  const previousEnv = applyProcessEnvPatch(patch)
  const previousFetch = globalThis.fetch
  const blockedFetch: typeof fetch = Object.assign(
    (input: RequestInfo | URL): Promise<Response> => {
      throw new Error(`Offline raw rebuild refused network fetch: ${formatFetchTarget(input)}`)
    },
    {
      preconnect: (url: string | URL) => {
        throw new Error(`Offline raw rebuild refused network preconnect: ${formatFetchTarget(url)}`)
      },
    },
  )
  globalThis.fetch = blockedFetch
  process.chdir(hydratedRoot)
  try {
    return await fn()
  } finally {
    process.chdir(previousCwd)
    globalThis.fetch = previousFetch
    restoreProcessEnv(previousEnv)
  }
}

/**
 * Resolve the exact raw Wasm route input for `(family, programId, target)` using canonical
 * linked-route metadata (`routeId`, exact `target`, and `resolveCanonicalCommandForRoute` aliases).
 */
export function resolveRawRouteForProgram(
  family: OnboardedFamily,
  programId: string,
  target: WasiTarget,
  rawRoutes: readonly RawRouteInput[],
): RawRouteInput {
  const expectedRoute = findLinkedRoute(family, programId, target)
  assert.ok(expectedRoute, `Missing linked route contract for ${family}/${programId} (${target})`)
  const matches = rawRoutes.filter((candidate) => {
    const route = LINKED_ARTIFACTS.find((entry) => entry.id === candidate.routeId)
    if (!route || route.id !== expectedRoute.id || route.target !== target) return false
    return (
      resolveCanonicalCommandForRoute(route, candidate.wasmPath, candidate.commandName) ===
      programId
    )
  })
  assert.equal(
    matches.length,
    1,
    `Expected exactly 1 raw Wasm route for program "${programId}" (${target}), found ${matches.length}`,
  )
  return matches[0]!
}

function isPathInsideDirectory(candidatePath: string, directoryPath: string): boolean {
  const rel = relative(directoryPath, candidatePath)
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)
}

function assertContainedRebuiltWasm(
  wasmPath: string,
  allowedRoots: readonly string[],
  label: string,
): string {
  assert.ok(existsSync(wasmPath), `${label}: rebuilt raw Wasm missing at "${wasmPath}"`)
  const stats = lstatSync(wasmPath)
  assert.ok(
    !stats.isSymbolicLink(),
    `${label}: rebuilt raw Wasm must not be a symlink: "${wasmPath}"`,
  )
  assert.ok(stats.isFile(), `${label}: rebuilt raw Wasm must be a regular file: "${wasmPath}"`)
  const realWasm = realpathSync(wasmPath)
  const contained = allowedRoots.some((root) => isPathInsideDirectory(realWasm, root))
  assert.ok(
    contained,
    `${label}: rebuilt raw Wasm "${realWasm}" must reside inside the hydrated archive or offline output directory`,
  )
  return realWasm
}

function assertUnchangedDirectoryRoot(
  dirPath: string,
  expectedRealPath: string,
  label: string,
): void {
  const stats = lstatSync(dirPath)
  assert.ok(!stats.isSymbolicLink(), `${label}: root directory must not be a symlink: "${dirPath}"`)
  assert.ok(stats.isDirectory(), `${label}: root directory must remain a directory: "${dirPath}"`)
  const actualRealPath = realpathSync(dirPath)
  assert.equal(
    actualRealPath,
    expectedRealPath,
    `${label}: root directory was redirected from "${expectedRealPath}" to "${actualRealPath}"`,
  )
}

function resolveExpectedRawDigest(
  expectedRoute: RawRouteInput,
  label: string,
): { readonly bytes?: number; readonly sha256: string } {
  if (expectedRoute.expectedBytes !== undefined) {
    assert.ok(
      Number.isInteger(expectedRoute.expectedBytes) && expectedRoute.expectedBytes >= 0,
      `${label}: expectedBytes must be a non-negative integer`,
    )
  }
  if (expectedRoute.expectedSha256 !== undefined) {
    assert.ok(
      HEX_64.test(expectedRoute.expectedSha256),
      `${label}: expectedSha256 must be lowercase 64-hex`,
    )
    return {
      ...(expectedRoute.expectedBytes !== undefined ? { bytes: expectedRoute.expectedBytes } : {}),
      sha256: expectedRoute.expectedSha256,
    }
  }
  const checkoutBytes = readFileSync(expectedRoute.wasmPath)
  return {
    bytes: expectedRoute.expectedBytes ?? checkoutBytes.byteLength,
    sha256: sha256Hex(checkoutBytes),
  }
}

function verifyRebuiltRawBytes(
  rebuiltBytes: Uint8Array,
  expectedRoute: RawRouteInput,
  label: string,
): { readonly bytes: number; readonly sha256: string } {
  const expected = resolveExpectedRawDigest(expectedRoute, label)
  if (expected.bytes !== undefined) {
    assert.equal(
      rebuiltBytes.byteLength,
      expected.bytes,
      `Rebuilt raw Wasm byte length mismatch for ${label}: rebuilt ${rebuiltBytes.byteLength} !== expected ${expected.bytes}`,
    )
  }
  const actualSha = sha256Hex(rebuiltBytes)
  assert.equal(
    actualSha,
    expected.sha256,
    `Rebuilt raw Wasm sha256 mismatch for ${label}: rebuilt ${actualSha} !== expected ${expected.sha256}`,
  )
  return { bytes: rebuiltBytes.byteLength, sha256: actualSha }
}

export async function runOfflineRawRebuild(params: {
  readonly family: OnboardedFamily
  readonly hydratedRoot: string
  readonly runtimeDir: string
  readonly wafflifyArchivePath: string
  readonly sysroots: ReadonlyMap<WasiTarget, string>
  readonly upstreamArchiveDir?: string
  readonly upstreamArchives: readonly PinnedUpstreamArchive[]
  readonly outputDir: string
  readonly scratchDir: string
  readonly admittedPrograms: AdmittedFamilyResult["programs"]
  readonly targetByProgram: ReadonlyMap<string, WasiTarget>
  readonly defaultTarget: WasiTarget
  readonly expectedRawRoutes: readonly RawRouteInput[]
  readonly rebuildRaw: OfflineRawRebuildCallback
}): Promise<VerifiedOfflineRawRebuild> {
  mkdirSync(params.outputDir, { recursive: true })
  mkdirSync(params.scratchDir, { recursive: true })

  const programs: OfflineRebuildProgramTarget[] = params.admittedPrograms.map((program) => {
    const target = params.targetByProgram.get(program.id) ?? params.defaultTarget
    const route = findLinkedRoute(params.family, program.id, target)
    assert.ok(route, `Missing linked route contract for ${params.family}/${program.id} (${target})`)
    return { programId: program.id, routeId: route.id, target }
  })

  const expectedOutputRoot = realpathSync(params.outputDir)
  const expectedHydratedRoot = realpathSync(params.hydratedRoot)
  const networkGuardPath = writeOfflineNetworkGuard(params.scratchDir)
  const nodeOptions = appendNodeRequireOption(
    process.env[OFFLINE_ENV_KEYS.NODE_OPTIONS],
    networkGuardPath,
  )

  const patch = offlineEnvPatch({
    tmpDir: params.scratchDir,
    upstreamArchiveDir: params.upstreamArchiveDir,
    nodeOptions,
  })
  const offlineEnv = buildOfflineRebuildEnv(process.env, {
    tmpDir: params.scratchDir,
    upstreamArchiveDir: params.upstreamArchiveDir,
    networkGuardPath,
  })
  const runOfflineCommand: OfflineRawRebuildContext["runOfflineCommand"] = (
    command,
    args,
    options = {},
  ) => {
    const cwd = options.cwd ?? params.hydratedRoot
    const useNamespace = supportsLinuxNetworkNamespace()
    const execCommand = useNamespace ? UNSHARE_COMMAND : command
    const execArgs = useNamespace ? UNSHARE_NET_ARGS.concat(command, args) : Array.from(args)
    return execFileSync(execCommand, execArgs, {
      cwd,
      env: offlineEnv,
      encoding: "utf8",
      stdio: options.stdio ?? "pipe",
      timeout: options.timeout,
    })
  }
  const context: OfflineRawRebuildContext = {
    family: params.family,
    hydratedRoot: params.hydratedRoot,
    packageRoot: join(params.hydratedRoot, "packages", params.family),
    runtimeDir: params.runtimeDir,
    wafflifyArchivePath: params.wafflifyArchivePath,
    sysroots: params.sysroots,
    ...(params.upstreamArchiveDir ? { upstreamArchiveDir: params.upstreamArchiveDir } : {}),
    upstreamArchives: params.upstreamArchives,
    outputDir: params.outputDir,
    scratchDir: params.scratchDir,
    programs,
    env: offlineEnv,
    runOfflineCommand,
  }

  const rebuiltRoutes = await runWithOfflineGuards(params.hydratedRoot, patch, () =>
    params.rebuildRaw(context),
  )
  assert.equal(
    rebuiltRoutes.length,
    params.admittedPrograms.length,
    `Offline raw rebuild for ${params.family} returned ${rebuiltRoutes.length} routes, expected ${params.admittedPrograms.length}`,
  )

  assertUnchangedDirectoryRoot(params.outputDir, expectedOutputRoot, `${params.family} outputDir`)
  assertUnchangedDirectoryRoot(
    params.hydratedRoot,
    expectedHydratedRoot,
    `${params.family} hydratedRoot`,
  )
  const allowedRoots = [expectedOutputRoot, expectedHydratedRoot]
  const rawWasmPathByProgram = new Map<string, string>()
  const rebuiltRawPrograms: RebuiltRawArtifactSummary[] = []

  for (const targetEntry of programs) {
    const label = `${params.family}/${targetEntry.programId}`
    const expectedRoute = resolveRawRouteForProgram(
      params.family,
      targetEntry.programId,
      targetEntry.target,
      params.expectedRawRoutes,
    )
    const rebuiltRoute = resolveRawRouteForProgram(
      params.family,
      targetEntry.programId,
      targetEntry.target,
      rebuiltRoutes,
    )
    const realRebuiltPath = assertContainedRebuiltWasm(rebuiltRoute.wasmPath, allowedRoots, label)
    const rebuiltBytes = readFileSync(realRebuiltPath)
    const verified = verifyRebuiltRawBytes(rebuiltBytes, expectedRoute, label)
    rawWasmPathByProgram.set(targetEntry.programId, realRebuiltPath)
    rebuiltRawPrograms.push({
      programId: targetEntry.programId,
      routeId: rebuiltRoute.routeId,
      target: targetEntry.target,
      bytes: verified.bytes,
      sha256: verified.sha256,
    })
  }

  return { rawWasmPathByProgram, rebuiltRawPrograms, offlineEnv }
}
