import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFile, readdir } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import { wasiLibcNotices } from "../../../tools/program-notices.ts"

interface CargoPackageInfo {
  readonly name: string
  readonly version: string
  readonly manifest_path: string
}

function readTargetPackages(
  source: string,
  env: NodeJS.ProcessEnv,
  target: string,
  features?: string,
): CargoPackageInfo[] {
  const args = [
    "metadata",
    "--offline",
    "--locked",
    "--format-version",
    "1",
    "--filter-platform",
    target,
    "--no-default-features",
  ].concat(features ? ["--features", features] : [])
  const metadata: unknown = JSON.parse(
    execFileSync("cargo", args, {
      cwd: source,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }),
  )
  assert.ok(metadata && typeof metadata === "object" && "packages" in metadata)
  assert.ok(Array.isArray(metadata.packages))
  return metadata.packages as CargoPackageInfo[]
}

export async function ripgrepNotices(source: string, env: NodeJS.ProcessEnv): Promise<string> {
  const byKey = new Map<string, CargoPackageInfo>()
  const queries: readonly (readonly [string, string | undefined])[] = [
    [wasiTarget, undefined],
    [WASI_THREADS_TARGET, "wasi-threads"],
  ]
  for (const [target, features] of queries) {
    for (const pkg of readTargetPackages(source, env, target, features)) {
      const key = `${pkg.name}@${pkg.version}`
      if (!byKey.has(key)) byKey.set(key, pkg)
    }
  }
  const ordered = Array.from(byKey.entries())
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([, pkg]) => pkg)
  let text = "# Ripgrep third-party notices\n\n"
  for (const pkg of ordered) text += await packageNotices(pkg)
  return `${text}\n${wasiLibcNotices()}`
}

async function packageNotices(pkg: CargoPackageInfo): Promise<string> {
  assert.equal(typeof pkg.name, "string")
  assert.equal(typeof pkg.version, "string")
  assert.equal(typeof pkg.manifest_path, "string")
  const directory = dirname(pkg.manifest_path)
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter(
      (entry) => entry.isFile() && /^(license|copying|notice|unlicense)(\.|-|$)/i.test(entry.name),
    )
    .map((entry) => entry.name)
    .toSorted()
  assert.ok(names.length, `Missing license text for ${pkg.name} ${pkg.version}`)
  let text = ""
  for (const name of names) {
    text += `## ${pkg.name} ${pkg.version} / ${name}\n\n${await readFile(resolve(directory, name), "utf8")}\n\n`
  }
  return text
}
