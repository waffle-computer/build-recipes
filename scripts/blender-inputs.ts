import { STATIC_LIBS_PACKAGE_DIR } from "../tools/static-libraries.ts"

const BLENDER_PREFIX = "packages/blender/"
const README = "/README.md"

/**
 * What the Blender job builds, runs or tests with, by path prefix.
 *
 * blender-inputs.test.ts walks the imports of every script the job runs, and fails when one of
 * them is missing here.
 */
const JOB_INPUTS: readonly string[] = [
  BLENDER_PREFIX,
  "packages/epoxy-wink/",
  "packages/python/",
  "packages/webgpu-sdk/",
  "packages/wink/",
  `${STATIC_LIBS_PACKAGE_DIR}/`,
  ".github/workflows/blender.yml",
  ".github/actions/setup-tools/",
  ".github/actions/ubuntu-main-archive/",
  ".github/actions/wasi-sdk/",
  ".github/actions/wasi-libc-cache/",
  ".github/actions/program-sdk/",
  ".github/actions/program-optimizer/",
  ".github/actions/python-driver/",
  "scripts/download-release-asset.ts",
  "scripts/download-upstream-archives.ts",
  "scripts/format-files.ts",
  "scripts/provision-wasi-libc.ts",
  "scripts/resolve-wafflify-cli.ts",
  "scripts/wink-cache-key.sh",
  "tools/json-strict.ts",
  "tools/licenses/wasi-libc/",
  "tools/linked-artifacts.ts",
  "tools/linked-imports/blender.ts",
  "tools/notices/",
  "tools/offline/archive-download.ts",
  "tools/offline/build-paths.ts",
  "tools/offline/go-archives.ts",
  "tools/offline/sysroot-archives.ts",
  "tools/offline/upstream-archives.ts",
  "tools/payloads/archive.ts",
  "tools/payloads/blender.ts",
  "tools/payloads/browser-payload.ts",
  "tools/payloads/python-descriptor.ts",
  "tools/pinned-source.ts",
  "tools/process-group-supervisor.ts",
  "tools/process-group.ts",
  "tools/program-license-closure.ts",
  "tools/program-notices.ts",
  "tools/program-spdx.ts",
  "tools/threads/program-stack.ts",
  "tools/runtime-bootstrap.ts",
  "tools/script-templates.ts",
  "tools/sdk-lock.ts",
  "tools/staged-cache/primitives.ts",
  "tools/staged-cache/snapshot.ts",
  "tools/staged-cache/static-library-key.ts",
  "tools/static-libraries.ts",
  "tools/threads/function-names.ts",
  "tools/threads/usual-forks.ts",
  "tools/wafflify-cli.ts",
  "tools/threads/wasm-reader.ts",
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "waffle-sdk.lock.json",
  "tsconfig.json",
]

/**
 * Tables for every program, which the Blender job also reads. Most changes to them are about
 * another program, and nothing of them is compiled into Blender. Its allowed imports have a file of
 * their own, which is an input of the job. The names and install paths in release-schema.ts are
 * checked by the tools job, and used whole by a Blender run started by hand.
 */
export const SHARED_TABLES: readonly string[] = [
  "tools/linked-imports/programs.ts",
  "tools/release-schema.ts",
]

/** Parts of the Blender package the job does not run: scene, desktop and unit tests. */
const NOT_IN_JOB: readonly RegExp[] = [
  /^packages\/blender\/(?:desktop|tests\/scenes)\//,
  /^packages\/blender\/scripts\/desktop\.ts$/,
  /^packages\/blender\/tests\/[^/]+\.test\.ts$/,
  /^packages\/blender\/tests\/background\/outcome\.test\.ts$/,
  /^packages\/blender\/tests\/corpus\/(?:collide-pointers|mislabel-light-linking)\.test\.ts$/,
]
const OTHER_PACKAGES_TESTS = /(?:\/tests?\/|\/docs\/|\/test\.ts$|\.test\.ts$)/

/** What the typecheck and unit tests of the Blender package read besides the job's inputs. */
const CHECK_INPUTS: readonly string[] = [
  BLENDER_PREFIX,
  ".github/workflows/ci.yml",
  "packages/webgpu-sdk/tests/chromium-webgpu-adapter.ts",
  "tools/offline/build-paths-fixture.ts",
].concat(SHARED_TABLES)

function startsWithAny(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => path.startsWith(prefix))
}

/** Whether a change needs Blender built and tested again. */
export function affectsBlenderJob(path: string): boolean {
  if (!startsWithAny(path, JOB_INPUTS) || path.endsWith(README)) return false
  if (path.startsWith(BLENDER_PREFIX)) return !NOT_IN_JOB.some((pattern) => pattern.test(path))
  return !OTHER_PACKAGES_TESTS.test(path)
}

/** Whether a change needs the Blender package's typecheck and unit tests, which build nothing. */
export function affectsBlenderChecks(path: string): boolean {
  if (affectsBlenderJob(path)) return true
  return startsWithAny(path, CHECK_INPUTS) && !path.endsWith(README)
}
