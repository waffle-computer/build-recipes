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

export type ExpectedExternBinding = {
  readonly module: string
  readonly importName: string
  readonly rustName: string
}

const LINK_BLOCK_PATTERN =
  /#\[\s*link\s*\(\s*wasm_import_module\s*=\s*"([^"]+)"\s*\)\s*\]\s*(?:unsafe\s+)?extern\s+"C"\s*\{([\s\S]*?)\}/g
const LINK_ATTR_OCCURRENCE_PATTERN = /#\[\s*link\b/g
const WASM_IMPORT_MODULE_OCCURRENCE_PATTERN = /\bwasm_import_module\b/g
const EXTERN_FN_STATEMENT_PATTERN =
  /^(?:#\[\s*link_name\s*=\s*"([^"]+)"\s*\]\s*)?(?:pub(?:\([^)]*\))?\s+)?fn\s+([a-z0-9_]+)\s*\(([\s\S]*?)\)\s*(?:->\s*([a-z0-9_* ]+?)\s*)?$/

type ScanResult = {
  readonly nextIndex: number
  readonly text: string
}

function scanBlockComment(source: string, startIndex: number): number {
  let index = startIndex + 2
  let depth = 1
  while (index < source.length && depth > 0) {
    const ch = source[index]
    const next = source[index + 1]
    if (ch === "/" && next === "*") {
      depth += 1
      index += 2
      continue
    }
    if (ch === "*" && next === "/") {
      depth -= 1
      index += 2
      continue
    }
    index += 1
  }
  return index
}

function scanStringLiteral(source: string, startIndex: number): ScanResult {
  let out = '"'
  let index = startIndex + 1
  while (index < source.length) {
    const ch = source[index]!
    const next = source[index + 1]
    out += ch
    if (ch === "\\" && next !== undefined) {
      out += next
      index += 2
      continue
    }
    index += 1
    if (ch === '"') break
  }
  return { nextIndex: index, text: out }
}

function stripRustComments(source: string): string {
  let out = ""
  let index = 0
  while (index < source.length) {
    const ch = source[index]!
    const next = source[index + 1]
    if (ch === '"') {
      const literal = scanStringLiteral(source, index)
      out += literal.text
      index = literal.nextIndex
      continue
    }
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", index + 2)
      if (nl === -1) break
      out += "\n"
      index = nl + 1
      continue
    }
    if (ch === "/" && next === "*") {
      index = scanBlockComment(source, index)
      continue
    }
    out += ch
    index += 1
  }
  return out
}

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

function parseExternBlockStatements(
  moduleName: string,
  body: string,
  out: RustExternDeclaration[],
): void {
  const statements = body.split(";")
  for (let index = 0; index < statements.length; index += 1) {
    const raw = statements[index]?.trim() ?? ""
    if (raw.length === 0) continue
    if (index === statements.length - 1) {
      throw new Error(`Unterminated declaration in ${moduleName} extern block: "${raw}"`)
    }
    const match = EXTERN_FN_STATEMENT_PATTERN.exec(raw)
    if (!match) {
      throw new Error(`Unparsed declaration in ${moduleName} extern block: "${raw}"`)
    }
    const linkName = match[1]
    const rustName = match[2]!
    const params = parseRustParamTypes(match[3]!)
    const results = match[4] ? [mapRustWasmType(match[4])] : []
    out.push({
      module: moduleName,
      importName: linkName ?? rustName,
      rustName,
      params,
      results,
    })
  }
}

function isInsideSpan(
  index: number,
  spans: ReadonlyArray<readonly [start: number, end: number]>,
): boolean {
  for (const [start, end] of spans) {
    if (index >= start && index < end) return true
  }
  return false
}

function assertAllLinkAttributesMatched(
  cleaned: string,
  matchedSpans: ReadonlyArray<readonly [start: number, end: number]>,
): void {
  for (const attrMatch of cleaned.matchAll(LINK_ATTR_OCCURRENCE_PATTERN)) {
    const start = attrMatch.index
    if (start !== undefined && !isInsideSpan(start, matchedSpans)) {
      throw new Error(`Unparsed #[link(...)] attribute at offset ${start}`)
    }
  }
  for (const tokenMatch of cleaned.matchAll(WASM_IMPORT_MODULE_OCCURRENCE_PATTERN)) {
    const start = tokenMatch.index
    if (start !== undefined && !isInsideSpan(start, matchedSpans)) {
      throw new Error(`Unparsed wasm_import_module attribute at offset ${start}`)
    }
  }
}

export function parseRustWasmExterns(source: string): RustExternDeclaration[] {
  const cleaned = stripRustComments(source)
  const declarations: RustExternDeclaration[] = []
  const matchedSpans: Array<readonly [number, number]> = []
  for (const blockMatch of cleaned.matchAll(LINK_BLOCK_PATTERN)) {
    const moduleName = blockMatch[1]
    const body = blockMatch[2]
    const matchStart = blockMatch.index
    if (!moduleName || body === undefined || matchStart === undefined) continue
    matchedSpans.push([matchStart, matchStart + blockMatch[0].length])
    parseExternBlockStatements(moduleName, body, declarations)
  }
  assertAllLinkAttributesMatched(cleaned, matchedSpans)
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
  expectedBindings: readonly ExpectedExternBinding[],
  lookup: typeof guestImportSignature = guestImportSignature,
): readonly RustExternDeclaration[] {
  const declarations = parseRustWasmExterns(source)
  const seenImports = new Set<string>()
  for (const decl of declarations) {
    const key = `${decl.module}.${decl.importName}`
    if (seenImports.has(key)) {
      throw new Error(`${label}: duplicate host import declaration ${key}`)
    }
    seenImports.add(key)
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
  if (declarations.length !== expectedBindings.length) {
    throw new Error(
      `${label}: expected exact ${expectedBindings.length} extern declarations, found ${declarations.length}`,
    )
  }
  for (let index = 0; index < expectedBindings.length; index += 1) {
    const expected = expectedBindings[index]!
    const actual = declarations[index]!
    if (
      actual.module !== expected.module ||
      actual.importName !== expected.importName ||
      actual.rustName !== expected.rustName
    ) {
      throw new Error(
        `${label}: extern[${index}] mismatch: expected ${expected.module}.${expected.importName} (${expected.rustName}), got ${actual.module}.${actual.importName} (${actual.rustName})`,
      )
    }
  }
  return declarations
}
