import assert from "node:assert/strict"
import { dirname, resolve } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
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
import { rgCases, rgFiles } from "./helpers/rg-fixtures.ts"

const root = resolve(import.meta.dirname, "../../..")
const packageRoot = resolve(root, "packages/ripgrep")
const workerUrl = runtimeWorkerUrl(RUNTIME_WORKER.PREVIEW1)
const decoder = new TextDecoder()

async function seedVfs(session: FamilyAcceptanceSession, base: string) {
  for (const [relativePath, content] of Object.entries(rgFiles)) {
    const fullPath = `${base}/${relativePath}`
    await session.filesystem.mkdirp(dirname(fullPath))
    await session.filesystem.writeFile(fullPath, content)
  }
}

async function execRg(
  session: FamilyAcceptanceSession,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  stdin = "",
) {
  const input = session.filledPipe(stdin)
  try {
    return await session.exec({
      executable: "/usr/bin/rg",
      argv: ["rg", "--no-heading", "--color=never"].concat(args),
      cwd,
      env,
      fds: [
        { child: 0, parent: input },
        { child: 1, parent: 1 },
        { child: 2, parent: 2 },
      ],
    })
  } finally {
    session.descriptors.close(input)
  }
}

async function verifyRgFixturesForEnv(
  session: FamilyAcceptanceSession,
  cwd: string,
  env: Record<string, string>,
) {
  const selectedCases = [rgCases[0], rgCases[1], rgCases[3]]
  for (const fixture of selectedCases) {
    assert.ok(fixture)
    const result = await execRg(session, fixture.args, cwd, env, fixture.stdin)
    assert.equal(result.exit.kind, "exited", fixture.name)
    assert.equal(result.exit.code, fixture.status, decoder.decode(result.stderr))
    assert.equal(decoder.decode(result.stdout), fixture.stdout, fixture.name)
    assert.equal(decoder.decode(result.stderr), fixture.error, fixture.name)
  }
}

async function verifyAdmittedRgCases(session: FamilyAcceptanceSession) {
  const cwd = "/workspace/café"
  await seedVfs(session, cwd)
  const envs: readonly Record<string, string>[] = [
    { PATH: "/usr/bin:/bin" },
    { PATH: "/usr/bin:/bin", PWD: "/forged/missing-dir" },
  ]
  for (const env of envs) await verifyRgFixturesForEnv(session, cwd, env)
}

test("admitted ripgrep performs relative worker searches with absent and forged PWD", async () => {
  const admitted = admitProgramArtifacts(packageRoot, {
    family: "ripgrep",
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
  assert.deepEqual(admitted.programs.map((program) => program.id).toSorted(), ["rg", "rg-threads"])
  const ripgrepPkg = loadStagedProgramPackage({
    name: "ripgrep",
    distDir: resolve(packageRoot, "dist"),
    programs: [{ id: "rg", path: "/usr/bin/rg", aliases: ["/bin/rg"] }],
  })
  const runtime = createRuntime({
    workers: { fs: runtimeWorkerUrl(RUNTIME_WORKER.FS) },
    filesystem: {
      storage: "memory",
    },
  })
  try {
    await withProgramAcceptance(
      { runtime, workerUrl, packages: [ripgrepPkg] },
      verifyAdmittedRgCases,
    )
  } finally {
    await runtime.dispose()
  }
  assert.equal(runtime.disposed, true)
}, 90_000)
