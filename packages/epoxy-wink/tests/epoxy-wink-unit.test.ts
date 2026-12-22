import assert from "node:assert/strict"
import { afterAll, beforeAll, describe, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { libraryNoticesPath } from "../../../tools/notices/installed-notices.ts"
import { LICENSE_CATEGORY } from "../../../tools/program-spdx.ts"
import { ensureCppWasiConfig, sha256File } from "../../wink/scripts/common.ts"
import {
  buildEpoxy,
  buildEpoxyLibrary,
  EPOXY_CLOSURE_SCHEMA,
  EPOXY_LIBRARY_PATH,
  EPOXY_TARGETS,
  EPOXY_UPSTREAM,
  packageRoot,
  resolveEpoxyArchive,
  verifyEpoxyArchiveHygiene,
  type BuiltEpoxy,
  type BuiltEpoxyTarget,
} from "../scripts/build-epoxy.ts"

const TEST_TIMEOUT_MS = 600_000
const OFFLINE_ENV = "WAFFLE_UPSTREAM_ARCHIVE_DIR"

setDefaultTimeout(TEST_TIMEOUT_MS)

let epoxy: BuiltEpoxy
let primary: BuiltEpoxyTarget
let scratchDir: string

beforeAll(async () => {
  epoxy = await buildEpoxy()
  const target = EPOXY_TARGETS[0]
  assert.ok(target)
  const built = epoxy.targets[target]
  assert.ok(built, `Missing libepoxy for ${target}`)
  primary = built
  scratchDir = mkdtempSync(join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "epoxy-wink-unit-"))
})

afterAll(() => {
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true })
})

async function withOfflineArchiveDir<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const saved = process.env[OFFLINE_ENV]
  process.env[OFFLINE_ENV] = dir
  try {
    return await run()
  } finally {
    if (saved === undefined) delete process.env[OFFLINE_ENV]
    else process.env[OFFLINE_ENV] = saved
  }
}

/* libepoxy built in strict offline mode from archiveDir into a scratch output root. */
function buildOffline(archiveDir: string, outName: string): Promise<BuiltEpoxyTarget> {
  return withOfflineArchiveDir(archiveDir, () =>
    buildEpoxyLibrary(primary.target, epoxy.winkIncludeDir, join(scratchDir, outName)),
  )
}

/* A one-object archive whose only external references are the given C calls. */
function archiveCalling(name: string, calls: readonly string[]): string {
  const { cfg, env } = ensureCppWasiConfig(primary.target)
  const decls = calls.map((call) => `extern void *${call}();`).join("\n")
  const body = calls.map((call) => `(void)${call}();`).join(" ")
  const source = join(scratchDir, `${name}.c`)
  const object = join(scratchDir, `${name}.o`)
  const archive = join(scratchDir, `lib${name}.a`)
  writeFileSync(source, `${decls}\nvoid probe(void) { ${body} }\n`)
  execFileSync(
    cfg.linker,
    [`--target=${cfg.target}`, `--sysroot=${cfg.sysroot}`, "-c", source, "-o", object],
    { env },
  )
  execFileSync(join(cfg.sdk, "bin/llvm-ar"), ["rcsD", archive, object], { env })
  return archive
}

describe("epoxy-wink provenance", () => {
  test("lockfile pins the upstream tag commit, archive and patches", async () => {
    assert.ok(
      EPOXY_UPSTREAM.archive.includes(EPOXY_UPSTREAM.revision),
      "archive URL must name the pinned commit",
    )
    assert.match(EPOXY_UPSTREAM.revision, /^[0-9a-f]{40}$/)
    assert.match(EPOXY_UPSTREAM.archiveSha256, /^[0-9a-f]{64}$/)
    assert.ok(EPOXY_UPSTREAM.patches.length > 0)
    for (const relPath of EPOXY_UPSTREAM.patches.concat(EPOXY_UPSTREAM.packageLicenseTexts)) {
      assert.ok(existsSync(join(packageRoot, relPath)), `Missing ${relPath}`)
    }
    assert.equal(sha256File(await resolveEpoxyArchive()), EPOXY_UPSTREAM.archiveSha256)
  })

  test("SPDX record binds libepoxy.a to its components and license texts", () => {
    const closure = JSON.parse(readFileSync(primary.closurePath, "utf8"))
    assert.equal(closure.schema, EPOXY_CLOSURE_SCHEMA)
    assert.deepEqual(closure.artifact, {
      path: EPOXY_LIBRARY_PATH,
      bytes: primary.bytes,
      sha256: primary.sha256,
    })
    const upstream = closure.components.find(
      (component: { name: string }) => component.name === "libepoxy",
    )
    assert.equal(upstream.declaredSpdx, EPOXY_UPSTREAM.license)
    assert.deepEqual(upstream.selectedBranches, ["Apache-2.0", "MIT"])
    assert.equal(upstream.category, LICENSE_CATEGORY.PERMISSIVE)
    assert.equal(upstream.sourceSha256, EPOXY_UPSTREAM.archiveSha256)
    const notices = readFileSync(libraryNoticesPath(primary.prefixDir, "epoxy-wink"), "utf8")
    for (const text of [
      "Waffle Contributors",
      "Emmanuele Bassi",
      "The Khronos Group Inc.",
      "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION",
    ]) {
      assert.ok(notices.includes(text), `NOTICES.txt does not contain "${text}"`)
    }
  })
})

describe("epoxy-wink archive hygiene", () => {
  test("built libepoxy.a resolves GL only through wink_get_proc_address", () => {
    const { cfg } = ensureCppWasiConfig(primary.target)
    verifyEpoxyArchiveHygiene(cfg.sdk, primary.libEpoxyPath, "libepoxy.a")
  })

  test("rejects loader, EGL, GLX and direct gl* references", () => {
    const { cfg } = ensureCppWasiConfig(primary.target)
    for (const forbidden of [
      "dlopen",
      "dlsym",
      "eglGetProcAddress",
      "glXGetProcAddressARB",
      "glClear",
    ]) {
      const archive = archiveCalling(`bad-${forbidden}`, ["wink_get_proc_address", forbidden])
      assert.throws(
        () => verifyEpoxyArchiveHygiene(cfg.sdk, archive, forbidden),
        /must not reference/,
      )
    }
    const missingResolver = archiveCalling("no-resolver", ["unrelated_symbol"])
    assert.throws(
      () => verifyEpoxyArchiveHygiene(cfg.sdk, missingResolver, "no-resolver"),
      /wink_get_proc_address/,
    )
  })
})

describe("epoxy-wink offline corresponding source", () => {
  test("fails closed without the pinned archive", async () => {
    const emptyDir = mkdtempSync(join(scratchDir, "empty-"))
    await assert.rejects(buildOffline(emptyDir, "out-empty"), /missing pinned libepoxy archive/)
  })

  test("rebuilds a byte-identical libepoxy.a from the pinned archive and recorded patch", async () => {
    const archiveDir = mkdtempSync(join(scratchDir, "archives-"))
    copyFileSync(
      await resolveEpoxyArchive(),
      join(archiveDir, `${EPOXY_UPSTREAM.archiveSha256}.tar.gz`),
    )
    const rebuilt = await buildOffline(archiveDir, "out-offline")
    assert.equal(
      rebuilt.sha256,
      primary.sha256,
      "offline rebuild of libepoxy.a must be byte-identical",
    )
    assert.equal(
      sha256File(join(rebuilt.includeDir, "epoxy/gl_generated.h")),
      sha256File(join(primary.includeDir, "epoxy/gl_generated.h")),
    )
  })
})
