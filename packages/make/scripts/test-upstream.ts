/**
 * Runs GNU make's own tests. Upstream's Perl driver stays on this computer, and each make that it starts runs on Waffle, in
 * the same folder. The recipes need a shell and a few commands, so this takes the bundles of make, dash and coreutils.
 * Usage: bun scripts/test-upstream.ts BUNDLES_DIR [CATEGORY/TEST...]
 */
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync,
  copyFileSync,
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { constants, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createRuntime } from "@waffle-os/runtime"
import { installPrograms } from "@waffle-os/runtime/programs"
import coreutils from "../../coreutils/package-artifacts.json" with { type: "json" }
import dash from "../../dash/package-artifacts.json" with { type: "json" }
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import make from "../package-artifacts.json" with { type: "json" }
import type { MakeAnswer, MakeRequest } from "../tests/upstream/forward.ts"
import { reportResults } from "../tests/upstream/report.ts"
import { prepareSource, root } from "./source.ts"

const CATEGORIES = ["features", "functions", "misc", "options", "targets", "variables"] as const
const DRIVERS = 4
/** The driver stops a test after 60 seconds itself. */
const MAKE_DEADLINE_MS = 120_000
/** Upstream's makefile sets this limit too. One test opens files until there are no more. */
const OPEN_FILES = "ulimit -n 128"
const OUTPUT_BYTES = 1 << 24

/** The recipes start these without a shell. Dash has them built in, and the coreutils package leaves them out. */
const SHELL_COMMANDS = [
  ["/usr/bin/true", "#!/bin/sh\n"],
  ["/usr/bin/printf", `#!/bin/sh\nprintf "$@"\n`],
] as const

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/** The shell opens what the driver has opened, so that stdout and stderr share a log in the order of the writes. */
function redirects([stdin, stdout, stderr]: MakeRequest["files"]) {
  const input = stdin?.startsWith("/") ? `<${quoted(stdin)}` : ""
  const output = (fd: number, path: string | undefined) => {
    if (path === undefined) return `${fd}>&-`
    return path.startsWith("/") ? `${fd}>>${quoted(path)}` : ""
  }
  const errors = stderr !== undefined && stderr === stdout ? "2>&1" : output(2, stderr)
  return [stdin === undefined ? "<&-" : input, output(1, stdout), errors].join(" ")
}

type Runtime = ReturnType<typeof createRuntime>

/** `argv[0]` is the path that the driver called, which make puts into `$(MAKE)`. */
async function runMake(runtime: Runtime, path: string, request: MakeRequest, gone: AbortSignal) {
  const env = Object.fromEntries(
    Object.entries(request.env).filter((entry): entry is [string, string] => Boolean(entry[1])),
  )
  const command = runtime.spawn(
    "/usr/bin/dash",
    [
      "-c",
      `${OPEN_FILES}; exec ${[path].concat(request.argv).map(quoted).join(" ")} ${redirects(request.files)}`,
    ],
    {
      cwd: request.cwd,
      env,
      deadlineMs: MAKE_DEADLINE_MS,
      stdout: { limitBytes: OUTPUT_BYTES },
      stderr: { limitBytes: OUTPUT_BYTES },
    },
  )
  const stop = () => void command.signal(constants.signals.SIGKILL)
  gone.addEventListener("abort", stop)
  const { exit, stdout, stderr } = await command.result
  gone.removeEventListener("abort", stop)
  assert.ok(exit, "make has no exit status")
  const answer: MakeAnswer = {
    status: exit.code,
    signal: exit.kind === "signaled" ? exit.code : undefined,
    stdout: Buffer.from(stdout.bytes).toString("base64"),
    stderr: Buffer.from(stderr.bytes).toString("base64"),
  }
  return Response.json(answer)
}

/** The driver's `make`, and the answers of upstream's configure for Waffle that its tests ask for. */
function writeProgram(bin: string, socket: string) {
  const forward = join(root, "tests/upstream/forward.ts")
  mkdirSync(join(bin, "tests"), { recursive: true })
  const program = `#!${process.execPath}
import { forward } from ${JSON.stringify(forward)}
await forward(${JSON.stringify(socket)})
`
  writeFileSync(join(bin, "make"), program)
  chmodSync(join(bin, "make"), 0o755)
  // The driver asks this computer's shell for the text of an unknown command. The recipes get dash's.
  const flags = `%CONFIG_FLAGS = (AR => '', CC => '', USE_SYSTEM_GLOB => 'no');
$main::ERR_command_not_found = '/bin/sh: 1: #CMDNAME#: not found';
1;
`
  writeFileSync(join(bin, "tests/config-flags.pm"), flags)
}

const familyPackage = (bundles: string, name: string, programs: typeof make.programs) =>
  loadStagedProgramPackage({ name, distDir: join(bundles, name, "public"), programs })

async function startWaffle(bundles: string, work: string, bin: string) {
  const runtime = createRuntime()
  await runtime.mounts.mount({ at: work, type: "host", hostPath: work, createMountPoint: true })
  await installPrograms(runtime, [
    familyPackage(bundles, FAMILY.MAKE, make.programs),
    familyPackage(bundles, FAMILY.DASH, dash.programs as typeof make.programs),
    familyPackage(bundles, FAMILY.COREUTILS, coreutils.programs as typeof make.programs),
  ])
  const perl = execFileSync("perl", ["-e", "print $^X"], { encoding: "utf8" })
  const { filesystem } = runtime
  const perlText = readFileSync(join(root, "tests/upstream/perl.sh"), "utf8")
  for (const [path, text] of [[perl, perlText], ...SHELL_COMMANDS] as const) {
    await filesystem.mkdirp(dirname(path))
    await filesystem.writeFile(path, text, { mode: 0o755 })
  }
  // One test expects that a system has a folder for headers.
  await filesystem.mkdirp("/usr/include")
  await filesystem.mkdirp(bin)
  const files = await filesystem.root("/")
  await files.symlink("/usr/bin/make", join(bin, "make"))
  await files.close()
  return runtime
}

/** Every driver has a copy of upstream's tests of its own, and writes its files into it. */
async function drive(
  runtime: Runtime,
  source: string,
  scratch: string,
  driverId: string,
  tests: readonly string[],
) {
  const copy = join(scratch, "work", driverId)
  const folder = join(copy, "tests")
  cpSync(join(source, "tests"), folder, { recursive: true })
  // The driver knows the source folder by this file.
  mkdirSync(join(copy, "src"))
  copyFileSync(join(source, "src/gnumake.h"), join(copy, "src/gnumake.h"))
  // A folder of this computer can't hold the FIFO of make's jobserver. On Waffle the link leads to a folder of its own.
  const temporary = join(scratch, "tmp", driverId)
  mkdirSync(temporary, { recursive: true })
  symlinkSync(temporary, join(folder, "_tmp"))
  await runtime.filesystem.mkdirp(temporary)
  const args = ["run_make_tests.pl", "-make", join(scratch, "bin/make")].concat(tests)
  const driver = spawn("perl", args, {
    cwd: folder,
    env: { ...process.env, SHELL: "/bin/sh" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const chunks: Buffer[] = []
  driver.stdout.on("data", (chunk: Buffer) => chunks.push(chunk))
  driver.stderr.on("data", (chunk: Buffer) => chunks.push(chunk))
  await once(driver, "close")
  return Buffer.concat(chunks).toString("utf8")
}

function readDiffs(work: string, driver: number, test: string) {
  const cwd = join(work, String(driver), "tests/work")
  const paths = globSync("*/*.diff*", { cwd }).filter((path) => path.startsWith(`${test}.diff`))
  return new Map(paths.map((path) => [path, readFileSync(join(cwd, path), "utf8")]))
}

async function main([bundlesDir, ...named]: readonly string[]) {
  assert.ok(bundlesDir, "Name the folder with the bundles of make, dash and coreutils")
  const source = await prepareSource()
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "make-upstream-")))
  const [work, bin, socket] = ["work", "bin", "socket"].map((name) => join(scratch, name))
  mkdirSync(work)
  writeProgram(bin, socket)
  const runtime = await startWaffle(resolve(bundlesDir), work, bin)
  const path = join(bin, "make")
  const server = Bun.serve({
    unix: socket,
    fetch: async (request, listening) => {
      listening.timeout(request, 0)
      return runMake(runtime, path, (await request.json()) as MakeRequest, request.signal)
    },
    error: (error) => new Response(String(error), { status: 500 }),
  })
  try {
    const all = CATEGORIES.flatMap((category) =>
      readdirSync(join(source, "tests/scripts", category)).map((name) => `${category}/${name}`),
    )
    const tests = named.length ? named : all
    const outputs = await Promise.all(
      Array.from({ length: Math.min(DRIVERS, tests.length) }, (_, driver) =>
        drive(
          runtime,
          source,
          scratch,
          String(driver),
          tests.filter((_, index) => index % DRIVERS === driver),
        ),
      ),
    )
    const output = outputs.join("\n")
    console.log(output)
    if (process.env.KEEP_UPSTREAM_RESULTS)
      cpSync(work, process.env.KEEP_UPSTREAM_RESULTS, { recursive: true })
    const unexpected = reportResults(output, tests, (test) =>
      readDiffs(work, tests.indexOf(test) % DRIVERS, test),
    )
    assert.deepEqual(unexpected, [], "Upstream's tests fail without a known cause")
  } finally {
    await server.stop(true)
    await runtime.dispose()
    rmSync(scratch, { recursive: true, force: true })
  }
}

await main(process.argv.slice(2))
