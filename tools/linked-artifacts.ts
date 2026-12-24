import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import {
  ProgramOptimizationLevel,
  VerificationMode,
  guestImportSignature,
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
  FAMILY,
  GIT_PROGRAM_ID,
  HOSTCTL_PROGRAM_ID,
  INIT_PROGRAM_ID,
} from "./release-schema.ts"
import { linkedImports } from "./linked-imports/programs.ts"

const WASM_SECTION = {
  TYPE: 1,
  IMPORT: 2,
} as const

const WASM_IMPORT_KIND = {
  FUNC: 0x00,
  TABLE: 0x01,
  MEMORY: 0x02,
  GLOBAL: 0x03,
} as const

const WASM_JS_KIND = {
  FUNCTION: "function",
  MEMORY: "memory",
} as const

const WASM_MODULE_NAME = {
  ENV: "env",
  RUNTIME_FS: "runtime_fs",
  WASI: "wasi",
} as const

const CWD_ROUTE_IMPORT = "cwd_route"
const WASI_THREAD_SPAWN = "thread-spawn"
const WASI_THREAD_START = "wasi_thread_start"
const BTOP_THREAD_MAXIMUM_PAGES = 512
/** 3.75 GiB (3840 MiB / 64 KiB pages): matches BLENDER_MAX_MEMORY_BYTES in packages/blender/scripts/options.ts. */
export const BLENDER_THREAD_MAXIMUM_PAGES = 61440
const LIMITS_HAVE_MAXIMUM = 0x01

export const FORK_PROFILE = {
  CONTINUATION: CONTINUATION_FORK,
} as const

export type ForkProfilePolicy = (typeof FORK_PROFILE)[keyof typeof FORK_PROFILE]

export interface LinkedRoute {
  readonly id: string
  readonly packageName: string
  readonly commands: readonly string[]
  readonly rawCommandAliases?: Readonly<Record<string, string>>
  readonly target: WasiTarget
  readonly threadMaximumPages?: number
  readonly sharedMemory?: boolean
  readonly forkProfile?: ForkProfilePolicy
  /** The level `wasm-opt` runs at. The build and its offline replay both use it. Size when omitted. */
  readonly optimizationLevel?: ProgramOptimizationLevel
}

export const LINKED_ARTIFACTS: readonly LinkedRoute[] = [
  { id: "tar-libarchive-c", packageName: "tar", commands: ["tar"], target: wasiTarget },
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
  { id: "grep-freebsd-c", packageName: "grep", commands: ["grep"], target: wasiTarget },
  { id: "awk-onetrueawk-c", packageName: "awk", commands: ["awk"], target: wasiTarget },
  {
    id: "diffutils-gnu-c",
    packageName: "diffutils",
    commands: ["diff", "cmp"],
    target: wasiTarget,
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
  { id: "findutils-find-rust", packageName: "findutils", commands: ["find"], target: wasiTarget },
  { id: "findutils-xargs-rust", packageName: "findutils", commands: ["xargs"], target: wasiTarget },
  { id: "sed-uutils-rust", packageName: "sed", commands: ["sed"], target: wasiTarget },
  { id: "ripgrep-rust", packageName: "ripgrep", commands: ["rg"], target: wasiTarget },
  {
    id: "ripgrep-threads-rust",
    packageName: "ripgrep",
    commands: ["rg-threads"],
    rawCommandAliases: { rg: "rg-threads" },
    target: WASI_THREADS_TARGET,
  },
  { id: "jq-upstream-c", packageName: "jq", commands: ["jq"], target: wasiTarget },
]

type FunctionSig = {
  readonly params: readonly number[]
  readonly results: readonly number[]
}

class WasmReader {
  offset = 0
  readonly bytes: Uint8Array

  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }

  byte(): number {
    assert.ok(this.offset < this.bytes.length, "Unexpected end of Wasm binary")
    return this.bytes[this.offset++]!
  }

  u32(): number {
    let result = 0
    let shift = 0
    while (true) {
      const next = this.byte()
      result |= (next & 0x7f) << shift
      if ((next & 0x80) === 0) return result >>> 0
      shift += 7
      assert.ok(shift <= 35, "Malformed LEB128 u32")
    }
  }

  slice(length: number): Uint8Array {
    assert.ok(this.offset + length <= this.bytes.length, "Truncated Wasm section")
    const out = this.bytes.subarray(this.offset, this.offset + length)
    this.offset += length
    return out
  }

  utf8(): string {
    return Buffer.from(this.slice(this.u32())).toString("utf8")
  }
}

function parseTypeSection(section: WasmReader): FunctionSig[] {
  const count = section.u32()
  const types: FunctionSig[] = []
  for (let index = 0; index < count; index += 1) {
    assert.equal(section.byte(), 0x60, "Expected Wasm functype tag 0x60")
    const paramCount = section.u32()
    const params = Array.from(section.slice(paramCount))
    const resultCount = section.u32()
    const results = Array.from(section.slice(resultCount))
    types.push({ params, results })
  }
  return types
}

function readMaximum(section: WasmReader): number | undefined {
  const flags = section.byte()
  section.u32()
  return (flags & LIMITS_HAVE_MAXIMUM) !== 0 ? section.u32() : undefined
}

function* readImports(section: WasmReader) {
  const count = section.u32()
  for (let index = 0; index < count; index += 1) {
    const mod = section.utf8()
    const field = section.utf8()
    const kind = section.byte()
    switch (kind) {
      case WASM_IMPORT_KIND.FUNC:
        yield { kind, mod, field, typeIndex: section.u32() } as const
        break
      case WASM_IMPORT_KIND.MEMORY:
        yield { kind, mod, field, maximum: readMaximum(section) } as const
        break
      case WASM_IMPORT_KIND.TABLE:
        section.byte()
        readMaximum(section)
        break
      case WASM_IMPORT_KIND.GLOBAL:
        section.byte()
        section.byte()
        break
      default:
        assert.fail(`Unsupported Wasm import kind: ${kind}`)
    }
  }
}

function readImportSections(bytes: Uint8Array) {
  const reader = new WasmReader(bytes)
  reader.slice(8)
  let types: WasmReader | undefined
  while (reader.offset < bytes.length) {
    const id = reader.byte()
    const section = new WasmReader(reader.slice(reader.u32()))
    if (id === WASM_SECTION.TYPE) types = section
    if (id === WASM_SECTION.IMPORT) return { types, imports: readImports(section) }
  }
  assert.fail("Missing Wasm import section")
}

// The runtime validates the prepared module's single shared env.memory and command signatures.
// Its supervised-thread profile accepts other page limits, so recheck the recipe's cap here.
export function assertThreadMemoryMaximum(
  bytes: Uint8Array,
  expectedMaxPages: number,
  label: string,
): void {
  const { imports } = readImportSections(bytes)
  for (const entry of imports) {
    if (entry.kind !== WASM_IMPORT_KIND.MEMORY) continue
    assert.equal(
      entry.maximum,
      expectedMaxPages,
      `${label} threaded memory maximum differs from the linked route`,
    )
    return
  }
  assert.fail(`${label} missing threaded memory`)
}

export function assertBtopThreadMemory(bytes: Uint8Array): void {
  assertThreadMemoryMaximum(bytes, BTOP_THREAD_MAXIMUM_PAGES, BTOP_PROGRAM_ID)
}

export function assertBlenderThreadMemory(bytes: Uint8Array): void {
  assertThreadMemoryMaximum(bytes, BLENDER_THREAD_MAXIMUM_PAGES, BLENDER_PROGRAM_ID)
}

function verifyCwdRouteImportSignature(filePath: string, bytes: Uint8Array): void {
  const { imports, types } = readImportSections(bytes)
  const expected = guestImportSignature(WASM_MODULE_NAME.RUNTIME_FS, CWD_ROUTE_IMPORT)
  assert.ok(expected, "SDK missing runtime_fs.cwd_route signature")
  for (const entry of imports) {
    if (entry.kind !== WASM_IMPORT_KIND.FUNC) continue
    if (entry.mod !== WASM_MODULE_NAME.RUNTIME_FS || entry.field !== CWD_ROUTE_IMPORT) continue
    assert.ok(types, `${filePath}: missing Wasm type section`)
    const actual = parseTypeSection(types)[entry.typeIndex]
    assert.ok(actual, `${filePath}: invalid type index for runtime_fs.cwd_route`)
    assert.deepEqual(
      actual,
      { params: Array.from(expected.params), results: Array.from(expected.results) },
      `${filePath}: runtime_fs.cwd_route signature mismatch`,
    )
    return
  }
  assert.fail(`${filePath}: missing runtime_fs.cwd_route import`)
}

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
  const actual = fnImports.map((entry) => `${entry.module}.${entry.name}`).toSorted()
  assert.deepEqual(actual, expected, `Retained function imports of ${key}`)

  const hasCwdRoute = fnImports.some(
    (entry) => entry.module === WASM_MODULE_NAME.RUNTIME_FS && entry.name === CWD_ROUTE_IMPORT,
  )
  if (hasCwdRoute) verifyCwdRouteImportSignature(filePath, bytes)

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
    verifyWasiGuest(artifact.wasmPath, {
      sdk: options.sdk,
      filesystemAdapter: artifact.filesystemAdapter,
      ...guestVerification(route),
    })
  }
}
