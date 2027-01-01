import { ownCases } from "./acceptance.ts"
import assert from "node:assert/strict"
import { test } from "bun:test"
import { createRuntime } from "@waffle-os/runtime"
import type { LaunchRequest } from "../../../tools/acceptance/launch.ts"
import { launcherPackage } from "../../../tools/acceptance/launcher.ts"
import {
  runFamilyAcceptance,
  type FamilyAcceptanceSession,
} from "../../../tools/acceptance/session.ts"
import { loadStagedProgramPackage } from "../../../tools/family-runtime-helpers.ts"

const diffutils = loadStagedProgramPackage({
  name: "diffutils",
  distDir: new URL("../dist", import.meta.url).pathname,
  programs: [
    { id: "diff", path: "/usr/bin/diff", aliases: ["/bin/diff"] },
    { id: "cmp", path: "/usr/bin/cmp", aliases: ["/bin/cmp"] },
  ],
})
import { diffutilsCases, fixtureFiles, type DiffutilsCase } from "./cases.ts"
import { readOracle } from "./oracle.ts"

const decoder = new TextDecoder()

function request(fixture: DiffutilsCase): LaunchRequest {
  const program: string = fixture.program
  return {
    executable: `/usr/bin/${fixture.program}`,
    argv: [program].concat(fixture.args),
    cwd: "/",
    env: { PATH: "/usr/bin:/bin", PWD: "/", LC_ALL: "C", TZ: "UTC" },
    stdin: fixture.stdin ?? "",
  }
}

function comparable(text: string, fixture: DiffutilsCase) {
  const lines = text.split("\n")
  return lines.slice(fixture.ignoreHeaderLines ?? 0).join("\n")
}

async function seedFixtures(session: FamilyAcceptanceSession) {
  for (const [path, contents] of Object.entries(fixtureFiles)) {
    const destination = `/${path}`
    const parent = destination.slice(0, destination.lastIndexOf("/"))
    await session.filesystem.mkdirp(parent || "/")
    await session.filesystem.writeFile(destination, contents)
  }
}

async function proveDiffutils(session: FamilyAcceptanceSession) {
  const oracle = readOracle()
  await seedFixtures(session)
  for (const fixture of diffutilsCases) {
    const expected = oracle.cases[fixture.name]
    assert.ok(expected, fixture.name)
    const result = await session.exec(request(fixture))
    const stderr = decoder.decode(result.stderr)
    assert.equal(result.exit.kind === "exited" && result.exit.code, expected.exit, fixture.name)
    assert.equal(
      comparable(decoder.decode(result.stdout), fixture),
      comparable(expected.stdout, fixture),
      `${fixture.name}: stdout`,
    )
    assert.equal(comparable(stderr, fixture), comparable(expected.stderr, fixture), fixture.name)
  }
}

interface CwdCommandCheck {
  readonly executable: string
  readonly argv: readonly string[]
  readonly exit: number
  readonly expectedContains: string
}

const cwdCommandChecks: readonly CwdCommandCheck[] = [
  {
    executable: "/usr/bin/diff",
    argv: ["diff", "-u", "a.txt", "b.txt"],
    exit: 1,
    expectedContains: "-nested-two\n+nested-three\n",
  },
  {
    executable: "/bin/diff",
    argv: ["diff", "-r", "dir-a", "dir-b"],
    exit: 1,
    expectedContains: "< left-dir\n---\n> right-dir\n",
  },
  {
    executable: "/usr/bin/cmp",
    argv: ["cmp", "a.txt", "b.txt"],
    exit: 1,
    expectedContains: "a.txt b.txt differ: char 20, line 2\n",
  },
  {
    executable: "/bin/cmp",
    argv: ["cmp", "a.txt", "a.txt"],
    exit: 0,
    expectedContains: "",
  },
]

async function runCwdVariantChecks(
  session: FamilyAcceptanceSession,
  dir: string,
  variant: { readonly label: string; readonly env: Readonly<Record<string, string>> },
): Promise<void> {
  for (const check of cwdCommandChecks) {
    const result = await session.exec({
      executable: check.executable,
      argv: Array.from(check.argv),
      cwd: dir,
      env: { ...variant.env },
    })
    const label = `${dir} (${variant.label}) ${check.argv.join(" ")}`
    assert.equal(
      result.exit.kind === "exited" && result.exit.code,
      check.exit,
      `${label}: stderr=${decoder.decode(result.stderr)}`,
    )
    assert.equal(decoder.decode(result.stderr), "", label)
    const stdout = decoder.decode(result.stdout)
    if (check.expectedContains === "") assert.equal(stdout, "", label)
    else assert.ok(stdout.includes(check.expectedContains), `${label}: got ${stdout}`)
  }
}

async function proveCommandCwd(session: FamilyAcceptanceSession) {
  await session.filesystem.writeFile("/a.txt", "wrong-root\n")
  await session.filesystem.writeFile("/b.txt", "wrong-root\n")
  const directories = ["/diff-cwd/nested", "/diff-cwd/café"] as const
  const envVariants: readonly {
    readonly label: string
    readonly env: Readonly<Record<string, string>>
  }[] = [
    { label: "PWD absent", env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" } },
    { label: "forged PWD=/", env: { PATH: "/usr/bin:/bin", PWD: "/", LC_ALL: "C", TZ: "UTC" } },
    {
      label: "forged PWD=/absent",
      env: { PATH: "/usr/bin:/bin", PWD: "/absent", LC_ALL: "C", TZ: "UTC" },
    },
  ]
  for (const dir of directories) {
    await session.filesystem.mkdirp(`${dir}/dir-a`)
    await session.filesystem.mkdirp(`${dir}/dir-b`)
    await session.filesystem.writeFile(`${dir}/a.txt`, "nested-one\nnested-two\n")
    await session.filesystem.writeFile(`${dir}/b.txt`, "nested-one\nnested-three\n")
    await session.filesystem.writeFile(`${dir}/dir-a/file.txt`, "left-dir\n")
    await session.filesystem.writeFile(`${dir}/dir-b/file.txt`, "right-dir\n")
    for (const variant of envVariants) {
      await runCwdVariantChecks(session, dir, variant)
    }
  }
}

test("picking by name or alias selects the canonical program paths", () => {
  assert.deepEqual(
    diffutils.pick("diff", "/bin/cmp").programs.map((program) => program.path),
    ["/usr/bin/diff", "/usr/bin/cmp"],
  )
})

test("optional GNU diffutils catalog loads lazily and runs through Waffle", async () => {
  const runtime = createRuntime({
    programs: { onDemand: [diffutils] },
  })
  try {
    await runtime.programs.ready
    assert.equal(runtime.programs.get("diff")?.state.kind, "registered")
    assert.equal(runtime.programs.get("cmp")?.state.kind, "registered")
    await runFamilyAcceptance({
      runtime,
      packages: [],
      launcher: launcherPackage(),
      cases: [
        ...ownCases,
        { name: "real GNU diffutils through onDemand", family: "coreutils", run: proveDiffutils },
        {
          name: "shared command-cwd ignores absent or forged PWD",
          family: "coreutils",
          run: proveCommandCwd,
        },
      ],
    })
    assert.equal(runtime.programs.get("diff")?.state.kind, "loaded")
    assert.equal(runtime.programs.get("cmp")?.state.kind, "loaded")
  } finally {
    await runtime.dispose()
  }
}, 120_000)
