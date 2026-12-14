import type { OperationImage, Runtime } from "@waffle-os/runtime"
import {
  createSharedControlAllocator,
  createWorkerProcessTransport,
  WorkerPipeHost,
  type DescriptorBinding,
  type ProcessExit,
  type RuntimeSupervisor,
  publishHostSpawn,
  Signal,
} from "@waffle-os/runtime/adapter/host"
import {
  DescriptorTable,
  FilesystemClient,
  createFilesystemDescriptorCodec,
  createRuntimeTerminalCodec,
  workerProcessPipeRegistry,
  ownerAttachmentPort,
  WorkerProcessClient,
  type WorkerProcessMessage,
  SignalClaim,
} from "@waffle-os/runtime/adapter/worker"
import {
  installPrograms,
  type GuestLauncher,
  type ProgramInstallation,
  type ProgramPackage,
} from "@waffle-os/runtime/programs"
import type { CanonicalFamily } from "./release-schema.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const PIPE_READ_RIGHTS = (1n << 1n) | (1n << 21n) | (1n << 27n)
const FILE_READ_RIGHTS = PIPE_READ_RIGHTS | (1n << 2n) | (1n << 5n)
const DIR_READ_RIGHTS = (1n << 14n) | (1n << 21n)
const WRITE_RIGHTS = (1n << 6n) | (1n << 21n) | (1n << 27n)

const RedirectAccess = {
  READ: "read",
  WRITE: "write",
} as const satisfies Record<string, Parameters<FilesystemClient["openAsync"]>[1]["access"]>

const PATH = "/usr/bin:/bin"

export type FamilyAcceptanceAssets = Partial<Record<CanonicalFamily, ProgramPackage>>

export interface LaunchRequest {
  readonly executable: string
  readonly argv: string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly fds: DescriptorBinding[]
}

interface LaunchRecord extends Omit<LaunchRequest, "fds"> {
  readonly fds: readonly number[]
}

export interface Execution {
  readonly exit: ProcessExit
  readonly stdout: Uint8Array
  readonly stderr: Uint8Array
  readonly launches: readonly LaunchRecord[]
}

export interface RunningProgram {
  readonly exit: Promise<ProcessExit>
  readonly interrupt: () => Promise<void>
}

export interface FamilyAcceptanceCase {
  readonly name: string
  readonly family: CanonicalFamily
  readonly run: (session: FamilyAcceptanceSession) => Promise<void>
}

export interface FamilyAcceptanceSession {
  readonly runtime: Runtime
  readonly filesystem: Runtime["filesystem"]
  readonly descriptors: DescriptorTable
  exec(request: LaunchRequest): Promise<Execution>
  spawn(request: LaunchRequest): Promise<RunningProgram>
  filledPipe(input: string | Uint8Array): number
  pipe(): ReturnType<WorkerPipeHost["createPipe"]>
  outputFile(path: string): Promise<number>
  inputFile(path: string, offset?: number, rights?: bigint): Promise<number>
  directoryFile(path: string, rights?: bigint): Promise<number>
  outputBytes(): { stdout: number; stderr: number }
  resetOutput(): void
  waitForOutput(text: string): Promise<void>
  umask(mask: number): number
  dispose(): Promise<void>
}

export interface FamilyAcceptanceOptions {
  readonly runtime: Runtime
  readonly workerUrl: URL
  readonly assets?: FamilyAcceptanceAssets
  readonly packages?: readonly ProgramPackage[]
  readonly cases?: readonly FamilyAcceptanceCase[]
  readonly redirectFiles?: boolean
}

interface InstalledSession {
  readonly session: FamilyAcceptanceSession
  readonly installation: ProgramInstallation
}

export interface ProgramAcceptanceOptions {
  readonly runtime: Runtime
  readonly workerUrl: URL
  readonly packages: readonly ProgramPackage[]
  readonly redirectFiles?: boolean
}

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

function required<T>(value: T | undefined, label: string): T {
  assert(value !== undefined, `Missing value: ${label}`)
  return value
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const result = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

function toBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? encoder.encode(value) : value
}

export function commandRequest(
  argv: string[],
  cwd = "/",
  fds: DescriptorBinding[] = [],
  closed: readonly number[] = [],
  envOverrides: Readonly<Record<string, string>> = {},
): LaunchRequest {
  const program = required(argv[0], "argv[0]")
  return {
    executable: `/usr/bin/${program}`,
    argv,
    cwd,
    env: { PATH, PWD: cwd, ...envOverrides },
    fds: [0, 1, 2]
      .filter((fd) => !closed.includes(fd) && !fds.some((binding) => binding.child === fd))
      .map((fd) => ({ child: fd, parent: fd }))
      .concat(fds),
  }
}

export function stdinCommandRequest(
  session: FamilyAcceptanceSession,
  argv: string[],
  input: string | Uint8Array,
  cwd = "/",
  envOverrides: Readonly<Record<string, string>> = {},
): LaunchRequest {
  const parent = session.filledPipe(input)
  return commandRequest(argv, cwd, [{ child: 0, parent }], [], envOverrides)
}

function expectBytes(actual: Uint8Array, expected: string | Uint8Array, label: string): void {
  const wanted = toBytes(expected)
  assert(
    actual.length === wanted.length,
    `${label}: byte length ${actual.length} != ${wanted.length}; actual=${JSON.stringify(decoder.decode(actual))}`,
  )
  for (let index = 0; index < actual.length; index += 1) {
    assert(actual[index] === wanted[index], `${label}: byte ${index} differs`)
  }
}

function expectExit(exit: ProcessExit, code: number): void {
  assert(
    exit.kind === "exited" && exit.code === code,
    `Unexpected process exit: ${JSON.stringify(exit)}`,
  )
}

function normalizedEnv(env: Record<string, string>): string {
  return JSON.stringify(
    Object.entries(env).toSorted(([left], [right]) => left.localeCompare(right)),
  )
}

function expectLaunch(result: Execution, expected: LaunchRequest): void {
  assert(result.launches.length === 1, `Expected one launch, got ${result.launches.length}`)
  const actual = required(result.launches[0], "launch record")
  assert(actual.executable === expected.executable, "Executable changed at launch")
  assert(JSON.stringify(actual.argv) === JSON.stringify(expected.argv), "argv changed at launch")
  assert(actual.cwd === expected.cwd, `cwd changed at launch: ${actual.cwd}`)
  assert(normalizedEnv(actual.env) === normalizedEnv(expected.env), "env changed at launch")
  const expectedFds = expected.fds.map((binding) => binding.child).toSorted((a, b) => a - b)
  assert(
    JSON.stringify(actual.fds) === JSON.stringify(expectedFds),
    `Delivered descriptors changed: ${JSON.stringify(actual.fds)}`,
  )
}

function expectExecution(
  result: Execution,
  launched: LaunchRequest,
  status: number,
  stdout: string | Uint8Array,
  stderr: string | Uint8Array = "",
): void {
  expectExit(result.exit, status)
  expectBytes(result.stdout, stdout, "stdout")
  expectBytes(result.stderr, stderr, "stderr")
  expectLaunch(result, launched)
}

interface Output {
  readonly stdout: Uint8Array[]
  readonly stderr: Uint8Array[]
}

class Session implements FamilyAcceptanceSession {
  readonly filesystem: Runtime["filesystem"]
  private readonly children = new Set<number>()
  private lane: Promise<void> = Promise.resolve()
  private readonly releaseFailures: unknown[] = []

  constructor(
    readonly runtime: Runtime,
    private readonly service: Awaited<ReturnType<Runtime["processes"]>>,
    private readonly client: WorkerProcessClient,
    private readonly supervisor: RuntimeSupervisor,
    private readonly pid: number,
    private readonly pipes: WorkerPipeHost,
    private readonly notices: WorkerProcessMessage[],
    private readonly launches: LaunchRecord[],
    readonly descriptors: DescriptorTable,
    private readonly output: Output,
    private readonly files: FilesystemClient,
    private readonly redirectFiles: boolean,
  ) {
    this.filesystem = runtime.filesystem
  }

  umask(mask: number): number {
    return this.files.umask(mask)
  }

  private async flush(): Promise<void> {
    for (;;) {
      const message = this.notices.shift()
      if (!message) return
      await this.service.runtimeMessage(message, this.pid)
    }
  }

  async spawn(launched: LaunchRequest): Promise<RunningProgram> {
    const child = await publishHostSpawn(this.client, this.pid, {
      executable: launched.executable,
      argv: launched.argv,
      env: launched.env,
      cwd: launched.cwd,
      job: -1,
      fds: launched.fds,
    })
    this.children.add(child)
    await this.flush()
    await this.service.admitted(child)
    return {
      interrupt: () => this.service.kill(child, Signal.SIGINT),
      exit: this.supervisor
        .waitForExit(this.pid, child)
        .then(async (exit) => {
          this.client.wait(this.pid, child)
          await this.flush()
          return exit
        })
        .finally(() => {
          this.children.delete(child)
        }),
    }
  }

  async exec(launched: LaunchRequest): Promise<Execution> {
    const stdout = this.output.stdout.length
    const stderr = this.output.stderr.length
    const launches = this.launches.length
    const running = await this.spawn(launched)
    return {
      exit: await running.exit,
      stdout: concatBytes(this.output.stdout.slice(stdout)),
      stderr: concatBytes(this.output.stderr.slice(stderr)),
      launches: this.launches.slice(launches),
    }
  }

  filledPipe(input: string | Uint8Array): number {
    const [reader, writer] = this.pipes.createPipe()
    const payload = toBytes(input)
    assert(writer.write([payload]) === payload.length, "Short acceptance pipe write")
    writer.close?.()
    return this.descriptors.open(reader, PIPE_READ_RIGHTS, 0n)
  }

  pipe() {
    return this.pipes.createPipe()
  }

  async outputFile(path: string): Promise<number> {
    return this.openPathDescriptor(path, "file", RedirectAccess.WRITE, WRITE_RIGHTS, 0)
  }

  async inputFile(path: string, offset = 0, rights = FILE_READ_RIGHTS): Promise<number> {
    return this.openPathDescriptor(path, "file", RedirectAccess.READ, rights, offset)
  }

  async directoryFile(path: string, rights = DIR_READ_RIGHTS): Promise<number> {
    return this.openPathDescriptor(path, "directory", RedirectAccess.READ, rights, 0)
  }

  private onLane<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lane.then(operation)
    this.lane = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private releaseLater(handle: number): void {
    this.onLane(() => this.files.releaseAsync(handle)).catch((error: unknown) => {
      this.releaseFailures.push(error)
    })
  }

  private async openPathDescriptor(
    path: string,
    kind: "file" | "directory",
    access: (typeof RedirectAccess)[keyof typeof RedirectAccess],
    rights: bigint,
    offset: number,
  ): Promise<number> {
    assert(this.redirectFiles, "Expected a session with redirected files")
    const files = this.files
    const directory = kind === "directory"
    const handle = await this.onLane(() => files.openAsync(path, { access, directory }))
    try {
      if (!directory && offset !== 0) {
        await this.onLane(() => files.seekAsync(handle, BigInt(offset), "set"))
      }
      const resource = directory
        ? ({ kind: "directory", handle } as const)
        : ({ kind: "file", handle, append: false } as const)
      return this.descriptors.open(resource, rights, 0n, () => this.releaseLater(handle))
    } catch (error) {
      this.releaseLater(handle)
      throw error
    }
  }

  outputBytes(): { stdout: number; stderr: number } {
    return {
      stdout: this.output.stdout.reduce((sum, chunk) => sum + chunk.length, 0),
      stderr: this.output.stderr.reduce((sum, chunk) => sum + chunk.length, 0),
    }
  }

  resetOutput(): void {
    this.output.stdout.length = 0
    this.output.stderr.length = 0
    this.launches.length = 0
  }

  async waitForOutput(text: string): Promise<void> {
    const deadline = performance.now() + 10_000
    while (!decoder.decode(concatBytes(this.output.stdout)).includes(text)) {
      assert(performance.now() < deadline, `Timed out waiting for output: ${text}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  async dispose(): Promise<void> {
    try {
      await Promise.all(
        Array.from(this.children, (child) => this.service.kill(child, Signal.SIGKILL)),
      )
      this.children.clear()
    } finally {
      this.descriptors.dispose()
      await this.lane
      this.files.dispose()
    }
    if (this.releaseFailures.length > 0) {
      throw new AggregateError(this.releaseFailures, "A redirected file failed to close")
    }
  }
}

function recordOutput(output: Output, fd: number, payload: Uint8Array): void {
  if (fd === 1) output.stdout.push(Uint8Array.from(payload))
  else if (fd === 2) output.stderr.push(Uint8Array.from(payload))
}

async function createSession(
  runtime: Runtime,
  launches: LaunchRecord[],
  redirectFiles: boolean,
): Promise<Session> {
  const service = await runtime.processes()
  const transport = createWorkerProcessTransport({
    pid: runtime.identities.pid(),
    job: runtime.identities.job(),
    identity: runtime.identities.buffer,
  })
  const rootFilesystem = runtime.filesystem.createIdentity()
  transport.data = { filesystem: rootFilesystem }
  const output: Output = { stdout: [], stderr: [] }
  await service.adoptRuntimeRoot(transport, {
    memory: [],
    output: (fd, payload) => recordOutput(output, fd, payload),
  })
  const notices: WorkerProcessMessage[] = []
  const descriptors = new DescriptorTable()
  const files = new FilesystemClient(runtime.filesystem.connect(rootFilesystem))
  try {
    const pipes = new WorkerPipeHost({
      allocateShared: createSharedControlAllocator(
        service.rootControlGrant(transport.pid),
        (buffer) => service.rootControlAllocated(transport.pid, buffer),
      ),
      transport,
      registry: workerProcessPipeRegistry(transport),
      notice: (handle) => ownerAttachmentPort(service.processOwner(transport.pid)).postPipe(handle),
    })
    for (const fd of [0, 1, 2]) {
      descriptors.openAt(
        fd,
        {
          kind: "terminal",
          read: () => 0,
          write: () => 0,
          readiness: () => ({ readable: true, writable: true, hangup: fd === 0 }),
        },
        fd === 0 ? PIPE_READ_RIGHTS : WRITE_RIGHTS,
        0n,
      )
    }
    const terminalCodec = createRuntimeTerminalCodec({ descriptors, fallback: pipes.codec() })
    const client = new WorkerProcessClient({
      transport,
      descriptors,
      codec: terminalCodec,
      processOwner: service.processOwner(transport.pid),
      signalClaim: SignalClaim.MAIN,
      ...(redirectFiles
        ? {
            describeSpawn: () => ({
              codec: createRuntimeTerminalCodec({
                descriptors,
                fallback: pipes.codec(createFilesystemDescriptorCodec(files)),
              }),
            }),
          }
        : {}),
      postMessage: (message) => notices.push(message),
    })
    const supervisor = await service.ready()
    return new Session(
      runtime,
      service,
      client,
      supervisor,
      transport.pid,
      pipes,
      notices,
      launches,
      descriptors,
      output,
      files,
      redirectFiles,
    )
  } catch (error) {
    descriptors.dispose()
    files.dispose()
    throw error
  }
}

const THREADED_PROGRAM_PATHS: ReadonlySet<string> = new Set(["/usr/bin/dd", "/usr/bin/rg-threads"])

async function createInstalledSession(
  options: ProgramAcceptanceOptions,
): Promise<InstalledSession> {
  const { runtime, packages, workerUrl, redirectFiles = false } = options
  const launches: LaunchRecord[] = []
  const launcher: GuestLauncher = (context, service) => {
    launches.push({
      executable: context.request.executable,
      argv: context.request.argv.slice(),
      cwd: context.request.cwd,
      env: { ...context.request.env },
      fds: context.descriptors.inheritable(),
    })
    return service.launchWorker(context, {
      worker: workerUrl.href,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    })
  }
  const regularPackages: ProgramPackage[] = []
  const threadedPackages: ProgramPackage[] = []
  for (const pkg of packages) {
    const regular = pkg.programs.filter((program) => !THREADED_PROGRAM_PATHS.has(program.path))
    const threaded = pkg.programs.filter((program) => THREADED_PROGRAM_PATHS.has(program.path))
    if (regular.length > 0) regularPackages.push({ name: pkg.name, programs: regular })
    if (threaded.length > 0) {
      threadedPackages.push({ name: `${pkg.name}-threads`, programs: threaded })
    }
  }
  const regularInstall = await installPrograms(runtime, regularPackages, { launcher })
  let threadedInstall: ProgramInstallation | undefined
  try {
    if (threadedPackages.length > 0) {
      threadedInstall = await installPrograms(runtime, threadedPackages)
    }
    const installation: ProgramInstallation = {
      path: Array.from(new Set(regularInstall.path.concat(threadedInstall?.path ?? []))),
      executables: regularInstall.executables.concat(threadedInstall?.executables ?? []),
      dispose: async () => {
        await threadedInstall?.dispose()
        await regularInstall.dispose()
      },
    }
    return { session: await createSession(runtime, launches, redirectFiles), installation }
  } catch (error) {
    await threadedInstall?.dispose()
    await regularInstall.dispose()
    throw error
  }
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function describeFailure(error: unknown, indent: string): string {
  if (error instanceof AggregateError) {
    const members = error.errors.map((member) => describeFailure(member, `${indent}  `))
    return [indent + error.message.split("\n", 1)[0]].concat(members).join("\n")
  }
  if (!(error instanceof Error)) return indent + describeValue(error)
  if (error.cause === undefined) return indent + (error.stack ?? `${error.name}: ${error.message}`)
  return `${indent}${error.message}:\n${describeFailure(error.cause, `${indent}  `)}`
}

function failureReport(header: string, errors: readonly unknown[]): AggregateError {
  const lines = [header].concat(errors.map((error) => describeFailure(error, "  ")))
  return new AggregateError(errors, lines.join("\n"))
}

async function runCase(
  session: FamilyAcceptanceSession,
  acceptanceCase: FamilyAcceptanceCase,
): Promise<unknown> {
  try {
    await acceptanceCase.run(session)
    return undefined
  } catch (error) {
    return new Error(`Acceptance case failed (${acceptanceCase.family}: ${acceptanceCase.name})`, {
      cause: error,
    })
  } finally {
    session.resetOutput()
  }
}

export async function runCases(
  session: FamilyAcceptanceSession,
  cases: readonly FamilyAcceptanceCase[],
): Promise<string[]> {
  const completed: string[] = []
  const errors: unknown[] = []
  for (const acceptanceCase of cases) {
    const error = await runCase(session, acceptanceCase)
    if (error) errors.push(error)
    else completed.push(acceptanceCase.name)
  }
  if (!errors.length) return completed
  throw failureReport(
    `Family acceptance failures; completed ${completed.length}/${cases.length}`,
    errors,
  )
}

async function disposeAcceptance({ session, installation }: InstalledSession): Promise<void> {
  try {
    await session.dispose()
    assert(
      session.descriptors.inheritable().length === 0,
      "Acceptance descriptors survived disposal",
    )
  } finally {
    await installation.dispose()
  }
}

export async function withProgramAcceptance<Result>(
  options: ProgramAcceptanceOptions,
  run: (session: FamilyAcceptanceSession) => Promise<Result>,
): Promise<Result> {
  const installed = await createInstalledSession(options)
  const outcome = await Promise.try(run, installed.session).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  const cleanup = await disposeAcceptance(installed).then(
    () => undefined,
    (error: unknown) => ({ error }),
  )
  if (!outcome.ok && cleanup) {
    throw failureReport("Family acceptance failed, and so did its cleanup", [
      outcome.error,
      cleanup.error,
    ])
  }
  if (!outcome.ok) throw outcome.error
  if (cleanup) throw cleanup.error
  return outcome.value
}

export async function runFamilyAcceptance(options: FamilyAcceptanceOptions): Promise<string[]> {
  const packages: ProgramPackage[] = options.packages ? Array.from(options.packages) : []
  if (options.assets) {
    for (const pkg of Object.values(options.assets)) {
      if (pkg) packages.push(pkg)
    }
  }
  const cases = options.cases ?? []
  return withProgramAcceptance(
    {
      runtime: options.runtime,
      workerUrl: options.workerUrl,
      packages,
      redirectFiles: options.redirectFiles,
    },
    (session) => runCases(session, cases),
  )
}

async function runAwkAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-awk")
  await session.filesystem.writeFile("/accept-awk/data.txt", "alpha 10\nbeta 32\n")
  const sum = commandRequest(["awk", "{ sum += $2 } END { print sum }", "data.txt"], "/accept-awk")
  expectExecution(await session.exec(sum), sum, 0, "42\n")

  const bad = commandRequest(["awk", "{ print $1 }", "missing.txt"], "/accept-awk")
  const badResult = await session.exec(bad)
  expectExit(badResult.exit, 2)
  assert(decoder.decode(badResult.stderr).length > 0, "awk missing file should write stderr")
}

async function runDiffutilsAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-diff")
  await session.filesystem.writeFile("/accept-diff/a.txt", "one\ntwo\n")
  await session.filesystem.writeFile("/accept-diff/b.txt", "one\nthree\n")

  const diff = commandRequest(["diff", "-u", "a.txt", "b.txt"], "/accept-diff")
  const diffRes = await session.exec(diff)
  expectExit(diffRes.exit, 1)
  const diffText = decoder.decode(diffRes.stdout)
  assert(diffText.includes("-two\n+three\n"), `Unexpected diff output: ${diffText}`)

  const cmpEqual = commandRequest(["cmp", "-s", "a.txt", "a.txt"], "/accept-diff")
  expectExecution(await session.exec(cmpEqual), cmpEqual, 0, "")

  const cmpDiff = commandRequest(["cmp", "-s", "a.txt", "b.txt"], "/accept-diff")
  expectExecution(await session.exec(cmpDiff), cmpDiff, 1, "")
}

async function runGrepAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const match = stdinCommandRequest(session, ["grep", "-i", "waffle"], "hello\nWaffle OS\nbye\n")
  expectExecution(await session.exec(match), match, 0, "Waffle OS\n")

  const noMatch = stdinCommandRequest(session, ["grep", "absent"], "hello\nworld\n")
  expectExecution(await session.exec(noMatch), noMatch, 1, "")
}

async function runJqAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const filter = stdinCommandRequest(
    session,
    ["jq", "-c", "[.items[] | . + 1]"],
    '{"items":[1,2,3]}',
    "/",
    { NO_COLOR: "1" },
  )
  expectExecution(await session.exec(filter), filter, 0, "[2,3,4]\n")

  const syntaxErr = stdinCommandRequest(session, ["jq", "[unclosed"], "{}", "/", { NO_COLOR: "1" })
  const syntaxRes = await session.exec(syntaxErr)
  assert(
    syntaxRes.exit.kind === "exited" && syntaxRes.exit.code !== 0,
    "jq syntax error should exit non-zero",
  )
}

async function runTarAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-tar/src/sub")
  await session.filesystem.mkdirp("/accept-tar/out")
  await session.filesystem.writeFile("/accept-tar/src/hello.txt", "hello-tar\n")
  await session.filesystem.writeFile("/accept-tar/src/sub/nested.txt", "nested-tar\n")

  const create = commandRequest(
    ["tar", "-czf", "/accept-tar/bundle.tar.gz", "-C", "/accept-tar/src", "hello.txt", "sub"],
    "/accept-tar",
  )
  expectExecution(await session.exec(create), create, 0, "")

  const extract = commandRequest(
    ["tar", "-xzf", "/accept-tar/bundle.tar.gz", "-C", "/accept-tar/out"],
    "/accept-tar",
  )
  expectExecution(await session.exec(extract), extract, 0, "")

  const hello = decoder.decode(await session.filesystem.readFile("/accept-tar/out/hello.txt"))
  const nested = decoder.decode(await session.filesystem.readFile("/accept-tar/out/sub/nested.txt"))
  assert(hello === "hello-tar\n", `Unexpected tar hello.txt: ${JSON.stringify(hello)}`)
  assert(nested === "nested-tar\n", `Unexpected tar nested.txt: ${JSON.stringify(nested)}`)
}

function expectCommandExit(result: Execution, argv: readonly string[], expectedCode: number): void {
  assert(
    result.exit.kind === "exited" && result.exit.code === expectedCode,
    `Unexpected exit for ${JSON.stringify(argv)}: ${JSON.stringify(result.exit)}; ` +
      `stdout=${JSON.stringify(decoder.decode(result.stdout))}; ` +
      `stderr=${JSON.stringify(decoder.decode(result.stderr))}`,
  )
}

async function runGitWasiAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-git")
  const gitEnv = {
    HOME: "/accept-git",
    GIT_EXEC_PATH: "/usr/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_AUTHOR_NAME: "Waffle CI",
    GIT_AUTHOR_EMAIL: "ci@waffleos.dev",
    GIT_AUTHOR_DATE: "1700000000 +0000",
    GIT_COMMITTER_NAME: "Waffle CI",
    GIT_COMMITTER_EMAIL: "ci@waffleos.dev",
    GIT_COMMITTER_DATE: "1700000000 +0000",
    GIT_EDITOR: ":",
    GIT_PAGER: "cat",
    GIT_MERGE_AUTOEDIT: "no",
  }

  const init = commandRequest(["git", "init", "-b", "main"], "/accept-git", [], [], gitEnv)
  expectCommandExit(await session.exec(init), init.argv, 0)

  await session.filesystem.writeFile("/accept-git/note.txt", "initial\n")
  const add = commandRequest(["git", "add", "note.txt"], "/accept-git", [], [], gitEnv)
  expectCommandExit(await session.exec(add), add.argv, 0)

  const commit = commandRequest(["git", "commit", "-m", "initial"], "/accept-git", [], [], gitEnv)
  expectCommandExit(await session.exec(commit), commit.argv, 0)

  const log = commandRequest(
    ["git", "log", "--format=%s", "-n", "1"],
    "/accept-git",
    [],
    [],
    gitEnv,
  )
  const logRes = await session.exec(log)
  expectCommandExit(logRes, log.argv, 0)
  assert(decoder.decode(logRes.stdout) === "initial\n", "git log did not return initial commit")

  const status = commandRequest(["git", "status", "--porcelain"], "/accept-git", [], [], gitEnv)
  expectExecution(await session.exec(status), status, 0, "")
}

const OperationDiagnosticsStatus = {
  EMPTY: "empty",
  RECORDING: "recording",
} as const

const MAIN_THREAD_ID = 1
const EXPECTED_DD_SIBLING_THREADS = 2
const EXPECTED_RG_SIBLING_THREADS = 2

function readOperationImages(runtime: Runtime): {
  readonly owned: readonly OperationImage[]
  readonly departed: readonly OperationImage[]
} {
  const snapshot = runtime.operationDiagnostics()
  if (snapshot.status === OperationDiagnosticsStatus.EMPTY) {
    return { owned: [], departed: [] }
  }
  assert(
    snapshot.status === OperationDiagnosticsStatus.RECORDING,
    `Operation diagnostics must be recording, got ${snapshot.status}`,
  )
  assert(snapshot.skippedImages === 0, `Incomplete thread history: ${snapshot.skippedImages}`)
  return snapshot
}

function captureThreadBaseline(runtime: Runtime): number {
  const { owned, departed } = readOperationImages(runtime)
  assert(owned.length === 0, `Previous command still owns ${owned.length} thread(s)`)
  return departed.reduce((max, image) => Math.max(max, image.captureId), 0)
}

function assertDepartedSiblingThreads(
  runtime: Runtime,
  baseline: number,
  expectedCount: number,
  label: string,
): void {
  const { owned, departed } = readOperationImages(runtime)
  assert(owned.length === 0, `${label}: ${owned.length} thread(s) outlived their process`)
  const current = departed.filter((image) => image.captureId > baseline)
  const main = current.find((image) => image.tid === MAIN_THREAD_ID)
  assert(main !== undefined, `${label}: missing main thread operation record`)
  const tids = current.map((image) => {
    assert(image.pid === main.pid, `${label}: unexpected pid ${image.pid} !== ${main.pid}`)
    assert(
      image.generation === main.generation,
      `${label}: unexpected generation ${image.generation} !== ${main.generation}`,
    )
    return image.tid
  })
  assert(new Set(tids).size === tids.length, `${label}: duplicate thread id recorded`)
  const siblings = tids.filter((tid) => tid !== MAIN_THREAD_ID)
  assert(
    siblings.length === expectedCount,
    `${label}: expected ${expectedCount} sibling thread(s) to launch and retire, saw ${siblings.length}`,
  )
}

async function runCoreutilsAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-coreutils")
  await session.filesystem.writeFile("/accept-coreutils/lines.txt", "beta\nalpha\nbeta\n")

  const echo = commandRequest(["echo", "-n", "waffle-ok"], "/accept-coreutils")
  expectExecution(await session.exec(echo), echo, 0, "waffle-ok")

  const sort = commandRequest(["sort", "-u", "lines.txt"], "/accept-coreutils")
  expectExecution(await session.exec(sort), sort, 0, "alpha\nbeta\n")

  const sha = commandRequest(["sha256sum", "lines.txt"], "/accept-coreutils")
  const shaRes = await session.exec(sha)
  expectCommandExit(shaRes, sha.argv, 0)
  assert(
    decoder.decode(shaRes.stdout).endsWith("  lines.txt\n"),
    `Unexpected sha256sum output: ${decoder.decode(shaRes.stdout)}`,
  )

  // Threaded dd copies bytes and launches + joins its progress and alarm sibling threads.
  await session.filesystem.writeFile("/accept-coreutils/dd.in", "threaded-dd-payload\n")
  const ddBaseline = captureThreadBaseline(session.runtime)
  const ddResult = await session.runtime.run("/usr/bin/dd", ["if=dd.in", "of=dd.out", "bs=8"], {
    cwd: "/accept-coreutils",
    env: { PATH, PWD: "/accept-coreutils" },
  })
  assert(
    ddResult.exit?.kind === "exited" && ddResult.exit.code === 0,
    `Unexpected dd exit: ${JSON.stringify(ddResult.exit)} stderr=${decoder.decode(ddResult.stderr.bytes)}`,
  )
  const ddOut = decoder.decode(await session.filesystem.readFile("/accept-coreutils/dd.out"))
  assert(ddOut === "threaded-dd-payload\n", `Unexpected dd output: ${JSON.stringify(ddOut)}`)
  assertDepartedSiblingThreads(session.runtime, ddBaseline, EXPECTED_DD_SIBLING_THREADS, "dd")
}

async function runFindutilsAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  await session.filesystem.mkdirp("/accept-find/sub")
  await session.filesystem.writeFile("/accept-find/sub/item.txt", "found\n")

  const find = commandRequest(["find", "sub", "-type", "f", "-print"], "/accept-find")
  expectExecution(await session.exec(find), find, 0, "sub/item.txt\n")

  const xargs = stdinCommandRequest(session, ["xargs", "-n1", "find"], "sub\n", "/accept-find")
  const xargsRes = await session.exec(xargs)
  expectCommandExit(xargsRes, xargs.argv, 0)
  assert(
    decoder.decode(xargsRes.stdout) === "sub\nsub/item.txt\n",
    `Unexpected xargs+find output: ${JSON.stringify(decoder.decode(xargsRes.stdout))}`,
  )
}

async function runRipgrepAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const dirs = ["dir1", "dir2", "dir3", "dir4"] as const
  for (const dir of dirs) {
    await session.filesystem.mkdirp(`/accept-rg/${dir}`)
    await session.filesystem.writeFile(`/accept-rg/${dir}/hit.txt`, `${dir}\nwaffle-hit\n`)
  }
  const expectedSorted = dirs.map((dir) => `${dir}/hit.txt:2:waffle-hit`)

  const rg = commandRequest(["rg", "--no-heading", "--sort", "path", "waffle-hit"], "/accept-rg")
  expectExecution(await session.exec(rg), rg, 0, `${expectedSorted.join("\n")}\n`)

  // Parallel rg-threads must NOT pass --sort (which forces single-threaded execution in ripgrep).
  const rgBaseline = captureThreadBaseline(session.runtime)
  const rgThreadsRes = await session.runtime.run(
    "/usr/bin/rg-threads",
    ["-j2", "--no-heading", "-n", "waffle-hit"].concat(dirs),
    { cwd: "/accept-rg", env: { PATH, PWD: "/accept-rg" } },
  )
  assert(
    rgThreadsRes.exit?.kind === "exited" && rgThreadsRes.exit.code === 0,
    `Unexpected rg-threads exit: ${JSON.stringify(rgThreadsRes.exit)} stderr=${decoder.decode(rgThreadsRes.stderr.bytes)}`,
  )
  assert(
    rgThreadsRes.stderr.bytes.length === 0,
    `Unexpected rg-threads stderr: ${decoder.decode(rgThreadsRes.stderr.bytes)}`,
  )
  const actualSorted = decoder
    .decode(rgThreadsRes.stdout.bytes)
    .trim()
    .split("\n")
    .filter(Boolean)
    .toSorted()
  assert(
    JSON.stringify(actualSorted) === JSON.stringify(expectedSorted),
    `Unexpected rg-threads output: ${JSON.stringify(actualSorted)}`,
  )
  assertDepartedSiblingThreads(
    session.runtime,
    rgBaseline,
    EXPECTED_RG_SIBLING_THREADS,
    "rg-threads",
  )
}

async function runSedAcceptance(session: FamilyAcceptanceSession): Promise<void> {
  const replace = stdinCommandRequest(session, ["sed", "s/world/waffle/g"], "hello world\n")
  expectExecution(await session.exec(replace), replace, 0, "hello waffle\n")
}

export const TEN_FAMILY_ACCEPTANCE_CASES: readonly FamilyAcceptanceCase[] = [
  { name: "awk field sum and error exit", family: "awk", run: runAwkAcceptance },
  {
    name: "coreutils echo, sort, sha256sum, and threaded dd",
    family: "coreutils",
    run: runCoreutilsAcceptance,
  },
  { name: "diffutils unified diff and cmp", family: "diffutils", run: runDiffutilsAcceptance },
  {
    name: "findutils find traversal and xargs spawn",
    family: "findutils",
    run: runFindutilsAcceptance,
  },
  {
    name: "git-wasi isolated repo init/add/commit/log",
    family: "git-wasi",
    run: runGitWasiAcceptance,
  },
  { name: "grep stdin match and non-match", family: "grep", run: runGrepAcceptance },
  { name: "jq json filter and syntax error", family: "jq", run: runJqAcceptance },
  {
    name: "ripgrep single-threaded rg and threaded rg-threads",
    family: "ripgrep",
    run: runRipgrepAcceptance,
  },
  { name: "sed stream substitution", family: "sed", run: runSedAcceptance },
  { name: "tar gzip create and extract roundtrip", family: "tar", run: runTarAcceptance },
]

export function acceptanceCasesForFamilies(
  families: readonly CanonicalFamily[],
): FamilyAcceptanceCase[] {
  const selected = new Set(families)
  return TEN_FAMILY_ACCEPTANCE_CASES.filter((entry) => selected.has(entry.family))
}
