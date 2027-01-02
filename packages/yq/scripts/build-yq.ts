import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { stageProgram } from "@waffle-os/runtime/tooling"
import { formatFiles } from "../../../scripts/format-files.ts"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
} from "../../../tools/linked-artifacts.ts"
import {
  compiledSourcesPath,
  writeCompiledSources,
} from "../../../tools/notices/compiled-sources.ts"
import { FAMILY } from "../../../tools/release-schema.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import {
  compiled,
  go,
  prepareSource,
  root,
  unpackSource,
  upstream,
  type PreparedYq,
} from "./source.ts"

const family = FAMILY.YQ
const wasm = "yq.wasm"
const mode = {
  native: "native",
  prepare: "prepare-only",
  raw: "raw-only",
  record: "record",
} as const

function compile({ program, env }: PreparedYq, out: string) {
  execFileSync("go", ["build", "-o", out, "."], { cwd: program, env, stdio: "inherit" })
}

/**
 * The program that `tests/linux-recording.json` is recorded from: the same source and Go without
 * the changes to its library. For Linux yq needs one more module, which `go.sum` pins.
 */
function compileNative({ program, env }: PreparedYq) {
  const native = {
    ...env,
    GOOS: undefined,
    GOARCH: undefined,
    GOFLAGS: "-modcacherw -trimpath -buildvcs=false",
    GOPROXY: `${env.GOPROXY},https://proxy.golang.org`,
  }
  compile({ program, env: native }, join(root, ".build/native", family))
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      [mode.native]: { type: "boolean" },
      [mode.prepare]: { type: "boolean" },
      [mode.raw]: { type: "boolean" },
      [mode.record]: { type: "boolean" },
      out: { type: "string" },
    },
  })
  const modes = Object.values(mode).filter((name) => values[name])
  assert(modes.length <= 1, "Choose one mode")
  if (!values[mode.raw]) {
    assert(!values.out, "Only --raw-only accepts --out")
    return values
  }
  assert(values.out?.trim(), "--raw-only needs --out")
  assert(
    process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR?.trim(),
    "Set WAFFLE_UPSTREAM_ARCHIVE_DIR for --raw-only",
  )
  return values
}

async function stage(out: string, route: NonNullable<ReturnType<typeof findRoute>>) {
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, wasm)
  const receipt = await withPinnedProgramPreparation((prepare) =>
    stageProgram(out, destination, guestVerification(route), undefined, {
      prepare: prepare(family),
      emitReferences: false,
    }),
  )
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    upstreamRevision: upstream.commit,
    archiveSha256: upstream.archive.sha256,
    goVersion: go.version,
    rawBytes: receipt.input.bytes,
    strippedBytes: receipt.output.bytes,
    brotliBytes: statSync(`${destination}.br`).size,
    gzipBytes: statSync(`${destination}.gz`).size,
  }
  writeFileSync(join(dist, "yq.sizes.json"), `${JSON.stringify(sizes, null, 2)}\n`)
}

const findRoute = () => findLinkedRoute(family, family)

async function record() {
  const { listed } = await unpackSource()
  writeCompiledSources(compiled, listed.root, listed)
  formatFiles([compiledSourcesPath(compiled)])
}

async function build() {
  const values = parseOptions()
  if (values[mode.record]) return record()
  const source = await prepareSource()
  if (values[mode.prepare]) return
  if (values[mode.native]) return compileNative(source)
  const out = resolve(values.out ?? join(root, ".build", wasm))
  compile(source, out)
  const route = findRoute()
  assert(route)
  verifyLinkedInventoryArtifacts([{ routeId: route.id, commandName: family, wasmPath: out }])
  if (!values[mode.raw]) await stage(out, route)
}
await build()
