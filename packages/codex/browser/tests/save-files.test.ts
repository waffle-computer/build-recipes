import { test, expect, beforeAll, afterAll } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { saveFiles, type ImportItem } from "../index.ts"

const runtime = createRuntime()
const fs = runtime.filesystem
const file = (name: string) => ({ name, file: new File(["payload"], name) })
const signal = new AbortController().signal
beforeAll(async () => {
  await fs.ready()
  await fs.mkdirp("/in")
  await fs.mkdirp("/elsewhere")
})
afterAll(() => runtime.dispose())

test("imports reject traversal and refuse to follow directory or leaf links", async () => {
  const root = await fs.root("/")
  try {
    await root.symlink("/elsewhere", "in/link")
    await root.symlink("/elsewhere/data", "in/data")
    await fs.writeFile("/elsewhere/data", "untouched")
    for (const path of ["/in/../elsewhere", "/in/link"]) {
      await expect(saveFiles(fs, path, [file("test")], signal)).rejects.toThrow()
    }
    for (const name of ["..", "../bad", "a/b"]) {
      await expect(saveFiles(fs, "/in", [file(name)], signal)).rejects.toThrow()
    }
    expect(await fs.lookup("/elsewhere/test")).toBeUndefined()
    expect(await saveFiles(fs, "/in", [file("data")], signal)).toEqual(["/in/data (2)"])
    expect(await fs.readText("/elsewhere/data")).toBe("untouched")
    expect(await fs.readText("/in/data (2)")).toBe("payload")
  } finally {
    await root.close()
  }
})
test("a file created while data is streaming wins the race", async () => {
  await fs.writeFile("/in/note.txt", "existing")
  const item = file("note.txt")
  const slice = item.file.slice.bind(item.file)
  item.file.slice = () => {
    const blob = slice()
    const read = blob.arrayBuffer.bind(blob)
    blob.arrayBuffer = async () => {
      await fs.writeFile("/in/note (2).txt", "winner")
      return read()
    }
    return blob
  }
  await expect(saveFiles(fs, "/in", [item], signal)).rejects.toThrow()
  expect(await fs.readText("/in/note.txt")).toBe("existing")
  expect(await fs.readText("/in/note (2).txt")).toBe("winner")
})
test("cancellation or failure removes partial trees but keeps existing ones", async () => {
  await fs.mkdirp("/folders/books")
  await fs.writeFile("/folders/books/old", "old")
  for (const cancel of [false, true]) {
    const controller = new AbortController()
    async function* children(): AsyncIterable<ImportItem> {
      yield file("first")
      if (cancel) {
        controller.abort()
        return
      }
      throw new Error("Read failed")
    }
    await expect(
      saveFiles(fs, "/folders", [{ name: "books", children: children() }], controller.signal),
    ).rejects.toThrow()
    expect(await fs.readText("/folders/books/old")).toBe("old")
    expect(await fs.lookup("/folders/books (2)")).toBeUndefined()
    expect(await fs.listFiles("/folders")).toEqual(["/folders/books/old"])
  }
})

test("a directory created during a folder import wins the race", async () => {
  async function* children() {
    yield file("page")
    await fs.mkdirp("/race/book")
  }
  const book = { name: "book", children: children() }
  await expect(saveFiles(fs, "/race", [book], signal)).rejects.toThrow()
  expect(await fs.lookup("/race/book")).toBeDefined()
  expect(await fs.listFiles("/race")).toEqual([])
})
