import assert from "node:assert/strict"
import { join, resolve } from "node:path"
import { WASI_THREADS_TARGET, wasiTarget, type WasiTarget } from "@waffle-os/runtime/tooling"
import { crateArchives as xanCrateArchives } from "../packages/xan/scripts/source.ts"
import type { OfflineRawRebuildCallback } from "../tools/offline/family-offline-proof.ts"
import type { OnboardedFamily } from "../tools/family-spec.ts"
import { LINKED_LIBRARY, systemLibrary } from "../tools/notices/library-notices.ts"
import { findLinkedRoute, LINKED_ARTIFACTS } from "../tools/linked-artifacts.ts"
import {
  BLENDER_LINKED_ROUTE_ID,
  FAMILY,
  RELEASE_PROGRAMS,
  type KnownFamily,
} from "../tools/release-schema.ts"

export const REPO_ROOT = resolve(import.meta.dirname, "..")
export interface GateCommand {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  /** An undefined value takes a variable of the build away from the command. */
  readonly env?: Readonly<NodeJS.ProcessEnv>
  /**
   * Kill the command when it runs longer. A test's own timeout needs its event loop, which a hung
   * runtime can block.
   */
  readonly hangCapMs?: number
}

export interface RawRouteCheck {
  readonly routeId: string
  readonly wasmPath: string
}

export interface FamilyProducerSpec<TFamily extends KnownFamily = KnownFamily> {
  readonly family: TFamily
  readonly prepareSteps: readonly GateCommand[]
  readonly buildSteps: readonly GateCommand[]
  readonly postRestoreBuildSteps?: readonly GateCommand[]
  readonly verifySteps: readonly GateCommand[]
  readonly rawRoutes: readonly RawRouteCheck[]
  readonly rebuildRaw?: OfflineRawRebuildCallback
  /** A folder with the archives of all crates, for a program whose license asks for their sources. */
  readonly crateArchives?: string
}

export function pkgDir(family: KnownFamily): string {
  return resolve(REPO_ROOT, "packages", family)
}

function coreutilsRawRoutes(): RawRouteCheck[] {
  const routes: RawRouteCheck[] = []
  for (const route of LINKED_ARTIFACTS) {
    if (route.packageName !== FAMILY.COREUTILS) continue
    for (const command of route.commands) {
      routes.push({
        routeId: route.id,
        wasmPath: resolve(
          REPO_ROOT,
          ".build/coreutils",
          route.target,
          "release",
          `${command}.wasm`,
        ),
      })
    }
  }
  return routes
}

/** The option that names the C library. A program without one takes no such option. */
function offlineSysroot(
  family: OnboardedFamily,
  target: WasiTarget,
  sysroots: ReadonlyMap<WasiTarget, string>,
): readonly string[] {
  if (systemLibrary(family) !== LINKED_LIBRARY.WASI_LIBC) return []
  const sysroot = sysroots.get(target)
  assert.ok(sysroot, `Offline raw rebuild for ${family} missing hydrated ${target} sysroot`)
  return ["--sysroot", sysroot]
}

function offlineRawRebuild(
  family: OnboardedFamily,
  routeId: string,
  target: WasiTarget = wasiTarget,
  /** The programs of a family that has several. Its build then writes them all into a folder. */
  programs?: readonly string[],
): OfflineRawRebuildCallback {
  return (context) => {
    const sysroot = offlineSysroot(family, target, context.sysroots)
    const names = programs ?? RELEASE_PROGRAMS[family]
    const wasmFile = (program: string) => join(context.outputDir, `${program}.wasm`)
    context.runOfflineCommand(
      "node",
      [
        `packages/${family}/scripts/build-${family}.ts`,
        "--raw-only",
        "--out",
        programs ? context.outputDir : wasmFile(names[0]!),
      ].concat(sysroot),
      { cwd: context.hydratedRoot, stdio: "inherit" },
    )
    return names.map((program) => ({ routeId, wasmPath: wasmFile(program) }))
  }
}

/** A family with one program. */
function singleProgramSpec(
  family:
    | typeof FAMILY.BINUTILS
    | typeof FAMILY.BTOP
    | typeof FAMILY.FASTFETCH
    | typeof FAMILY.FILE
    | typeof FAMILY.GZIP
    | typeof FAMILY.LIBARCHIVE
    | typeof FAMILY.PATCH
    | typeof FAMILY.SED
    | typeof FAMILY.SQLITE3
    | typeof FAMILY.TREE
    | typeof FAMILY.XAN
    | typeof FAMILY.YQ,
  target: WasiTarget,
): FamilyProducerSpec {
  return oneRouteSpec(family, target)
}

/** A family whose package scripts build its programs, all of one linked route, into `.build`. */
function oneRouteSpec(
  family: OnboardedFamily,
  target: WasiTarget,
  programs?: readonly string[],
): FamilyProducerSpec {
  const cwd = pkgDir(family)
  const names = programs ?? RELEASE_PROGRAMS[family]
  const route = findLinkedRoute(family, names[0]!, target)
  assert(route, `No ${target} route for ${family}`)
  const routeId = route.id
  const gate = (script: string, name = script): GateCommand => ({
    name: `${family}:${name}`,
    command: "bun",
    args: ["run", script],
    cwd,
  })
  const prepare = gate("prepare:source", "prepare")
  const notices = gate("notices")
  return {
    family,
    prepareSteps: [prepare],
    buildSteps: [prepare, gate("build"), notices],
    postRestoreBuildSteps: [prepare, notices],
    verifySteps: [gate("test:source"), gate("test:wasi"), gate("typecheck")],
    rawRoutes: names.map((name) => ({ routeId, wasmPath: resolve(cwd, `.build/${name}.wasm`) })),
    rebuildRaw: offlineRawRebuild(family, routeId, target, programs),
  }
}

export function buildFamilySpecs(): Readonly<Record<OnboardedFamily, FamilyProducerSpec>> {
  return {
    awk: {
      family: "awk",
      prepareSteps: [],
      buildSteps: [
        { name: "awk:build", command: "bun", args: ["run", "prepare:package"], cwd: pkgDir("awk") },
        { name: "awk:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("awk") },
      ],
      postRestoreBuildSteps: [
        { name: "awk:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("awk") },
      ],
      verifySteps: [
        {
          name: "awk:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("awk"),
        },
        {
          name: "awk:test:oracle",
          command: "bun",
          args: ["run", "test:oracle"],
          cwd: pkgDir("awk"),
        },
        { name: "awk:test:wasm", command: "bun", args: ["run", "test:wasm"], cwd: pkgDir("awk") },
        { name: "awk:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("awk") },
        {
          name: "awk:test:artifacts",
          command: "bun",
          args: ["run", "test:artifacts"],
          cwd: pkgDir("awk"),
        },
        { name: "awk:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("awk") },
      ],
      rawRoutes: [
        {
          routeId: "awk-onetrueawk-c",
          wasmPath: resolve(REPO_ROOT, ".build/awk/wasm32-wasip1/release/awk.wasm"),
        },
      ],
    },
    [FAMILY.BASH]: {
      family: FAMILY.BASH,
      prepareSteps: [
        {
          name: "bash:prepare",
          command: "node",
          args: ["scripts/build-bash.ts", "--prepare"],
          cwd: pkgDir(FAMILY.BASH),
        },
      ],
      buildSteps: [
        {
          name: "bash:prepare",
          command: "node",
          args: ["scripts/build-bash.ts", "--prepare"],
          cwd: pkgDir(FAMILY.BASH),
        },
        {
          name: "bash:native",
          command: "node",
          args: ["scripts/build-bash.ts", "--native"],
          cwd: pkgDir(FAMILY.BASH),
        },
        {
          name: "bash:build",
          command: "node",
          args: ["scripts/build-bash.ts"],
          cwd: pkgDir(FAMILY.BASH),
        },
        {
          name: "bash:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir(FAMILY.BASH),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "bash:prepare",
          command: "node",
          args: ["scripts/build-bash.ts", "--prepare"],
          cwd: pkgDir(FAMILY.BASH),
        },
        {
          name: "bash:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir(FAMILY.BASH),
        },
      ],
      verifySteps: [
        {
          name: "bash:test:source",
          command: "node",
          args: ["--test", "tests/source.test.ts"],
          cwd: pkgDir(FAMILY.BASH),
          env: { BASH_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "bash:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir(FAMILY.BASH),
        },
        {
          name: "bash:test:wasi",
          command: "bun",
          args: ["run", "test:wasi"],
          cwd: pkgDir(FAMILY.BASH),
          env: { BASH_CHECK_ARTIFACTS: "1" },
        },
      ],
      rawRoutes: [
        {
          routeId: "bash-gnu-c",
          wasmPath: resolve(REPO_ROOT, ".build/bash/wasm32-wasip1/release/bash.wasm"),
        },
      ],
      rebuildRaw: offlineRawRebuild(FAMILY.BASH, "bash-gnu-c"),
    },
    [FAMILY.BINUTILS]: singleProgramSpec(FAMILY.BINUTILS, wasiTarget),
    [FAMILY.BTOP]: singleProgramSpec(FAMILY.BTOP, WASI_THREADS_TARGET),
    [FAMILY.FASTFETCH]: singleProgramSpec(FAMILY.FASTFETCH, wasiTarget),
    [FAMILY.FILE]: singleProgramSpec(FAMILY.FILE, wasiTarget),
    [FAMILY.GZIP]: singleProgramSpec(FAMILY.GZIP, wasiTarget),
    [FAMILY.PATCH]: singleProgramSpec(FAMILY.PATCH, wasiTarget),
    coreutils: {
      family: "coreutils",
      prepareSteps: [
        {
          name: "coreutils:prepare:clear",
          command: "bun",
          args: ["scripts/build-clear.ts", "--prepare-only"],
          cwd: pkgDir("coreutils"),
        },
      ],
      buildSteps: [
        {
          name: "coreutils:native-checksum-oracle",
          command: "bun",
          args: ["scripts/build-native-checksum-oracle.ts"],
          cwd: pkgDir("coreutils"),
          env: {
            GNU_CHECKSUM_ORACLE_ROOT: resolve(REPO_ROOT, ".build/gnu-checksum-native-oracle"),
          },
        },
        {
          name: "coreutils:build:clear",
          command: "bun",
          args: ["run", "build:clear"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:build:echo",
          command: "bun",
          args: ["run", "build:echo"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:build:utilities",
          command: "bun",
          args: ["run", "build:utilities"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:build:checksums",
          command: "bun",
          args: ["run", "build:checksums"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:build:remaining",
          command: "bun",
          args: ["run", "build:remaining"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("coreutils"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "coreutils:native-checksum-oracle",
          command: "bun",
          args: ["scripts/build-native-checksum-oracle.ts"],
          cwd: pkgDir("coreutils"),
          env: {
            GNU_CHECKSUM_ORACLE_ROOT: resolve(REPO_ROOT, ".build/gnu-checksum-native-oracle"),
          },
        },
        {
          name: "coreutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("coreutils"),
        },
      ],
      verifySteps: [
        {
          name: "coreutils:test:build-routes",
          command: "bun",
          args: ["run", "test:build-routes"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:native",
          command: "bun",
          args: ["run", "test:native"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:clear:wasi",
          command: "bun",
          args: ["run", "test:clear:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:date:wasi",
          command: "bun",
          args: ["run", "test:date:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:sleep:wasi",
          command: "bun",
          args: ["run", "test:sleep:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:nl:wasi",
          command: "bun",
          args: ["run", "test:nl:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:ls:wasi",
          command: "bun",
          args: ["run", "test:ls:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:checksums:wasi",
          command: "bun",
          args: ["run", "test:checksums:wasi"],
          cwd: pkgDir("coreutils"),
          env: {
            GNU_CHECKSUM_ORACLE_ROOT: resolve(REPO_ROOT, ".build/gnu-checksum-native-oracle"),
          },
        },
        {
          name: "coreutils:test:utilities:wasi",
          command: "bun",
          args: ["run", "test:utilities:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:unmodified:wasi",
          command: "bun",
          args: ["run", "test:unmodified:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:cwd:wasi",
          command: "bun",
          args: ["run", "test:cwd:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("coreutils"),
        },
      ],
      rawRoutes: coreutilsRawRoutes(),
    },
    [FAMILY.DASH]: {
      family: FAMILY.DASH,
      prepareSteps: [
        {
          name: "dash:prepare",
          command: "node",
          args: ["scripts/build-dash.ts", "--prepare"],
          cwd: pkgDir(FAMILY.DASH),
        },
      ],
      buildSteps: [
        {
          name: "dash:prepare",
          command: "node",
          args: ["scripts/build-dash.ts", "--prepare"],
          cwd: pkgDir(FAMILY.DASH),
        },
        {
          name: "dash:native",
          command: "node",
          args: ["scripts/build-dash.ts", "--native"],
          cwd: pkgDir(FAMILY.DASH),
        },
        {
          name: "dash:build",
          command: "node",
          args: ["scripts/build-dash.ts"],
          cwd: pkgDir(FAMILY.DASH),
        },
        {
          name: "dash:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir(FAMILY.DASH),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "dash:prepare",
          command: "node",
          args: ["scripts/build-dash.ts", "--prepare"],
          cwd: pkgDir(FAMILY.DASH),
        },
        {
          name: "dash:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir(FAMILY.DASH),
        },
      ],
      verifySteps: [
        {
          name: "dash:test:source",
          command: "node",
          args: ["--test", "tests/source.test.ts"],
          cwd: pkgDir(FAMILY.DASH),
          env: { DASH_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "dash:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir(FAMILY.DASH),
        },
        {
          name: "dash:test:wasi",
          command: "bun",
          args: ["run", "test:wasi"],
          cwd: pkgDir(FAMILY.DASH),
          env: { DASH_CHECK_ARTIFACTS: "1" },
        },
      ],
      rawRoutes: [
        {
          routeId: "dash-upstream-c",
          wasmPath: resolve(REPO_ROOT, ".build/dash/wasm32-wasip1/release/dash.wasm"),
        },
      ],
      rebuildRaw: offlineRawRebuild(FAMILY.DASH, "dash-upstream-c"),
    },
    diffutils: {
      family: "diffutils",
      prepareSteps: [],
      buildSteps: [
        {
          name: "diffutils:native-oracle",
          command: "bun",
          args: ["run", "native-oracle"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:build",
          command: "bun",
          args: ["run", "prepare:package"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("diffutils"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "diffutils:native-oracle",
          command: "bun",
          args: ["run", "native-oracle"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("diffutils"),
        },
      ],
      verifySteps: [
        {
          name: "diffutils:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("diffutils"),
        },
        { name: "diffutils:test", command: "bun", args: ["run", "test"], cwd: pkgDir("diffutils") },
        {
          name: "diffutils:test:wasi",
          command: "bun",
          args: ["run", "test:wasi"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("diffutils"),
        },
      ],
      rawRoutes: LINKED_ARTIFACTS.filter(
        ({ packageName }) => packageName === FAMILY.DIFFUTILS,
      ).flatMap(({ id, commands }) =>
        commands.map((name) => ({
          routeId: id,
          wasmPath: resolve(pkgDir(FAMILY.DIFFUTILS), ".build/raw", name),
        })),
      ),
    },
    findutils: {
      family: "findutils",
      prepareSteps: [],
      buildSteps: [
        {
          name: "findutils:build",
          command: "bun",
          args: ["run", "build"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("findutils"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "findutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("findutils"),
        },
      ],
      verifySteps: [
        {
          name: "findutils:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:build-route",
          command: "bun",
          args: ["run", "test:build-route"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:native",
          command: "bun",
          args: ["run", "test:native"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:find:wasi",
          command: "bun",
          args: ["run", "test:find:wasi"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:xargs:wasi",
          command: "bun",
          args: ["run", "test:xargs:wasi"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:packed:wasi",
          command: "bun",
          args: ["run", "test:packed:wasi"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("findutils"),
        },
      ],
      rawRoutes: [
        {
          routeId: "findutils-find-rust",
          wasmPath: resolve(REPO_ROOT, ".build/findutils/wasm32-wasip1/release/find.wasm"),
        },
        {
          routeId: "findutils-xargs-rust",
          wasmPath: resolve(REPO_ROOT, ".build/findutils/wasm32-wasip1/release/xargs.wasm"),
        },
      ],
    },
    "git-wasi": {
      family: "git-wasi",
      prepareSteps: [
        {
          name: "git-wasi:prepare",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--prepare"],
          cwd: pkgDir("git-wasi"),
        },
      ],
      buildSteps: [
        {
          name: "git-wasi:prepare",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--prepare"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:native",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--native"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:build",
          command: "node",
          args: ["scripts/build-git-wasi.ts"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir("git-wasi"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "git-wasi:prepare",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--prepare"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir("git-wasi"),
        },
      ],
      verifySteps: [
        {
          name: "git-wasi:test:source",
          command: "node",
          args: ["--test", "tests/source.test.ts"],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "git-wasi:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:test:wasi:local",
          command: "bun",
          args: ["run", "test:wasi:local"],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "git-wasi:test:wasi:foreground",
          command: "bun",
          args: ["run", "test:wasi:foreground"],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "git-wasi:test:wasi:threaded",
          command: "bun",
          args: ["run", "test:wasi:threaded"],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "git-wasi:test:wasi:threaded-foreground",
          command: "bun",
          args: ["run", "test:wasi:threaded-foreground"],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "git-wasi:test:wasi:fetch-stress",
          command: "bun",
          args: ["run", "test:wasi:fetch-stress"],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "git-wasi:test:wasi:usual-forks",
          command: "bun",
          args: ["run", "test:wasi:usual-forks"],
          cwd: pkgDir("git-wasi"),
        },
      ],
      rawRoutes: [
        {
          routeId: "git-wasi-upstream-c",
          wasmPath: resolve(REPO_ROOT, ".build/git-wasi/wasm32-wasip1-threads/release/git.wasm"),
        },
      ],
    },
    grep: {
      family: "grep",
      prepareSteps: [],
      buildSteps: [
        {
          name: "grep:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("grep"),
        },
        {
          name: "grep:build",
          command: "bun",
          args: ["run", "prepare:package"],
          cwd: pkgDir("grep"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "grep:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("grep"),
        },
        {
          name: "grep:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("grep"),
        },
      ],
      verifySteps: [
        {
          name: "grep:test:build-route",
          command: "bun",
          args: ["run", "test:build-route"],
          cwd: pkgDir("grep"),
        },
        {
          name: "grep:test:native",
          command: "bun",
          args: ["run", "test:native"],
          cwd: pkgDir("grep"),
        },
        { name: "grep:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("grep") },
        { name: "grep:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("grep") },
      ],
      rawRoutes: [
        {
          routeId: "grep-freebsd-c",
          wasmPath: resolve(REPO_ROOT, ".build/grep/wasm32-wasip1/release/grep.wasm"),
        },
      ],
    },
    [FAMILY.HOSTCTL]: {
      family: FAMILY.HOSTCTL,
      prepareSteps: [],
      buildSteps: [
        {
          name: "hostctl:build",
          command: "node",
          args: ["scripts/build-hostctl.ts"],
          cwd: pkgDir(FAMILY.HOSTCTL),
        },
        {
          name: "hostctl:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir(FAMILY.HOSTCTL),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "hostctl:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir(FAMILY.HOSTCTL),
        },
      ],
      verifySteps: [
        {
          name: "hostctl:test:native",
          command: "bun",
          args: ["run", "test:native"],
          cwd: pkgDir(FAMILY.HOSTCTL),
        },
        {
          name: "hostctl:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir(FAMILY.HOSTCTL),
        },
        {
          name: "hostctl:test:wasi",
          command: "bun",
          args: ["run", "test:wasi"],
          cwd: pkgDir(FAMILY.HOSTCTL),
        },
      ],
      rawRoutes: [
        {
          routeId: "hostctl-rust",
          wasmPath: resolve(REPO_ROOT, ".build/hostctl/wasm32-wasip1/release/hostctl.wasm"),
        },
      ],
      rebuildRaw: offlineRawRebuild(FAMILY.HOSTCTL, "hostctl-rust"),
    },
    [FAMILY.INIT]: {
      family: FAMILY.INIT,
      prepareSteps: [],
      buildSteps: [
        {
          name: "init:build",
          command: "node",
          args: ["scripts/build-init.ts"],
          cwd: pkgDir(FAMILY.INIT),
        },
        {
          name: "init:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir(FAMILY.INIT),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "init:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir(FAMILY.INIT),
        },
      ],
      verifySteps: [
        {
          name: "init:test:native",
          command: "bun",
          args: ["run", "test:native"],
          cwd: pkgDir(FAMILY.INIT),
        },
        {
          name: "init:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir(FAMILY.INIT),
        },
        {
          name: "init:test:wasi",
          command: "bun",
          args: ["run", "test:wasi"],
          cwd: pkgDir(FAMILY.INIT),
        },
      ],
      rawRoutes: [
        {
          routeId: "init-rust",
          wasmPath: resolve(REPO_ROOT, ".build/init/wasm32-wasip1/release/init.wasm"),
        },
      ],
      rebuildRaw: offlineRawRebuild(FAMILY.INIT, "init-rust"),
    },
    jq: {
      family: "jq",
      prepareSteps: [
        {
          name: "jq:prepare",
          command: "node",
          args: ["scripts/build-jq.ts", "--prepare"],
          cwd: pkgDir("jq"),
        },
      ],
      buildSteps: [
        {
          name: "jq:prepare",
          command: "node",
          args: ["scripts/build-jq.ts", "--prepare"],
          cwd: pkgDir("jq"),
        },
        {
          name: "jq:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("jq"),
        },
        { name: "jq:build", command: "bun", args: ["run", "prepare:package"], cwd: pkgDir("jq") },
        { name: "jq:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("jq") },
      ],
      postRestoreBuildSteps: [
        {
          name: "jq:prepare",
          command: "node",
          args: ["scripts/build-jq.ts", "--prepare"],
          cwd: pkgDir("jq"),
        },
        {
          name: "jq:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("jq"),
        },
        { name: "jq:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("jq") },
      ],
      verifySteps: [
        { name: "jq:test:source", command: "bun", args: ["run", "test:source"], cwd: pkgDir("jq") },
        { name: "jq:test:oracle", command: "bun", args: ["run", "test:oracle"], cwd: pkgDir("jq") },
        { name: "jq:test", command: "bun", args: ["run", "test"], cwd: pkgDir("jq") },
        {
          name: "jq:test:upstream",
          command: "bun",
          args: ["run", "test:upstream"],
          cwd: pkgDir("jq"),
        },
        { name: "jq:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("jq") },
        { name: "jq:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("jq") },
      ],
      rawRoutes: [
        {
          routeId: "jq-upstream-c",
          wasmPath: resolve(pkgDir("jq"), ".build/jq-build/jq"),
        },
      ],
    },
    [FAMILY.LESS]: oneRouteSpec(FAMILY.LESS, wasiTarget, RELEASE_PROGRAMS[FAMILY.LESS]),
    [FAMILY.LIBARCHIVE]: singleProgramSpec(FAMILY.LIBARCHIVE, wasiTarget),
    python: {
      family: "python",
      prepareSteps: [
        {
          name: "python:prepare",
          command: "node",
          args: ["scripts/build-python.ts", "--prepare-only"],
          cwd: pkgDir("python"),
        },
      ],
      buildSteps: [
        {
          name: "python:prepare",
          command: "node",
          args: ["scripts/build-python.ts", "--prepare-only"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:build",
          command: "bun",
          args: ["run", "build"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("python"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "python:prepare",
          command: "node",
          args: ["scripts/build-python.ts", "--prepare-only"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("python"),
        },
      ],
      verifySteps: [
        {
          name: "python:test:unit",
          command: "bun",
          args: ["run", "test:unit"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:test:composition",
          command: "bun",
          args: ["run", "test:composition"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:test:build",
          command: "bun",
          args: ["run", "test:build"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:test:node",
          command: "bun",
          args: ["run", "test:node"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:test:network",
          command: "bun",
          args: ["run", "test:network"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:build:libpython",
          command: "bun",
          args: ["run", "build:libpython"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:test:embedding",
          command: "bun",
          args: ["run", "test:embedding"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("python"),
        },
      ],
      rawRoutes: [
        {
          routeId: "python-cpython-c",
          wasmPath: resolve(REPO_ROOT, ".build/python/wasm32-wasip1/release/python.wasm"),
        },
      ],
    },
    ripgrep: {
      family: "ripgrep",
      prepareSteps: [
        {
          name: "ripgrep:prepare",
          command: "bun",
          args: ["scripts/build-rg.ts", "--prepare-only"],
          cwd: pkgDir("ripgrep"),
        },
      ],
      buildSteps: [
        {
          name: "ripgrep:prepare",
          command: "bun",
          args: ["scripts/build-rg.ts", "--prepare-only"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:fetch",
          command: "cargo",
          args: [
            "fetch",
            "--locked",
            "--manifest-path",
            resolve(pkgDir("ripgrep"), ".sources/ripgrep/Cargo.toml"),
          ],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:build",
          command: "bun",
          args: ["run", "build"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:build:threads",
          command: "bun",
          args: ["run", "build:threads"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("ripgrep"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "ripgrep:prepare",
          command: "bun",
          args: ["scripts/build-rg.ts", "--prepare-only"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:fetch",
          command: "cargo",
          args: [
            "fetch",
            "--locked",
            "--manifest-path",
            resolve(pkgDir("ripgrep"), ".sources/ripgrep/Cargo.toml"),
          ],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("ripgrep"),
        },
      ],
      verifySteps: [
        {
          name: "ripgrep:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:test:wasi",
          command: "bun",
          args: ["run", "test:wasi"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("ripgrep"),
        },
      ],
      rawRoutes: [
        {
          routeId: "ripgrep-rust",
          wasmPath: resolve(REPO_ROOT, ".build/ripgrep/wasm32-wasip1/release/rg.wasm"),
        },
        {
          routeId: "ripgrep-threads-rust",
          wasmPath: resolve(REPO_ROOT, ".build/ripgrep/wasm32-wasip1-threads/release/rg.wasm"),
        },
      ],
    },
    [FAMILY.SED]: singleProgramSpec(FAMILY.SED, wasiTarget),
    [FAMILY.SQLITE3]: singleProgramSpec(FAMILY.SQLITE3, wasiTarget),
    tar: {
      family: "tar",
      prepareSteps: [
        {
          name: "tar:prepare",
          command: "node",
          args: ["scripts/build-tar.ts", "--prepare"],
          cwd: pkgDir("tar"),
        },
      ],
      buildSteps: [
        {
          name: "tar:prepare",
          command: "node",
          args: ["scripts/build-tar.ts", "--prepare"],
          cwd: pkgDir("tar"),
        },
        {
          name: "tar:native",
          command: "node",
          args: ["scripts/build-tar.ts", "--native"],
          cwd: pkgDir("tar"),
        },
        { name: "tar:build", command: "node", args: ["scripts/build-tar.ts"], cwd: pkgDir("tar") },
        { name: "tar:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("tar") },
      ],
      postRestoreBuildSteps: [
        {
          name: "tar:prepare",
          command: "node",
          args: ["scripts/build-tar.ts", "--prepare"],
          cwd: pkgDir("tar"),
        },
        { name: "tar:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("tar") },
      ],
      verifySteps: [
        {
          name: "tar:test:native",
          command: "node",
          args: ["scripts/test-native.ts"],
          cwd: pkgDir("tar"),
        },
        {
          name: "tar:test:source",
          command: "node",
          args: ["--test", "tests/source.test.ts"],
          cwd: pkgDir("tar"),
          env: { TAR_CHECK_ARTIFACTS: "1" },
        },
        { name: "tar:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("tar") },
        { name: "tar:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("tar") },
      ],
      rawRoutes: [
        {
          routeId: "tar-libarchive-c",
          wasmPath: resolve(REPO_ROOT, ".build/tar/wasm32-wasip1/release/tar.wasm"),
        },
      ],
    },
    [FAMILY.TREE]: singleProgramSpec(FAMILY.TREE, wasiTarget),
    [FAMILY.UTIL_LINUX]: oneRouteSpec(
      FAMILY.UTIL_LINUX,
      wasiTarget,
      RELEASE_PROGRAMS[FAMILY.UTIL_LINUX],
    ),
    [FAMILY.XAN]: {
      ...singleProgramSpec(FAMILY.XAN, WASI_THREADS_TARGET),
      crateArchives: xanCrateArchives,
    },
    [FAMILY.YQ]: singleProgramSpec(FAMILY.YQ, wasiTarget),
  }
}

export function blenderProducerSpec(): FamilyProducerSpec<typeof FAMILY.BLENDER> {
  const family = FAMILY.BLENDER
  const cwd = pkgDir(family)
  const gate = (script: string, name = script): GateCommand => ({
    name: `${family}:${name}`,
    command: "bun",
    args: ["run", script],
    cwd,
  })
  const cli = (subcommand: string): GateCommand => ({
    name: `${family}:${subcommand}`,
    command: "bun",
    args: ["scripts/cli.ts", subcommand],
    cwd,
  })
  const testData = cli("test-data")
  const configure = cli("configure")
  const install = cli("install")
  const stage = cli("stage")
  return {
    family,
    prepareSteps: [testData, configure],
    buildSteps: [testData, install, stage],
    verifySteps: [
      gate("test:unit"),
      gate("test:limits"),
      gate("test:core"),
      gate("test:corpus"),
      gate("typecheck"),
    ],
    rawRoutes: [
      {
        routeId: BLENDER_LINKED_ROUTE_ID,
        wasmPath: resolve(cwd, ".build/install/usr/bin/blender.wasm"),
      },
    ],
  }
}

export function producerSpecForFamily(family: KnownFamily): FamilyProducerSpec<KnownFamily> {
  if (family === FAMILY.BLENDER) return blenderProducerSpec()
  return buildFamilySpecs()[family]
}

export function rawRoutesForFamily(family: KnownFamily): readonly RawRouteCheck[] {
  return producerSpecForFamily(family).rawRoutes
}
