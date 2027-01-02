import assert from "node:assert/strict"

export const LICENSE_POLICY = {
  PERMISSIVE: "permissive",
  COPYLEFT_OPT_IN: "copyleft-opt-in",
} as const

export const LICENSE_CATEGORY = {
  PERMISSIVE: "permissive",
  COPYLEFT: "copyleft",
} as const

const SPDX_TOKEN = {
  LPAREN: "lparen",
  RPAREN: "rparen",
  AND: "and",
  OR: "or",
  WITH: "with",
  ID: "id",
} as const

const SPDX_NODE = {
  LEAF: "leaf",
  AND: "and",
  OR: "or",
} as const

export type LicensePolicy = (typeof LICENSE_POLICY)[keyof typeof LICENSE_POLICY]
export type LicenseCategory = (typeof LICENSE_CATEGORY)[keyof typeof LICENSE_CATEGORY]

const LIBTIFF = "libtiff"
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index"
const WEBPKI_ROOTS = new Set(["webpki-roots", "webpki-root-certs"])
const CDLA_PERMISSIVE = "CDLA-Permissive-2.0"
const PERMISSIVE_ORDER = [
  "MIT",
  "NCSA",
  "X11",
  "X11-distribute-modifications-variant",
  "MIT-Modern-Variant",
  "MIT-open-group",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BSD-1-Clause",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSD-3-Clause WITH PCRE2-exception",
  // UC withdrew clause 3 in 1999. Keep the original identifier for its notices in ncurses.
  "BSD-4-Clause-UC",
  "ISC",
  "SunPro",
  "Unlicense",
  "CC0-1.0",
  "MIT-0",
  "0BSD",
  "Zlib",
  "bzip2-1.0.6",
  // SQLite is in the public domain; its notice is this blessing.
  "blessing",
  "BSL-1.0",
  "SGI-B-2.0",
  "HPND",
  "HPND-Markus-Kuhn",
  "HPND-Pbmplus",
  "HPND-sell-variant",
  "libpng-2.0",
  "IJG",
  LIBTIFF,
  "FTL",
  "Unicode-3.0",
  "ICU",
  "ISO-permission",
  "PSF-2.0",
  "LicenseRef-Lucent-One-True-Awk",
  // OpenSubdiv's Tomorrow Open Source Technology License: Apache-2.0 with its trademark section
  // replaced. It has no SPDX identifier.
  "LicenseRef-TOST-1.0",
  // Lucent's notice on the UTF-8 code of Plan 9 from User Space, which awk ports. Its terms are
  // those of SPDX's dtoa license, whose text names one author.
  "LicenseRef-Lucent-Plan-9-UTF",
  // The Academy's permissive license of ACES 1 and, until September 2025, ACES 2, which OpenColorIO
  // ports. It has no SPDX identifier.
  "LicenseRef-ACES-Components",
  // The ICC Software License 0.2 (a BSD-style license) of the SampleICC code OpenColorIO
  // compiles in. It has no SPDX identifier.
  "LicenseRef-ICC-Software-License-0.2",
  // Notices in Eigen source files. Boehm-GC is the text Xerox put on the SuperLU code in
  // SparseLU. The others have no SPDX identifier: COLAMD asks that its notice and availability
  // statement stay on every copy, Intel's 4x4 inverse that its notice does, and the half-float
  // conversions by Fabian Giesen only disclaim warranty.
  "Boehm-GC",
  "LicenseRef-COLAMD",
  "LicenseRef-Intel-Matrix-Library",
  "LicenseRef-Giesen-Half",
  "Minpack",
  // "You may do whatever you want with this file": Andrew Tridgell and Martin Pool on the entries
  // for rzip and librsync in the database of file. These words have no SPDX identifier.
  "LicenseRef-Do-Whatever-You-Want",
  // Stephen Moshier's words on the Cephes functions Go's math library ports: "may be used freely".
  // They have no SPDX identifier.
  "LicenseRef-Cephes",
] as const

const COPYLEFT_ORDER = [
  "MPL-2.0",
  "LGPL-2.0-or-later",
  "LGPL-2.1-or-later",
  "LGPL-2.1-only",
  "LGPL-3.0-or-later",
  "LGPL-3.0-only",
  "GPL-2.0-or-later",
  "GPL-2.0-only",
  "GPL-3.0-or-later",
  "GPL-3.0-only",
  // These font terms restrict standalone sales. Keep them behind explicit opt-in.
  // Arev-Fonts is Blender's name for the Arev glyph terms, which have no SPDX ID.
  "OFL-1.1",
  "LicenseRef-Arev-Fonts",
  "Bitstream-Vera",
] as const

export const PERMISSIVE_SPDX_ALLOWLIST: ReadonlySet<string> = new Set(PERMISSIVE_ORDER)
export const COPYLEFT_SPDX_ALLOWLIST: ReadonlySet<string> = new Set(COPYLEFT_ORDER)

const permissiveRank = new Map<string, number>(PERMISSIVE_ORDER.map((id, index) => [id, index]))
const copyleftRank = new Map<string, number>(COPYLEFT_ORDER.map((id, index) => [id, index]))

const UPSTREAM_LICENSE_ALIASES: ReadonlyMap<string, string> = new Map([
  ["GPL-2.0+", "GPL-2.0-or-later"],
  ["Lucent Technologies permissive license", "LicenseRef-Lucent-One-True-Awk"],
  ["MIT License", "MIT"],
])

export type SpdxNode =
  | { readonly kind: typeof SPDX_NODE.LEAF; readonly id: string }
  | { readonly kind: typeof SPDX_NODE.AND; readonly left: SpdxNode; readonly right: SpdxNode }
  | { readonly kind: typeof SPDX_NODE.OR; readonly left: SpdxNode; readonly right: SpdxNode }

export interface SpdxEvaluation {
  readonly declared: string
  readonly normalized: string
  readonly selectedBranches: string[]
  readonly effectiveSpdx: string
  readonly category: LicenseCategory
}

type Token =
  | { readonly kind: typeof SPDX_TOKEN.LPAREN }
  | { readonly kind: typeof SPDX_TOKEN.RPAREN }
  | { readonly kind: typeof SPDX_TOKEN.AND }
  | { readonly kind: typeof SPDX_TOKEN.OR }
  | { readonly kind: typeof SPDX_TOKEN.WITH }
  | { readonly kind: typeof SPDX_TOKEN.ID; readonly value: string }

const idChar = /^[A-Za-z0-9.+_-]$/

function readIdentifier(
  input: string,
  start: number,
): { readonly value: string; readonly next: number } {
  let end = start
  while (end < input.length && idChar.test(input[end] ?? "")) end++
  const value = input.slice(start, end)
  assert.ok(value.length > 0, `Invalid SPDX token at offset ${start} in "${input}"`)
  return { value, next: end }
}

function classifyIdentifier(value: string): Token {
  if (value === "AND") return { kind: SPDX_TOKEN.AND }
  if (value === "OR") return { kind: SPDX_TOKEN.OR }
  if (value === "WITH") return { kind: SPDX_TOKEN.WITH }
  return { kind: SPDX_TOKEN.ID, value }
}

function tokenizeSpdx(input: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < input.length) {
    const ch = input[index] ?? ""
    if (/\s/.test(ch)) {
      index++
      continue
    }
    if (ch === "(") {
      tokens.push({ kind: SPDX_TOKEN.LPAREN })
      index++
      continue
    }
    if (ch === ")") {
      tokens.push({ kind: SPDX_TOKEN.RPAREN })
      index++
      continue
    }
    if (ch === "/") {
      tokens.push({ kind: SPDX_TOKEN.OR })
      index++
      continue
    }
    const { value, next } = readIdentifier(input, index)
    tokens.push(classifyIdentifier(value))
    index = next
  }
  return tokens
}

class SpdxParser {
  private index = 0
  private readonly tokens: readonly Token[]
  private readonly raw: string

  constructor(tokens: readonly Token[], raw: string) {
    this.tokens = tokens
    this.raw = raw
  }

  private peek(): Token | undefined {
    return this.tokens[this.index]
  }

  private consume(): Token {
    const token = this.tokens[this.index++]
    assert.ok(token, `Unexpected end of SPDX expression: "${this.raw}"`)
    return token
  }

  parse(): SpdxNode {
    assert.ok(this.tokens.length > 0, `Empty SPDX expression: "${this.raw}"`)
    const node = this.parseOr()
    assert.equal(
      this.index,
      this.tokens.length,
      `Unexpected trailing token in SPDX expression: "${this.raw}"`,
    )
    return node
  }

  private parseOr(): SpdxNode {
    let left = this.parseAnd()
    while (this.peek()?.kind === SPDX_TOKEN.OR) {
      this.consume()
      const right = this.parseAnd()
      left = { kind: SPDX_NODE.OR, left, right }
    }
    return left
  }

  private parseAnd(): SpdxNode {
    let left = this.parsePrimary()
    while (this.peek()?.kind === SPDX_TOKEN.AND) {
      this.consume()
      const right = this.parsePrimary()
      left = { kind: SPDX_NODE.AND, left, right }
    }
    return left
  }

  private parsePrimary(): SpdxNode {
    const token = this.consume()
    if (token.kind === SPDX_TOKEN.LPAREN) {
      const inner = this.parseOr()
      const closing = this.consume()
      assert.equal(
        closing.kind,
        SPDX_TOKEN.RPAREN,
        `Unclosed parenthesis in SPDX expression: "${this.raw}"`,
      )
      return inner
    }
    assert.equal(token.kind, SPDX_TOKEN.ID, `Expected SPDX license identifier in "${this.raw}"`)
    if (this.peek()?.kind !== SPDX_TOKEN.WITH) return { kind: SPDX_NODE.LEAF, id: token.value }
    this.consume()
    const exception = this.consume()
    assert.equal(
      exception.kind,
      SPDX_TOKEN.ID,
      `Expected SPDX exception after WITH in "${this.raw}"`,
    )
    return { kind: SPDX_NODE.LEAF, id: `${token.value} WITH ${exception.value}` }
  }
}

export function parseSpdxExpression(expression: string): SpdxNode {
  const trimmed = expression.trim()
  assert.ok(trimmed.length > 0, "SPDX expression must be non-empty")
  return new SpdxParser(tokenizeSpdx(trimmed), trimmed).parse()
}

export function formatSpdxNode(node: SpdxNode): string {
  if (node.kind === SPDX_NODE.LEAF) return node.id
  if (node.kind === SPDX_NODE.AND) {
    const left =
      node.left.kind === SPDX_NODE.OR ? `(${formatSpdxNode(node.left)})` : formatSpdxNode(node.left)
    const right =
      node.right.kind === SPDX_NODE.OR
        ? `(${formatSpdxNode(node.right)})`
        : formatSpdxNode(node.right)
    return `${left} AND ${right}`
  }
  return `${formatSpdxNode(node.left)} OR ${formatSpdxNode(node.right)}`
}

export function normalizeUpstreamLicenseLabel(label: string): string {
  const trimmed = label.trim()
  return UPSTREAM_LICENSE_ALIASES.get(trimmed) ?? trimmed
}

function uniqueBranches(branches: readonly string[]): string[] {
  const unique = Array.from(new Set(branches))
  unique.sort()
  assert.ok(unique.length > 0, "SPDX closure has no selected license branches")
  return unique
}

export function combineEffectiveSpdx(branches: readonly string[]): string {
  return uniqueBranches(branches).join(" AND ")
}

interface ComponentLicense {
  readonly selectedBranches: readonly string[]
  readonly category: LicenseCategory
}

/** Combine licenses only after checking each component under its own terms. */
export function combineComponentLicenses(components: readonly ComponentLicense[]) {
  const selectedBranches = uniqueBranches(
    components.flatMap((component) => component.selectedBranches),
  )
  const category = components.some((component) => component.category === LICENSE_CATEGORY.COPYLEFT)
    ? LICENSE_CATEGORY.COPYLEFT
    : LICENSE_CATEGORY.PERMISSIVE
  return { selectedBranches, effectiveSpdx: selectedBranches.join(" AND "), category }
}

export interface CargoLicenseSource {
  readonly name: string
  readonly source?: string | null
}

interface LicenseSource {
  readonly upstream?: string
  readonly crate?: CargoLicenseSource
}

interface EvaluationScope extends LicenseSource {
  readonly policy: LicensePolicy
  readonly rejected: Set<string>
}

interface BranchChoice {
  readonly branches: string[]
  readonly category: LicenseCategory
  readonly rank: number
}

function chooseLeaf(
  id: string,
  { policy, upstream, crate, rejected }: EvaluationScope,
): BranchChoice | undefined {
  // Only LibTIFF's tif_lzw.c carries this older Berkeley grant. Its advertising language
  // differs from the numbered clause withdrawn in 1999. GPL compatibility remains open.
  if (upstream === LIBTIFF && id === "BSD-4.3TAHOE") {
    return { branches: [id], category: LICENSE_CATEGORY.PERMISSIVE, rank: PERMISSIVE_ORDER.length }
  }
  // The permissive license for Mozilla's CA data requires sharing the agreement with the data.
  if (id === CDLA_PERMISSIVE && crate?.source === CRATES_IO && WEBPKI_ROOTS.has(crate.name)) {
    return { branches: [id], category: LICENSE_CATEGORY.PERMISSIVE, rank: PERMISSIVE_ORDER.length }
  }
  const permissive = permissiveRank.get(id)
  if (permissive !== undefined) {
    return { branches: [id], category: LICENSE_CATEGORY.PERMISSIVE, rank: permissive }
  }
  const copyleft = copyleftRank.get(id)
  if (copyleft !== undefined && policy === LICENSE_POLICY.COPYLEFT_OPT_IN) {
    return { branches: [id], category: LICENSE_CATEGORY.COPYLEFT, rank: copyleft }
  }
  rejected.add(id)
  return undefined
}

function isBetterChoice(candidate: BranchChoice, incumbent: BranchChoice): boolean {
  if (candidate.category !== incumbent.category) {
    return candidate.category === LICENSE_CATEGORY.PERMISSIVE
  }
  if (candidate.branches.length !== incumbent.branches.length) {
    return candidate.branches.length < incumbent.branches.length
  }
  if (candidate.rank !== incumbent.rank) return candidate.rank < incumbent.rank
  return candidate.branches.join(" AND ") < incumbent.branches.join(" AND ")
}

function evaluateNode(node: SpdxNode, scope: EvaluationScope): BranchChoice | undefined {
  if (node.kind === SPDX_NODE.LEAF) return chooseLeaf(node.id, scope)
  const left = evaluateNode(node.left, scope)
  const right = evaluateNode(node.right, scope)
  if (node.kind === SPDX_NODE.OR) {
    if (!left) return right
    if (!right) return left
    return isBetterChoice(left, right) ? left : right
  }
  if (!left || !right) return undefined
  const branches = Array.from(new Set(left.branches.concat(right.branches)))
  branches.sort()
  const category: LicenseCategory =
    left.category === LICENSE_CATEGORY.COPYLEFT || right.category === LICENSE_CATEGORY.COPYLEFT
      ? LICENSE_CATEGORY.COPYLEFT
      : LICENSE_CATEGORY.PERMISSIVE
  return { branches, category, rank: Math.max(left.rank, right.rank) }
}

export function evaluateSpdxExpression(
  expression: string,
  policy: LicensePolicy,
  context = "SPDX expression",
  source: LicenseSource = {},
): SpdxEvaluation {
  const ast = parseSpdxExpression(expression)
  const rejected = new Set<string>()
  const choice = evaluateNode(ast, { ...source, policy, rejected })
  if (!choice) {
    const deniedBranches = Array.from(rejected)
    deniedBranches.sort()
    const denied = deniedBranches.join(", ")
    throw new Error(
      `${context}: no permitted SPDX branch for "${expression.trim()}" under policy "${policy}" (disallowed: ${denied || "unknown"})`,
    )
  }
  return {
    declared: expression.trim(),
    normalized: formatSpdxNode(ast),
    selectedBranches: choice.branches,
    effectiveSpdx: combineEffectiveSpdx(choice.branches),
    category: choice.category,
  }
}

const GPL2_ONLY_INCOMPATIBLE: ReadonlySet<string> = new Set([
  "Apache-2.0",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
])

export function assertGpl2OnlyCompatible(
  components: readonly { readonly name: string; readonly selectedBranches: readonly string[] }[],
  context: string,
): void {
  if (!components.some((component) => component.selectedBranches.includes("GPL-2.0-only"))) return
  const conflicts = components.flatMap((component) =>
    component.selectedBranches
      .filter((branch) => GPL2_ONLY_INCOMPATIBLE.has(branch))
      .map((branch) => `${component.name} (${branch})`),
  )
  if (conflicts.length === 0) return
  throw new Error(`${context}: GPL-2.0-only cannot be combined with ${conflicts.join(", ")}`)
}

export function assertCategoryPermitted(
  category: LicenseCategory,
  policy: LicensePolicy,
  context: string,
): void {
  if (category === LICENSE_CATEGORY.COPYLEFT && policy !== LICENSE_POLICY.COPYLEFT_OPT_IN) {
    throw new Error(`${context}: copyleft license requires explicit opt-in`)
  }
}
