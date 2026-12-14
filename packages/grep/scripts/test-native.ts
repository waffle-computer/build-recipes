import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { wasiCommandPath } from "@waffle-os/runtime/tooling"

const packageRoot = resolve(import.meta.dirname, "..")
const nativeGrep = resolve(packageRoot, ".build/native/grep")
const wasmGrep = resolve(packageRoot, "dist/grep.wasm")
const wasiHarness = wasiCommandPath()

interface ParityCase {
  readonly name: string
  readonly args: readonly string[]
  readonly stdin?: string
  readonly files?: Readonly<Record<string, string>>
}

const PARITY_CASES: readonly ParityCase[] = [
  {
    name: "numbered inverted ignore case on stdin",
    args: ["-nvi", "hit"],
    stdin: "hit\nMISS\nHIT\n",
  },
  {
    name: "extended regex quantifier on stdin",
    args: ["-nE", "^(ab)+$"],
    stdin: "ab\nabab\na+b\n",
  },
  {
    name: "fixed literal case-insensitive match",
    args: ["-Fin", "a+b"],
    stdin: "a+b\naaab\nA+B\n",
  },
  {
    name: "quiet exit status 0 on match",
    args: ["-q", "needle"],
    stdin: "alpha\nneedle\nomega\n",
  },
  {
    name: "no match exit status 1",
    args: ["missing"],
    stdin: "alpha\nbeta\n",
  },
  {
    name: "recursive file search with line numbers",
    args: ["-rn", "target", "dir"],
    files: {
      "dir/a.txt": "skip\ntarget one\n",
      "dir/sub/b.txt": "target two\n",
    },
  },
]

function runNative(args: readonly string[], cwd: string, stdin: string) {
  const result = spawnSync(nativeGrep, Array.from(args), {
    cwd,
    input: stdin,
    encoding: "utf8",
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
  })
  assert.equal(result.error, undefined, `Native grep failed: ${String(result.error)}`)
  assert.equal(result.signal, null, `Native grep signaled: ${String(result.signal)}`)
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  }
}

function runWasm(args: readonly string[], cwd: string, stdin: string) {
  const result = spawnSync(
    process.execPath,
    [
      "--no-warnings=ExperimentalWarning",
      wasiHarness,
      "--dir",
      `/=${cwd}`,
      "--cwd",
      "/",
      "--env",
      "LC_ALL=C",
      "--argv0",
      "grep",
      "--",
      wasmGrep,
    ].concat(args),
    {
      cwd,
      input: stdin,
      encoding: "utf8",
    },
  )
  assert.equal(result.error, undefined, `Wasm grep failed: ${String(result.error)}`)
  assert.equal(result.signal, null, `Wasm grep signaled: ${String(result.signal)}`)
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  }
}

function writeFixtureFiles(
  workDir: string,
  files: Readonly<Record<string, string>> | undefined,
): void {
  if (!files) return
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(workDir, relPath)
    mkdirSync(resolve(full, ".."), { recursive: true })
    writeFileSync(full, content)
  }
}

function main(): void {
  assert.ok(existsSync(nativeGrep), `Build native grep first: ${nativeGrep}`)
  assert.ok(existsSync(wasmGrep), `Build Wasm grep first: ${wasmGrep}`)
  const version = execFileSync(nativeGrep, ["--version"], { encoding: "utf8" }).trim()
  assert.ok(version.includes("2.6.0-FreeBSD"), `Unexpected native grep version: ${version}`)

  const scratch = mkdtempSync(join(tmpdir(), "waffle-grep-native-parity-"))
  try {
    for (const [index, fixture] of PARITY_CASES.entries()) {
      const workDir = join(scratch, `case-${index}`)
      mkdirSync(workDir, { recursive: true })
      writeFixtureFiles(workDir, fixture.files)
      const stdin = fixture.stdin ?? ""
      const nativeResult = runNative(fixture.args, workDir, stdin)
      const wasmResult = runWasm(fixture.args, workDir, stdin)
      assert.equal(wasmResult.status, nativeResult.status, `${fixture.name}: exit status`)
      assert.equal(wasmResult.stdout, nativeResult.stdout, `${fixture.name}: stdout`)
      assert.equal(wasmResult.stderr, nativeResult.stderr, `${fixture.name}: stderr`)
    }
    const receipt = JSON.parse(readFileSync(`${nativeGrep}.json`, "utf8")) as {
      readonly revision?: string
    }
    assert.ok(receipt.revision, "Missing revision in native grep build receipt")
    console.log(
      `FreeBSD grep native oracle (${version}): ${PARITY_CASES.length} native-vs-Wasm parity cases passed`,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

main()
