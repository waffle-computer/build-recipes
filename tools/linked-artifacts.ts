import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { basename } from "node:path"
import {
  guestImportSignature,
  verifyStandaloneWasiModule,
  verifyWasiGuest,
  WASI_THREADS_TARGET,
  type WasiTarget,
} from "@waffle-os/runtime/tooling"
import { linkedImports } from "./linked-imports.ts"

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

export interface LinkedRoute {
  readonly id: string
  readonly packageName: string
  readonly commands: readonly string[]
  readonly target?: WasiTarget
  readonly sharedMemory?: boolean
}

export const LINKED_ARTIFACTS: readonly LinkedRoute[] = [
  { id: "tar-libarchive-c", packageName: "tar", commands: ["tar"] },
  { id: "git-wasi-upstream-c", packageName: "git-wasi", commands: ["git"] },
  { id: "grep-freebsd-c", packageName: "grep", commands: ["grep"] },
  { id: "awk-onetrueawk-c", packageName: "awk", commands: ["awk"] },
  { id: "diffutils-gnu-c", packageName: "diffutils", commands: ["diff", "cmp"] },
  { id: "python-cpython-c", packageName: "python", commands: ["python"] },
  {
    id: "coreutils-utilities-crate-rust",
    packageName: "coreutils",
    commands: ["cat", "head", "mkdir", "seq", "tail"],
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
  },
  { id: "coreutils-ls-rust", packageName: "coreutils", commands: ["ls"] },
  { id: "coreutils-sort-uniq-rust", packageName: "coreutils", commands: ["sort", "uniq"] },
  { id: "coreutils-which-rust", packageName: "coreutils", commands: ["which"] },
  { id: "coreutils-env-rust", packageName: "coreutils", commands: ["env"] },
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
  },
  { id: "coreutils-cut-crate-rust", packageName: "coreutils", commands: ["cut"] },
  { id: "coreutils-wc-crate-rust", packageName: "coreutils", commands: ["wc"] },
  { id: "coreutils-date-crate-rust", packageName: "coreutils", commands: ["date"] },
  { id: "coreutils-clear-ncurses-c", packageName: "coreutils", commands: ["clear"] },
  { id: "coreutils-stateless-crates-rust", packageName: "coreutils", commands: ["echo", "tr"] },
  { id: "findutils-find-rust", packageName: "findutils", commands: ["find"] },
  { id: "findutils-xargs-rust", packageName: "findutils", commands: ["xargs"] },
  { id: "sed-uutils-rust", packageName: "sed", commands: ["sed"] },
  { id: "ripgrep-rust", packageName: "ripgrep", commands: ["rg"] },
  {
    id: "ripgrep-threads-rust",
    packageName: "ripgrep",
    commands: ["rg", "rg-threads"],
    target: WASI_THREADS_TARGET,
  },
  { id: "jq-upstream-c", packageName: "jq", commands: ["jq"] },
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

function skipLimits(section: WasmReader): void {
  const flags = section.byte()
  section.u32()
  if ((flags & 0x01) !== 0) section.u32()
}

function skipImportDescriptor(section: WasmReader, kind: number): void {
  if (kind === WASM_IMPORT_KIND.TABLE) {
    section.byte()
    skipLimits(section)
    return
  }
  if (kind === WASM_IMPORT_KIND.MEMORY) {
    skipLimits(section)
    return
  }
  if (kind === WASM_IMPORT_KIND.GLOBAL) {
    section.byte()
    section.byte()
    return
  }
  assert.fail(`Unsupported Wasm import kind: ${kind}`)
}

function verifyCwdRouteImportSignature(filePath: string, bytes: Uint8Array): void {
  const reader = new WasmReader(bytes)
  reader.slice(8)
  let types: FunctionSig[] = []
  while (reader.offset < bytes.length) {
    const sectionId = reader.byte()
    const section = new WasmReader(reader.slice(reader.u32()))
    if (sectionId === WASM_SECTION.TYPE) {
      types = parseTypeSection(section)
      continue
    }
    if (sectionId !== WASM_SECTION.IMPORT) continue
    const count = section.u32()
    const expected = guestImportSignature(WASM_MODULE_NAME.RUNTIME_FS, CWD_ROUTE_IMPORT)
    assert.ok(expected, "SDK missing runtime_fs.cwd_route signature")
    for (let index = 0; index < count; index += 1) {
      const mod = section.utf8()
      const field = section.utf8()
      const kind = section.byte()
      if (kind !== WASM_IMPORT_KIND.FUNC) {
        skipImportDescriptor(section, kind)
        continue
      }
      const typeIndex = section.u32()
      if (mod !== WASM_MODULE_NAME.RUNTIME_FS || field !== CWD_ROUTE_IMPORT) continue
      const actual = types[typeIndex]
      assert.ok(actual, `${filePath}: invalid type index for runtime_fs.cwd_route`)
      assert.deepEqual(
        actual,
        { params: Array.from(expected.params), results: Array.from(expected.results) },
        `${filePath}: runtime_fs.cwd_route signature mismatch`,
      )
      return
    }
  }
  assert.fail(`${filePath}: missing runtime_fs.cwd_route import`)
}

function verifyRouteImports(route: LinkedRoute, filePath: string, commandName?: string): void {
  const bytes = readFileSync(filePath)
  const module = new WebAssembly.Module(bytes)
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
  const resolvedCommand =
    commandName ?? (route.commands.length === 1 ? route.commands[0]! : basename(filePath, ".wasm"))
  const key = `${route.id}/${resolvedCommand}`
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

export function verifyProgramImports(
  family: string,
  commandName: string,
  filePath: string,
  target?: WasiTarget,
): void {
  const route = LINKED_ARTIFACTS.find(
    (entry) =>
      entry.packageName === family &&
      entry.commands.includes(commandName) &&
      entry.target === target,
  )
  assert.ok(route, `Unknown program contract ${family}/${commandName} (${target ?? "default"})`)
  verifyRouteImports(route, filePath, commandName)
}

export interface LinkedInventoryArtifact {
  readonly routeId: string
  readonly wasmPath: string
  readonly commandName?: string
  readonly filesystemAdapter?: string
  readonly standalone?: boolean
}

export function verifyLinkedInventoryArtifacts(
  artifacts: readonly LinkedInventoryArtifact[],
  options: { readonly sdk?: string } = {},
): void {
  for (const artifact of artifacts) {
    const route = LINKED_ARTIFACTS.find((entry) => entry.id === artifact.routeId)
    assert.ok(route, `Unknown linked artifact route: ${artifact.routeId}`)
    if (artifact.standalone) {
      verifyStandaloneWasiModule(artifact.wasmPath)
      continue
    }
    verifyRouteImports(route, artifact.wasmPath, artifact.commandName)
    verifyWasiGuest(artifact.wasmPath, {
      sdk: options.sdk,
      filesystemAdapter: artifact.filesystemAdapter,
      profile: "shared",
      ...(route.target ? { target: route.target } : {}),
      ...(route.sharedMemory ? { sharedMemory: true } : {}),
    })
  }
}
