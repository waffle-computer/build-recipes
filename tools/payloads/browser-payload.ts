import type { ReleasePayloadDescriptor } from "../release-schema.ts"

const TAR_BLOCK = 512
const TAR_EOF_BLOCKS = 2
const TAR_EOF_BYTES = TAR_BLOCK * TAR_EOF_BLOCKS
const PAX_LIMIT = 4096
const SPACE = 0x20
const TAR_TYPE = { FILE: "0", PAX: "x" } as const
const TAR_HEADER = {
  NAME_END: 100,
  SIZE: 124,
  SIZE_END: 136,
  CHECKSUM: 148,
  TYPE: 156,
  MAGIC: 257,
  VERSION: 263,
  VERSION_END: 265,
  PREFIX: 345,
  PREFIX_END: 500,
} as const

const OCTAL_CHECKSUM = /^[0-7]{6}\0 $/
const OCTAL_SIZE = /^[0-7]{11}\0$/
const USTAR_MAGIC = "ustar\0"
const USTAR_VERSION = "00"

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export interface PayloadTarInventory {
  readonly tarBytes: number
  readonly payloadCount: number
  readonly payloadBytes: number
}

export interface PayloadMountFilesystem {
  readonly mkdirp: (path: string) => Promise<unknown>
  readonly writeFile: (path: string, data: Uint8Array) => Promise<unknown>
}

export interface MountedPayloadFiles {
  readonly label: string
  readonly mountPath: string
  readonly files: ReadonlyMap<string, Uint8Array>
}

function assertSafeRelativeMemberPath(path: string, label: string): string {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    throw new Error(`${label}: unsafe tar member path "${path}"`)
  }
  const segments = path.split("/")
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`${label}: unsafe tar member path "${path}"`)
    }
  }
  return path
}

function assertSafeMountPath(mountPath: string, label: string): string {
  if (mountPath === "/") return mountPath
  if (mountPath.length === 0 || !mountPath.startsWith("/") || mountPath.endsWith("/")) {
    throw new Error(`${label}: invalid mountPath "${mountPath}"`)
  }
  assertSafeRelativeMemberPath(mountPath.slice(1), label)
  return mountPath
}

/** Join a validated payload `mountPath` and relative tar member path into a canonical VFS path. */
export function joinMountPath(mountPath: string, memberPath: string, label = "payload"): string {
  const safeMount = assertSafeMountPath(mountPath, label)
  const safeMember = assertSafeRelativeMemberPath(memberPath, label)
  return safeMount === "/" ? `/${safeMember}` : `${safeMount}/${safeMember}`
}

function isAllZero(bytes: Uint8Array, start = 0, end = bytes.byteLength): boolean {
  for (let index = start; index < end; index += 1) {
    if (bytes[index] !== 0) return false
  }
  return true
}

function readTarField(bytes: Uint8Array, label: string): string {
  const end = bytes.indexOf(0)
  if (end < 0) return utf8Decoder.decode(bytes)
  if (!isAllZero(bytes, end)) {
    throw new Error(`${label}: non-zero tar header field padding`)
  }
  return utf8Decoder.decode(bytes.subarray(0, end))
}

function readHeaderName(header: Uint8Array, label: string): string {
  const name = assertSafeRelativeMemberPath(
    readTarField(header.subarray(0, TAR_HEADER.NAME_END), label),
    label,
  )
  const prefix = readTarField(header.subarray(TAR_HEADER.PREFIX, TAR_HEADER.PREFIX_END), label)
  return prefix.length > 0 ? assertSafeRelativeMemberPath(`${prefix}/${name}`, label) : name
}

function readHeaderSize(header: Uint8Array, label: string): number {
  const magic = utf8Decoder.decode(header.subarray(TAR_HEADER.MAGIC, TAR_HEADER.VERSION))
  const version = utf8Decoder.decode(header.subarray(TAR_HEADER.VERSION, TAR_HEADER.VERSION_END))
  if (magic !== USTAR_MAGIC || version !== USTAR_VERSION) {
    throw new Error(`${label}: invalid ustar magic or version`)
  }
  if (
    !isAllZero(header, TAR_HEADER.TYPE + 1, TAR_HEADER.MAGIC) ||
    !isAllZero(header, TAR_HEADER.VERSION_END, TAR_HEADER.PREFIX) ||
    !isAllZero(header, TAR_HEADER.PREFIX_END, TAR_BLOCK)
  ) {
    throw new Error(`${label}: unexpected tar link or extended header metadata`)
  }
  const sumText = utf8Decoder.decode(header.subarray(TAR_HEADER.CHECKSUM, TAR_HEADER.TYPE))
  let computed = 0
  for (let index = 0; index < TAR_BLOCK; index += 1) {
    const isChecksum = index >= TAR_HEADER.CHECKSUM && index < TAR_HEADER.TYPE
    computed += isChecksum ? SPACE : header[index]!
  }
  if (!OCTAL_CHECKSUM.test(sumText) || Number.parseInt(sumText, 8) !== computed) {
    throw new Error(`${label}: invalid tar header checksum`)
  }
  const sizeText = utf8Decoder.decode(header.subarray(TAR_HEADER.SIZE, TAR_HEADER.SIZE_END))
  if (!OCTAL_SIZE.test(sizeText)) {
    throw new Error(`${label}: invalid tar entry size`)
  }
  return Number.parseInt(sizeText, 8)
}

function parsePaxPath(payload: Uint8Array, label: string): string {
  const record = utf8Decoder.decode(payload)
  const prefix = `${payload.byteLength} path=`
  if (
    !record.startsWith(prefix) ||
    !record.endsWith("\n") ||
    record.indexOf("\n") !== record.length - 1
  ) {
    throw new Error(`${label}: invalid local PAX path record`)
  }
  return assertSafeRelativeMemberPath(record.slice(prefix.length, -1), label)
}

function assertNoFileDirectoryCollisions(paths: ReadonlySet<string>, label: string): void {
  for (const filePath of paths) {
    let slash = filePath.indexOf("/", filePath.startsWith("/") ? 1 : 0)
    while (slash !== -1) {
      const parent = filePath.slice(0, slash)
      if (paths.has(parent)) {
        throw new Error(`${label}: path collision between file "${parent}" and "${filePath}"`)
      }
      slash = filePath.indexOf("/", slash + 1)
    }
  }
}

function assertTarFraming(
  tarBytes: Uint8Array,
  descriptor: PayloadTarInventory,
  label: string,
): void {
  if (
    !Number.isSafeInteger(descriptor.tarBytes) ||
    descriptor.tarBytes < TAR_EOF_BYTES ||
    descriptor.tarBytes % TAR_BLOCK !== 0
  ) {
    throw new Error(`${label}: invalid descriptor.tarBytes (${descriptor.tarBytes})`)
  }
  if (tarBytes.byteLength !== descriptor.tarBytes) {
    throw new Error(
      `${label}: tar byte length ${tarBytes.byteLength} !== descriptor.tarBytes ${descriptor.tarBytes}`,
    )
  }
}

/**
 * Strictly parse a deterministic regular-file-only POSIX ustar/PAX tar stream and verify its
 * exact byte length, entry count, total payload bytes, padding, EOF blocks, and path safety.
 */
export function parseDeterministicPayloadTar(
  tarBytes: Uint8Array,
  descriptor: Pick<ReleasePayloadDescriptor, "tarBytes" | "payloadCount" | "payloadBytes">,
  label: string,
): ReadonlyMap<string, Uint8Array> {
  assertTarFraming(tarBytes, descriptor, label)
  const files = new Map<string, Uint8Array>()
  let offset = 0
  let totalPayloadBytes = 0
  let pendingPaxPath: string | undefined
  let sawEof = false

  while (offset + TAR_BLOCK <= tarBytes.byteLength) {
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK)
    if (isAllZero(header)) {
      if (pendingPaxPath !== undefined) {
        throw new Error(`${label}: unconsumed PAX path before tar EOF`)
      }
      const remaining = tarBytes.byteLength - offset
      if (remaining !== TAR_EOF_BYTES || !isAllZero(tarBytes, offset)) {
        throw new Error(`${label}: invalid tar end-of-archive blocks`)
      }
      sawEof = true
      break
    }
    const size = readHeaderSize(header, label)
    const rawName = readHeaderName(header, label)
    const typeFlag = String.fromCharCode(header[TAR_HEADER.TYPE]!)
    const dataStart = offset + TAR_BLOCK
    const dataEnd = dataStart + size
    const paddedEnd = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    if (paddedEnd > tarBytes.byteLength - TAR_EOF_BYTES) {
      throw new Error(`${label}: truncated tar entry "${rawName}"`)
    }
    if (!isAllZero(tarBytes, dataEnd, paddedEnd)) {
      throw new Error(`${label}: non-zero tar entry padding after "${rawName}"`)
    }
    const data = tarBytes.subarray(dataStart, dataEnd)
    offset = paddedEnd

    if (typeFlag === TAR_TYPE.PAX) {
      if (pendingPaxPath !== undefined || size === 0 || size > PAX_LIMIT) {
        throw new Error(`${label}: invalid PAX header`)
      }
      pendingPaxPath = parsePaxPath(data, label)
      continue
    }
    if (typeFlag !== TAR_TYPE.FILE) {
      throw new Error(`${label}: expected regular tar file, got type "${typeFlag}"`)
    }
    const memberPath = pendingPaxPath ?? rawName
    pendingPaxPath = undefined
    if (files.has(memberPath)) {
      throw new Error(`${label}: duplicate tar member "${memberPath}"`)
    }
    if (
      files.size >= descriptor.payloadCount ||
      size > descriptor.payloadBytes - totalPayloadBytes
    ) {
      throw new Error(`${label}: tar payload exceeds declared descriptor totals`)
    }
    totalPayloadBytes += size
    const copy = new Uint8Array(size)
    copy.set(data)
    files.set(memberPath, copy)
  }

  if (!sawEof) throw new Error(`${label}: missing tar end-of-archive blocks`)
  if (files.size !== descriptor.payloadCount || totalPayloadBytes !== descriptor.payloadBytes) {
    throw new Error(
      `${label}: tar totals (${files.size} files, ${totalPayloadBytes} bytes) disagree with descriptor (${descriptor.payloadCount} files, ${descriptor.payloadBytes} bytes)`,
    )
  }
  assertNoFileDirectoryCollisions(new Set(files.keys()), label)
  return files
}

function parentDirectory(filePath: string): string {
  const slash = filePath.lastIndexOf("/")
  return slash <= 0 ? "" : filePath.slice(0, slash)
}

/**
 * Mount one or more verified payload archives into a Waffle runtime filesystem, failing closed
 * on any duplicate target path or file-vs-directory collision across mounted payloads.
 */
export async function hydrateMountedPayloads(
  filesystem: PayloadMountFilesystem,
  mounted: readonly MountedPayloadFiles[],
): Promise<readonly string[]> {
  const resolved = new Map<string, Uint8Array>()
  const directories = new Set<string>()
  for (const payload of mounted) {
    for (const [memberPath, bytes] of payload.files) {
      const targetPath = joinMountPath(payload.mountPath, memberPath, payload.label)
      if (resolved.has(targetPath)) {
        throw new Error(
          `${payload.label}: mounted path collision at "${targetPath}" across payloads`,
        )
      }
      resolved.set(targetPath, bytes)
      const parent = parentDirectory(targetPath)
      if (parent.length > 0) directories.add(parent)
    }
  }
  assertNoFileDirectoryCollisions(new Set(resolved.keys()), "mounted payloads")
  const sortedDirs = Array.from(directories).toSorted()
  for (const dir of sortedDirs) {
    await filesystem.mkdirp(dir)
  }
  const written: string[] = []
  for (const [targetPath, bytes] of resolved) {
    await filesystem.writeFile(targetPath, bytes)
    written.push(targetPath)
  }
  return written
}
