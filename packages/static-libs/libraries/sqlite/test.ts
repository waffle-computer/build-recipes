import assert from "node:assert/strict"
import { WASI_THREADS_TARGET } from "@waffle-os/runtime/tooling"
import { readStaticLibraryLock, STATIC_LIBRARY } from "../../../../tools/static-libraries.ts"
import { CONSUMER_PROGRAM, type LibraryTest } from "../../scripts/recipe.ts"
import { repoRoot } from "../../scripts/paths.ts"

const DATABASE = "counter.db"
const PROCESSES = 4
/** The consumer's `threads` command starts four threads. */
const THREADS = 4
const ADDITIONS = 25
/** The consumer's exit status when it leaves a transaction open. */
const CRASH_STATUS = 3
/** Bytes 18 and 19 of the header are the file format versions: 1 for a rollback journal, 2 for WAL. */
const FORMAT_VERSIONS = { OFFSET: 18, WAL: [2, 2] } as const
/** What sqlite3_threadsafe() returns. */
const THREADSAFE = { SINGLE_THREAD: 0, SERIALIZED: 1 } as const

/**
 * SQLite's test suite needs Tcl and the full source tree, so the consumer project covers what
 * this build chooses itself: the locking VFS, the threading mode and the optional features.
 */
export default (async ({ run, runtime, directory, target }) => {
  const threaded = target === WASI_THREADS_TARGET
  const threadsafe = threaded ? THREADSAFE.SERIALIZED : THREADSAFE.SINGLE_THREAD
  const command = async (args: readonly string[], code = 0) => {
    const result = await run(CONSUMER_PROGRAM, args)
    assert.equal(result.code, code, `${args.join(" ")}: ${result.stderr}`)
    return new TextDecoder().decode(result.stdout).trimEnd().split("\n")
  }
  const { version } = readStaticLibraryLock(repoRoot)[STATIC_LIBRARY.SQLITE]
  assert.deepEqual(await command(["info"]), [`${version} unix ${threadsafe}`])
  assert.deepEqual(await command(["features"]), ["a waffle iron", "a frying pan", "2", "5.0"])

  const tooComplex = "LIKE or GLOB pattern too complex"
  const patterns = [
    "LIKE 2048 1",
    "GLOB 2048 1",
    `LIKE 2050 ${tooComplex}`,
    `GLOB 2050 ${tooComplex}`,
    `LIKE 50000 ${tooComplex}`,
    `GLOB 50000 ${tooComplex}`,
  ]
  assert.deepEqual(await command(["patterns"]), patterns)
  if (threaded) assert.deepEqual(await command(["patterns", "thread"]), patterns)

  await command(["create", DATABASE])
  const add = ["add", DATABASE, String(ADDITIONS)]
  await Promise.all(Array.from({ length: PROCESSES }, () => command(add)))
  if (threaded) await command(["threads", DATABASE, String(ADDITIONS)])
  const total = String((PROCESSES + (threaded ? THREADS : 0)) * ADDITIONS)
  assert.deepEqual(await command(["count", DATABASE]), ["ok", total])

  await command(["crash", DATABASE], CRASH_STATUS)
  assert.deepEqual(
    await command(["count", DATABASE]),
    ["ok", total],
    "the open transaction rolls back",
  )

  assert.deepEqual(await command(["wal", DATABASE], CRASH_STATUS), ["delete"])
  assert.deepEqual(
    await command(["count", DATABASE]),
    ["ok", String(Number(total) + 1)],
    "the database opens after a process that asked for write-ahead logging dies",
  )

  const bytes = await runtime.filesystem.readFile(`${directory}/${DATABASE}`)
  assert.ok(bytes, `${DATABASE} is missing`)
  const walBytes = new Uint8Array(bytes)
  walBytes.set(FORMAT_VERSIONS.WAL, FORMAT_VERSIONS.OFFSET)
  await runtime.filesystem.writeFile(`${directory}/wal.db`, walBytes)
  const refused = await run(CONSUMER_PROGRAM, ["count", "wal.db"])
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /file is not a database/)
}) satisfies LibraryTest
