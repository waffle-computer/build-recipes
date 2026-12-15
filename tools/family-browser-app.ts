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
import { FAMILY, type CanonicalFamily, type PythonStdlibDescriptor } from "./release-schema.ts"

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

type BrowserHelper = Omit<BrowserProgramDescriptor, "prepared">

export interface BrowserBorrowedStdlibMember {
  readonly path: string
  readonly contentBase64: string
}

export interface BrowserPythonStdlibDescriptor {
  readonly url: string
  readonly descriptor: PythonStdlibDescriptor
  readonly borrowedMember: BrowserBorrowedStdlibMember
}

export interface BrowserFamilyDescriptor {
  readonly family: CanonicalFamily
  readonly programs: readonly BrowserProgramDescriptor[]
  readonly helpers: readonly BrowserHelper[]
  readonly pythonStdlib?: BrowserPythonStdlibDescriptor
}

export interface BrowserQualificationManifest {
  readonly families: readonly BrowserFamilyDescriptor[]
}

const OWNED_PYTHON_PROBE_PATH = "/Lib/os.py"

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function extractFetchUrlString(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

function installAssetFetchObserver(): {
  readonly observedAssetPaths: string[]
  readonly restore: () => void
} {
  const observedAssetPaths: string[] = []
  const originalFetch = globalThis.fetch.bind(globalThis)
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = new URL(extractFetchUrlString(input), location.href)
    if (parsed.pathname.startsWith("/dist/") || parsed.pathname.startsWith("/evidence/")) {
      observedAssetPaths.push(parsed.pathname)
    }
    return originalFetch(input, init)
  }) as typeof fetch
  return {
    observedAssetPaths,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

async function sha256HexBrowser(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest("SHA-256", copy)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

async function fetchVerifiedWasm(program: BrowserHelper): Promise<Uint8Array> {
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
  readonly pythonStdlib?: BrowserPythonStdlibDescriptor
}

function createProgramSourceLoader(
  family: CanonicalFamily,
  program: BrowserProgramDescriptor,
  fetchedIds: string[],
  pythonPayload: ReturnType<typeof createPythonPayload> | undefined,
): () => Promise<Uint8Array> {
  const loadDirect = () => {
    fetchedIds.push(program.id)
    return fetchVerifiedWasm(program)
  }
  if (family === FAMILY.PYTHON && pythonPayload) {
    return () => pythonPayload.load(loadDirect)
  }
  return loadDirect
}

function buildProgramEntry(
  family: CanonicalFamily,
  program: BrowserProgramDescriptor,
  fetchedIds: string[],
  pythonPayload: ReturnType<typeof createPythonPayload> | undefined,
) {
  return {
    path: program.path,
    aliases: Array.from(program.aliases),
    ...(program.argv0 ? { argv0: program.argv0 } : {}),
    prepared: program.prepared,
    source: createProgramSourceLoader(family, program, fetchedIds, pythonPayload),
  }
}

function buildLazyProgramPackages(
  runtime: Runtime,
  manifest: BrowserQualificationManifest,
  fetchedIds: string[],
): LazyBuildResult {
  let pythonPayload: ReturnType<typeof createPythonPayload> | undefined
  let pythonStdlib: BrowserPythonStdlibDescriptor | undefined
  const packages: ProgramPackage[] = manifest.families.map((family) => {
    if (family.family === FAMILY.PYTHON && family.pythonStdlib) {
      pythonStdlib = family.pythonStdlib
      pythonPayload = createPythonPayload(runtime, toPythonStdlib(family.pythonStdlib.descriptor), {
        archiveUrl: new URL(family.pythonStdlib.url, location.href),
      })
    }
    return defineProgramPackage({
      name: family.family,
      programs: family.programs.map((program) =>
        buildProgramEntry(family.family, program, fetchedIds, pythonPayload),
      ),
    })
  })
  for (const family of manifest.families) {
    if (!family.helpers.length) continue
    packages.push(
      defineProgramPackage({
        name: `${family.family}-fixtures`,
        programs: family.helpers.map((helper) => ({
          path: helper.path,
          aliases: helper.aliases,
          source: () => fetchVerifiedWasm(helper),
        })),
      }),
    )
  }
  return {
    packages,
    ...(pythonPayload ? { pythonPayload } : {}),
    ...(pythonStdlib ? { pythonStdlib } : {}),
  }
}

async function seedBorrowedPythonMember(
  session: FamilyAcceptanceSession,
  borrowed: BrowserBorrowedStdlibMember,
): Promise<void> {
  const existingOwned = await session.filesystem.lookup(OWNED_PYTHON_PROBE_PATH)
  if (existingOwned !== undefined) {
    throw new Error("Python stdlib was hydrated before first execution")
  }
  const existingBorrowed = await session.filesystem.lookup(borrowed.path)
  if (existingBorrowed !== undefined) {
    throw new Error(`Python stdlib member ${borrowed.path} already existed before seeding`)
  }
  const parent = borrowed.path.slice(0, borrowed.path.lastIndexOf("/"))
  if (parent.length > 0) await session.filesystem.mkdirp(parent)
  await session.filesystem.writeFile(borrowed.path, decodeBase64(borrowed.contentBase64))
}

async function runVerifiedLazyCases(
  session: FamilyAcceptanceSession,
  cases: readonly FamilyAcceptanceCase[],
  fetchedIds: readonly string[],
  observedAssetPaths: readonly string[],
  pythonStdlib: BrowserPythonStdlibDescriptor | undefined,
): Promise<readonly string[]> {
  if (fetchedIds.length !== 0 || observedAssetPaths.length !== 0) {
    throw new Error(
      `Lazy program install unexpectedly fetched assets: programs=${fetchedIds.join(",")} urls=${observedAssetPaths.join(",")}`,
    )
  }
  if (pythonStdlib) {
    await seedBorrowedPythonMember(session, pythonStdlib.borrowedMember)
  }
  const completed = await runCases(session, cases)
  if (pythonStdlib) {
    const archiveFetches = observedAssetPaths.filter((entry) => entry === pythonStdlib.url)
    if (archiveFetches.length !== 1) {
      throw new Error(
        `Expected exactly 1 lazy fetch of ${pythonStdlib.url}, observed ${archiveFetches.length}`,
      )
    }
    const wasmFetches = observedAssetPaths.filter((entry) => entry === "/dist/python/python.wasm")
    if (wasmFetches.length !== 1) {
      throw new Error(
        `Expected exactly 1 lazy fetch of /dist/python/python.wasm, observed ${wasmFetches.length}`,
      )
    }
  }
  return completed
}

async function verifyPythonDisposalCleanup(
  runtime: Runtime,
  pythonPayload: ReturnType<typeof createPythonPayload>,
  borrowed: BrowserBorrowedStdlibMember,
): Promise<void> {
  const presentBeforeDispose = await runtime.filesystem.lookup(OWNED_PYTHON_PROBE_PATH)
  if (presentBeforeDispose === undefined) {
    throw new Error(
      `Owned stdlib file ${OWNED_PYTHON_PROBE_PATH} was missing before Python payload disposal`,
    )
  }
  const expectedBorrowedBytes = decodeBase64(borrowed.contentBase64)
  await pythonPayload.dispose()
  const removed = await runtime.filesystem.lookup(OWNED_PYTHON_PROBE_PATH)
  if (removed !== undefined) {
    throw new Error(
      `Python payload disposal did not remove owned stdlib file ${OWNED_PYTHON_PROBE_PATH}`,
    )
  }
  const keptBytes = await runtime.filesystem.readFile(borrowed.path)
  if (!keptBytes || !bytesEqual(keptBytes, expectedBorrowedBytes)) {
    throw new Error(
      `Borrowed stdlib member ${borrowed.path} did not survive Python disposal intact`,
    )
  }
}

async function main(): Promise<void> {
  const observer = installAssetFetchObserver()
  try {
    const manifestResponse = await fetch(FamilyBrowserRoute.MANIFEST)
    if (!manifestResponse.ok) {
      throw new Error(
        `Failed to fetch ${FamilyBrowserRoute.MANIFEST}: HTTP ${manifestResponse.status}`,
      )
    }
    const manifest = (await manifestResponse.json()) as BrowserQualificationManifest
    const families = manifest.families.map((entry) => entry.family)
    const hasPython = families.includes(FAMILY.PYTHON)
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
      pythonNetwork = { dns, udp, tag: FAMILY.PYTHON }
    }

    const { packages, pythonPayload, pythonStdlib } = buildLazyProgramPackages(
      runtime,
      manifest,
      fetchedIds,
    )
    try {
      const completed = await withProgramAcceptance(
        {
          runtime,
          workerUrl: new URL(FamilyBrowserRoute.PREVIEW1_WORKER, location.href),
          packages,
          ...(pythonNetwork ? { pythonNetwork } : {}),
        },
        (session) =>
          runVerifiedLazyCases(
            session,
            cases,
            fetchedIds,
            observer.observedAssetPaths,
            pythonStdlib,
          ),
      )
      if (pythonPayload && pythonStdlib) {
        await verifyPythonDisposalCleanup(runtime, pythonPayload, pythonStdlib.borrowedMember)
      }
      document.body.textContent = JSON.stringify({
        ok: true,
        families,
        completed,
        fetchedPrograms: fetchedIds,
        observedAssetFetches: observer.observedAssetPaths,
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
  } finally {
    observer.restore()
  }
}

await main()
