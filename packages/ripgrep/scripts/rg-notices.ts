import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import { rustStdNotices, wasiLibcNotices } from "../../../tools/notices/library-notices.ts"
import { withCargoHome } from "../../../tools/offline/build-paths.ts"
import { cargoNoticeSections } from "../../../tools/program-notices.ts"
import { formatNoticeSections } from "../../../tools/notices/source-notices.ts"

interface CargoPackageInfo extends Record<string, unknown> {
  readonly name: string
  readonly version: string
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
      env: withCargoHome(env),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }),
  )
  assert.ok(metadata && typeof metadata === "object" && "packages" in metadata)
  assert.ok(Array.isArray(metadata.packages))
  return metadata.packages as CargoPackageInfo[]
}

export function ripgrepNotices(source: string, env: NodeJS.ProcessEnv): string {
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
  const entries = Array.from(byKey.entries())
  entries.sort(([left], [right]) => left.localeCompare(right, "en"))
  const ordered = entries.map(([, pkg]) => pkg)
  return [
    "# Ripgrep third-party notices\n",
    formatNoticeSections(ordered.flatMap(cargoNoticeSections)),
    rustStdNotices(),
    wasiLibcNotices(),
  ].join("\n")
}
