import { guestImportSignature } from "@waffle-os/runtime/tooling"

const WASM_VALUE_TYPES = {
  i32: 0x7f,
  i64: 0x7e,
} as const

const RUST_WASM_TYPES: ReadonlyMap<string, number> = new Map([
  ["i32", WASM_VALUE_TYPES.i32],
  ["u32", WASM_VALUE_TYPES.i32],
  ["u16", WASM_VALUE_TYPES.i32],
  ["usize", WASM_VALUE_TYPES.i32],
  ["isize", WASM_VALUE_TYPES.i32],
  ["*const u8", WASM_VALUE_TYPES.i32],
  ["*mut u8", WASM_VALUE_TYPES.i32],
  ["*mut u32", WASM_VALUE_TYPES.i32],
  ["*mut usize", WASM_VALUE_TYPES.i32],
  ["i64", WASM_VALUE_TYPES.i64],
  ["u64", WASM_VALUE_TYPES.i64],
])

export type RustExternDeclaration = {
  readonly module: string
  readonly importName: string
  readonly rustName: string
  readonly params: readonly number[]
  readonly results: readonly number[]
}

const LINK_BLOCK_PATTERN =
  /#\[link\(wasm_import_module\s*=\s*"([^"]+)"\)\][\s\S]*?unsafe\s+extern\s+"C"\s*\{([\s\S]*?)\}/g
const EXTERN_FN_PATTERN =
  /(?:#\[link_name\s*=\s*"([^"]+)"\]\s*)?(?:pub(?:\([^)]*\))?\s+)?fn\s+([a-z0-9_]+)\s*\(([\s\S]*?)\)\s*(?:->\s*([a-z0-9_* ]+?)\s*)?;/g

function mapRustWasmType(rawType: string): number {
  const normalized = rawType.replace(/\s+/g, " ").trim()
  const mapped = RUST_WASM_TYPES.get(normalized)
  if (mapped === undefined) {
    throw new Error(`Unsupported Rust Wasm ABI type: "${normalized}"`)
  }
  return mapped
}

function parseRustParamTypes(rawParams: string): number[] {
  const trimmed = rawParams.trim()
  if (trimmed.length === 0) return []
  const params: number[] = []
  for (const rawParam of trimmed.split(",")) {
    const entry = rawParam.trim()
    if (entry.length === 0) continue
    const colon = entry.indexOf(":")
    if (colon === -1) throw new Error(`Malformed Rust extern parameter: "${entry}"`)
    params.push(mapRustWasmType(entry.slice(colon + 1)))
  }
  return params
}

export function parseRustWasmExterns(source: string): RustExternDeclaration[] {
  const declarations: RustExternDeclaration[] = []
  for (const blockMatch of source.matchAll(LINK_BLOCK_PATTERN)) {
    const moduleName = blockMatch[1]
    const body = blockMatch[2]
    if (!moduleName || body === undefined) continue
    for (const fnMatch of body.matchAll(EXTERN_FN_PATTERN)) {
      const linkName = fnMatch[1]
      const rustName = fnMatch[2]
      const rawParams = fnMatch[3]
      const rawReturn = fnMatch[4]
      if (!rustName || rawParams === undefined) continue
      const params = parseRustParamTypes(rawParams)
      const results = rawReturn ? [mapRustWasmType(rawReturn)] : []
      declarations.push({
        module: moduleName,
        importName: linkName ?? rustName,
        rustName,
        params,
        results,
      })
    }
  }
  return declarations
}

function sameTypeList(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

export function verifyRustGuestExterns(
  source: string,
  label: string,
  expectedMinimumCount: number,
  lookup: typeof guestImportSignature = guestImportSignature,
): readonly RustExternDeclaration[] {
  const declarations = parseRustWasmExterns(source)
  if (declarations.length < expectedMinimumCount) {
    throw new Error(
      `${label}: expected at least ${expectedMinimumCount} wasm extern declarations, found ${declarations.length}`,
    )
  }
  for (const decl of declarations) {
    const hostSig = lookup(decl.module, decl.importName)
    if (!hostSig) {
      throw new Error(
        `${label}: unknown host import ${decl.module}.${decl.importName} (Rust fn ${decl.rustName})`,
      )
    }
    if (
      !sameTypeList(decl.params, hostSig.params) ||
      !sameTypeList(decl.results, hostSig.results)
    ) {
      throw new Error(
        `${label}: ABI mismatch for ${decl.module}.${decl.importName}: guest=(${decl.params.join(",")})->(${decl.results.join(",")}) host=(${hostSig.params.join(",")})->(${hostSig.results.join(",")})`,
      )
    }
  }
  return declarations
}
