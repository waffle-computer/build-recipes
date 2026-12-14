import { createRuntime, type Runtime } from "@waffle-os/runtime"
import {
  defineProgramPackage,
  type PreparedReceipt,
  type ProgramPackage,
} from "@waffle-os/runtime/programs"
import { createPythonPayload } from "../packages/python/src/python-payload.ts"
import type { PythonStdlib } from "../packages/python/src/stdlib-tar.ts"
import {
  acceptanceCasesForFamilies,
  runCases,
  withProgramAcceptance,
  type FamilyAcceptanceCase,
  type FamilyAcceptanceSession,
  type PythonBrowserNetworkContext,
} from "./family-acceptance.ts"
import { FamilyBrowserRoute } from "./family-browser-routes.ts"
import { DnsWorld, pageDnsTransport } from "./network-fixtures/dns-world.ts"
import { pageTransport, UdpEgressWorld } from "./network-fixtures/udp-egress-world.ts"
import type { CanonicalFamily, PythonStdlibDescriptor } from "./release-schema.ts"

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

export interface BrowserPythonStdlibDescriptor {
  readonly url: string
  readonly descriptor: PythonStdlibDescriptor
}

export interface BrowserFamilyDescriptor {
  readonly family: CanonicalFamily
  readonly programs: readonly BrowserProgramDescriptor[]
  readonly pythonStdlib?: BrowserPythonStdlibDescriptor
}

export interface BrowserQualificationManifest {
  readonly families: readonly BrowserFamilyDescriptor[]
}

const BORROWED_PYTHON_MARKER = "/Lib/waffle-borrowed-sentinel.txt"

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

function toPythonStdlib(descriptor: PythonStdlibDescriptor): PythonStdlib {
  return {
    cpython: descriptor.revision,
    argv0: descriptor.argv0,
    sha256: descriptor.compressedSha256,
    compressedBytes: descriptor.compressedBytes,
    tarBytes: descriptor.tarBytes,
    payloadFiles: descriptor.payloadCount,
    payloadBytes: descriptor.payloadBytes,
  }
}

interface LazyBuildResult {
  readonly packages: ProgramPackage[]
  readonly pythonPayload?: ReturnType<typeof createPythonPayload>
}

function buildLazyProgramPackages(
  runtime: Runtime,
  manifest: BrowserQualificationManifest,
  fetchedIds: string[],
): LazyBuildResult {
  let pythonPayload: ReturnType<typeof createPythonPayload> | undefined
  const packages = manifest.families.map((family) => {
    if (family.family === "python" && family.pythonStdlib) {
      pythonPayload = createPythonPayload(runtime, toPythonStdlib(family.pythonStdlib.descriptor), {
        archiveUrl: new URL(family.pythonStdlib.url, location.href),
      })
    }
    return defineProgramPackage({
      name: family.family,
      programs: family.programs.map((program) => ({
        path: program.path,
        aliases: Array.from(program.aliases),
        ...(program.argv0 ? { argv0: program.argv0 } : {}),
        prepared: program.prepared,
        source: async () => {
          if (family.family === "python" && pythonPayload) {
            return pythonPayload.load(async () => {
              fetchedIds.push(program.id)
              return fetchVerifiedWasm(program)
            })
          }
          fetchedIds.push(program.id)
          return fetchVerifiedWasm(program)
        },
      })),
    })
  })
  return { packages, ...(pythonPayload ? { pythonPayload } : {}) }
}

async function runVerifiedLazyCases(
  session: FamilyAcceptanceSession,
  cases: readonly FamilyAcceptanceCase[],
  fetchedIds: readonly string[],
  hasPython: boolean,
): Promise<readonly string[]> {
  if (fetchedIds.length !== 0) {
    throw new Error(`Lazy program install unexpectedly fetched payloads: ${fetchedIds.join(", ")}`)
  }
  if (hasPython) {
    const existing = await session.filesystem.lookup("/Lib/os.py")
    if (existing !== undefined) {
      throw new Error("Python stdlib was hydrated before first execution")
    }
    await session.filesystem.mkdirp("/Lib")
    await session.filesystem.writeFile(BORROWED_PYTHON_MARKER, "borrowed-keep\n")
  }
  return runCases(session, cases)
}

async function verifyPythonDisposalCleanup(
  runtime: Runtime,
  pythonPayload: ReturnType<typeof createPythonPayload>,
): Promise<void> {
  await pythonPayload.dispose()
  const removed = await runtime.filesystem.lookup("/Lib/os.py")
  if (removed !== undefined) {
    throw new Error("Python payload disposal did not remove owned stdlib file /Lib/os.py")
  }
  const keptBytes = await runtime.filesystem.readFile(BORROWED_PYTHON_MARKER)
  const keptText = new TextDecoder().decode(keptBytes)
  if (keptText !== "borrowed-keep\n") {
    throw new Error(`Borrowed file did not survive Python disposal: ${JSON.stringify(keptText)}`)
  }
}

async function main(): Promise<void> {
  const manifestResponse = await fetch(FamilyBrowserRoute.MANIFEST)
  if (!manifestResponse.ok) {
    throw new Error(
      `Failed to fetch ${FamilyBrowserRoute.MANIFEST}: HTTP ${manifestResponse.status}`,
    )
  }
  const manifest = (await manifestResponse.json()) as BrowserQualificationManifest
  const families = manifest.families.map((entry) => entry.family)
  const hasPython = families.includes("python")
  const cases = acceptanceCasesForFamilies(families)
  const fetchedIds: string[] = []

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

  let pythonNetwork: PythonBrowserNetworkContext | undefined
  if (hasPython) {
    const dns = new DnsWorld(pageDnsTransport())
    const udp = new UdpEgressWorld(pageTransport())
    await udp.start()
    pythonNetwork = { dns, udp, tag: "python" }
  }

  const { packages, pythonPayload } = buildLazyProgramPackages(runtime, manifest, fetchedIds)
  try {
    const completed = await withProgramAcceptance(
      {
        runtime,
        workerUrl: new URL(FamilyBrowserRoute.PREVIEW1_WORKER, location.href),
        packages,
        ...(pythonNetwork ? { pythonNetwork } : {}),
      },
      (session) => runVerifiedLazyCases(session, cases, fetchedIds, hasPython),
    )
    if (pythonPayload) {
      await verifyPythonDisposalCleanup(runtime, pythonPayload)
    }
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
    await pythonPayload?.dispose().catch(() => {})
    pythonNetwork?.udp.dispose()
    pythonNetwork?.dns.dispose()
    await runtime.dispose()
    document.body.dataset.done = "true"
    document.body.dataset.disposed = String(runtime.disposed)
  }
}

await main()
