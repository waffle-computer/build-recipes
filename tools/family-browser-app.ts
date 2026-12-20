import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { createPythonPayload } from "../packages/python/src/python-payload.ts"
import type { PythonStdlib } from "../packages/python/src/stdlib-tar.ts"
import { acceptanceCasesForFamilies, type FamilyAcceptanceSession } from "./family-acceptance.ts"
import { errorText } from "./browser/error-text.ts"
import { FamilyBrowserRoute } from "./browser/family-browser-routes.ts"
import {
  executeBrowserQualificationManifest,
  type BrowserBorrowedStdlibMember,
  type BrowserFamilyDescriptor,
  type BrowserHelper,
  type BrowserPayloadDescriptor,
  type BrowserProgramDescriptor,
  type BrowserPythonStdlibDescriptor,
  type BrowserQualificationManifest,
  type PythonScopeHooks,
} from "./browser/family-browser-scopes.ts"
import { DnsWorld, pageDnsTransport } from "./network-fixtures/dns-world.ts"
import { pageTransport, UdpEgressWorld } from "./network-fixtures/udp-egress-world.ts"
import {
  hydrateMountedPayloads,
  parseDeterministicPayloadTar,
  type MountedPayloadFiles,
} from "./payloads/browser-payload.ts"
import type { PythonStdlibDescriptor } from "./payloads/python-descriptor.ts"
import { FAMILY } from "./release-schema.ts"

export type {
  BrowserBorrowedStdlibMember,
  BrowserFamilyDescriptor,
  BrowserPayloadDescriptor,
  BrowserProgramDescriptor,
  BrowserPythonStdlibDescriptor,
  BrowserQualificationManifest,
}

const OWNED_PYTHON_PROBE_PATH = "/Lib/os.py"
const PYTHON_WASM_ROUTE = "/dist/python/python.wasm"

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

function verifyPythonFetchCounts(
  observedAssetPaths: readonly string[],
  pythonStdlib: BrowserPythonStdlibDescriptor,
): void {
  const archiveFetches = observedAssetPaths.filter((entry) => entry === pythonStdlib.url)
  if (archiveFetches.length !== 1) {
    throw new Error(
      `Expected exactly 1 lazy fetch of ${pythonStdlib.url}, observed ${archiveFetches.length}`,
    )
  }
  const wasmFetches = observedAssetPaths.filter((entry) => entry === PYTHON_WASM_ROUTE)
  if (wasmFetches.length !== 1) {
    throw new Error(
      `Expected exactly 1 lazy fetch of ${PYTHON_WASM_ROUTE}, observed ${wasmFetches.length}`,
    )
  }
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

async function setupBrowserPython(
  runtime: Runtime,
  pythonStdlib: BrowserPythonStdlibDescriptor,
): Promise<PythonScopeHooks> {
  const pythonPayload = createPythonPayload(runtime, toPythonStdlib(pythonStdlib.descriptor), {
    archiveUrl: new URL(pythonStdlib.url, location.href),
  })
  const dns = new DnsWorld(pageDnsTransport())
  const udp = new UdpEgressWorld(pageTransport())
  try {
    await udp.start()
  } catch (error) {
    udp.dispose()
    dns.dispose()
    await pythonPayload.dispose().catch(() => {})
    throw error
  }
  return {
    network: { dns, udp, tag: FAMILY.PYTHON },
    wrapProgramLoader: (loadDirect) => () => pythonPayload.load(loadDirect),
    beforeCases: (session) => seedBorrowedPythonMember(session, pythonStdlib.borrowedMember),
    afterCases: (observedAssetPaths) => verifyPythonFetchCounts(observedAssetPaths, pythonStdlib),
    verifyDisposal: (targetRuntime) =>
      verifyPythonDisposalCleanup(targetRuntime, pythonPayload, pythonStdlib.borrowedMember),
    dispose: async () => {
      await pythonPayload.dispose().catch(() => {})
      udp.dispose()
      dns.dispose()
    },
  }
}

async function gunzipPayloadBounded(
  compressed: Uint8Array,
  expectedTarBytes: number,
  label: string,
): Promise<Uint8Array> {
  const stream = new DecompressionStream("gzip")
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  const copy = new Uint8Array(compressed.byteLength)
  copy.set(compressed)
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch(() => {})
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > expectedTarBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`${label}: decompressed tar exceeds declared ${expectedTarBytes} bytes`)
      }
      chunks.push(part.value)
    }
    await writePromise
  } finally {
    reader.releaseLock()
    writer.releaseLock()
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

async function fetchVerifiedPayloadArchive(
  payload: BrowserPayloadDescriptor,
): Promise<MountedPayloadFiles> {
  const response = await fetch(payload.url)
  if (!response.ok) {
    throw new Error(`Failed to fetch payload ${payload.url}: HTTP ${response.status}`)
  }
  const compressed = new Uint8Array(await response.arrayBuffer())
  if (compressed.byteLength !== payload.descriptor.compressedBytes) {
    throw new Error(
      `Payload byte length mismatch for ${payload.filename}: ${compressed.byteLength} !== ${payload.descriptor.compressedBytes}`,
    )
  }
  const actualSha = await sha256HexBrowser(compressed)
  if (actualSha !== payload.descriptor.compressedSha256) {
    throw new Error(
      `Payload SHA-256 mismatch for ${payload.filename}: ${actualSha} !== ${payload.descriptor.compressedSha256}`,
    )
  }
  const tarBytes = await gunzipPayloadBounded(
    compressed,
    payload.descriptor.tarBytes,
    payload.filename,
  )
  const files = parseDeterministicPayloadTar(tarBytes, payload.descriptor, payload.filename)
  return { label: payload.filename, mountPath: payload.mountPath, files }
}

async function hydrateBrowserPayloads(
  runtime: Runtime,
  payloads: readonly BrowserPayloadDescriptor[],
): Promise<void> {
  const mounted = await Promise.all(payloads.map(fetchVerifiedPayloadArchive))
  await hydrateMountedPayloads(runtime.filesystem, mounted)
}

function createBrowserRuntime(): Runtime {
  return createRuntime({
    workers: {
      fs: new URL(FamilyBrowserRoute.FS_WORKER, location.href),
      preview1: new URL(FamilyBrowserRoute.PREVIEW1_WORKER, location.href),
      notification: new URL(FamilyBrowserRoute.NOTIFICATION_WORKER, location.href),
      processOwner: new URL(FamilyBrowserRoute.PROCESS_OWNER_WORKER, location.href),
    },
    filesystem: { storage: "memory" },
    observeOperations: true,
  })
}

async function main(): Promise<void> {
  const observer = installAssetFetchObserver()
  let disposed = false
  try {
    const manifestResponse = await fetch(FamilyBrowserRoute.MANIFEST)
    if (!manifestResponse.ok) {
      throw new Error(
        `Failed to fetch ${FamilyBrowserRoute.MANIFEST}: HTTP ${manifestResponse.status}`,
      )
    }
    const manifest = (await manifestResponse.json()) as BrowserQualificationManifest
    const families = manifest.families.map((entry) => entry.family)
    const cases = acceptanceCasesForFamilies(families)
    const outcome = await executeBrowserQualificationManifest({
      manifest,
      cases,
      workerUrl: new URL(FamilyBrowserRoute.PREVIEW1_WORKER, location.href),
      createRuntime: createBrowserRuntime,
      fetchWasm: fetchVerifiedWasm,
      observedAssetPaths: observer.observedAssetPaths,
      setupPython: setupBrowserPython,
      hydratePayloads: hydrateBrowserPayloads,
    })
    disposed = outcome.disposed
    document.body.textContent = JSON.stringify({
      ok: true,
      families,
      completed: outcome.completed,
      fetchedPrograms: outcome.fetchedPrograms,
      observedAssetFetches: observer.observedAssetPaths,
    })
  } catch (error) {
    disposed = false
    document.body.textContent = JSON.stringify({
      ok: false,
      error: errorText(error),
    })
  } finally {
    document.body.dataset.disposed = String(disposed)
    document.body.dataset.done = "true"
    observer.restore()
  }
}

await main()
