import { DeterministicPayloadTar } from "../../../tools/payloads/browser-payload.ts"

export const PYTHON_ARGV0 = "/cross-build/wasm32-wasip1/python.wasm"
export const CPYTHON = "5e58eaad7c58df58dfa8ea549c87996e01dd1077"
export const BUILD_DIRECTORY = "build/lib.wasi-wasm32-3.15"
export const BUILD_PREFIX = "cross-build/wasm32-wasip1"
/** Top-level `Lib/` subtrees omitted from `python-stdlib.tgz`. */
export const PRUNED_STDLIB_SUBTREES = ["test", "idlelib", "tkinter", "turtledemo"] as const
export const PRUNED_STDLIB_PREFIXES: readonly string[] = PRUNED_STDLIB_SUBTREES.map(
  (subtree) => `Lib/${subtree}/`,
)
const LIB_PREFIX = "Lib/"
const MARKER = `${BUILD_PREFIX}/pybuilddir.txt`
const GENERATED = `${BUILD_PREFIX}/${BUILD_DIRECTORY}/`
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** True when a path relative to `Lib/` falls under an excluded stdlib subtree. */
export function isPrunedLibPath(relativePath: string): boolean {
  return PRUNED_STDLIB_SUBTREES.some(
    (subtree) => relativePath === subtree || relativePath.startsWith(`${subtree}/`),
  )
}

/** True when an archive-relative path falls under an excluded `Lib/` subtree. */
export function isPrunedArchivePath(archivePath: string): boolean {
  if (!archivePath.startsWith(LIB_PREFIX)) return false
  return isPrunedLibPath(archivePath.slice(LIB_PREFIX.length))
}

export interface PythonInventory {
  readonly tarBytes: number
  readonly payloadFiles: number
  readonly payloadBytes: number
}

export interface PythonStdlib extends PythonInventory {
  readonly cpython: string
  readonly argv0: string
  readonly sha256: string
  readonly compressedBytes: number
}

export function checkDescriptor(descriptor: PythonStdlib) {
  const { tarBytes, payloadFiles, payloadBytes, compressedBytes, cpython, argv0, sha256 } =
    descriptor
  if (cpython !== CPYTHON || argv0 !== PYTHON_ARGV0 || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error("Invalid Python stdlib identity")
  for (const count of [tarBytes, payloadFiles, payloadBytes, compressedBytes])
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid Python stdlib length")
}

function assertAllowedPythonPath(path: string): void {
  const allowed = path.startsWith(LIB_PREFIX) || path === MARKER || path.startsWith(GENERATED)
  if (
    !allowed ||
    isPrunedArchivePath(path) ||
    /\.wasm$/i.test(path) ||
    /-symbols\.[^/]*$/.test(path)
  ) {
    throw new Error(`Unexpected Python tar path: ${path}`)
  }
}

function checkInventory(files: ReadonlyMap<string, Uint8Array>): void {
  if (!files.has("Lib/os.py") || decoder.decode(files.get(MARKER)).trim() !== BUILD_DIRECTORY) {
    throw new Error("Missing Python os.py or invalid pybuilddir.txt")
  }
  const generated = Array.from(files.keys())
    .filter((path) => path.startsWith(GENERATED))
    .map((path) => path.slice(GENERATED.length))
  if (!generated.some((name) => /^_sysconfigdata_[^/]*\.py$/.test(name))) {
    throw new Error("Missing generated sysconfig module")
  }
  if (!generated.some((name) => /^_sysconfig_vars_[^/]*\.json$/.test(name))) {
    throw new Error("Missing generated sysconfig JSON")
  }
}

type TarLimits = PythonInventory | { tarBytes: number; payloadFiles?: never; payloadBytes?: never }

/** Streaming deterministic tar reader with Python's path allowlist and stdlib inventory check. */
export class StdlibTar {
  private readonly parser: DeterministicPayloadTar

  constructor(limits: TarLimits) {
    const tarLimits =
      limits.payloadFiles !== undefined
        ? {
            tarBytes: limits.tarBytes,
            payloadCount: limits.payloadFiles,
            payloadBytes: limits.payloadBytes,
          }
        : { tarBytes: limits.tarBytes }
    this.parser = new DeterministicPayloadTar(tarLimits, {
      label: "Python",
      assertAllowedPath: assertAllowedPythonPath,
    })
  }

  push(chunk: Uint8Array): void {
    this.parser.push(chunk)
  }

  finish(): Map<string, Uint8Array<ArrayBuffer>> {
    const files = this.parser.finish()
    checkInventory(files)
    return files
  }
}
