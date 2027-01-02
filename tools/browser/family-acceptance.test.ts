import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { join } from "node:path"
import type { BunPlugin } from "bun"
import { describe, expect, test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs"
import { createDeterministicTarGz } from "@waffle-os/runtime/tooling"
import { commandRequest, type FamilyAcceptanceCase } from "../acceptance/session.ts"
import { acceptanceCasesForFamilies } from "../family-acceptance.ts"
import {
  executeBrowserQualificationManifest,
  partitionBrowserFamilies,
  resolveBrowserFamilyPayloads,
  type BrowserFamilyDescriptor,
  type BrowserHelper,
  type BrowserPayloadDescriptor,
  type BrowserQualificationManifest,
} from "./family-browser-scopes.ts"
import { assertBrowserHelperFetches, browserHelpers } from "../family-spec.ts"
import { describePayloadArchive } from "../payloads/archive.ts"
import {
  hydrateMountedPayloads,
  parseDeterministicPayloadTar,
} from "../payloads/browser-payload.ts"
import { BTOP_PROGRAM_ID, FAMILY, PYTHON_STDLIB_PAYLOAD } from "../release-schema.ts"
import { FixtureName } from "../threads/git-fixtures.ts"

const SHARED_SH_EXIT_CODE = 42
const GIT_SYNTHETIC_SH_EXIT_CODE = 7
const GIT_MAIN_EXIT_CODE = 11
const GIT_CLEAN_EXIT_CODE = 13
const GIT_MASK_EXIT_CODE = 17
const GIT_HOOK_EXIT_CODE = 19
const GREP_EXIT_CODE = 23

const WASI_HEADER: readonly number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]

function encodeSection(id: number, payload: readonly number[]): number[] {
  assert.ok(payload.length < 128, "Test Wasm section payload must fit in single-byte LEB128")
  return [id, payload.length].concat(payload)
}

function encodeName(text: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(text))
  return [bytes.length].concat(bytes)
}

/**
 * Builds a minimal valid WASI Preview 1 command module whose `_start` calls `proc_exit(exitCode)`.
 */
function buildExitGuestWasm(exitCode: number): Uint8Array {
  assert.ok(
    Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 63,
    `exitCode must fit in single-byte signed LEB128: ${exitCode}`,
  )
  const typeSection = encodeSection(1, [0x02, 0x60, 0x01, 0x7f, 0x00, 0x60, 0x00, 0x00])
  const importSection = encodeSection(
    2,
    [0x01].concat(encodeName("wasi_snapshot_preview1"), encodeName("proc_exit"), [0x00, 0x00]),
  )
  const funcSection = encodeSection(3, [0x01, 0x01])
  const memorySection = encodeSection(5, [0x01, 0x00, 0x01])
  const exportSection = encodeSection(
    7,
    [0x02].concat(encodeName("memory"), [0x02, 0x00], encodeName("_start"), [0x00, 0x01]),
  )
  const codeSection = encodeSection(10, [0x01, 0x06, 0x00, 0x41, exitCode, 0x10, 0x00, 0x0b])
  return new Uint8Array(
    WASI_HEADER.concat(
      typeSection,
      importSection,
      funcSection,
      memorySection,
      exportSection,
      codeSection,
    ),
  )
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

const HELPER_EXIT_CODE: Readonly<Record<string, number>> = {
  [FixtureName.CLEAN]: GIT_CLEAN_EXIT_CODE,
  [FixtureName.MASK]: GIT_MASK_EXIT_CODE,
  [FixtureName.SHELL]: GIT_SYNTHETIC_SH_EXIT_CODE,
  [FixtureName.HOOK]: GIT_HOOK_EXIT_CODE,
}

function buildTestFixtures(): {
  readonly assets: ReadonlyMap<string, Uint8Array>
  readonly sharedShellFamily: BrowserFamilyDescriptor
  readonly gitFamily: BrowserFamilyDescriptor
  readonly grepFamily: BrowserFamilyDescriptor
} {
  const assets = new Map<string, Uint8Array>()
  const register = (url: string, exitCode: number) => {
    const bytes = buildExitGuestWasm(exitCode)
    assets.set(url, bytes)
    return { url, bytes: bytes.byteLength, sha256: sha256Hex(bytes) }
  }

  const sharedSh = register("/dist/awk/shared-sh.wasm", SHARED_SH_EXIT_CODE)
  const gitBin = register("/dist/git-wasi/git.wasm", GIT_MAIN_EXIT_CODE)
  const grepBin = register("/dist/grep/grep.wasm", GREP_EXIT_CODE)
  const gitHelpers: BrowserHelper[] = browserHelpers(FAMILY.GIT_WASI).map((helper) => {
    const exitCode = HELPER_EXIT_CODE[helper.id]
    assert.ok(exitCode !== undefined, `Missing exit code for helper ${helper.id}`)
    const registered = register(`/${helper.evidence}`, exitCode)
    return {
      id: helper.id,
      path: helper.path,
      aliases: helper.aliases,
      url: registered.url,
      bytes: registered.bytes,
      sha256: registered.sha256,
    }
  })

  return {
    assets,
    sharedShellFamily: {
      family: FAMILY.AWK,
      programs: [
        {
          id: "shared-sh",
          path: "/usr/bin/sh",
          aliases: ["/bin/sh"],
          ...sharedSh,
        },
      ],
      helpers: [],
    },
    gitFamily: {
      family: FAMILY.GIT_WASI,
      programs: [
        {
          id: "git",
          path: "/usr/bin/git",
          aliases: ["/bin/git"],
          ...gitBin,
        },
      ],
      helpers: gitHelpers,
    },
    grepFamily: {
      family: FAMILY.GREP,
      programs: [
        {
          id: "grep",
          path: "/usr/bin/grep",
          aliases: [],
          ...grepBin,
        },
      ],
      helpers: [],
    },
  }
}

async function expectCommandExitCode(
  session: Parameters<FamilyAcceptanceCase["run"]>[0],
  executable: string,
  expectedCode: number,
): Promise<void> {
  const result = await session.exec({
    ...commandRequest([executable]),
    executable,
  })
  expect(result.exit.kind).toBe("exited")
  if (result.exit.kind === "exited") {
    expect(result.exit.code).toBe(expectedCode)
  }
}

test("standalone btop acceptance rejects a silent guest even when it exits successfully", async () => {
  const bytes = buildExitGuestWasm(0)
  const program = {
    id: BTOP_PROGRAM_ID,
    path: "/usr/bin/btop",
    aliases: [],
    url: "/dist/btop/btop.wasm",
    bytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
  }
  await assert.rejects(
    executeBrowserQualificationManifest({
      manifest: { families: [{ family: FAMILY.BTOP, programs: [program], helpers: [] }] },
      cases: acceptanceCasesForFamilies([FAMILY.BTOP]),
      createRuntime,
      observedAssetPaths: [],
      fetchWasm: async () => bytes,
    }),
    /Missing btop config help/,
  )
}, 30_000)

describe("family browser scope isolation for git-wasi synthetic /bin/sh helper", () => {
  test("partitions families with synthetic helpers into isolated scopes", () => {
    const { sharedShellFamily, gitFamily, grepFamily } = buildTestFixtures()
    const plan = partitionBrowserFamilies([sharedShellFamily, gitFamily, grepFamily])
    expect(plan.shared.map((entry) => entry.family)).toEqual([FAMILY.AWK, FAMILY.GREP])
    expect(plan.isolated.map((entry) => entry.family)).toEqual([FAMILY.GIT_WASI])

    const gitOnly = partitionBrowserFamilies([gitFamily])
    expect(gitOnly.shared).toEqual([])
    expect(gitOnly.isolated.map((entry) => entry.family)).toEqual([FAMILY.GIT_WASI])
  })

  test("isolates all five git-wasi cases from a shared-VFS /bin/sh program while preserving case order and helper fetches", async () => {
    const { assets, sharedShellFamily, gitFamily, grepFamily } = buildTestFixtures()

    // Baseline proof: installing both /bin/sh owners into one shared runtime collides.
    const collidingRuntime = createRuntime()
    try {
      const shBytes = assets.get("/dist/awk/shared-sh.wasm")!
      const gitShHelper = gitFamily.helpers.find((entry) => entry.path === "/bin/sh")!
      const gitShBytes = assets.get(gitShHelper.url)!
      await assert.rejects(
        installPrograms(collidingRuntime, [
          defineProgramPackage({
            name: "shared-sh",
            programs: [{ path: "/usr/bin/sh", aliases: ["/bin/sh"], source: async () => shBytes }],
          }),
          defineProgramPackage({
            name: "git-wasi-fixtures",
            programs: [{ path: "/bin/sh", aliases: [], source: async () => gitShBytes }],
          }),
        ]),
        /\/bin\/sh/,
      )
    } finally {
      await collidingRuntime.dispose()
    }

    const realGitCaseNames = acceptanceCasesForFamilies([FAMILY.GIT_WASI]).map(
      (entry) => entry.name,
    )
    expect(realGitCaseNames).toHaveLength(5)

    const observedAssetPaths: string[] = []
    const runtimeIdsByCase = new Map<string, object>()
    const gitCases: FamilyAcceptanceCase[] = [
      {
        name: realGitCaseNames[0]!,
        family: FAMILY.GIT_WASI,
        run: async (session) => {
          runtimeIdsByCase.set(realGitCaseNames[0]!, session.runtime)
          await expectCommandExitCode(session, "/usr/bin/git", GIT_MAIN_EXIT_CODE)
          expect(await session.filesystem.lookup("/usr/bin/grep")).toBeUndefined()
        },
      },
      {
        name: realGitCaseNames[1]!,
        family: FAMILY.GIT_WASI,
        run: async (session) => {
          runtimeIdsByCase.set(realGitCaseNames[1]!, session.runtime)
          await expectCommandExitCode(session, "/usr/bin/clean-fixture", GIT_CLEAN_EXIT_CODE)
          await expectCommandExitCode(session, "/usr/bin/mask-fixture", GIT_MASK_EXIT_CODE)
        },
      },
      {
        name: realGitCaseNames[2]!,
        family: FAMILY.GIT_WASI,
        run: async (session) => {
          runtimeIdsByCase.set(realGitCaseNames[2]!, session.runtime)
          await expectCommandExitCode(session, "/bin/sh", GIT_SYNTHETIC_SH_EXIT_CODE)
        },
      },
      {
        name: realGitCaseNames[3]!,
        family: FAMILY.GIT_WASI,
        run: async (session) => {
          runtimeIdsByCase.set(realGitCaseNames[3]!, session.runtime)
          await expectCommandExitCode(session, "/hooks/pre-commit", GIT_HOOK_EXIT_CODE)
        },
      },
      {
        name: realGitCaseNames[4]!,
        family: FAMILY.GIT_WASI,
        run: async (session) => {
          runtimeIdsByCase.set(realGitCaseNames[4]!, session.runtime)
          await expectCommandExitCode(session, "/usr/bin/git", GIT_MAIN_EXIT_CODE)
        },
      },
    ]

    const sharedBeforeCase: FamilyAcceptanceCase = {
      name: "shared /bin/sh runs before git-wasi without seeing git fixtures",
      family: FAMILY.AWK,
      needs: [FAMILY.GIT_WASI],
      run: async (session) => {
        await expectCommandExitCode(session, "/usr/bin/git", GIT_MAIN_EXIT_CODE)
        runtimeIdsByCase.set(sharedBeforeCase.name, session.runtime)
        await expectCommandExitCode(session, "/bin/sh", SHARED_SH_EXIT_CODE)
        expect(await session.filesystem.lookup("/usr/bin/clean-fixture")).toBeUndefined()
        expect(await session.filesystem.lookup("/usr/bin/mask-fixture")).toBeUndefined()
        expect(await session.filesystem.lookup("/hooks/pre-commit")).toBeUndefined()
      },
    }
    const sharedAfterCase: FamilyAcceptanceCase = {
      name: "shared grep runs after git-wasi in the shared runtime",
      family: FAMILY.GREP,
      run: async (session) => {
        runtimeIdsByCase.set(sharedAfterCase.name, session.runtime)
        await expectCommandExitCode(session, "/usr/bin/grep", GREP_EXIT_CODE)
      },
    }

    const cases: FamilyAcceptanceCase[] = [sharedBeforeCase]
      .concat(gitCases)
      .concat([sharedAfterCase])
    const manifest: BrowserQualificationManifest = {
      families: [sharedShellFamily, gitFamily, grepFamily],
    }

    const result = await executeBrowserQualificationManifest({
      manifest,
      cases,
      createRuntime,
      observedAssetPaths,
      fetchWasm: async (program) => {
        observedAssetPaths.push(program.url)
        const bytes = assets.get(program.url)
        assert.ok(bytes, `Unexpected asset fetch ${program.url}`)
        return bytes
      },
    })

    // Exact ordered case results are preserved even though git-wasi ran in an isolated runtime.
    expect(result.completed).toEqual(cases.map((entry) => entry.name))
    expect(result.runtimeCount).toBe(2)
    expect(result.disposed).toBe(true)

    // Shared cases share one runtime; all 5 git-wasi cases share one distinct isolated runtime.
    const sharedRuntime = runtimeIdsByCase.get(sharedBeforeCase.name)
    const gitRuntime = runtimeIdsByCase.get(realGitCaseNames[0]!)
    expect(sharedRuntime).toBeDefined()
    expect(gitRuntime).toBeDefined()
    expect(sharedRuntime).not.toBe(gitRuntime)
    expect(runtimeIdsByCase.get(sharedAfterCase.name)).toBe(sharedRuntime)
    for (const gitCaseName of realGitCaseNames) {
      expect(runtimeIdsByCase.get(gitCaseName)).toBe(gitRuntime)
    }

    // All four git-wasi helper fetches are recorded and pass assertBrowserHelperFetches.
    assertBrowserHelperFetches([FAMILY.AWK, FAMILY.GIT_WASI, FAMILY.GREP], observedAssetPaths)
    expect(result.fetchedPrograms).toEqual(["git", "shared-sh", "grep", "git"])
  }, 30_000)

  test("single-family git-wasi runs in one isolated runtime with all five cases and helpers", async () => {
    const { assets, gitFamily } = buildTestFixtures()
    const realGitCaseNames = acceptanceCasesForFamilies([FAMILY.GIT_WASI]).map(
      (entry) => entry.name,
    )
    const observedAssetPaths: string[] = []
    const gitCases: FamilyAcceptanceCase[] = [
      {
        name: realGitCaseNames[0]!,
        family: FAMILY.GIT_WASI,
        run: (session) => expectCommandExitCode(session, "/usr/bin/git", GIT_MAIN_EXIT_CODE),
      },
      {
        name: realGitCaseNames[1]!,
        family: FAMILY.GIT_WASI,
        run: async (session) => {
          await expectCommandExitCode(session, "/usr/bin/clean-fixture", GIT_CLEAN_EXIT_CODE)
          await expectCommandExitCode(session, "/usr/bin/mask-fixture", GIT_MASK_EXIT_CODE)
        },
      },
      {
        name: realGitCaseNames[2]!,
        family: FAMILY.GIT_WASI,
        run: (session) => expectCommandExitCode(session, "/bin/sh", GIT_SYNTHETIC_SH_EXIT_CODE),
      },
      {
        name: realGitCaseNames[3]!,
        family: FAMILY.GIT_WASI,
        run: (session) => expectCommandExitCode(session, "/hooks/pre-commit", GIT_HOOK_EXIT_CODE),
      },
      {
        name: realGitCaseNames[4]!,
        family: FAMILY.GIT_WASI,
        run: (session) => expectCommandExitCode(session, "/usr/bin/git", GIT_MAIN_EXIT_CODE),
      },
    ]

    const result = await executeBrowserQualificationManifest({
      manifest: { families: [gitFamily] },
      cases: gitCases,
      createRuntime,
      observedAssetPaths,
      fetchWasm: async (program) => {
        observedAssetPaths.push(program.url)
        const bytes = assets.get(program.url)
        assert.ok(bytes, `Unexpected asset fetch ${program.url}`)
        return bytes
      },
    })

    expect(result.completed).toEqual(realGitCaseNames)
    expect(result.runtimeCount).toBe(1)
    expect(result.disposed).toBe(true)
    assertBrowserHelperFetches([FAMILY.GIT_WASI], observedAssetPaths)
    expect(result.fetchedPrograms).toEqual(["git"])
  }, 30_000)

  test("disposes created runtimes even when an acceptance case throws", async () => {
    const { assets, grepFamily } = buildTestFixtures()
    const created: ReturnType<typeof createRuntime>[] = []
    const failingCase: FamilyAcceptanceCase = {
      name: "grep failure disposes runtime",
      family: FAMILY.GREP,
      run: async () => {
        throw new Error("simulated acceptance failure")
      },
    }

    await assert.rejects(
      executeBrowserQualificationManifest({
        manifest: { families: [grepFamily] },
        cases: [failingCase],
        createRuntime: () => {
          const runtime = createRuntime()
          created.push(runtime)
          return runtime
        },
        observedAssetPaths: [],
        fetchWasm: async (program) => {
          const bytes = assets.get(program.url)
          assert.ok(bytes, `Unexpected asset fetch ${program.url}`)
          return bytes
        },
      }),
      /simulated acceptance failure/,
    )

    expect(created).toHaveLength(1)
    expect(created[0]!.disposed).toBe(true)
  }, 30_000)

  test("runs scheduleAfterRuntimeDispose tasks sequentially after disposing the scope runtime", async () => {
    const { assets, grepFamily } = buildTestFixtures()
    const created: ReturnType<typeof createRuntime>[] = []
    let scopeRuntimeDisposedBeforeTask = false
    let postTaskRan = false

    const deferredCase: FamilyAcceptanceCase = {
      name: "grep schedules post-dispose runtime task",
      family: FAMILY.GREP,
      run: async (session) => {
        const scopeRuntime = session.runtime
        await expectCommandExitCode(session, "/usr/bin/grep", GREP_EXIT_CODE)
        session.scheduleAfterRuntimeDispose?.(async (createNextRuntime) => {
          scopeRuntimeDisposedBeforeTask = scopeRuntime.disposed
          const next = createNextRuntime()
          try {
            postTaskRan = true
          } finally {
            await next.dispose()
          }
        })
      },
    }

    const result = await executeBrowserQualificationManifest({
      manifest: { families: [grepFamily] },
      cases: [deferredCase],
      createRuntime: () => {
        const runtime = createRuntime()
        created.push(runtime)
        return runtime
      },
      observedAssetPaths: [],
      fetchWasm: async (program) => {
        const bytes = assets.get(program.url)
        assert.ok(bytes, `Unexpected asset fetch ${program.url}`)
        return bytes
      },
    })

    expect(postTaskRan).toBe(true)
    expect(scopeRuntimeDisposedBeforeTask).toBe(true)
    expect(created).toHaveLength(2)
    expect(result.runtimeCount).toBe(2)
    expect(result.disposed).toBe(true)
  }, 30_000)

  test("lazily hydrates own non-root payloads and cross-family requires in an isolated runtime scope", async () => {
    const encoder = new TextEncoder()
    const { assets, grepFamily } = buildTestFixtures()
    const ownArchive = createDeterministicTarGz([
      { path: "datafiles/config.ocio", bytes: encoder.encode("ocio: 2\n"), mode: 0o644 },
    ])
    const stdlibArchive = createDeterministicTarGz([
      { path: "usr/local/lib/python3.15/os.py", bytes: encoder.encode("# os\n"), mode: 0o644 },
    ])
    const ownPayload: BrowserPayloadDescriptor = {
      name: "resources",
      filename: "grep-resources.tgz",
      mountPath: "/usr/share/blender/5.2",
      url: "/dist/grep/grep-resources.tgz",
      descriptor: describePayloadArchive(ownArchive, "grep-resources.tgz").descriptor,
    }
    const stdlibPayload: BrowserPayloadDescriptor = {
      name: PYTHON_STDLIB_PAYLOAD,
      filename: "python-stdlib.tgz",
      mountPath: "/",
      url: "/dist/python/python-stdlib.tgz",
      descriptor: describePayloadArchive(stdlibArchive, "python-stdlib.tgz").descriptor,
    }
    const payloadBytes = new Map<string, Uint8Array>([
      [ownPayload.url, ownArchive],
      [stdlibPayload.url, stdlibArchive],
    ])
    const pythonFamily: BrowserFamilyDescriptor = {
      family: FAMILY.PYTHON,
      programs: [],
      helpers: [],
      payloads: [stdlibPayload],
    }
    const requiringFamily: BrowserFamilyDescriptor = {
      ...grepFamily,
      payloads: [ownPayload],
      requires: [{ family: FAMILY.PYTHON, payload: PYTHON_STDLIB_PAYLOAD }],
    }

    const plan = partitionBrowserFamilies([pythonFamily, requiringFamily])
    expect(plan.isolated.map((entry) => entry.family)).toEqual([FAMILY.GREP])
    expect(
      resolveBrowserFamilyPayloads([pythonFamily, requiringFamily], requiringFamily).map(
        (entry) => entry.filename,
      ),
    ).toEqual(["grep-resources.tgz", "python-stdlib.tgz"])

    const hydratedUrls: string[] = []
    const observedAssetPaths: string[] = []
    let sawFilesBeforeRun = false
    let ownContent = ""
    let requiredContent = ""

    const payloadCase: FamilyAcceptanceCase = {
      name: "grep hydrates own non-root payload and cross-family python/stdlib lazily",
      family: FAMILY.GREP,
      run: async (session) => {
        const beforeOwn = await session.filesystem.lookup(
          "/usr/share/blender/5.2/datafiles/config.ocio",
        )
        const beforeStdlib = await session.filesystem.lookup("/usr/local/lib/python3.15/os.py")
        sawFilesBeforeRun = beforeOwn !== undefined || beforeStdlib !== undefined
        await expectCommandExitCode(session, "/usr/bin/grep", GREP_EXIT_CODE)
        ownContent =
          (await session.filesystem.readText("/usr/share/blender/5.2/datafiles/config.ocio")) ?? ""
        requiredContent =
          (await session.filesystem.readText("/usr/local/lib/python3.15/os.py")) ?? ""
      },
    }

    const result = await executeBrowserQualificationManifest({
      manifest: { families: [pythonFamily, requiringFamily] },
      cases: [payloadCase],
      createRuntime,
      observedAssetPaths,
      fetchWasm: async (program) => {
        observedAssetPaths.push(program.url)
        const bytes = assets.get(program.url)
        assert.ok(bytes, `Unexpected wasm fetch ${program.url}`)
        return bytes
      },
      hydratePayloads: async (runtime, payloads) => {
        const mounted = payloads.map((payload) => {
          hydratedUrls.push(payload.url)
          observedAssetPaths.push(payload.url)
          const compressed = payloadBytes.get(payload.url)
          assert.ok(compressed, `Unexpected payload fetch ${payload.url}`)
          const tarBytes = new Uint8Array(gunzipSync(compressed))
          const files = parseDeterministicPayloadTar(tarBytes, payload.descriptor, payload.filename)
          return { label: payload.filename, mountPath: payload.mountPath, files }
        })
        await hydrateMountedPayloads(runtime.filesystem, mounted)
      },
    })

    expect(sawFilesBeforeRun).toBe(false)
    expect(ownContent).toBe("ocio: 2\n")
    expect(requiredContent).toBe("# os\n")
    expect(hydratedUrls).toEqual([ownPayload.url, stdlibPayload.url])
    expect(result.disposed).toBe(true)

    expect(() => resolveBrowserFamilyPayloads([requiringFamily], requiringFamily)).toThrow(
      /missing from browser manifest/,
    )
  }, 30_000)
})

test("the cases that browsers read import nothing from Node", async () => {
  const found: string[] = []
  const noteNodeModules: BunPlugin = {
    name: "note-node-modules",
    setup(build) {
      build.onResolve({ filter: /^node:/ }, ({ path, importer }) => {
        found.push(`${importer} imports ${path}`)
        return { path, external: true }
      })
    },
  }
  const { success } = await Bun.build({
    entrypoints: [join(import.meta.dir, "../family-acceptance.ts")],
    external: ["@waffle-os/*"],
    plugins: [noteNodeModules],
    target: "browser",
  })
  expect(success).toBe(true)
  expect(found).toEqual([])
})
