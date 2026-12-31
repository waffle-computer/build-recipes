import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { FAMILY } from "../../../tools/release-schema.ts"
import { compiledSourceNotices, familyUpstream } from "../../../tools/notices/compiled-sources.ts"
import type { ProgramPackage } from "@waffle-os/runtime/programs"
import {
  runFamilyAcceptance,
  type Execution,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts"
import {
  loadWafflifyPreparation,
  stripWasmNames,
  validateProgramDerivation,
} from "@waffle-os/runtime/tooling"
import { RUNTIME_WORKER, runtimeWorkerUrl } from "../../../tools/family-runtime-helpers.ts"
import {
  clearSourceLock,
  ensureNativeClearOracle,
  verifyClearSourceFiles,
  type NativeClearOracle,
} from "../scripts/build-clear.ts"
import { packageRoot } from "../scripts/build-config.ts"
import { loadCoreutilsPrograms } from "./helpers/staged-coreutils.ts"

const decoder = new TextDecoder()
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

function scratchRoot(): string {
  const configured = process.env.CLEAR_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? tmpdir()
  return existsSync(configured) ? configured : tmpdir()
}

interface OracleResult {
  readonly status: number
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
}

function runNativeOracle(
  oracle: NativeClearOracle,
  args: readonly string[],
  env: Record<string, string>,
): OracleResult {
  const childEnv: NodeJS.ProcessEnv = { TERMINFO: oracle.terminfo, ...env }
  const result = spawnSync(oracle.clear, Array.from(args), {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  assert.ok(result.status !== null, "native clear exited without a status code")
  return {
    status: result.status,
    stdout: new Uint8Array(result.stdout),
    stderr: new Uint8Array(result.stderr),
  }
}

function compileTerminfoEntry(
  oracle: NativeClearOracle,
  directory: string,
  name: string,
  capabilities: string,
): Uint8Array {
  const srcPath = resolve(directory, `${name}.ti`)
  const dbDir = resolve(directory, "db")
  mkdirSync(dbDir, { recursive: true })
  writeFileSync(srcPath, `${name}|Waffle custom test terminal,\n\t${capabilities},\n`)
  execFileSync(oracle.tic, ["-o", dbDir, "-x", srcPath], { stdio: "pipe", timeout: 15_000 })
  const compiled = resolve(dbDir, name[0]!, name)
  assert.ok(existsSync(compiled), `tic did not compile ${name}`)
  return new Uint8Array(readFileSync(compiled))
}

function compileCustomTerminfo(
  oracle: NativeClearOracle,
  directory: string,
  name: string,
  clearSeq: string,
  e3Seq: string,
): Uint8Array {
  return compileTerminfoEntry(oracle, directory, name, `clear=${clearSeq}, E3=${e3Seq}`)
}

type CoreutilsCatalog = ReturnType<typeof loadCoreutilsPrograms>

interface PackedConsumer {
  readonly directory: string
  readonly coreutils: CoreutilsCatalog
  readonly wasmPath: string
}

async function preparePackedConsumer(_scratch: string): Promise<PackedConsumer> {
  const wasmPath = realpathSync(resolve(packageRoot, "dist/clear.wasm"))
  const stagedBytes = readFileSync(wasmPath)
  assert.ok(stripWasmNames(stagedBytes) === stagedBytes, "Staged clear.wasm retains name section")

  const receipt: unknown = JSON.parse(
    readFileSync(resolve(packageRoot, "dist/clear-program.json"), "utf8"),
  )
  validateProgramDerivation(
    receipt,
    stagedBytes,
    undefined,
    undefined,
    await loadWafflifyPreparation(),
  )
  assert.ok(
    gunzipSync(readFileSync(`${wasmPath}.gz`)).equals(stagedBytes),
    "Staged clear.wasm.gz readback mismatch",
  )
  assert.ok(
    brotliDecompressSync(readFileSync(`${wasmPath}.br`)).equals(stagedBytes),
    "Staged clear.wasm.br readback mismatch",
  )

  const licenseBytes = readFileSync(resolve(packageRoot, clearSourceLock.license.localPath))
  assert.equal(sha256(licenseBytes), clearSourceLock.license.sha256, "ncurses COPYING")
  const noticesPath = resolve(packageRoot, "dist/THIRD_PARTY_NOTICES.txt")
  assert.ok(existsSync(noticesPath), "THIRD_PARTY_NOTICES.txt is missing")
  const notices = readFileSync(noticesPath, "utf8")
  assert.match(notices, /## ncurses 6\.6 \/ COPYING/)
  assert.ok(notices.includes("Thomas E. Dickey"), "Notices missing ncurses copyright")
  assert.ok(notices.includes(compiledSourceNotices(familyUpstream(FAMILY.COREUTILS))))

  return { directory: packageRoot, coreutils: loadCoreutilsPrograms({ only: ["clear"] }), wasmPath }
}

async function execClear(
  session: FamilyAcceptanceSession,
  args: readonly string[],
  env: Record<string, string>,
  options: { executable?: string; closeStdout?: boolean; cwd?: string } = {},
): Promise<Execution> {
  const stdin = session.filledPipe("")
  const fds = options.closeStdout
    ? [
        { child: 0, parent: stdin },
        { child: 2, parent: 2 },
      ]
    : [
        { child: 0, parent: stdin },
        { child: 1, parent: 1 },
        { child: 2, parent: 2 },
      ]
  try {
    return await session.exec({
      executable: options.executable ?? "/usr/bin/clear",
      argv: ["clear"].concat(args),
      cwd: options.cwd ?? "/",
      env: { PATH: "/usr/bin:/bin", ...env },
      fds,
    })
  } finally {
    session.descriptors.close(stdin)
  }
}

function assertMatchesOracle(actual: Execution, expected: OracleResult, label: string): void {
  assert.equal(actual.exit.kind, "exited", `${label}: ${JSON.stringify(actual.exit)}`)
  assert.equal(
    actual.exit.status,
    expected.status,
    `${label}: status mismatch (stderr=${JSON.stringify(decoder.decode(actual.stderr))})`,
  )
  assert.deepEqual(actual.stdout, expected.stdout, `${label}: stdout mismatch`)
  assert.equal(
    actual.stderr.length > 0,
    expected.stderr.length > 0,
    `${label}: stderr presence mismatch (actual=${JSON.stringify(decoder.decode(actual.stderr))}, expected=${JSON.stringify(decoder.decode(expected.stderr))})`,
  )
}

async function qualifyFallbacksAndFlags(
  session: FamilyAcceptanceSession,
  oracle: NativeClearOracle,
): Promise<void> {
  const cases: Array<{ label: string; args: string[]; env: Record<string, string> }> = [
    { label: "xterm default", args: [], env: { TERM: "xterm" } },
    { label: "xterm -x", args: ["-x"], env: { TERM: "xterm" } },
    { label: "xterm -xx", args: ["-xx"], env: { TERM: "xterm" } },
    { label: "xterm --", args: ["--"], env: { TERM: "xterm" } },
    { label: "xterm -x --", args: ["-x", "--"], env: { TERM: "xterm" } },
    { label: "xterm-256color default", args: [], env: { TERM: "xterm-256color" } },
    { label: "xterm-256color -x", args: ["-x"], env: { TERM: "xterm-256color" } },
    { label: "ghostty default", args: [], env: { TERM: "ghostty" } },
    { label: "ghostty -x", args: ["-x"], env: { TERM: "ghostty" } },
    { label: "vt100 default", args: [], env: { TERM: "vt100" } },
    { label: "ansi default", args: [], env: { TERM: "ansi" } },
    { label: "screen default", args: [], env: { TERM: "screen" } },
    { label: "tmux-256color default", args: [], env: { TERM: "tmux-256color" } },
    { label: "tmux-256color -x", args: ["-x"], env: { TERM: "tmux-256color" } },
    { label: "explicit -T without TERM", args: ["-T", "xterm"], env: {} },
    { label: "attached -Txterm", args: ["-Txterm"], env: {} },
    { label: "combined -xT xterm", args: ["-xT", "xterm"], env: {} },
    { label: "explicit -T overrides invalid TERM", args: ["-T", "vt100"], env: { TERM: "bogus" } },
    { label: "last -T wins", args: ["-T", "dumb", "-T", "xterm-256color"], env: {} },
    { label: "last -T with -x", args: ["-T", "xterm", "-x"], env: {} },
    { label: "version -V", args: ["-V"], env: {} },
  ]
  for (const item of cases) {
    const actual = await execClear(session, item.args, item.env)
    const expected = runNativeOracle(oracle, item.args, item.env)
    assertMatchesOracle(actual, expected, item.label)
  }
  const version = await execClear(session, ["-V"], {})
  assert.equal(decoder.decode(version.stdout), `${clearSourceLock.oracle.version}\n`)
  for (const args of [[], ["-x"]]) {
    const alias = await execClear(
      session,
      args,
      { TERM: "xterm-ghostty" },
      {
        executable: "/bin/clear",
      },
    )
    const ghostty = runNativeOracle(oracle, args, { TERM: "ghostty" })
    assertMatchesOracle(alias, ghostty, `xterm-ghostty ${args.join(" ")}`)
  }
}

async function qualifyVfsTerminfo(
  session: FamilyAcceptanceSession,
  oracle: NativeClearOracle,
  scratch: string,
): Promise<void> {
  const customDir = resolve(scratch, "terminfo-custom")
  const overrideDir = resolve(scratch, "terminfo-override")
  const defaultDir = resolve(scratch, "terminfo-default")
  const customEntry = compileCustomTerminfo(
    oracle,
    customDir,
    "waffle-test-term",
    "\\E[99Z",
    "\\E[88Z",
  )
  const overrideEntry = compileCustomTerminfo(oracle, overrideDir, "xterm", "\\E[77Z", "\\E[66Z")
  const defaultEntry = compileCustomTerminfo(
    oracle,
    defaultDir,
    "waffle-default-term",
    "\\E[55Z",
    "\\E[44Z",
  )
  const e3OnlyDir = resolve(scratch, "terminfo-e3-only")
  const e3OnlyEntry = compileTerminfoEntry(oracle, e3OnlyDir, "waffle-e3-only", "E3=\\E[88Z")

  await session.filesystem.mkdirp("/custom/terminfo/w")
  await session.filesystem.writeFile("/custom/terminfo/w/waffle-test-term", customEntry)
  for (const args of [[], ["-x"]]) {
    const actual = await execClear(session, args, {
      TERM: "waffle-test-term",
      TERMINFO: "/custom/terminfo",
    })
    const expected = runNativeOracle(oracle, args, {
      TERM: "waffle-test-term",
      TERMINFO: resolve(customDir, "db"),
    })
    assertMatchesOracle(actual, expected, `VFS TERMINFO custom ${args.join(" ")}`)
  }

  await session.filesystem.mkdirp("/override/terminfo/x")
  await session.filesystem.writeFile("/override/terminfo/x/xterm", overrideEntry)
  for (const args of [[], ["-x"]]) {
    const actual = await execClear(session, args, {
      TERM: "xterm",
      TERMINFO: "/override/terminfo",
    })
    const expected = runNativeOracle(oracle, args, {
      TERM: "xterm",
      TERMINFO: resolve(overrideDir, "db"),
    })
    assertMatchesOracle(actual, expected, `VFS TERMINFO override xterm ${args.join(" ")}`)
  }

  await session.filesystem.mkdirp("/usr/share/terminfo/w")
  await session.filesystem.writeFile("/usr/share/terminfo/w/waffle-default-term", defaultEntry)
  for (const args of [[], ["-x"]]) {
    const actual = await execClear(session, args, { TERM: "waffle-default-term" })
    const expected = runNativeOracle(oracle, args, {
      TERM: "waffle-default-term",
      TERMINFO: resolve(defaultDir, "db"),
    })
    assertMatchesOracle(actual, expected, `VFS default /usr/share/terminfo ${args.join(" ")}`)
  }

  await session.filesystem.mkdirp("/e3only/terminfo/w")
  await session.filesystem.writeFile("/e3only/terminfo/w/waffle-e3-only", e3OnlyEntry)
  for (const args of [[], ["-x"]]) {
    const actual = await execClear(session, args, {
      TERM: "waffle-e3-only",
      TERMINFO: "/e3only/terminfo",
    })
    const expected = runNativeOracle(oracle, args, {
      TERM: "waffle-e3-only",
      TERMINFO: resolve(e3OnlyDir, "db"),
    })
    assertMatchesOracle(actual, expected, `VFS E3-only open stdout ${args.join(" ")}`)
  }
  const e3OnlyClosed = await execClear(
    session,
    [],
    { TERM: "waffle-e3-only", TERMINFO: "/e3only/terminfo" },
    { closeStdout: true },
  )
  assert.equal(e3OnlyClosed.exit.status, 1, "E3-only closed stdout status")
  assert.equal(e3OnlyClosed.stdout.length, 0, "E3-only closed stdout bytes")
  assert.match(
    decoder.decode(e3OnlyClosed.stderr),
    /clear: write failed:/,
    "stdout write failure must take precedence when clear_cmd emits E3 yet returns ERR",
  )
  const e3OnlyClosedSkipE3 = await execClear(
    session,
    ["-x"],
    { TERM: "waffle-e3-only", TERMINFO: "/e3only/terminfo" },
    { closeStdout: true },
  )
  assert.equal(e3OnlyClosedSkipE3.exit.status, 1, "E3-only -x closed stdout status")
  assert.equal(e3OnlyClosedSkipE3.stdout.length, 0, "E3-only -x closed stdout bytes")
  assert.equal(
    e3OnlyClosedSkipE3.stderr.length,
    0,
    "E3-only -x writes nothing and must not fabricate a write failure",
  )

  await qualifyCwdRelativeTerminfo(session, oracle, scratch)
}

async function qualifyCwdRelativeTerminfo(
  session: FamilyAcceptanceSession,
  oracle: NativeClearOracle,
  scratch: string,
): Promise<void> {
  const realDir = resolve(scratch, "terminfo-cwd-real")
  const decoyDir = resolve(scratch, "terminfo-cwd-decoy")
  const realEntry = compileCustomTerminfo(oracle, realDir, "waffle-cwd-term", "\\E[31Z", "\\E[32Z")
  const decoyEntry = compileCustomTerminfo(
    oracle,
    decoyDir,
    "waffle-cwd-term",
    "\\E[61Z",
    "\\E[62Z",
  )
  await session.filesystem.mkdirp("/cwd-clear/work/rel-terminfo/w")
  await session.filesystem.writeFile("/cwd-clear/work/rel-terminfo/w/waffle-cwd-term", realEntry)
  await session.filesystem.mkdirp("/cwd-clear/decoy/rel-terminfo/w")
  await session.filesystem.writeFile("/cwd-clear/decoy/rel-terminfo/w/waffle-cwd-term", decoyEntry)
  const expected = runNativeOracle(oracle, [], {
    TERM: "waffle-cwd-term",
    TERMINFO: resolve(realDir, "db"),
  })
  for (const [label, env] of [
    ["absent PWD", { TERM: "waffle-cwd-term", TERMINFO: "rel-terminfo" }],
    ["forged PWD", { TERM: "waffle-cwd-term", TERMINFO: "rel-terminfo", PWD: "/cwd-clear/decoy" }],
  ] as const) {
    const actual = await execClear(session, [], { ...env }, { cwd: "/cwd-clear/work" })
    assertMatchesOracle(actual, expected, `VFS relative TERMINFO (${label})`)
  }
}

async function qualifyInvalidAndClosedStdout(
  session: FamilyAcceptanceSession,
  oracle: NativeClearOracle,
): Promise<void> {
  const invalidCases: Array<{ label: string; args: string[]; env: Record<string, string> }> = [
    { label: "missing TERM", args: [], env: {} },
    { label: "empty TERM", args: [], env: { TERM: "" } },
    { label: "unknown TERM", args: [], env: { TERM: "waffle-no-such-terminal" } },
    { label: "custom unknown TERM", args: [], env: { TERM: "xterm-custom" } },
    { label: "dumb TERM", args: [], env: { TERM: "dumb" } },
    { label: "dumb via -T", args: ["-T", "dumb"], env: { TERM: "xterm" } },
    { label: "empty -T", args: ["-T", ""], env: { TERM: "xterm" } },
    { label: "unknown -T", args: ["-T", "waffle-no-such-terminal"], env: { TERM: "xterm" } },
    { label: "missing -T arg", args: ["-T"], env: { TERM: "xterm" } },
    { label: "invalid flag -z", args: ["-z"], env: { TERM: "xterm" } },
    { label: "invalid long flag --bad", args: ["--bad"], env: { TERM: "xterm" } },
    { label: "operand file", args: ["file"], env: { TERM: "xterm" } },
    { label: "operand after --", args: ["--", "file"], env: { TERM: "xterm" } },
  ]
  for (const item of invalidCases) {
    const actual = await execClear(session, item.args, item.env)
    const expected = runNativeOracle(oracle, item.args, item.env)
    assertMatchesOracle(actual, expected, item.label)
  }

  const closedWriteCases: Array<{ label: string; args: string[]; env: Record<string, string> }> = [
    { label: "closed stdout default", args: [], env: { TERM: "xterm" } },
    { label: "closed stdout -x", args: ["-x"], env: { TERM: "xterm-256color" } },
    { label: "closed stdout -V", args: ["-V"], env: {} },
  ]
  for (const item of closedWriteCases) {
    const actual = await execClear(session, item.args, item.env, { closeStdout: true })
    assert.equal(actual.exit.status, 1, item.label)
    assert.equal(actual.stdout.length, 0, item.label)
    assert.match(decoder.decode(actual.stderr), /clear: write failed:/, item.label)
  }

  const closedInvalid = await execClear(
    session,
    [],
    { TERM: "waffle-no-such-terminal" },
    { closeStdout: true },
  )
  assert.equal(closedInvalid.exit.status, 1)
  assert.equal(closedInvalid.stdout.length, 0)
  assert.match(decoder.decode(closedInvalid.stderr), /unknown terminal type/)
}

test("packed upstream ncurses 6.6 clear qualifies in a real Waffle worker against native upstream", async () => {
  verifyClearSourceFiles()
  const oracle = await ensureNativeClearOracle()
  const baseScratch = scratchRoot()
  mkdirSync(baseScratch, { recursive: true })
  const scratch = mkdtempSync(resolve(baseScratch, "waffle-clear-packed-"))
  const fetches: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = new Proxy(originalFetch, {
    apply(target, receiver, args) {
      fetches.push(String(args[0]))
      return Reflect.apply(target, receiver, args)
    },
  })
  const empty: ProgramPackage = { name: "empty-clear-session", programs: [] }
  let runtime: ReturnType<typeof createRuntime> | undefined
  try {
    const packed = await preparePackedConsumer(scratch)
    const selection = packed.coreutils.pick("clear", "/bin/clear")
    assert.equal(selection.programs.length, 1)
    const clearProgram = selection.programs[0]
    assert.ok(clearProgram?.wasm)
    assert.equal(realpathSync(fileURLToPath(clearProgram.wasm)), packed.wasmPath)

    runtime = createRuntime({
      workers: { fs: runtimeWorkerUrl(RUNTIME_WORKER.FS) },
      filesystem: {
        storage: "memory",
      },
      programs: { onDemand: [selection] },
    })
    await runtime.programs.ready
    const handle = runtime.programs.get("clear")
    assert.ok(handle)
    assert.equal(handle.state.kind, "registered")
    assert.equal(runtime.programs.get("/bin/clear"), handle)
    assert.equal(fetches.length, 0, "on-demand registration must not fetch clear.wasm")

    await runFamilyAcceptance({
      runtime,
      workerUrl: runtimeWorkerUrl(RUNTIME_WORKER.PREVIEW1),
      assets: { coreutils: empty, findutils: empty, grep: empty, sed: empty, ripgrep: empty },
      cases: [
        {
          name: "packed upstream clear terminfo, flags, closed stdout, and invalid terminals",
          family: "coreutils",
          run: async (session) => {
            await qualifyFallbacksAndFlags(session, oracle)
            await qualifyVfsTerminfo(session, oracle, scratch)
            await qualifyInvalidAndClosedStdout(session, oracle)
            assert.equal(handle.state.kind, "loaded")
            assert.equal(fetches.length, 1, "clear.wasm must load lazily once across aliases")
            assert.ok(fetches[0]?.endsWith("/dist/clear.wasm"))
            assert.deepEqual(session.descriptors.inheritable(), [0, 1, 2])
          },
        },
      ],
    })

    await handle.remove()
    assert.equal(handle.state.kind, "removed")
    assert.equal(await runtime.filesystem.lookup("/usr/bin/clear"), undefined)
    assert.equal(await runtime.filesystem.lookup("/bin/clear"), undefined)
  } finally {
    globalThis.fetch = originalFetch
    await runtime?.dispose()
    rmSync(scratch, { recursive: true, force: true })
  }
  assert.equal(runtime?.disposed, true)
}, 120_000)
