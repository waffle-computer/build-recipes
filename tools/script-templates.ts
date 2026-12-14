import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { basename, posix, resolve, sep } from "node:path"
import { Script } from "node:vm"
import { evaluateSpdxExpression, LICENSE_POLICY } from "./program-spdx.ts"
import { assertNoSymlinkPath } from "./runtime-bootstrap.ts"

const SCRIPT_FILE_PATTERN = /\.[cm]?[jt]sx?$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const TEMPLATE_PLACEHOLDER = /^\{\{[A-Z][A-Z0-9_]*\}\}$/
const TEMPLATE_REPLACEMENT = "null"
const TEMPLATE_PROBE = "undefined"
const ARCHIVE_QUALIFIER = "!/"
const SPDX_TAG_PATTERN = /SPDX-License-Identifier:[ \t]*([^\r\n*]*)/g
const LICENSE_TAG_PATTERN = /@license\b[ \t]*([^\r\n*]*)/g

export interface ScriptTemplatePin {
  readonly path: string
  readonly sha256: string
  readonly placeholders: readonly string[]
}

export interface EmbeddedLicenseMarker {
  readonly path: string
  readonly expression: string
}

export interface VerifiedScriptTemplate {
  readonly path: string
  readonly sha256: string
  readonly bytes: number
  readonly markers: readonly EmbeddedLicenseMarker[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function isCanonicalPart(part: string): boolean {
  if (!part || /[!\\\0]/.test(part)) return false
  if (posix.normalize(part) !== part) return false
  return part
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 && segment !== "." && segment !== ".." && segment !== "node_modules",
    )
}

function parseTemplatePin(item: unknown, family: string): ScriptTemplatePin {
  assert.ok(
    isRecord(item) && Object.keys(item).length === 3,
    `${family}: invalid scriptTemplates entry ${JSON.stringify(item)}`,
  )
  const { path, sha256, substitutions } = item
  assert.ok(
    typeof path === "string" && SCRIPT_FILE_PATTERN.test(path),
    `${family}: invalid scriptTemplates path ${String(path)}`,
  )
  const parts = path.split(ARCHIVE_QUALIFIER)
  assert.ok(
    (parts.length === 1 || parts.length === 2) && parts.every(isCanonicalPart),
    `${family}: non-canonical scriptTemplates path "${path}"`,
  )
  assert.ok(
    typeof sha256 === "string" && SHA256_HEX.test(sha256),
    `${family}: invalid scriptTemplates sha256 for "${path}"`,
  )
  assert.ok(
    Array.isArray(substitutions) && substitutions.length > 0,
    `${family}: scriptTemplates "${path}" must declare at least one substitution`,
  )
  const placeholders: string[] = []
  for (const sub of substitutions) {
    assert.ok(
      isRecord(sub) &&
        Object.keys(sub).length === 2 &&
        typeof sub.placeholder === "string" &&
        TEMPLATE_PLACEHOLDER.test(sub.placeholder) &&
        sub.replacement === TEMPLATE_REPLACEMENT,
      `${family}: invalid substitution in scriptTemplates "${path}": ${JSON.stringify(sub)}`,
    )
    placeholders.push(sub.placeholder)
  }
  assert.equal(
    new Set(placeholders).size,
    placeholders.length,
    `${family}: duplicate placeholder in script template ${path}`,
  )
  return { path, sha256, placeholders }
}

/** Read and validate `scriptTemplates` pins from `package-artifacts.json` under `recipeRoot`. */
export function readScriptTemplatePins(
  recipeRoot: string,
  declaredFiles: readonly string[],
  family: string,
  flatPublicArchiveMode = false,
): readonly ScriptTemplatePin[] {
  const recipePath = resolve(recipeRoot, "package-artifacts.json")
  if (!existsSync(recipePath)) return []
  const parsed: unknown = JSON.parse(readFileSync(recipePath, "utf8"))
  if (!isRecord(parsed) || parsed.scriptTemplates === undefined) return []
  assert.ok(Array.isArray(parsed.scriptTemplates), `${family}: scriptTemplates must be a list`)
  const seenPaths = new Set<string>()
  const pins: ScriptTemplatePin[] = []
  for (const item of parsed.scriptTemplates) {
    const rawPin = parseTemplatePin(item, family)
    let normalizedPath = rawPin.path
    if (rawPin.path.includes(ARCHIVE_QUALIFIER)) {
      const [archiveRel, memberRel] = rawPin.path.split(ARCHIVE_QUALIFIER) as [string, string]
      const flatArchive = basename(archiveRel)
      if (
        flatPublicArchiveMode &&
        !declaredFiles.includes(archiveRel) &&
        declaredFiles.includes(flatArchive)
      ) {
        normalizedPath = `${flatArchive}${ARCHIVE_QUALIFIER}${memberRel}`
      } else {
        assert.ok(
          declaredFiles.includes(archiveRel),
          `${family}: scriptTemplates archive "${archiveRel}" is not declared in files`,
        )
      }
    }
    assert.ok(
      !seenPaths.has(normalizedPath),
      `${family}: duplicate script template ${normalizedPath}`,
    )
    seenPaths.add(normalizedPath)
    pins.push({ path: normalizedPath, sha256: rawPin.sha256, placeholders: rawPin.placeholders })
  }
  return pins
}

function assertValidJavaScriptSyntax(path: string, text: string): void {
  try {
    if (typeof Bun !== "undefined") {
      const transpiler = new Bun.Transpiler({ loader: "js" })
      transpiler.transformSync(text)
      return
    }
    new Script(text, { filename: path })
  } catch (error) {
    throw new Error(
      `${path} does not parse, so its license comments cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

function skipQuotedLiteral(text: string, start: number, quote: string): number {
  let index = start + 1
  while (index < text.length) {
    const ch = text[index]!
    if (ch === "\\") {
      index += 2
      continue
    }
    if (ch === quote) return index + 1
    index += 1
  }
  return text.length
}

function scanJsComments(text: string): string[] {
  const comments: string[] = []
  let index = 0
  while (index < text.length) {
    const ch = text[index]!
    const next = text[index + 1]
    if (ch === "'" || ch === '"' || ch === "`") {
      index = skipQuotedLiteral(text, index, ch)
      continue
    }
    if (ch === "/" && next === "/") {
      const end = text.indexOf("\n", index + 2)
      const sliceEnd = end === -1 ? text.length : end
      comments.push(text.slice(index + 2, sliceEnd))
      index = sliceEnd
      continue
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2)
      const sliceEnd = end === -1 ? text.length : end
      comments.push(text.slice(index + 2, sliceEnd))
      index = end === -1 ? text.length : end + 2
      continue
    }
    index += 1
  }
  return comments
}

function extractSpdxMarkersFromComments(
  path: string,
  comments: readonly string[],
): EmbeddedLicenseMarker[] {
  const markers: EmbeddedLicenseMarker[] = []
  for (const comment of comments) {
    for (const match of comment.matchAll(SPDX_TAG_PATTERN)) {
      const value = match[1]!.trim()
      assert.ok(value.length > 0, `${path} declares an empty SPDX-License-Identifier`)
      const evaluation = evaluateSpdxExpression(value, LICENSE_POLICY.COPYLEFT_OPT_IN, path)
      markers.push({ path, expression: evaluation.effectiveSpdx })
    }
    for (const match of comment.matchAll(LICENSE_TAG_PATTERN)) {
      const candidate = match[1]!.trim()
      if (!candidate) continue
      try {
        const evaluation = evaluateSpdxExpression(candidate, LICENSE_POLICY.COPYLEFT_OPT_IN, path)
        markers.push({ path, expression: evaluation.effectiveSpdx })
      } catch {
        // Non-SPDX prose notice like "@license React v17" is ignored, matching upstream convention.
      }
    }
  }
  return markers
}

function verifySingleScriptTemplate(
  pin: ScriptTemplatePin,
  bytes: Uint8Array,
): VerifiedScriptTemplate {
  const actualSha = sha256Hex(bytes)
  assert.equal(
    actualSha,
    pin.sha256,
    `${pin.path} is pinned as a script template at sha256 ${pin.sha256}, but its bytes have sha256 ${actualSha}`,
  )
  const text = Buffer.from(bytes).toString("utf8")
  for (const placeholder of pin.placeholders) {
    assert.ok(text.includes(placeholder), `${pin.path} has no template placeholder ${placeholder}`)
  }
  const fill = (replacement: string) =>
    pin.placeholders.reduce(
      (current, placeholder) => current.replaceAll(placeholder, replacement),
      text,
    )
  const filledNull = fill(TEMPLATE_REPLACEMENT)
  const filledProbe = fill(TEMPLATE_PROBE)
  assertValidJavaScriptSyntax(pin.path, filledNull)
  assertValidJavaScriptSyntax(pin.path, filledProbe)
  const commentsNull = scanJsComments(filledNull)
  const commentsProbe = scanJsComments(filledProbe)
  assert.deepEqual(
    commentsProbe,
    commentsNull,
    `${pin.path} has a template placeholder inside a comment`,
  )
  return {
    path: pin.path,
    sha256: actualSha,
    bytes: bytes.byteLength,
    markers: extractSpdxMarkersFromComments(pin.path, commentsNull),
  }
}

function readUnarchivedScriptBytes(packageRoot: string, relPath: string): Uint8Array {
  const resolvedRoot = resolve(packageRoot)
  const fullPath = resolve(resolvedRoot, relPath)
  assert.ok(fullPath.startsWith(resolvedRoot + sep), `Script template escapes root: ${relPath}`)
  assertNoSymlinkPath(fullPath, resolvedRoot)
  const stat = lstatSync(fullPath)
  assert.ok(stat.isFile(), `Script template must be a regular file: ${relPath}`)
  return readFileSync(fullPath)
}

/**
 * Verify all declared `scriptTemplates` pins and scan shipped JS/TS archive members for
 * embedded SPDX license markers. Rejects digest drift, missing members, missing placeholders,
 * placeholders inside comments, and unparseable shipped scripts.
 */
export function verifyAdmittedScriptTemplates(options: {
  readonly packageRoot: string
  readonly recipeRoot?: string
  readonly declaredFiles: readonly string[]
  readonly family: string
  readonly archiveMembersByArchive?: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>
}): {
  readonly verifiedTemplates: readonly VerifiedScriptTemplate[]
  readonly embeddedLicenseMarkers: readonly EmbeddedLicenseMarker[]
} {
  const pinRoot = options.recipeRoot ?? options.packageRoot
  const flatPublicArchiveMode =
    options.recipeRoot !== undefined && resolve(options.recipeRoot) !== resolve(options.packageRoot)
  const pins = readScriptTemplatePins(
    pinRoot,
    options.declaredFiles,
    options.family,
    flatPublicArchiveMode,
  )
  const pinByPath = new Map(pins.map((pin) => [pin.path, pin]))
  const verifiedTemplates: VerifiedScriptTemplate[] = []
  const embeddedLicenseMarkers: EmbeddedLicenseMarker[] = []
  const seenArchivePaths = new Set<string>()

  for (const [archiveRel, members] of options.archiveMembersByArchive ?? []) {
    for (const [memberPath, memberBytes] of members) {
      if (!SCRIPT_FILE_PATTERN.test(memberPath)) continue
      const fullLogicalPath = `${archiveRel}${ARCHIVE_QUALIFIER}${memberPath}`
      const pin = pinByPath.get(fullLogicalPath)
      if (pin) {
        seenArchivePaths.add(fullLogicalPath)
        const verified = verifySingleScriptTemplate(pin, memberBytes)
        verifiedTemplates.push(verified)
        embeddedLicenseMarkers.push(...verified.markers)
        continue
      }
      const text = Buffer.from(memberBytes).toString("utf8")
      assertValidJavaScriptSyntax(fullLogicalPath, text)
      embeddedLicenseMarkers.push(
        ...extractSpdxMarkersFromComments(fullLogicalPath, scanJsComments(text)),
      )
    }
  }

  for (const pin of pins) {
    if (seenArchivePaths.has(pin.path)) continue
    assert.ok(
      !pin.path.includes(ARCHIVE_QUALIFIER),
      `Pinned script template not found in admitted archive: ${pin.path}`,
    )
    const bytes = readUnarchivedScriptBytes(options.packageRoot, pin.path)
    const verified = verifySingleScriptTemplate(pin, bytes)
    verifiedTemplates.push(verified)
    embeddedLicenseMarkers.push(...verified.markers)
  }

  return { verifiedTemplates, embeddedLicenseMarkers }
}
