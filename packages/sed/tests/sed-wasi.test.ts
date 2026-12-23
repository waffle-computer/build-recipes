import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { wasiCommandPath } from "@waffle-os/runtime/tooling"
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/family-acceptance.ts"
import {
  loadStagedProgramPackage,
  RUNTIME_WORKER,
  runtimeWorkerUrl,
} from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { DELIMITER_CASES } from "./replacement-delimiter-cases.ts"

const root = resolve(import.meta.dirname, "../../..")
const packageRoot = resolve(root, "packages/sed")
const harness = wasiCommandPath()
const workerUrl = runtimeWorkerUrl(RUNTIME_WORKER.PREVIEW1)
const decoder = new TextDecoder()

function scratchBase(): string {
  const base = resolve(process.env.PROGRAM_CONSUMER_SCRATCH ?? tmpdir())
  mkdirSync(base, { recursive: true })
  return base
}

function runNativeHarness(
  guest: string,
  hostRoot: string,
  cwd: string,
  args: readonly string[],
  env: readonly string[],
  stdin = "",
) {
  const envFlags = env.flatMap((entry) => ["--env", entry])
  const result = spawnSync(
    "node",
    [
      "--disable-warning=ExperimentalWarning",
      harness,
      "--dir",
      `/=${hostRoot}`,
      "--cwd",
      cwd,
      "--argv0",
      "sed",
    ].concat(envFlags, ["--", guest], args),
    { input: stdin, encoding: "utf8" },
  )
  if (result.error) throw result.error
  return result
}

async function execSed(
  session: FamilyAcceptanceSession,
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  input = "",
) {
  const stdin = session.filledPipe(input)
  try {
    return await session.exec({
      executable: "/usr/bin/sed",
      argv,
      cwd,
      env,
      fds: [
        { child: 0, parent: stdin },
        { child: 1, parent: 1 },
        { child: 2, parent: 2 },
      ],
    })
  } finally {
    session.descriptors.close(stdin)
  }
}

test("sed native WASI harness resolves relative files and scripts via runtime_fs.getcwd regardless of PWD", () => {
  const guest = resolve(packageRoot, "dist/sed.wasm")
  const scratch = mkdtempSync(resolve(scratchBase(), "waffle-sed-harness-"))
  try {
    const workdir = resolve(scratch, "workspace/café")
    mkdirSync(workdir, { recursive: true })
    writeFileSync(resolve(workdir, "input.txt"), "alpha\nbeta\n")
    writeFileSync(resolve(workdir, "extra.txt"), "extra\n")
    writeFileSync(resolve(workdir, "script.sed"), "s/alpha/ONE/\n")

    const envVariants: readonly (readonly string[])[] = [[], ["PWD=/forged/missing-dir"]]
    for (const [index, envFlags] of envVariants.entries()) {
      const outName = `out-${index}.txt`
      const substituted = runNativeHarness(
        guest,
        scratch,
        "/workspace/café",
        ["-f", "script.sed", "input.txt"],
        envFlags,
      )
      assert.equal(substituted.status, 0, substituted.stderr)
      assert.equal(substituted.stdout, "ONE\nbeta\n")
      assert.equal(substituted.stderr, "")

      const ioResult = runNativeHarness(
        guest,
        scratch,
        "/workspace/café",
        ["-e", "1r extra.txt", "-e", `s/alpha/WRITTEN/w ${outName}`, "input.txt"],
        envFlags,
      )
      assert.equal(ioResult.status, 0, ioResult.stderr)
      assert.equal(ioResult.stdout, "WRITTEN\nextra\nbeta\n")
      assert.equal(readFileSync(resolve(workdir, outName), "utf8"), "WRITTEN\n")
    }

    const rejected = runNativeHarness(
      guest,
      scratch,
      "/workspace/café",
      ["-i", "s/alpha/NO/", "input.txt"],
      [],
    )
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /in-place editing is not supported/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

for (const { script, input, output } of DELIMITER_CASES) {
  test(`${script} on ${input} prints what GNU sed prints`, () => {
    const guest = resolve(packageRoot, "dist/sed.wasm")
    const scratch = mkdtempSync(resolve(scratchBase(), "waffle-sed-delimiter-"))
    try {
      const result = runNativeHarness(guest, scratch, "/", [script], [], `${input}\n`)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, `${output}\n`)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
}

// script.sed is what the config.status of Autoconf 2.73 passes to sed for Makefile.in, and
// Makefile.expected is what GNU sed makes of it. config.status pipes the result into awk and ignores
// sed's status, so a script that sed rejects leaves an empty Makefile and a successful configure.
test("sed runs the script that Autoconf's config.status writes a Makefile with", () => {
  const guest = resolve(packageRoot, "dist/sed.wasm")
  const fixtures = resolve(import.meta.dirname, "fixtures/config-status")
  const expected = readFileSync(resolve(fixtures, "Makefile.expected"), "utf8")
  const result = runNativeHarness(guest, fixtures, "/", ["-f", "script.sed", "Makefile.in"], [])
  assert.equal(result.stderr, "")
  assert.equal(result.status, 0)
  assert.match(result.stdout, /^all: hello$/m)
  assert.equal(result.stdout, expected)
})

async function verifyAdmittedSedCases(session: FamilyAcceptanceSession) {
  const cwd = "/workspace/café"
  await session.filesystem.mkdirp(cwd)
  await session.filesystem.writeFile(`${cwd}/note.txt`, "alpha\nbeta\n")
  await session.filesystem.writeFile(`${cwd}/rules.sed`, "s/alpha/ALPHA/\n")

  const cases: readonly { env: Record<string, string>; outFile: string }[] = [
    { env: { PATH: "/usr/bin:/bin" }, outFile: "absent-out.txt" },
    {
      env: { PATH: "/usr/bin:/bin", PWD: "/forged/missing-dir" },
      outFile: "forged-out.txt",
    },
  ]
  for (const item of cases) {
    const scripted = await execSed(session, ["sed", "-f", "rules.sed", "note.txt"], cwd, item.env)
    assert.equal(scripted.exit.kind, "exited")
    assert.equal(scripted.exit.code, 0, decoder.decode(scripted.stderr))
    assert.equal(decoder.decode(scripted.stdout), "ALPHA\nbeta\n")

    const written = await execSed(
      session,
      ["sed", "-n", `s/alpha/WRITTEN/w ${item.outFile}`, "note.txt"],
      cwd,
      item.env,
    )
    assert.equal(written.exit.kind, "exited")
    assert.equal(written.exit.code, 0, decoder.decode(written.stderr))
    assert.equal(decoder.decode(written.stdout), "")
    const fileBytes = await session.filesystem.readFile(`${cwd}/${item.outFile}`)
    assert.ok(fileBytes, `expected ${cwd}/${item.outFile}`)
    assert.equal(decoder.decode(fileBytes), "WRITTEN\n")
  }
}

test("admitted sed performs relative worker reads, scripts and writes with absent and forged PWD", async () => {
  const admitted = admitProgramArtifacts(packageRoot, {
    family: "sed",
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
  assert.deepEqual(
    admitted.programs.map((program) => program.id),
    ["sed"],
  )
  const sedPackage = loadStagedProgramPackage({
    name: "sed",
    distDir: resolve(packageRoot, "dist"),
    programs: [{ id: "sed", path: "/usr/bin/sed", aliases: ["/bin/sed"] }],
  })
  const runtime = createRuntime({
    workers: { fs: runtimeWorkerUrl(RUNTIME_WORKER.FS) },
    filesystem: {
      storage: "memory",
    },
  })
  try {
    await withProgramAcceptance(
      { runtime, workerUrl, packages: [sedPackage] },
      verifyAdmittedSedCases,
    )
  } finally {
    await runtime.dispose()
  }
  assert.equal(runtime.disposed, true)
}, 90_000)
