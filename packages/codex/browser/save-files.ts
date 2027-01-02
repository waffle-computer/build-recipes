// Write into the guest without following links or replacing files.
import { Errno, type RootedFilesystem, type RuntimeFilesystem } from "@waffle-os/runtime"
import type { ImportItem } from "./import-files.ts"

const CHUNK = 512 * 1024

async function exists(root: RootedFilesystem, path: string) {
  try {
    await root.stat(path, { follow: false })
    return true
  } catch (error) {
    if (error instanceof Error && "errno" in error && error.errno === Errno.ENOENT) return false
    throw error
  }
}
async function unused(root: RootedFilesystem, dir: string, name: string, signal: AbortSignal) {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0"))
    throw new Error()
  const dot = name.lastIndexOf("."),
    split = dot > 0 ? dot : name.length
  const prefix = dir ? dir + "/" : ""
  let path = prefix + name
  for (let n = 2; await exists(root, path); n++) {
    signal.throwIfAborted()
    path = `${prefix}${name.slice(0, split)} (${n})${name.slice(split)}`
  }
  return path
}
async function write(root: RootedFilesystem, path: string, file: File, signal: AbortSignal) {
  const stage = await root.stageFile()
  try {
    for (let offset = 0; offset < file.size; offset += CHUNK) {
      signal.throwIfAborted()
      await stage.write(new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer()))
    }
    await stage.finish()
    signal.throwIfAborted()
    await root.replaceFile(path, stage, {
      operation: crypto.randomUUID(),
      durability: "visible",
      exclusive: true,
    })
  } finally {
    await stage.abort()
  }
}
async function save(
  root: RootedFilesystem,
  dir: string,
  item: ImportItem,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  const path = await unused(root, dir, item.name, signal)
  if ("file" in item) {
    await write(root, path, item.file, signal)
    return path
  }
  // Only publish a complete tree. Never remove a path chosen by somebody else.
  const staging = (dir ? dir + "/" : "") + ".import-" + crypto.randomUUID()
  await root.mkdir(staging)
  try {
    for await (const child of item.children) await save(root, staging, child, signal)
    signal.throwIfAborted()
    await root.rename(staging, path, { noReplace: true })
    return path
  } catch (error) {
    await root.unlink(staging, { recursive: true })
    throw error
  }
}
export async function saveFiles(
  fs: RuntimeFilesystem,
  directory: string,
  items: readonly ImportItem[],
  signal: AbortSignal,
) {
  if (!directory.startsWith("/") || directory.split("/").includes(".."))
    throw new Error("Expected an absolute destination")
  signal.throwIfAborted()
  const folder = directory
    .split("/")
    .filter((part) => part && part !== ".")
    .join("/")
  const root = await fs.root("/", { symlinks: "reject" })
  try {
    if (folder) await root.mkdir(folder, { recursive: true })
    const paths: string[] = []
    for (const item of items) paths.push("/" + (await save(root, folder, item, signal)))
    await root.sync()
    return paths
  } finally {
    await root.close()
  }
}
