import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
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
} as const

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
}): Readonly<Record<string, string | undefined>> {
  const patch: Record<string, string | undefined> = {
    [OFFLINE_ENV_KEYS.WAFFLE_OFFLINE]: OFFLINE_REBUILD_ENV_VALUES.WAFFLE_OFFLINE,
    [OFFLINE_ENV_KEYS.CARGO_NET_OFFLINE]: OFFLINE_REBUILD_ENV_VALUES.CARGO_NET_OFFLINE,
    [OFFLINE_ENV_KEYS.NPM_CONFIG_OFFLINE]: OFFLINE_REBUILD_ENV_VALUES.NPM_CONFIG_OFFLINE,
    [OFFLINE_ENV_KEYS.TMPDIR]: params.tmpDir,
    [OFFLINE_ENV_KEYS.UPSTREAM_ARCHIVE_DIR]: params.upstreamArchiveDir,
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
  params: { readonly tmpDir: string; readonly upstreamArchiveDir?: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = stripTokens(baseEnv)
  const patch = offlineEnvPatch(params)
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
  patch: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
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
  try {
    return await fn()
  } finally {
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

function resolveExpectedRawDigest(
  expectedRoute: RawRouteInput,
  label: string,
): { readonly bytes?: number; readonly sha256: string } {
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
    bytes: checkoutBytes.byteLength,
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

  const patch = offlineEnvPatch({
    tmpDir: params.scratchDir,
    upstreamArchiveDir: params.upstreamArchiveDir,
  })
  const offlineEnv = buildOfflineRebuildEnv(process.env, {
    tmpDir: params.scratchDir,
    upstreamArchiveDir: params.upstreamArchiveDir,
  })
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
  }

  const rebuiltRoutes = await runWithOfflineGuards(patch, () => params.rebuildRaw(context))
  assert.equal(
    rebuiltRoutes.length,
    params.admittedPrograms.length,
    `Offline raw rebuild for ${params.family} returned ${rebuiltRoutes.length} routes, expected ${params.admittedPrograms.length}`,
  )

  const allowedRoots = [realpathSync(params.outputDir), realpathSync(params.hydratedRoot)]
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
