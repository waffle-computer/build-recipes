import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import {
  GO_MAXIMUM_PAGES,
  ProgramOptimizationLevel,
  VerificationMode,
  verifyWasiGuest,
  WASI_THREADS_TARGET,
  wasiTarget,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import {
  BASH_PROGRAM_ID,
  BLENDER_LINKED_ROUTE_ID,
  BLENDER_PROGRAM_ID,
  BTOP_PROGRAM_ID,
  CONTINUATION_FORK,
  DASH_PROGRAM_ID,
  DIFFUTILS_FORK_PROGRAM_IDS,
  FAMILY,
  FINDUTILS_PROGRAM_IDS,
  GIT_PROGRAM_ID,
  HOSTCTL_PROGRAM_ID,
  INIT_PROGRAM_ID,
  type KnownFamily,
  STRINGS_PROGRAM_ID,
} from "./release-schema.ts"
import { verifyProgramStack } from "./threads/program-stack.ts"
import { linkedImports } from "./linked-imports/programs.ts"

const WASM_JS_KIND = {
  FUNCTION: "function",
  MEMORY: "memory",
} as const

const WASM_MODULE_NAME = {
  ENV: "env",
  WASI: "wasi",
} as const

const WASI_THREAD_SPAWN = "thread-spawn"
const WASI_THREAD_START = "wasi_thread_start"
const BTOP_THREAD_MAXIMUM_PAGES = 512
/** 3.75 GiB (3840 MiB / 64 KiB pages): matches BLENDER_MAX_MEMORY_BYTES in packages/blender/scripts/options.ts. */
export const BLENDER_THREAD_MAXIMUM_PAGES = 61440

export const FORK_PROFILE = {
  CONTINUATION: CONTINUATION_FORK,
} as const

export type ForkProfilePolicy = (typeof FORK_PROFILE)[keyof typeof FORK_PROFILE]

export interface LinkedRoute {
  readonly id: string
  readonly packageName: KnownFamily
  readonly commands: readonly string[]
  readonly rawCommandAliases?: Readonly<Record<string, string>>
  readonly target: WasiTarget
  readonly threadMaximumPages?: number
  readonly sharedMemory?: boolean
  readonly forkProfile?: ForkProfilePolicy
  /**
   * Go's linker writes no maximum for the memory and the table. `stageProgram` gives the memory this
   * many pages and checks the program then, so the linked file isn't checked as a guest.
   */
  readonly packedMaximumPages?: number
  /** The level `wasm-opt` runs at. The build and its offline replay both use it. Size when omitted. */
  readonly optimizationLevel?: ProgramOptimizationLevel
  /** The most nodes of a function that `wasm-opt` puts into its only caller. Both use it too. */
  readonly oneCallerInlineMaxNodes?: number
}

export const LINKED_ARTIFACTS: readonly LinkedRoute[] = [
  { id: "tar-libarchive-c", packageName: "tar", commands: ["tar"], target: wasiTarget },
  {
    id: "libarchive-c",
    packageName: FAMILY.LIBARCHIVE,
    commands: ["unzip"],
    target: wasiTarget,
  },
  {
    id: "git-wasi-upstream-c",
    packageName: "git-wasi",
    commands: [GIT_PROGRAM_ID],
    target: WASI_THREADS_TARGET,
    forkProfile: FORK_PROFILE.CONTINUATION,
    threadMaximumPages: 4096,
  },
  {
    id: "dash-upstream-c",
    packageName: FAMILY.DASH,
    commands: [DASH_PROGRAM_ID],
    target: wasiTarget,
    forkProfile: FORK_PROFILE.CONTINUATION,
  },
  {
    id: "bash-gnu-c",
    packageName: FAMILY.BASH,
    commands: [BASH_PROGRAM_ID],
    target: wasiTarget,
    forkProfile: FORK_PROFILE.CONTINUATION,
    // `[` leaves through a Wasm exception that bash's largest function throws and catches. `wasm-opt`
    // turns it into a branch at this level, but not at the size level, and WebKit runs it far slower.
    optimizationLevel: ProgramOptimizationLevel.Speed,
  },
  {
    id: "binutils-gnu-c",
    packageName: FAMILY.BINUTILS,
    commands: [STRINGS_PROGRAM_ID],
    target: wasiTarget,
  },
  {
    id: BLENDER_LINKED_ROUTE_ID,
    packageName: FAMILY.BLENDER,
    commands: [BLENDER_PROGRAM_ID],
    target: WASI_THREADS_TARGET,
    threadMaximumPages: BLENDER_THREAD_MAXIMUM_PAGES,
  },
  {
    id: "btop-upstream-cxx",
    packageName: FAMILY.BTOP,
    commands: [BTOP_PROGRAM_ID],
    target: WASI_THREADS_TARGET,
    threadMaximumPages: BTOP_THREAD_MAXIMUM_PAGES,
  },
  {
    id: "init-rust",
    packageName: FAMILY.INIT,
    commands: [INIT_PROGRAM_ID],
    target: wasiTarget,
    forkProfile: FORK_PROFILE.CONTINUATION,
  },
  {
    id: "hostctl-rust",
    packageName: FAMILY.HOSTCTL,
    commands: [HOSTCTL_PROGRAM_ID],
    target: wasiTarget,
  },
  {
    id: "grep-gnu-c",
    packageName: FAMILY.GREP,
    commands: [FAMILY.GREP],
    target: wasiTarget,
  },
  { id: "gzip-gnu-c", packageName: FAMILY.GZIP, commands: [FAMILY.GZIP], target: wasiTarget },
  { id: "make-gnu-c", packageName: FAMILY.MAKE, commands: [FAMILY.MAKE], target: wasiTarget },
  { id: "patch-gnu-c", packageName: FAMILY.PATCH, commands: [FAMILY.PATCH], target: wasiTarget },
  { id: "awk-onetrueawk-c", packageName: "awk", commands: ["awk"], target: wasiTarget },
  {
    id: "diffutils-gnu-c",
    packageName: "diffutils",
    commands: ["diff", "cmp"],
    target: wasiTarget,
  },
  {
    id: "diffutils-gnu-fork-c",
    packageName: "diffutils",
    commands: DIFFUTILS_FORK_PROGRAM_IDS,
    target: wasiTarget,
    forkProfile: FORK_PROFILE.CONTINUATION,
  },
  { id: "python-cpython-c", packageName: "python", commands: ["python"], target: wasiTarget },
  {
    id: "coreutils-utilities-crate-rust",
    packageName: "coreutils",
    commands: ["cat", "head", "mkdir", "seq", "tail"],
    target: wasiTarget,
  },
  {
    id: "coreutils-dd-threads-rust",
    packageName: "coreutils",
    commands: ["dd"],
    target: WASI_THREADS_TARGET,
  },
  {
    id: "coreutils-file-ops-rust",
    packageName: "coreutils",
    commands: ["cp", "mv", "nl", "rm", "touch"],
    target: wasiTarget,
  },
  { id: "coreutils-ls-rust", packageName: "coreutils", commands: ["ls"], target: wasiTarget },
  {
    id: "coreutils-sort-uniq-rust",
    packageName: "coreutils",
    commands: ["sort", "uniq"],
    target: wasiTarget,
  },
  { id: "coreutils-which-rust", packageName: "coreutils", commands: ["which"], target: wasiTarget },
  { id: "coreutils-env-rust", packageName: "coreutils", commands: ["env"], target: wasiTarget },
  {
    id: "coreutils-checksums-crate-rust",
    packageName: "coreutils",
    commands: [
      "b2sum",
      "cksum",
      "md5sum",
      "sha1sum",
      "sha224sum",
      "sha256sum",
      "sha384sum",
      "sha512sum",
      "sum",
    ],
    target: wasiTarget,
  },
  {
    id: "coreutils-cut-crate-rust",
    packageName: "coreutils",
    commands: ["cut"],
    target: wasiTarget,
  },
  { id: "coreutils-wc-crate-rust", packageName: "coreutils", commands: ["wc"], target: wasiTarget },
  {
    id: "coreutils-date-crate-rust",
    packageName: "coreutils",
    commands: ["date"],
    target: wasiTarget,
  },
  {
    id: "coreutils-sleep-crate-rust",
    packageName: "coreutils",
    commands: ["sleep"],
    target: wasiTarget,
  },
  {
    id: "coreutils-clear-ncurses-c",
    packageName: "coreutils",
    commands: ["clear"],
    target: wasiTarget,
  },
  {
    id: "coreutils-stateless-crates-rust",
    packageName: "coreutils",
    commands: ["echo", "tr"],
    target: wasiTarget,
  },
  {
    id: "coreutils-unmodified-crate-rust",
    packageName: "coreutils",
    commands: [
      "base64",
      "basename",
      "comm",
      "dirname",
      "ln",
      "nproc",
      "od",
      "paste",
      "readlink",
      "realpath",
      "rmdir",
      "tac",
      "tee",
      "truncate",
    ],
    target: wasiTarget,
  },
  {
    id: "findutils-gnu-c",
    packageName: FAMILY.FINDUTILS,
    commands: FINDUTILS_PROGRAM_IDS,
    target: wasiTarget,
    forkProfile: FORK_PROFILE.CONTINUATION,
  },
  { id: "sed-gnu-c", packageName: FAMILY.SED, commands: [FAMILY.SED], target: wasiTarget },
  { id: "ripgrep-rust", packageName: "ripgrep", commands: ["rg"], target: wasiTarget },
  {
    id: "ripgrep-threads-rust",
    packageName: "ripgrep",
    commands: ["rg-threads"],
    rawCommandAliases: { rg: "rg-threads" },
    target: WASI_THREADS_TARGET,
  },
  {
    id: "fastfetch-upstream-c",
    packageName: FAMILY.FASTFETCH,
    commands: [FAMILY.FASTFETCH],
    target: wasiTarget,
  },
  {
    id: "file-upstream-c",
    packageName: FAMILY.FILE,
    commands: [FAMILY.FILE],
    target: wasiTarget,
    forkProfile: FORK_PROFILE.CONTINUATION,
  },
  { id: "jq-upstream-c", packageName: "jq", commands: ["jq"], target: wasiTarget },
  {
    id: "less-upstream-c",
    packageName: FAMILY.LESS,
    commands: [FAMILY.LESS, "lessecho"],
    target: wasiTarget,
  },
  {
    id: "sqlite3-upstream-c",
    packageName: FAMILY.SQLITE3,
    commands: [FAMILY.SQLITE3],
    target: wasiTarget,
  },
  {
    id: "tree-upstream-c",
    packageName: FAMILY.TREE,
    commands: [FAMILY.TREE],
    target: wasiTarget,
  },
  {
    id: "util-linux-upstream-c",
    packageName: FAMILY.UTIL_LINUX,
    commands: ["column", "rev"],
    target: wasiTarget,
  },
  {
    id: "xan-rust",
    packageName: FAMILY.XAN,
    commands: [FAMILY.XAN],
    target: WASI_THREADS_TARGET,
    forkProfile: FORK_PROFILE.CONTINUATION,
    threadMaximumPages: 512,
    // One function calls about 75 commands, and `view -p` forks below it. With all of them inside,
    // it is too large to be prepared for that.
    oneCallerInlineMaxNodes: 1_500,
  },
  {
    id: "yq-upstream-go",
    packageName: FAMILY.YQ,
    commands: [FAMILY.YQ],
    target: wasiTarget,
    packedMaximumPages: GO_MAXIMUM_PAGES,
  },
]

function resolveCanonicalCommand(route: LinkedRoute, rawOrCanonical: string): string {
  if (route.commands.includes(rawOrCanonical)) return rawOrCanonical
  const aliased = route.rawCommandAliases?.[rawOrCanonical]
  assert.ok(aliased, `Command "${rawOrCanonical}" does not belong to route ${route.id}`)
  return aliased
}

export function resolveCanonicalCommandForRoute(
  route: LinkedRoute,
  filePath: string,
  commandName?: string,
): string {
  const inputName =
    commandName ?? (route.commands.length === 1 ? route.commands[0]! : basename(filePath, ".wasm"))
  return resolveCanonicalCommand(route, inputName)
}

function verifyRouteImports(route: LinkedRoute, filePath: string, commandName?: string): void {
  const bytes = readFileSync(filePath)
  const module = new WebAssembly.Module(new Uint8Array(bytes))
  const declarations = WebAssembly.Module.imports(module)
  const fnImports = declarations.filter((entry) => entry.kind === WASM_JS_KIND.FUNCTION)
  const nonFnImports = declarations.filter((entry) => entry.kind !== WASM_JS_KIND.FUNCTION)
  const expectsImportedMemory = route.target === WASI_THREADS_TARGET || route.sharedMemory === true
  const expectedMemory = {
    module: WASM_MODULE_NAME.ENV,
    name: "memory",
    kind: WASM_JS_KIND.MEMORY,
  }
  assert.deepEqual(
    nonFnImports,
    expectsImportedMemory ? [expectedMemory] : [],
    `Non-function imports of ${filePath}`,
  )
  const canonicalCommand = resolveCanonicalCommandForRoute(route, filePath, commandName)
  const key = `${route.id}/${canonicalCommand}`
  const expected = linkedImports.get(key)
  assert.ok(expected, `Missing import contract for ${key}`)
  // Go imports a function once for every package that calls it.
  const functions = new Set(fnImports.map((entry) => `${entry.module}.${entry.name}`))
  const actual = Array.from(functions)
  actual.sort()
  assert.deepEqual(actual, expected, `Retained function imports of ${key}`)

  verifyProgramStack(route.packageName, module, bytes, filePath)

  const threaded = fnImports.some(
    (entry) => entry.module === WASM_MODULE_NAME.WASI && entry.name === WASI_THREAD_SPAWN,
  )
  assert.equal(
    threaded,
    route.target === WASI_THREADS_TARGET,
    `${filePath}: wasi.thread-spawn import disagrees with ${route.id}`,
  )
  if (!threaded) return
  const hasThreadStart = WebAssembly.Module.exports(module).some(
    (entry) => entry.kind === WASM_JS_KIND.FUNCTION && entry.name === WASI_THREAD_START,
  )
  assert.ok(hasThreadStart, `${filePath}: missing ${WASI_THREAD_START} export for ${route.id}`)
}

export function findLinkedRoute(
  family: string,
  commandName: string,
  target: WasiTarget = wasiTarget,
): LinkedRoute | undefined {
  return LINKED_ARTIFACTS.find(
    (entry) =>
      entry.packageName === family &&
      entry.target === target &&
      (entry.commands.includes(commandName) ||
        entry.rawCommandAliases?.[commandName] !== undefined),
  )
}

export function guestVerification(route: LinkedRoute) {
  return {
    profile: VerificationMode.Shared,
    target: route.target,
    ...(route.sharedMemory ? { sharedMemory: true } : {}),
    ...(route.forkProfile ? { forkProfile: route.forkProfile } : {}),
    ...(route.threadMaximumPages ? { threadMaximumPages: route.threadMaximumPages } : {}),
    ...(route.packedMaximumPages ? { privateMaximumPages: route.packedMaximumPages } : {}),
  }
}

export function verifyProgramImports(
  family: string,
  commandName: string,
  filePath: string,
  target: WasiTarget = wasiTarget,
): void {
  const route = findLinkedRoute(family, commandName, target)
  assert.ok(route, `Unknown program contract ${family}/${commandName} (${target})`)
  verifyRouteImports(route, filePath, commandName)
}

export interface LinkedInventoryArtifact {
  readonly routeId: string
  readonly wasmPath: string
  readonly commandName?: string
  readonly filesystemAdapter?: string
}

export function verifyLinkedInventoryArtifacts(
  artifacts: readonly LinkedInventoryArtifact[],
  options: { readonly sdk?: string } = {},
): void {
  for (const artifact of artifacts) {
    const route = LINKED_ARTIFACTS.find((entry) => entry.id === artifact.routeId)
    assert.ok(route, `Unknown linked artifact route: ${artifact.routeId}`)
    verifyRouteImports(route, artifact.wasmPath, artifact.commandName)
    if (route.packedMaximumPages) continue
    verifyWasiGuest(artifact.wasmPath, {
      sdk: options.sdk,
      filesystemAdapter: artifact.filesystemAdapter,
      ...guestVerification(route),
    })
  }
}
