import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { extractPinnedSource, type PinnedSource } from "../../../../tools/pinned-source.ts"
import { readBlenderLock, workRoot } from "../../scripts/lock.ts"

const PROGRAM = "blender"
const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024
const run = promisify(execFile)

/** The official Linux build. It is a test tool, so the offline source archives do not hold it. */
async function ensureDesktopBuild(): Promise<string> {
  const source: PinnedSource = { archive: readBlenderLock().desktopBuild, patches: [] }
  const directory = resolve(workRoot, `desktop-${source.archive.sha256.slice(0, 16)}`)
  const env = Object.assign({}, process.env)
  delete env.WAFFLE_UPSTREAM_ARCHIVE_DIR
  return extractPinnedSource(
    source,
    directory,
    (tree) => assert.ok(existsSync(join(tree, PROGRAM)), `${tree} has no ${PROGRAM}`),
    env,
  )
}

/** Run a script in the desktop build, with its own settings directory. */
export async function runDesktopBlender(args: readonly string[]): Promise<string> {
  const build = await ensureDesktopBuild()
  const settings = resolve(workRoot, "desktop-settings")
  mkdirSync(settings, { recursive: true })
  const { stdout, stderr } = await run(join(build, PROGRAM), args, {
    env: Object.assign({}, process.env, {
      BLENDER_USER_RESOURCES: settings,
      PYTHONDONTWRITEBYTECODE: "1",
    }),
    maxBuffer: OUTPUT_LIMIT_BYTES,
  })
  return stdout + stderr
}
