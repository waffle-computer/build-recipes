import assert from "node:assert/strict"
import { dirname, resolve } from "node:path"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  withProgramAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"
import { admitProgramArtifacts } from "../../../tools/program-admission.ts"
import { rgCases, rgFiles, rgUnsupported } from "./helpers/rg-fixtures.ts"

const root = resolve(import.meta.dirname, "../../..")
const packageRoot = resolve(root, "packages/ripgrep")
const decoder = new TextDecoder()

async function seedVfs(session: FamilyAcceptanceSession, base: string) {
  for (const [relativePath, content] of Object.entries(rgFiles)) {
    const fullPath = `${base}/${relativePath}`
    await session.filesystem.mkdirp(dirname(fullPath))
    await session.filesystem.writeFile(fullPath, content)
  }
}

function execRg(
  session: FamilyAcceptanceSession,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  stdin = "",
) {
  return session.exec({
    executable: "/usr/bin/rg",
    argv: ["rg"].concat(args),
    cwd,
    env,
    stdin,
  })
}

async function verifyRgFixtures(
  session: FamilyAcceptanceSession,
  cwd: string,
  env: Record<string, string>,
) {
  for (const fixture of rgCases) {
    const result = await execRg(session, fixture.args, cwd, env, fixture.stdin)
    const stderr = decoder.decode(result.stderr)
    assert.equal(result.exit.kind, "exited", fixture.name)
    assert.equal(result.exit.code, fixture.status, `${fixture.name}: ${stderr}`)
    assert.equal(decoder.decode(result.stdout), fixture.stdout, fixture.name)
    if (fixture.error) assert.ok(stderr.includes(fixture.error), stderr)
    else assert.equal(stderr, "", fixture.name)
  }
}

async function verifyUnsupportedOptions(session: FamilyAcceptanceSession, cwd: string) {
  for (const fixture of rgUnsupported) {
    const args = Array.from<string>(fixture.args).concat("needle", ".")
    const result = await execRg(session, args, cwd, { PATH: "/usr/bin:/bin" })
    const stderr = decoder.decode(result.stderr)
    assert.equal(result.exit.code, 2, stderr)
    assert.ok(stderr.includes(fixture.error), stderr)
  }
}

async function verifyAdmittedRgCases(session: FamilyAcceptanceSession) {
  const cwd = "/workspace/café"
  await seedVfs(session, cwd)
  const envs: readonly Record<string, string>[] = [
    { PATH: "/usr/bin:/bin" },
    { PATH: "/usr/bin:/bin", PWD: "/forged/missing-dir" },
  ]
  for (const env of envs) await verifyRgFixtures(session, cwd, env)
  await verifyUnsupportedOptions(session, cwd)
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
  const runtime = createRuntime()
  try {
    await withProgramAcceptance(
      { runtime, packages: [ripgrepPkg], launcher: launcherPackage() },
      verifyAdmittedRgCases,
    )
  } finally {
    await runtime.dispose()
  }
  assert.equal(runtime.disposed, true)
}, 90_000)
