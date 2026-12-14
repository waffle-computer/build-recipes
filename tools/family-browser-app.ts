import { createRuntime } from "@waffle-os/runtime"
import {
  defineProgramPackage,
  type PreparedReceipt,
  type ProgramPackage,
} from "@waffle-os/runtime/programs"
import {
  acceptanceCasesForFamilies,
  runCases,
  withProgramAcceptance,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
} from "./family-acceptance.ts"
import { FamilyBrowserRoute } from "./family-browser-routes.ts"
import type { CanonicalFamily } from "./release-schema.ts"

export interface BrowserProgramDescriptor {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly argv0?: string
  readonly url: string
  readonly bytes: number
  readonly sha256: string
  readonly prepared: PreparedReceipt
}

export interface BrowserFamilyDescriptor {
  readonly family: CanonicalFamily
  readonly programs: readonly BrowserProgramDescriptor[]
}

export interface BrowserQualificationManifest {
  readonly families: readonly BrowserFamilyDescriptor[]
}

async function sha256HexBrowser(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest("SHA-256", copy)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

async function fetchVerifiedWasm(program: BrowserProgramDescriptor): Promise<Uint8Array> {
  const response = await fetch(program.url)
  if (!response.ok) {
    throw new Error(`Failed to fetch ${program.url}: HTTP ${response.status}`)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength !== program.bytes) {
    throw new Error(
      `Verified byte length mismatch for ${program.id}: ${bytes.byteLength} !== ${program.bytes}`,
    )
  }
  const actualSha = await sha256HexBrowser(bytes)
  if (actualSha !== program.sha256) {
    throw new Error(
      `Verified SHA-256 mismatch for ${program.id}: ${actualSha} !== ${program.sha256}`,
    )
  }
  return bytes
}

function buildLazyProgramPackages(
  manifest: BrowserQualificationManifest,
  fetchedIds: string[],
): ProgramPackage[] {
  return manifest.families.map((family) =>
    defineProgramPackage({
      name: family.family,
      programs: family.programs.map((program) => ({
        path: program.path,
        aliases: Array.from(program.aliases),
        ...(program.argv0 ? { argv0: program.argv0 } : {}),
        prepared: program.prepared,
        source: async () => {
          fetchedIds.push(program.id)
          return fetchVerifiedWasm(program)
        },
      })),
    }),
  )
}

async function runVerifiedLazyCases(
  session: FamilyAcceptanceSession,
  cases: readonly FamilyAcceptanceCase[],
  fetchedIds: readonly string[],
): Promise<readonly string[]> {
  if (fetchedIds.length !== 0) {
    throw new Error(`Lazy program install unexpectedly fetched payloads: ${fetchedIds.join(", ")}`)
  }
  return runCases(session, cases)
}

async function main(): Promise<void> {
  const manifestResponse = await fetch(FamilyBrowserRoute.MANIFEST)
  if (!manifestResponse.ok) {
    throw new Error(
      `Failed to fetch ${FamilyBrowserRoute.MANIFEST}: HTTP ${manifestResponse.status}`,
    )
  }
  const manifest = (await manifestResponse.json()) as BrowserQualificationManifest
  const fetchedIds: string[] = []
  const packages = buildLazyProgramPackages(manifest, fetchedIds)
  const families = manifest.families.map((entry) => entry.family)
  const cases = acceptanceCasesForFamilies(families)

  const runtime = createRuntime({
    workers: {
      fs: new URL(FamilyBrowserRoute.FS_WORKER, location.href),
      preview1: new URL(FamilyBrowserRoute.PREVIEW1_WORKER, location.href),
      notification: new URL(FamilyBrowserRoute.NOTIFICATION_WORKER, location.href),
      processOwner: new URL(FamilyBrowserRoute.PROCESS_OWNER_WORKER, location.href),
    },
    filesystem: { storage: "memory" },
    observeOperations: true,
  })
  try {
    const completed = await withProgramAcceptance(
      {
        runtime,
        workerUrl: new URL(FamilyBrowserRoute.PREVIEW1_WORKER, location.href),
        packages,
      },
      (session) => runVerifiedLazyCases(session, cases, fetchedIds),
    )
    document.body.textContent = JSON.stringify({
      ok: true,
      families,
      completed,
      fetchedPrograms: fetchedIds,
    })
  } catch (error) {
    document.body.textContent = JSON.stringify({
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    })
  } finally {
    await runtime.dispose()
    document.body.dataset.done = "true"
    document.body.dataset.disposed = String(runtime.disposed)
  }
}

await main()
