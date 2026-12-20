import {
  hydrateMountedPayloads,
  parseDeterministicPayloadTar,
  type MountedPayloadFiles,
  type PayloadMountFilesystem,
} from "../tools/payloads/browser-payload.ts"
import {
  CATALOG_MAX_BYTES,
  MEDIA_TYPES,
  RELEASE_SCHEMA_VERSION,
  type ProgramReleaseCatalog,
  type ReleaseArtifact,
  type ReleasePayload,
} from "../tools/release-schema.ts"

export const CONSUMER_TRANSPORT = {
  RAW: "raw",
  GZIP: "gzip",
} as const

export type ConsumerTransport = (typeof CONSUMER_TRANSPORT)[keyof typeof CONSUMER_TRANSPORT]

export const INTEGRITY_ERROR_PREFIX = "INTEGRITY_MISMATCH:"
export const ENCODED_SHA256_MISMATCH_PREFIX = "INTEGRITY_MISMATCH: Encoded SHA-256 mismatch:"
export const HTTP_ERROR_PREFIX = "HTTP_ERROR:"

const EXIT_KIND_START_FAILED = "start-failed"
const textDecoder = new TextDecoder()

export interface CorruptProbeVerdict {
  readonly rejected: boolean
  readonly message: string
}

export interface ProbeRuntimeLike {
  readonly run: (
    path: string,
    argv: readonly string[],
    options: { readonly deadlineMs: number },
  ) => Promise<{ readonly exit?: { readonly kind?: string } }>
}

export async function sha256HexWeb(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest("SHA-256", copy)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

async function cancelReaderQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel()
  } catch {
    // Best-effort cancellation on overflow before throwing the integrity error.
  }
}

async function drainBoundedReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  overflowMessage: string,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    const chunk = part.value
    if (total + chunk.byteLength > maxBytes) {
      await cancelReaderQuietly(reader)
      throw new Error(overflowMessage)
    }
    chunks.push(chunk)
    total += chunk.byteLength
  }
  return concatChunks(chunks, total)
}

/**
 * Stream a Response body up to `maxBytes`, cancelling the underlying reader immediately on
 * overflow rather than buffering an unbounded payload to EOF.
 */
export async function readResponseBytesBounded(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`Invalid maxBytes for ${label}`)
  }
  if (!response.body) {
    throw new Error(`${INTEGRITY_ERROR_PREFIX} ${label} missing readable body`)
  }
  const reader = response.body.getReader()
  try {
    return await drainBoundedReader(
      reader,
      maxBytes,
      `${INTEGRITY_ERROR_PREFIX} ${label} exceeds byte limit ${maxBytes}`,
    )
  } finally {
    reader.releaseLock()
  }
}

/**
 * Decompress a gzip companion stream while bounding decoded output to `maxBytes`.
 */
export async function gunzipBounded(encoded: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("Invalid maxBytes for gzip decompression")
  }
  const stream = new DecompressionStream("gzip")
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  const copy = new Uint8Array(encoded.byteLength)
  copy.set(encoded)
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch(() => {})
  try {
    const output = await drainBoundedReader(
      reader,
      maxBytes,
      `${INTEGRITY_ERROR_PREFIX} Decompressed wasm exceeds declared raw byte length`,
    )
    await writePromise
    return output
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(INTEGRITY_ERROR_PREFIX)) throw error
    throw new Error(`${INTEGRITY_ERROR_PREFIX} Gzip decompression failed: ${String(error)}`)
  } finally {
    reader.releaseLock()
    writer.releaseLock()
  }
}

/**
 * Verify a fetched catalog buffer against an independently pinned SHA-256 digest before parsing.
 * Enforces the 16 MiB catalog read bound and schema version.
 */
export async function verifyAndParseCatalogBytes(
  rawBytes: Uint8Array,
  expectedSha256: string,
): Promise<ProgramReleaseCatalog> {
  if (rawBytes.byteLength <= 0 || rawBytes.byteLength > CATALOG_MAX_BYTES) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Catalog byte length ${rawBytes.byteLength} outside (0, ${CATALOG_MAX_BYTES}]`,
    )
  }
  const actualSha = await sha256HexWeb(rawBytes)
  if (actualSha !== expectedSha256) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Catalog SHA-256 mismatch before parse: ${actualSha} !== ${expectedSha256}`,
    )
  }
  const parsed = JSON.parse(textDecoder.decode(rawBytes)) as ProgramReleaseCatalog
  if (parsed.schema !== RELEASE_SCHEMA_VERSION) {
    throw new Error(`Unexpected catalog schema: ${String(parsed.schema)}`)
  }
  return parsed
}

/**
 * Verify fetched payload bytes against catalog artifact metadata before WebAssembly instantiation.
 * Checks encoded byte length and encoded SHA-256 BEFORE any gzip decompression, then checks
 * decoded byte length and decoded SHA-256 for gzip companions.
 */
export async function verifyProgramPayloadBytes(
  fetchedBytes: Uint8Array,
  rawArtifact: Pick<ReleaseArtifact, "bytes" | "sha256">,
  gzipArtifact: Pick<ReleaseArtifact, "bytes" | "sha256"> | undefined,
  transport: ConsumerTransport,
): Promise<Uint8Array> {
  const targetArtifact = transport === CONSUMER_TRANSPORT.GZIP ? gzipArtifact : rawArtifact
  if (!targetArtifact) {
    throw new Error("Missing catalog artifact record for selected transport")
  }
  if (fetchedBytes.byteLength !== targetArtifact.bytes) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Encoded byte length mismatch: ${fetchedBytes.byteLength} !== ${targetArtifact.bytes}`,
    )
  }
  const fetchedSha = await sha256HexWeb(fetchedBytes)
  if (fetchedSha !== targetArtifact.sha256) {
    throw new Error(`${ENCODED_SHA256_MISMATCH_PREFIX} ${fetchedSha} !== ${targetArtifact.sha256}`)
  }
  if (transport === CONSUMER_TRANSPORT.RAW) return fetchedBytes
  const decoded = await gunzipBounded(fetchedBytes, rawArtifact.bytes)
  if (decoded.byteLength !== rawArtifact.bytes) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Decoded byte length mismatch: ${decoded.byteLength} !== ${rawArtifact.bytes}`,
    )
  }
  const decodedSha = await sha256HexWeb(decoded)
  if (decodedSha !== rawArtifact.sha256) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Decoded SHA-256 mismatch: ${decodedSha} !== ${rawArtifact.sha256}`,
    )
  }
  return decoded
}

/**
 * Fetch a program artifact (raw `.wasm` or `.wasm.gz` companion) with bounded streaming reads,
 * strict HTTP 200 status checks, and pre-decompression encoded SHA-256 verification.
 */
export async function fetchVerifiedProgramBytes(
  assetBase: string,
  rawArtifact: Pick<ReleaseArtifact, "filename" | "bytes" | "sha256">,
  gzipArtifact: Pick<ReleaseArtifact, "filename" | "bytes" | "sha256"> | undefined,
  transport: ConsumerTransport,
  fetchedUrls: string[],
  urlOverride?: string,
): Promise<Uint8Array> {
  const targetArtifact = transport === CONSUMER_TRANSPORT.GZIP ? gzipArtifact : rawArtifact
  if (!targetArtifact) {
    throw new Error("Missing catalog artifact record for selected transport")
  }
  const url = urlOverride ?? new URL(targetArtifact.filename, assetBase).href
  if (!urlOverride) fetchedUrls.push(url)
  const response = await fetch(url, { mode: "cors", credentials: "omit" })
  if (response.status !== 200) {
    throw new Error(`${HTTP_ERROR_PREFIX} Payload fetch failed: HTTP ${response.status}`)
  }
  const fetched = await readResponseBytesBounded(
    response,
    targetArtifact.bytes,
    targetArtifact.filename,
  )
  return verifyProgramPayloadBytes(fetched, rawArtifact, gzipArtifact, transport)
}

export interface ResolvedCatalogPayload {
  readonly ownerFamily: string
  readonly payload: ReleasePayload
  readonly artifact: Pick<ReleaseArtifact, "filename" | "bytes" | "sha256" | "mediaType">
}

function resolvePayloadArtifact(
  ownerFamily: string,
  payload: ReleasePayload,
  artifacts: readonly Pick<ReleaseArtifact, "filename" | "bytes" | "sha256" | "mediaType">[],
): ResolvedCatalogPayload {
  const artifact = artifacts.find((entry) => entry.filename === payload.filename)
  if (!artifact) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Family "${ownerFamily}" payload "${payload.name}" references missing artifact "${payload.filename}"`,
    )
  }
  if (artifact.mediaType !== MEDIA_TYPES.gzip) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Payload artifact "${payload.filename}" must have mediaType "${MEDIA_TYPES.gzip}", got "${artifact.mediaType}"`,
    )
  }
  if (
    artifact.bytes !== payload.descriptor.compressedBytes ||
    artifact.sha256 !== payload.descriptor.compressedSha256
  ) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Payload "${ownerFamily}/${payload.name}" descriptor disagrees with artifact "${payload.filename}"`,
    )
  }
  return { ownerFamily, payload, artifact }
}

/**
 * Resolve every payload archive a family needs from a `waffle-program-release/5` catalog:
 * its own `payloads` followed by any cross-family `requires`, deduplicated by `<family>/<payload>`.
 */
export function resolveCatalogPayloads(
  catalog: Pick<ProgramReleaseCatalog, "families">,
  familyName: string,
): readonly ResolvedCatalogPayload[] {
  const byName = new Map(catalog.families.map((entry) => [entry.name as string, entry]))
  const family = byName.get(familyName)
  if (!family) {
    throw new Error(`Selected family missing from catalog: ${familyName}`)
  }
  const resolved: ResolvedCatalogPayload[] = []
  const seen = new Set<string>()
  const addPayload = (ownerName: string, payload: ReleasePayload) => {
    const key = `${ownerName}/${payload.name}`
    if (seen.has(key)) return
    seen.add(key)
    const owner = byName.get(ownerName)
    if (!owner) {
      throw new Error(`Required payload owner family missing from catalog: ${ownerName}`)
    }
    resolved.push(resolvePayloadArtifact(ownerName, payload, owner.artifacts))
  }
  for (const payload of family.payloads ?? []) {
    addPayload(family.name, payload)
  }
  for (const req of family.requires ?? []) {
    const owner = byName.get(req.family)
    if (!owner) {
      throw new Error(
        `Family "${familyName}" requires payload "${req.family}/${req.payload}", but family "${req.family}" is missing from catalog`,
      )
    }
    const payload = (owner.payloads ?? []).find((entry) => entry.name === req.payload)
    if (!payload) {
      throw new Error(
        `Family "${familyName}" requires payload "${req.family}/${req.payload}", which "${req.family}" does not declare`,
      )
    }
    addPayload(owner.name, payload)
  }
  return resolved
}

/**
 * Verify compressed payload bytes against descriptor/artifact SHA-256 BEFORE decompression,
 * gunzip with the declared `tarBytes` bound, and strictly parse the deterministic tar stream.
 */
export async function verifyPayloadArchiveBytes(
  fetchedBytes: Uint8Array,
  payload: ReleasePayload,
  artifact: Pick<ReleaseArtifact, "bytes" | "sha256">,
): Promise<ReadonlyMap<string, Uint8Array>> {
  if (fetchedBytes.byteLength !== artifact.bytes) {
    throw new Error(
      `${INTEGRITY_ERROR_PREFIX} Encoded byte length mismatch for ${payload.filename}: ${fetchedBytes.byteLength} !== ${artifact.bytes}`,
    )
  }
  const actualSha = await sha256HexWeb(fetchedBytes)
  if (actualSha !== artifact.sha256) {
    throw new Error(`${ENCODED_SHA256_MISMATCH_PREFIX} ${actualSha} !== ${artifact.sha256}`)
  }
  const tarBytes = await gunzipBounded(fetchedBytes, payload.descriptor.tarBytes)
  return parseDeterministicPayloadTar(tarBytes, payload.descriptor, payload.filename)
}

/**
 * Fetch, verify, decompress, and parse a declared release payload `.tgz` archive.
 */
export async function fetchVerifiedPayloadFiles(
  assetBase: string,
  payload: ReleasePayload,
  artifact: Pick<ReleaseArtifact, "filename" | "bytes" | "sha256">,
  fetchedUrls: string[],
  urlOverride?: string,
): Promise<ReadonlyMap<string, Uint8Array>> {
  const url = urlOverride ?? new URL(payload.filename, assetBase).href
  if (!urlOverride) fetchedUrls.push(url)
  const response = await fetch(url, { mode: "cors", credentials: "omit" })
  if (response.status !== 200) {
    throw new Error(`${HTTP_ERROR_PREFIX} Payload fetch failed: HTTP ${response.status}`)
  }
  const fetched = await readResponseBytesBounded(response, artifact.bytes, payload.filename)
  return verifyPayloadArchiveBytes(fetched, payload, artifact)
}

/**
 * Hydrate a family's own `payloads` and cross-family `requires` from a verified catalog into the
 * target Waffle runtime filesystem, mounting each archive under its declared `mountPath`.
 */
export async function hydrateCatalogPayloadsForFamily(
  filesystem: PayloadMountFilesystem,
  catalog: Pick<ProgramReleaseCatalog, "assetBase" | "families">,
  familyName: string,
  fetchedUrls: string[],
): Promise<readonly string[]> {
  const resolved = resolveCatalogPayloads(catalog, familyName)
  if (resolved.length === 0) return []
  const assetBase = catalog.assetBase.endsWith("/") ? catalog.assetBase : `${catalog.assetBase}/`
  const mounted: MountedPayloadFiles[] = await Promise.all(
    resolved.map(async ({ ownerFamily, payload, artifact }) => ({
      label: `${ownerFamily}/${payload.name}`,
      mountPath: payload.mountPath,
      files: await fetchVerifiedPayloadFiles(assetBase, payload, artifact, fetchedUrls),
    })),
  )
  return hydrateMountedPayloads(filesystem, mounted)
}

/**
 * Evaluate whether a corrupt-payload probe genuinely failed integrity verification
 * (requiring an HTTP 200 altered-byte mismatch matching `expectedPrefix`, never an HTTP error).
 */
export function evaluateCorruptProbeResult(
  sourceError: string,
  exitKind: string | undefined,
  expectedPrefix: string = ENCODED_SHA256_MISMATCH_PREFIX,
): CorruptProbeVerdict {
  if (exitKind === EXIT_KIND_START_FAILED && sourceError.startsWith(expectedPrefix)) {
    return { rejected: true, message: `${sourceError} (exit: ${exitKind})` }
  }
  return {
    rejected: false,
    message: `Corrupt probe did not fail expected integrity check: sourceError=${sourceError} exit=${String(exitKind)}`,
  }
}

/**
 * Run a registered failure-probe program through the runtime and evaluate its verdict using
 * the shared `evaluateCorruptProbeResult` logic. Unexpected exceptions from `runtime.run`
 * propagate rather than being treated as an integrity rejection.
 */
export async function runCorruptPayloadProbe(
  runtime: ProbeRuntimeLike,
  programPath: string,
  getSourceError: () => string,
  expectedPrefix: string = ENCODED_SHA256_MISMATCH_PREFIX,
): Promise<CorruptProbeVerdict> {
  const badRun = await runtime.run(programPath, [], { deadlineMs: 30_000 })
  return evaluateCorruptProbeResult(getSourceError(), badRun.exit?.kind, expectedPrefix)
}
