import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createRuntime, type Runtime } from "@waffle-os/runtime"
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs"
import { validatePreparedProgram } from "@waffle-os/runtime/tooling"
import { verifyPythonProducerReceipt } from "../../../tools/payloads/python-descriptor.ts"
import { fromReleaseStdlibDescriptor } from "../scripts/stdlib.ts"
import { createPythonPayload } from "../src/python-payload.ts"
import { serveTestFiles } from "./assets-server.ts"
import { cases, publicUsageCases, publicUsageSources, sources } from "./cases.ts"
import { locationCases, locationSource } from "./location-cases.ts"
import { subprocessCases } from "./subprocess-case.ts"

const decoder = new TextDecoder()
const subprocessModes = subprocessCases.modes.concat(subprocessCases.nodeModes)
const encoder = new TextEncoder()

async function seedGuestScripts(runtime: Runtime): Promise<void> {
  await runtime.filesystem.mkdirp("/home/guest")
  for (const [name, body] of Object.entries(sources)) {
    await runtime.filesystem.writeFile(`/home/guest/${name}`, body)
  }
}

async function runCoreCases(runtime: Runtime): Promise<void> {
  for (const item of cases) {
    const env: Record<string, string> = { PYTHONDONTWRITEBYTECODE: "1" }
    if (item.pwd === "stale") env.PWD = "/stale-directory"
    const run = await runtime.run("/usr/bin/python", [item.script, ...item.args], {
      cwd: "/home/guest",
      env,
      deadlineMs: 60_000,
    })
    assert.equal(run.exit?.kind === "exited" ? run.exit.code : -1, item.status)
    assert.equal(decoder.decode(run.stdout.bytes), item.stdout)
    assert.equal(decoder.decode(run.stderr.bytes), item.stderr)
  }
}

async function runAliasChecks(runtime: Runtime): Promise<void> {
  for (const alias of ["/usr/bin/python3", "/bin/python3"] as const) {
    const aliasRun = await runtime.run(alias, ["-c", "import sys; print(sys.executable)"], {
      env: { PYTHONDONTWRITEBYTECODE: "1" },
      deadlineMs: 60_000,
    })
    assert.equal(aliasRun.exit?.kind === "exited" ? aliasRun.exit.code : -1, 0)
    assert.equal(decoder.decode(aliasRun.stdout.bytes), `${alias}\n`)
  }
}

async function runLocationCases(runtime: Runtime): Promise<void> {
  await runtime.filesystem.writeFile(locationSource.path, locationSource.text)
  for (const { name, path, args, cwd = "/home/guest", env, stdout } of locationCases) {
    const run = await runtime.run(path, Array.from(args), {
      cwd,
      env: { PYTHONDONTWRITEBYTECODE: "1", ...env },
      deadlineMs: 60_000,
    })
    assert.equal(decoder.decode(run.stderr.bytes), "", name)
    assert.equal(decoder.decode(run.stdout.bytes), stdout, name)
    assert.equal(run.exit?.kind === "exited" ? run.exit.code : -1, 0, name)
  }
}

async function runPublicUsageCases(runtime: Runtime): Promise<void> {
  for (const item of publicUsageCases) {
    const cwd = item.cwd ?? "/home/guest"
    await runtime.filesystem.mkdirp(cwd)
    if (item.kind === "script") {
      const body = publicUsageSources[item.script]
      assert.ok(body !== undefined, `Missing publicUsageSources entry for ${item.script}`)
      const scriptPath = `${cwd}/${item.script}`
      const parent = scriptPath.slice(0, scriptPath.lastIndexOf("/"))
      await runtime.filesystem.mkdirp(parent)
      await runtime.filesystem.writeFile(scriptPath, body)
    }
    for (const [rel, body] of Object.entries(item.files ?? {})) {
      await runtime.filesystem.writeFile(`${cwd}/${rel}`, body)
    }
    const argv = item.kind === "script" ? [item.script] : Array.from(item.args)
    const run = await runtime.run("/usr/bin/python", argv, {
      cwd,
      env: { PYTHONDONTWRITEBYTECODE: "1" },
      ...(item.input !== undefined ? { stdin: encoder.encode(item.input) } : {}),
      deadlineMs: 60_000,
    })
    assert.equal(run.exit?.kind === "exited" ? run.exit.code : -1, item.status, item.name)
    assert.equal(decoder.decode(run.stdout.bytes), item.stdout, item.name)
    const actualStderr = decoder.decode(run.stderr.bytes)
    if (item.kind !== "script" && item.stderrIncludes !== undefined) {
      assert.ok(actualStderr.includes(item.stderrIncludes), `${item.name}: ${actualStderr}`)
      continue
    }
    assert.equal(actualStderr, item.stderr ?? "", item.name)
  }
}

async function runSubprocessCases(runtime: Runtime): Promise<void> {
  await runtime.filesystem.writeFile("/home/guest/children.py", subprocessCases.script)
  for (const { mode, stdout } of subprocessModes) {
    const run = await runtime.run("/usr/bin/python", ["children.py", mode], {
      cwd: "/home/guest",
      env: { PYTHONDONTWRITEBYTECODE: "1" },
      deadlineMs: 120_000,
    })
    const stderr = decoder.decode(run.stderr.bytes)
    assert.equal(decoder.decode(run.stdout.bytes), `${stdout.join("\n")}\n`, `${mode}: ${stderr}`)
    assert.equal(stderr, "", mode)
    assert.equal(run.exit?.kind === "exited" ? run.exit.code : -1, 0, mode)
  }
}

export interface NodeRuntimeSessionOptions {
  readonly packageRoot?: string
  readonly disposeInstallation?: (
    installation: Awaited<ReturnType<typeof installPrograms>>,
  ) => Promise<void>
  readonly disposePayload?: (payload: ReturnType<typeof createPythonPayload>) => Promise<void>
  readonly disposeRuntime?: (runtime: Runtime) => Promise<void>
}

export async function runWithNodeRuntimeSession<T>(
  options: NodeRuntimeSessionOptions,
  body: (context: {
    readonly runtime: Runtime
    readonly serverOrigin: string
    readonly getFetchCount: () => number
  }) => Promise<T>,
): Promise<T> {
  const packageRoot = options.packageRoot ?? fileURLToPath(new URL("..", import.meta.url))
  const distDir = resolve(packageRoot, "dist")
  const wasmBytes = readFileSync(resolve(distDir, "python.wasm"))
  const derivation = JSON.parse(readFileSync(resolve(distDir, "python-program.json"), "utf8"))
  const producerBytes = readFileSync(resolve(distDir, "python-build.json"))
  const { descriptor } = verifyPythonProducerReceipt(distDir, producerBytes)
  const { receipt: prepared } = validatePreparedProgram(derivation, wasmBytes, producerBytes)
  const stdlib = fromReleaseStdlibDescriptor(descriptor)

  const disposeRuntime = options.disposeRuntime ?? ((runtime: Runtime) => runtime.dispose())
  const disposePayload =
    options.disposePayload ??
    ((payload: ReturnType<typeof createPythonPayload>) => payload.dispose())
  const disposeInstallation =
    options.disposeInstallation ??
    ((installation: Awaited<ReturnType<typeof installPrograms>>) => installation.dispose())

  let runtimeRef: Runtime | undefined
  let result: T
  {
    await using stack = new AsyncDisposableStack()
    const server = stack.adopt(await serveTestFiles(packageRoot), (served) => served.close())
    const runtime = stack.adopt(createRuntime(), disposeRuntime)
    runtimeRef = runtime
    const wasmUrl = new URL("/dist/python.wasm", server.origin)
    const archiveUrl = new URL("/dist/python-stdlib.tgz", server.origin)
    let fetchCount = 0
    const payload = stack.adopt(
      createPythonPayload(runtime, stdlib, { archiveUrl }),
      disposePayload,
    )
    const loadPythonWasm = () =>
      payload.load(async (signal) => {
        fetchCount += 1
        const response = await fetch(wasmUrl, { signal })
        assert.equal(response.status, 200)
        return new Uint8Array(await response.arrayBuffer())
      })
    const pkg = defineProgramPackage({
      name: "python",
      programs: [
        {
          path: "/usr/bin/python",
          aliases: ["/usr/bin/python3", "/bin/python3"],
          prepared,
          source: loadPythonWasm,
        },
      ],
    })
    stack.adopt(await installPrograms(runtime, [pkg]), disposeInstallation)
    result = await body({
      runtime,
      serverOrigin: server.origin,
      getFetchCount: () => fetchCount,
    })
  }
  assert.equal(runtimeRef?.disposed, true)
  return result
}

async function main(): Promise<void> {
  await runWithNodeRuntimeSession({}, async ({ runtime, getFetchCount }) => {
    assert.equal(
      getFetchCount(),
      0,
      "Lazy install must not fetch python.wasm before first execution",
    )
    await seedGuestScripts(runtime)
    await runCoreCases(runtime)
    assert.equal(getFetchCount(), 1, "Repeated Python runs must reuse the loaded module")
    await runAliasChecks(runtime)
    await runLocationCases(runtime)
    await runPublicUsageCases(runtime)
    await runSubprocessCases(runtime)
    console.log(
      JSON.stringify({
        engine: "Node",
        node: process.version,
        cases:
          cases.length +
          publicUsageCases.length +
          locationCases.length +
          subprocessModes.length +
          2,
        fetchCount: getFetchCount(),
      }),
    )
  })
  console.log(JSON.stringify({ cleanup: { runtimeDisposed: true, serverClosed: true } }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
