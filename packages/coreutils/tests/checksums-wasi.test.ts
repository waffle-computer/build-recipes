import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "bun:test"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import { Signal, type LaunchRequest } from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  openInput,
  runFamilyAcceptance,
  type Execution,
  type FamilyAcceptanceSession,
  type RunningProgram,
} from "../../../tools/acceptance/session.ts"
import { checksumNames } from "../scripts/programs.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"
import {
  checksumOracle,
  deterministicBytes,
  readFixture,
  streamingInput,
  verifyFixture,
  type ChecksumCase,
  type ChecksumFixture,
} from "../scripts/checksum-oracle.ts"

import { checksumRegressions } from "./helpers/checksum-regressions.ts"

// Defaults to the package's staged guests; set this to read back a retained artifact directory.
const artifactDirectory = process.env.CHECKSUM_ARTIFACTS
const decoder = new TextDecoder()

function guestUrl(name: string, packaged: URL | undefined) {
  if (artifactDirectory) return pathToFileURL(resolve(artifactDirectory, `${name}.wasm`))
  assert.ok(packaged, `coreutils has no packaged guest for ${name}`)
  return packaged
}

/** The registered coreutils checksum entries, with fetches recorded for lazy-load checks. */
function checksumPackage(loaded: string[]): ProgramPackage {
  const coreutils = loadCoreutilsPrograms({ only: checksumNames })
  const registered = coreutils.pick(...checksumNames)
  return {
    name: "coreutils-checksums",
    programs: checksumNames.map((name, index) => {
      const program = registered.programs[index]
      assert.ok(program && program.path === `/usr/bin/${name}`, name)
      const url = guestUrl(name, program.wasm)
      return {
        path: program.path,
        aliases: program.aliases,
        prepared: program.prepared,
        source: async () => {
          loaded.push(name)
          const response = await fetch(url)
          assert.ok(response.ok, `Cannot fetch checksum artifact: ${name}`)
          return new Uint8Array(await response.arrayBuffer())
        },
      }
    }),
  }
}

function request(
  args: readonly [string, ...string[]],
  stdin: LaunchRequest["stdin"],
): LaunchRequest {
  return {
    executable: `/usr/bin/${args[0]}`,
    argv: args.slice(),
    cwd: "/work",
    env: { PATH: "/usr/bin:/bin", PWD: "/work", HOME: "/tmp/spec", LC_ALL: "C", TZ: "UTC" },
    stdin,
  }
}

async function assertFixtureCase(session: FamilyAcceptanceSession, entry: ChecksumCase) {
  for (const file of entry.files) {
    await session.filesystem.writeFile(
      `/work/${file.path}`,
      Buffer.from(file.contentBase64, "base64"),
    )
  }
  const input = Buffer.from(entry.inputBase64, "base64")
  const result = await session.exec(request(entry.args, input))
  assert.equal(result.exit.kind, "exited", entry.name)
  assert.equal(result.exit.code, entry.status, `${entry.name}: ${decoder.decode(result.stderr)}`)
  assert.deepEqual(
    result.stdout,
    new Uint8Array(Buffer.from(entry.stdoutBase64, "base64")),
    entry.name,
  )
  assert.equal(result.stderr.length > 0, entry.stderrPresent, `${entry.name}: stderr presence`)
}

type OpenInput = ReturnType<typeof openInput>

async function runPipedProgram(
  session: FamilyAcceptanceSession,
  args: readonly [string, ...string[]],
  feed: (input: OpenInput, running: RunningProgram) => Promise<void>,
): Promise<Execution> {
  const input = openInput()
  const running = session.spawn(request(args, input.stdin))
  await feed(input, running)
  const exit = await running.exit
  return { exit, ...running.output() }
}

async function assertStreaming(
  session: FamilyAcceptanceSession,
  expected: ChecksumFixture["stream"],
  cancel: boolean,
) {
  const result = await runPipedProgram(session, ["sha256sum"], async (input, running) => {
    for (let index = 0; index < streamingInput.repetitions; index++)
      await input.write(streamingInput.chunk)
    if (cancel) await running.signal(Signal.SIGINT)
    else await input.close()
  })
  assert.equal(result.exit.status, cancel ? 130 : expected.status)
  if (!cancel)
    assert.deepEqual(Buffer.from(result.stdout).toString("base64"), expected.stdoutBase64)
}

async function assertFragmentedCksumStreaming(
  session: FamilyAcceptanceSession,
  algorithm: "crc" | "crc32b",
) {
  const chunkSizes = [1, 3, 7, 13, 255, 256, 4097, 16385, 32768, 11751] as const
  const totalBytes = chunkSizes.reduce((sum, size) => sum + size, 0)
  assert.equal(totalBytes, 65_536)
  const payload = deterministicBytes(totalBytes)
  const expected = spawnSync(checksumOracle().utilities.cksum.path, [`--algorithm=${algorithm}`], {
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp/spec", LC_ALL: "C", TZ: "UTC" },
    input: payload,
    timeout: 5000,
  })
  assert.equal(expected.error, undefined)
  assert.equal(expected.signal, null)
  assert.equal(expected.status, 0)

  const result = await runPipedProgram(
    session,
    ["cksum", `--algorithm=${algorithm}`],
    async (input) => {
      let offset = 0
      for (const size of chunkSizes) {
        await input.write(payload.subarray(offset, offset + size))
        offset += size
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 1))
      }
      await input.close()
    },
  )
  assert.equal(result.exit.status, 0)
  assert.equal(decoder.decode(result.stdout), expected.stdout.toString("utf8"))
}

async function observations(
  session: FamilyAcceptanceSession,
  fixture: ChecksumFixture,
  loaded: string[],
) {
  await session.filesystem.mkdirp("/work")
  assert.deepEqual(loaded, [])
  const priority = fixture.cases.find((entry) => entry.name === "sha256sum reads stdin")
  assert.ok(priority)
  await assertFixtureCase(session, priority)
  assert.deepEqual(loaded, ["sha256sum"])
  await assertFixtureCase(session, priority)
  assert.deepEqual(loaded, ["sha256sum"])
  const handle = session.runtime.programs.get("sha256sum")
  assert.ok(handle)
  assert.equal(handle, session.runtime.programs.get("/bin/sha256sum"))
  assert.equal(handle.state.kind, "loaded")
  for (const entry of fixture.cases) await assertFixtureCase(session, entry)
  console.log(`Passed ${fixture.cases.length} checksum oracle cases`)
  await checksumRegressions(session)
  await assertStreaming(session, fixture.stream, false)
  await assertStreaming(session, fixture.stream, true)
  await assertFragmentedCksumStreaming(session, "crc")
  await assertFragmentedCksumStreaming(session, "crc32b")
}

async function assertRemoved(runtime: Runtime, name: string) {
  assert.equal(runtime.programs.get(name), undefined)
  assert.equal(await runtime.filesystem.lookup(`/usr/bin/${name}`), undefined)
  assert.equal(await runtime.filesystem.lookup(`/bin/${name}`), undefined)
}

test("pinned checksum guests stream through Waffle with lazy fetch and disposal", async () => {
  const fixture = verifyFixture(readFixture())
  const loaded: string[] = []
  const runtime = createRuntime({
    programs: { onDemand: [checksumPackage(loaded)] },
  })
  try {
    await runtime.programs.ready
    assert.deepEqual(loaded, [])
    assert.ok(runtime.programs.status().every((handle) => handle.state.kind === "registered"))
    await runFamilyAcceptance({
      runtime,
      packages: [],
      launcher: launcherPackage(),
      cases: [
        {
          name: "checksum family observations, chunked input and interruption",
          family: "coreutils",
          run: (session) => observations(session, fixture, loaded),
        },
      ],
    })
    assert.deepEqual(new Set(loaded), new Set(checksumNames))
    assert.equal(loaded.length, checksumNames.length)
    const handles = runtime.programs.status()
    await Promise.all(handles.map((handle) => handle.remove()))
    assert.ok(handles.every((handle) => handle.state.kind === "removed"))
    assert.deepEqual(runtime.programs.status(), [])
    for (const name of checksumNames) await assertRemoved(runtime, name)
    await runtime.filesystem.writeFile("/work/after-disposal", "alive")
    assert.equal(decoder.decode(await runtime.filesystem.readFile("/work/after-disposal")), "alive")
  } finally {
    await runtime.dispose()
  }
  assert.equal(runtime.disposed, true)
}, 60_000)
