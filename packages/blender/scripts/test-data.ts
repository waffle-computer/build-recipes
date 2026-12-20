import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { sha256Hex } from "../../../tools/runtime-bootstrap.ts"
import { readBlenderLock, workRoot, type TestDataPin } from "./lock.ts"

const COMMIT_PREFIX_LENGTH = 12
/** Git hands over files up to this size, which covers every LFS pointer. */
const INLINE_BLOB_LIMIT = "1k"
const LFS_POINTER_MAX_BYTES = 1024
const LFS_POINTER = /^version https:\/\/git-lfs[^\n]*\noid sha256:([0-9a-f]{64})\nsize (\d+)\n$/
const LFS_MEDIA_TYPE = "application/vnd.git-lfs+json"
const LFS_BATCH_OBJECTS = 100
const DOWNLOADS_IN_FLIGHT = 6
const DOWNLOAD_ATTEMPTS = 4
const RETRY_DELAY_MS = 2_000
const DOWNLOAD_TIMEOUT_MS = 120_000

interface LfsObject {
  readonly oid: string
  readonly size: number
}

interface LfsDownload extends LfsObject {
  readonly actions?: {
    readonly download?: {
      readonly href: string
      readonly header?: Readonly<Record<string, string>>
    }
  }
}

export function testDataDirectory(pin: TestDataPin): string {
  return resolve(workRoot, `test-data-${pin.commit.slice(0, COMMIT_PREFIX_LENGTH)}`)
}

/** The LFS object a pointer file stands for, or null for an ordinary file. */
export function parseLfsPointer(text: string): LfsObject | null {
  const match = LFS_POINTER.exec(text)
  if (match === null) return null
  return { oid: match[1]!, size: Number(match[2]) }
}

/** Check out the pinned directory alone. LFS files stay pointers. */
function checkOutPointers(pin: TestDataPin, checkout: string): void {
  // A configured git-lfs would download every object one by one during the checkout.
  const noLfs = ["-c", "filter.lfs.smudge=", "-c", "filter.lfs.process="].concat(
    "-c",
    "filter.lfs.required=false",
  )
  const git = (args: readonly string[]) =>
    execFileSync("git", noLfs.concat("-C", checkout, args), { stdio: "inherit" })
  git(["init", "--quiet"])
  git(["remote", "add", "origin", pin.repository])
  git(["sparse-checkout", "set", "--no-cone", `/${pin.path}/**`])
  const filter = `--filter=blob:limit=${INLINE_BLOB_LIMIT}`
  git(["fetch", "--quiet", "--depth=1", filter, "origin", pin.commit])
  git(["checkout", "--quiet", "--detach", pin.commit])
}

/** Pointer files below `root`, grouped by the object they share. */
function pointerFiles(root: string): ReadonlyMap<string, LfsObject & { files: string[] }> {
  const objects = new Map<string, LfsObject & { files: string[] }>()
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    if (statSync(file).size > LFS_POINTER_MAX_BYTES) continue
    const pointer = parseLfsPointer(readFileSync(file, "utf8"))
    if (pointer === null) continue
    const known = objects.get(pointer.oid)
    if (known) known.files.push(file)
    else objects.set(pointer.oid, Object.assign(pointer, { files: [file] }))
  }
  return objects
}

async function requestDownloads(
  pin: TestDataPin,
  objects: readonly LfsObject[],
): Promise<readonly LfsDownload[]> {
  const response = await fetch(`${pin.repository}/info/lfs/objects/batch`, {
    method: "POST",
    headers: { Accept: LFS_MEDIA_TYPE, "Content-Type": LFS_MEDIA_TYPE },
    body: JSON.stringify({ operation: "download", transfers: ["basic"], objects }),
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  })
  assert.ok(response.ok, `Test data request failed: HTTP ${response.status}`)
  const body = (await response.json()) as { readonly objects: readonly LfsDownload[] }
  return body.objects
}

async function downloadObject(object: LfsDownload): Promise<Uint8Array> {
  const source = object.actions?.download
  assert.ok(source, `The test data server has no object ${object.oid}`)
  const response = await fetch(source.href, {
    headers: source.header ?? {},
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  })
  assert.ok(response.ok, `Test data object ${object.oid}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(sha256Hex(bytes), object.oid, "Test data object digest")
  return bytes
}

async function withRetries<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt < DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      console.warn(`Test data download, attempt ${attempt}: ${String(error)}`)
      await new Promise((settle) => setTimeout(settle, RETRY_DELAY_MS * attempt))
    }
  }
  return run()
}

async function drainDownloads(
  queue: LfsDownload[],
  objects: ReturnType<typeof pointerFiles>,
): Promise<void> {
  for (;;) {
    const download = queue.pop()
    if (!download) return
    const bytes = await withRetries(() => downloadObject(download))
    for (const file of objects.get(download.oid)?.files ?? []) writeFileSync(file, bytes)
  }
}

async function replacePointers(pin: TestDataPin, root: string): Promise<void> {
  const objects = pointerFiles(root)
  const wanted = Array.from(objects.values(), ({ oid, size }) => ({ oid, size }))
  for (let start = 0; start < wanted.length; start += LFS_BATCH_OBJECTS) {
    const batch = wanted.slice(start, start + LFS_BATCH_OBJECTS)
    const queue = (await withRetries(() => requestDownloads(pin, batch))).slice()
    await Promise.all(
      Array.from({ length: DOWNLOADS_IN_FLIGHT }, () => drainDownloads(queue, objects)),
    )
  }
  const left = pointerFiles(root).size
  assert.equal(left, 0, `${left} test data objects were not downloaded`)
  console.log(`Downloaded ${wanted.length} test data objects`)
}

/**
 * Upstream's regression-test files, about 800 MB. The commit names the pointer files and each
 * pointer names its content, so everything is verified against the one pinned hash.
 */
export async function ensureTestData(): Promise<string> {
  const pin = readBlenderLock().testData
  const directory = testDataDirectory(pin)
  if (existsSync(directory)) return directory
  mkdirSync(workRoot, { recursive: true })
  const checkout = mkdtempSync(resolve(workRoot, ".test-data-"))
  try {
    checkOutPointers(pin, checkout)
    const files = resolve(checkout, pin.path)
    await replacePointers(pin, files)
    renameSync(files, directory)
  } finally {
    rmSync(checkout, { recursive: true, force: true })
  }
  return directory
}

/**
 * Put the test data where Blender's build looks for it, so configuring registers the tests that
 * read it. Without it, only tests that need no files are registered.
 */
export async function linkTestData(source: string): Promise<void> {
  const link = resolve(source, readBlenderLock().testData.path)
  const target = relative(dirname(link), await ensureTestData())
  if (existsSync(link)) {
    assert.equal(readlinkSync(link), target, `${link} is not the pinned test data`)
    return
  }
  symlinkSync(target, link)
}
