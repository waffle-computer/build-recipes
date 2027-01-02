/**
 * Mount on a terminal's container. save receives files and lazy directory trees and returns
 * the top-level paths in order. paste gets a single shell argument list. The terminal owns
 * bracketed paste. Style [data-drop-files] on the container. dispose removes the listeners,
 * cancels pending work and prevents a late paste into another program.
 */
export type ImportItem =
  | { name: string; file: File }
  | { name: string; children: AsyncIterable<ImportItem> }
interface Target {
  save(items: readonly ImportItem[], signal: AbortSignal): Promise<string[]>
  paste(text: string): void
  status(text: string): void
  onError?(error: unknown): void
}
const FAILED = "Could not import all the files. No paths were pasted."
const DRAG = "data-drop-files"

/** Raw line breaks and control keys must never reach a terminal, even outside bracketed paste. */
export function quotePath(path: string): string {
  // oxlint-disable-next-line no-control-regex -- Match the actual terminal control bytes.
  const safe = path.replace(/['\x00-\x1f\x7f-\x9f]/g, (c) => {
    if (c === "'") return "'\\''"
    // Bash decodes each hex escape as one byte, including both bytes of a C1 control.
    const bytes = Array.from(
      new TextEncoder().encode(c),
      (byte) => "\\x" + byte.toString(16).padStart(2, "0"),
    )
    return `'$'${bytes.join("")}''`
  })
  return `'${safe}'`
}

async function* entries(folder: FileSystemDirectoryEntry): AsyncIterable<ImportItem> {
  const reader = folder.createReader()
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail))
    if (!batch.length) return
    for (const entry of batch) yield await child(entry)
  }
}
async function child(entry: FileSystemEntry): Promise<ImportItem> {
  const name = entry.name
  if (entry.isDirectory) return { name, children: entries(entry as FileSystemDirectoryEntry) }
  const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail))
  return { name, file }
}
const single = (file: File): ImportItem => ({ name: file.name || "image.png", file })
/** Take the handles before the browser closes the drag data store. */
function dropped(data: DataTransfer): ImportItem[] {
  const items = Array.from(data.items).filter((item) => item.kind === "file")
  if (!items.length) return Array.from(data.files, single)
  return items.map((item) => {
    const entry = item.webkitGetAsEntry?.()
    if (entry?.isDirectory)
      return { name: entry.name, children: entries(entry as FileSystemDirectoryEntry) }
    const file = item.getAsFile()
    if (!file) throw new Error()
    return single(file)
  })
}

export function importFiles(host: HTMLElement, target: Target) {
  const controller = new AbortController(),
    { signal } = controller
  let queue = Promise.resolve()
  const leave = () => host.removeAttribute(DRAG)
  const failed = (error: unknown) => {
    if (signal.aborted) return
    target.status(FAILED)
    target.onError?.(error)
  }
  async function send(items: readonly ImportItem[]) {
    if (signal.aborted) return
    if (!items.length) return failed(new Error("No files were supplied"))
    target.status("Importing files…")
    const paths = await target.save(items, signal)
    if (signal.aborted) return
    target.paste(paths.map(quotePath).join(" "))
    target.status("")
  }
  function add(items: readonly ImportItem[]) {
    queue = queue.then(() => send(items)).catch(failed)
  }
  function over(event: DragEvent) {
    if (!event.dataTransfer?.types.includes("Files")) return
    event.preventDefault()
    event.dataTransfer.dropEffect = "copy"
    host.setAttribute(DRAG, "")
  }
  function drop(event: DragEvent) {
    leave()
    if (!event.dataTransfer?.types.includes("Files")) return
    event.preventDefault()
    try {
      add(dropped(event.dataTransfer))
    } catch (error) {
      failed(error)
    }
  }
  function paste(event: ClipboardEvent) {
    const data = event.clipboardData
    if (!data || data.getData("text/plain")) return
    const images = Array.from(data.files).filter((file) => file.type.startsWith("image/"))
    if (!images.length) return
    event.preventDefault()
    event.stopPropagation()
    add(images.map(single))
  }
  host.addEventListener("dragover", over, { signal })
  host.addEventListener(
    "dragleave",
    (event) => {
      if (!host.contains(event.relatedTarget as Node | null)) leave()
    },
    { signal },
  )
  host.addEventListener("drop", drop, { signal })
  host.addEventListener("paste", paste, { capture: true, signal })
  return {
    dispose() {
      controller.abort()
      leave()
    },
  }
}
