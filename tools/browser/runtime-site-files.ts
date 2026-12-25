import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { runtimeBuildInputs } from "@waffle-os/runtime/tooling"

/** The Workers that run ordinary programs and saved files: where a page loads each from, and its source. */
const WORKER_SOURCES = {
  "/worker.js": "kernel/worker/worker.ts",
  "/disk-worker.js": "kernel/page/disk-worker.ts",
  "/admission-worker.js": "kernel/worker/admission/worker.ts",
} as const
const FORK_TOOL = { route: "/wafflify.wasm", source: "interrupt/wafflify.wasm" } as const
const SYSTEM_PROGRAMS = "/programs/manifest.json"

async function writeWorker(siteDir: string, route: string, source: string): Promise<void> {
  const built = await Bun.build({
    entrypoints: [source],
    target: "browser",
    outdir: siteDir,
    naming: basename(route),
  })
  assert.ok(built.success, `Failed to bundle ${source}: ${JSON.stringify(built.logs)}`)
}

/**
 * Writes what `createRuntime()` loads from the root of a site into `siteDir`, and returns the
 * routes. The runtime has no package entry for these files, and its Vite plugin doesn't build them,
 * so the site has to. The system starts with no programs.
 */
export async function writeRuntimeSiteFiles(siteDir: string): Promise<readonly string[]> {
  const { root } = runtimeBuildInputs()
  const workers = Object.entries(WORKER_SOURCES)
  mkdirSync(siteDir, { recursive: true })
  await Promise.all(
    workers.map(([route, source]) => writeWorker(siteDir, route, join(root, source))),
  )
  copyFileSync(join(root, FORK_TOOL.source), join(siteDir, FORK_TOOL.route))
  mkdirSync(join(siteDir, dirname(SYSTEM_PROGRAMS)), { recursive: true })
  writeFileSync(join(siteDir, SYSTEM_PROGRAMS), JSON.stringify({ programs: [] }))
  return workers.map(([route]) => route).concat(FORK_TOOL.route, SYSTEM_PROGRAMS)
}
