import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { archivedCargoHome } from "../../../../tools/offline/crate-archives.ts"
import {
  buildOfflineRebuildEnv,
  createOfflineCommandRunner,
} from "../../../../tools/offline/offline-raw-rebuild.ts"
import { RUST_SDK_LIBRARY } from "../../../../tools/release-schema.ts"
import lock from "../../sources.lock.json" with { type: "json" }
import { context, REPO } from "./graph.ts"
import { checkDigest } from "./digest.ts"
import {
  dependencies,
  DEPS,
  GIT,
  keepCargo,
  keepDependencies,
  libc,
  RUNTIME,
  sysroot,
  UPSTREAM,
  VENDOR,
  VENDOR_CONFIG,
  WASI,
} from "./inputs.ts"

const TAR = "tar"
const PACKAGE = "packages/codex"
const REPLAY = "scripts/proof/replay.ts"
const EXTENSION = ".tar.gz"
const NAME = "codex-source-"

function digest(path: string) {
  return execFileSync("sha256sum", [path], { encoding: "utf8" }).split(" ")[0]
}

function recipe(stage: string) {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--",
      PACKAGE,
      "tools",
      "scripts/resolve-wafflify-cli.ts",
      "scripts/download-release-asset.ts",
      "package.json",
      "waffle-sdk.lock.json",
      "LICENSE",
    ],
    { cwd: REPO, encoding: "utf8" },
  )
  for (const path of files.split("\0")) {
    if (!path || path.endsWith(".test.ts")) continue
    const dest = join(stage, path)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(REPO, path), dest)
  }
}

// Stream the registry and tool archives instead of holding both tar and gzip buffers in memory.
export function pack(stage: string, out: string) {
  recipe(stage)
  const file = join(dirname(stage), "source.tar.gz")
  execFileSync(TAR, [
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "-I",
    "gzip -1",
    "-cf",
    file,
    "-C",
    stage,
    ".",
  ])
  const target = join(out, NAME + digest(file) + EXTENSION)
  renameSync(file, target)
  return target
}

async function create(out: string) {
  mkdirSync(out, { recursive: true })
  const scratch = mkdtempSync(join(out, ".codex-source-"))
  try {
    const stage = join(scratch, "source")
    mkdirSync(stage)
    await keepDependencies(stage)
    process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR = join(stage, UPSTREAM)
    keepCargo(await context(false), stage, scratch)
    console.log(pack(stage, out))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function unpack(archive: string, destination: string, strip = true) {
  mkdirSync(destination, { recursive: true })
  const args = ["--no-same-owner", "-xf", archive, "-C", destination]
  if (strip) args.push("--strip-components=1")
  execFileSync(TAR, args)
}

function tools(stage: string) {
  const deps = join(stage, DEPS)
  for (const { file, sha256 } of dependencies) checkDigest(join(deps, file), sha256)
  const rust = RUST_SDK_LIBRARY.archive
  checkDigest(join(stage, UPSTREAM, rust.sha256 + ".archive"), rust.sha256)
  unpack(join(deps, RUNTIME), join(stage, "node_modules/@waffle-os/runtime"))
  unpack(join(deps, WASI), join(stage, "wasi-sdk"))
  unpack(join(deps, lock.optimizer.archive), join(stage, "binaryen"))
  unpack(join(deps, sysroot.asset), join(stage, "sysroots", sysroot.target))
  unpack(join(deps, libc.sourceAsset), join(stage, "wasi-libc"))
}

function replay(stage: string) {
  const home = archivedCargoHome(stage, join(stage, "cargo-home"))
  const git = readFileSync(join(stage, VENDOR_CONFIG), "utf8")
  const config = `\n${git}\n[source.${VENDOR}]\ndirectory = ${JSON.stringify(join(stage, GIT))}\n`
  appendFileSync(join(home, "config.toml"), config)
  const env = buildOfflineRebuildEnv(
    {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      RUSTUP_HOME: process.env.RUSTUP_HOME,
      RUSTUP_AUTO_INSTALL: "0",
      WASI_SDK_PATH: join(stage, "wasi-sdk"),
      WASM_OPT: join(stage, "binaryen/bin/wasm-opt"),
      WAFFLE_DEV_SYSROOT: join(stage, "sysroots"),
    },
    { tmpDir: stage, upstreamArchiveDir: join(stage, UPSTREAM), cargoHome: home },
  )
  const run = createOfflineCommandRunner({ defaultCwd: join(stage, PACKAGE), env })
  run(process.execPath, [REPLAY], { stdio: "inherit" })
}

function verify(path: string) {
  assert.equal(basename(path), NAME + digest(path) + EXTENSION, "Source archive digest")
  const stage = mkdtempSync(join(tmpdir(), "codex-offline-"))
  try {
    unpack(path, stage, false)
    tools(stage)
    replay(stage)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [mode, path] = process.argv.slice(2)
  assert.ok(path, "Pass create <output directory> or verify <archive>")
  if (mode === "create") await create(resolve(path))
  else if (mode === "verify") verify(resolve(path))
  else throw new Error("Unknown archive command")
}
