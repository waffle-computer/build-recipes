import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { programReleaseEnvironment, stageProgram } from "@waffle-os/runtime/tooling"
import {
  findLinkedRoute,
  guestVerification,
  verifyLinkedInventoryArtifacts,
  type LinkedRoute,
} from "../../../tools/linked-artifacts.ts"
import { assertNoBuildPaths, cargoHome, cPathMap } from "../../../tools/offline/build-paths.ts"
import { FAMILY, WASI_TARGETS } from "../../../tools/release-schema.ts"
import { RUST_TARGET, rustSdk } from "../../../tools/offline/rust-sdk.ts"
import { withPinnedProgramPreparation } from "../../../tools/wafflify-cli.ts"
import { prepareSource, root, upstream } from "./source.ts"

const family = FAMILY.XAN
const wasm = "xan.wasm"
const mode = { raw: "raw-only", prepare: "prepare-only" } as const
/** Takes the SDK's crates from Cargo's home too. Without it the SDK downloads them. */
const OFFLINE = "offline"

const PROFILE = [
  // Paths of the build machine would differ in every checkout.
  'profile.release.trim-paths="all"',
  // xan picks one of over 60 commands in one function. Without a cost for each call LLVM puts all commands in there,
  // and below it `view -p` forks, which a function of that size can't do.
  'profile.release.package.xan.rustflags=["-Cllvm-args=-inline-instr-cost=40"]',
]

/** The compiler of the SDK reads this for zstd, the only C code. */
const cPathMaps = (source: string, target: string) =>
  ["#"].concat(
    [cPathMap(source, family), cPathMap(target, "build"), cPathMap(cargoHome(), "cargo-home")].map(
      (option) => `+${option}`,
    ),
  )

async function compile(source: string, out: string, offline: boolean) {
  const sdk = await rustSdk(source, offline)
  const target = join(dirname(out), "target")
  const args = ["waffle", "build", "--release", "--locked", "--bin", family]
    .concat(offline ? ["--offline"] : [], sdk.options, ["-Zprofile-rustflags", "-Ztrim-paths"])
    .concat(PROFILE.flatMap((entry) => ["--config", entry]))
  execFileSync("cargo", args, {
    cwd: source,
    env: {
      ...sdk.env,
      ...programReleaseEnvironment,
      CARGO_TARGET_DIR: target,
      CCC_OVERRIDE_OPTIONS: cPathMaps(source, target).join(" "),
    },
    stdio: "inherit",
  })
  mkdirSync(dirname(out), { recursive: true })
  copyFileSync(join(target, RUST_TARGET, "release", wasm), out)
  const program = readFileSync(out)
  assertNoBuildPaths(family, program)
  assert(!program.includes(sdk.root), "The program contains a path of the Rust SDK")
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      [mode.raw]: { type: "boolean" },
      [mode.prepare]: { type: "boolean" },
      [OFFLINE]: { type: "boolean" },
      sysroot: { type: "string" },
      out: { type: "string" },
    },
  })
  assert(!values[mode.raw] || !values[mode.prepare], "Choose one mode")
  if (!values[mode.raw]) {
    assert(!values.sysroot && !values.out, "Only --raw-only accepts --sysroot and --out")
    return values
  }
  const { sysroot, out } = values
  assert(sysroot && out, "--raw-only needs --sysroot and --out")
  // The SDK takes a C library that is already there from this folder.
  process.env.WAFFLE_DEV_SYSROOT = dirname(resolve(sysroot))
  return values
}

async function stage(raw: string, route: LinkedRoute) {
  const dist = join(root, "dist")
  mkdirSync(dist, { recursive: true })
  const destination = join(dist, wasm)
  const receipt = await withPinnedProgramPreparation((prepare) =>
    stageProgram(raw, destination, guestVerification(route), undefined, {
      prepare: prepare(family),
      emitReferences: false,
      oneCallerInlineMaxNodes: route.oneCallerInlineMaxNodes,
    }),
  )
  const sizes = {
    schemaVersion: 1,
    upstreamVersion: upstream.version,
    upstreamRevision: upstream.commit,
    archiveSha256: upstream.archive.sha256,
    rawBytes: receipt.input.bytes,
    strippedBytes: receipt.output.bytes,
    brotliBytes: statSync(destination + ".br").size,
    gzipBytes: statSync(destination + ".gz").size,
  }
  writeFileSync(join(dist, "xan.sizes.json"), JSON.stringify(sizes, null, 2) + "\n")
}

async function build() {
  const values = parseOptions()
  const source = await prepareSource()
  if (values[mode.prepare]) return
  const raw = Boolean(values[mode.raw])
  const out = resolve(values.out ?? join(root, ".build", wasm))
  await compile(source, out, raw || Boolean(values[OFFLINE]))
  const route = findLinkedRoute(family, family, WASI_TARGETS.wasip1Threads)
  assert(route)
  verifyLinkedInventoryArtifacts([{ routeId: route.id, commandName: family, wasmPath: out }])
  if (!raw) await stage(out, route)
}
await build()
