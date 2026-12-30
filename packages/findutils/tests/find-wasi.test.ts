import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { wasiCommandPath } from "@waffle-os/runtime/tooling"
import { releaseDirectory } from "../scripts/build-findutils.ts"

const wasmPath = process.env.WAFFLE_FIND_WASM ?? join(releaseDirectory, "find.wasm")

interface FindRunOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
}

function runFind(scratch: string, args: readonly string[], options: FindRunOptions = {}) {
  const env = Object.entries(options.env ?? {}).flatMap(([name, value]) => [
    "--env",
    `${name}=${value}`,
  ])
  const run = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      wasiCommandPath(),
      "--argv0",
      "find",
      "--cwd",
      options.cwd ?? "/",
      "--dir",
      `/=${join(scratch, "root")}`,
    ].concat(env, "--", wasmPath, args),
    { encoding: "utf8", timeout: 30_000 },
  )
  assert.ifError(run.error)
  assert.equal(run.signal, null)
  return { status: run.status, stdout: run.stdout, stderr: run.stderr }
}

test("WASI find rejects unsupported metadata predicates before traversal", async (context) => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-find-wasi-"))
  context.after(() => rm(scratch, { recursive: true, force: true }))
  await mkdir(join(scratch, "root"))
  await writeFile(join(scratch, "root", "-fstype"), "fixture")
  const unsupported = [
    ["-uid", "0"],
    ["-gid", "0"],
    ["-user", "0"],
    ["-group", "0"],
    ["-nouser"],
    ["-nogroup"],
    ["-fstype", "tmpfs"],
  ]
  for (const predicate of unsupported) {
    const result = runFind(scratch, ["/", "!"].concat(predicate, "-print"))
    assert.equal(result.status, 1, predicate[0])
    assert.equal(result.stdout, "", predicate[0])
    assert.ok(result.stderr.includes(`${predicate[0]} is unsupported on WASI`), result.stderr)
  }
  assert.deepEqual(runFind(scratch, ["/", "-name", "-fstype", "-print"]), {
    status: 0,
    stdout: "/-fstype\n",
    stderr: "",
  })
})

test("WASI find resolves relative traversal and -files0-from from runtime_fs.getcwd regardless of PWD", async (context) => {
  const scratch = await mkdtemp(join(tmpdir(), "waffle-find-cwd-"))
  context.after(() => rm(scratch, { recursive: true, force: true }))
  const workdir = join(scratch, "root", "workspace", "café")
  await mkdir(join(workdir, "sub"), { recursive: true })
  await writeFile(join(workdir, "sub", "a.txt"), "ok")
  await writeFile(join(workdir, "roots"), "sub/a.txt\0")
  const envs: readonly Record<string, string>[] = [{}, { PWD: "/forged/missing" }]
  for (const env of envs) {
    assert.deepEqual(
      runFind(scratch, ["sub", "-type", "f", "-print"], {
        cwd: "/workspace/café",
        env,
      }),
      { status: 0, stdout: "sub/a.txt\n", stderr: "" },
    )
    assert.deepEqual(
      runFind(scratch, ["-files0-from", "roots", "-print"], {
        cwd: "/workspace/café",
        env,
      }),
      { status: 0, stdout: "sub/a.txt\n", stderr: "" },
    )
  }
})
