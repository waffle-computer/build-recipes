import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, posix, resolve, sep } from "node:path";
import { parseSync } from "oxc-parser";
import { evaluateSpdxExpression, LICENSE_POLICY } from "./program-spdx.ts";
import { assertNoSymlinkPath } from "./runtime-bootstrap.ts";

const SCRIPT_FILE_PATTERN = /\.[cm]?[jt]sx?$/;
const COMMONJS_FILE_PATTERN = /\.c[jt]s$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const TEMPLATE_PLACEHOLDER = /^\{\{[A-Z][A-Z0-9_]*\}\}$/;
const TEMPLATE_REPLACEMENT = "null";
const TEMPLATE_PROBE = "undefined";
const ARCHIVE_QUALIFIER = "!/";
const SPDX_TAG_PATTERN = /SPDX-License-Identifier:[ \t]*([^\r\n*]*)/g;
const LICENSE_TAG_PATTERN = /@license\b[ \t]*([^\r\n*]*)/g;

export interface ScriptTemplatePin {
  readonly path: string;
  readonly sha256: string;
  readonly placeholders: readonly string[];
}

export interface EmbeddedLicenseMarker {
  readonly path: string;
  readonly expression: string;
}

export interface VerifiedScriptTemplate {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly markers: readonly EmbeddedLicenseMarker[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isCanonicalPart(part: string): boolean {
  if (!part || /[!\\\0]/.test(part)) return false;
  if (posix.normalize(part) !== part) return false;
  return part
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 && segment !== "." && segment !== ".." && segment !== "node_modules",
    );
}

function parseTemplatePin(item: unknown, family: string): ScriptTemplatePin {
  assert.ok(
    isRecord(item) && Object.keys(item).length === 3,
    `${family}: invalid scriptTemplates entry ${JSON.stringify(item)}`,
  );
  const { path, sha256, substitutions } = item;
  assert.ok(
    typeof path === "string" && SCRIPT_FILE_PATTERN.test(path),
    `${family}: invalid scriptTemplates path ${String(path)}`,
  );
  const parts = path.split(ARCHIVE_QUALIFIER);
  assert.ok(
    (parts.length === 1 || parts.length === 2) && parts.every(isCanonicalPart),
    `${family}: non-canonical scriptTemplates path "${path}"`,
  );
  assert.ok(
    typeof sha256 === "string" && SHA256_HEX.test(sha256),
    `${family}: invalid scriptTemplates sha256 for "${path}"`,
  );
  assert.ok(
    Array.isArray(substitutions) && substitutions.length > 0,
    `${family}: scriptTemplates "${path}" must declare at least one substitution`,
  );
  const placeholders: string[] = [];
  for (const sub of substitutions) {
    assert.ok(
      isRecord(sub) &&
        Object.keys(sub).length === 2 &&
        typeof sub.placeholder === "string" &&
        TEMPLATE_PLACEHOLDER.test(sub.placeholder) &&
        sub.replacement === TEMPLATE_REPLACEMENT,
      `${family}: invalid substitution in scriptTemplates "${path}": ${JSON.stringify(sub)}`,
    );
    placeholders.push(sub.placeholder);
  }
  assert.equal(
    new Set(placeholders).size,
    placeholders.length,
    `${family}: duplicate placeholder in script template ${path}`,
  );
  return { path, sha256, placeholders };
}

function normalizeTemplatePinPath(
  rawPath: string,
  declaredFiles: readonly string[],
  family: string,
  flatPublicArchiveMode: boolean,
): string {
  if (!rawPath.includes(ARCHIVE_QUALIFIER)) return rawPath;
  const [archiveRel, memberRel] = rawPath.split(ARCHIVE_QUALIFIER) as [string, string];
  const flatArchive = basename(archiveRel);
  if (
    flatPublicArchiveMode &&
    !declaredFiles.includes(archiveRel) &&
    declaredFiles.includes(flatArchive)
  ) {
    return `${flatArchive}${ARCHIVE_QUALIFIER}${memberRel}`;
  }
  assert.ok(
    declaredFiles.includes(archiveRel),
    `${family}: scriptTemplates archive "${archiveRel}" is not declared in files`,
  );
  return rawPath;
}

/** Read and validate `scriptTemplates` pins from `package-artifacts.json` under `recipeRoot`. */
export function readScriptTemplatePins(
  recipeRoot: string,
  declaredFiles: readonly string[],
  family: string,
  flatPublicArchiveMode = false,
): readonly ScriptTemplatePin[] {
  const recipePath = resolve(recipeRoot, "package-artifacts.json");
  if (!existsSync(recipePath)) return [];
  const parsed: unknown = JSON.parse(readFileSync(recipePath, "utf8"));
  if (!isRecord(parsed) || parsed.scriptTemplates === undefined) return [];
  assert.ok(Array.isArray(parsed.scriptTemplates), `${family}: scriptTemplates must be a list`);
  const seenPaths = new Set<string>();
  const pins: ScriptTemplatePin[] = [];
  for (const item of parsed.scriptTemplates) {
    const rawPin = parseTemplatePin(item, family);
    const normalizedPath = normalizeTemplatePinPath(
      rawPin.path,
      declaredFiles,
      family,
      flatPublicArchiveMode,
    );
    assert.ok(
      !seenPaths.has(normalizedPath),
      `${family}: duplicate script template ${normalizedPath}`,
    );
    seenPaths.add(normalizedPath);
    pins.push({ path: normalizedPath, sha256: rawPin.sha256, placeholders: rawPin.placeholders });
  }
  return pins;
}

/**
 * Parse a JS/TS script using `oxc-parser` and return parser-extracted comment bodies,
 * including comments nested inside template literal expressions. Rejects unparseable scripts.
 */
function parseScriptComments(path: string, text: string): string[] {
  const logicalFilename = path.includes(ARCHIVE_QUALIFIER)
    ? basename(path.split(ARCHIVE_QUALIFIER)[1]!)
    : basename(path);
  const sourceType = COMMONJS_FILE_PATTERN.test(logicalFilename) ? "commonjs" : "module";
  const parsed = parseSync(logicalFilename, text, { sourceType });
  const error = parsed.errors.find((item) => item.severity === "Error");
  if (error) {
    throw new Error(
      `${path} does not parse, so its license comments cannot be read: ${error.message}`,
    );
  }
  return parsed.comments.map((comment) => comment.value);
}

function extractSpdxMarkersFromSingleComment(
  path: string,
  comment: string,
  markers: EmbeddedLicenseMarker[],
): void {
  for (const match of comment.matchAll(SPDX_TAG_PATTERN)) {
    const value = match[1]!.trim();
    assert.ok(value.length > 0, `${path} declares an empty SPDX-License-Identifier`);
    const evaluation = evaluateSpdxExpression(value, LICENSE_POLICY.COPYLEFT_OPT_IN, path);
    markers.push({ path, expression: evaluation.effectiveSpdx });
  }
  for (const match of comment.matchAll(LICENSE_TAG_PATTERN)) {
    const candidate = match[1]!.trim();
    if (!candidate) continue;
    try {
      const evaluation = evaluateSpdxExpression(candidate, LICENSE_POLICY.COPYLEFT_OPT_IN, path);
      markers.push({ path, expression: evaluation.effectiveSpdx });
    } catch {
      // Non-SPDX prose notice like "@license React v17" is ignored, matching upstream convention.
    }
  }
}

function extractSpdxMarkersFromComments(
  path: string,
  comments: readonly string[],
): EmbeddedLicenseMarker[] {
  const markers: EmbeddedLicenseMarker[] = [];
  for (const comment of comments) {
    extractSpdxMarkersFromSingleComment(path, comment, markers);
  }
  return markers;
}

function verifySingleScriptTemplate(
  pin: ScriptTemplatePin,
  bytes: Uint8Array,
): VerifiedScriptTemplate {
  const actualSha = sha256Hex(bytes);
  assert.equal(
    actualSha,
    pin.sha256,
    `${pin.path} is pinned as a script template at sha256 ${pin.sha256}, but its bytes have sha256 ${actualSha}`,
  );
  const text = Buffer.from(bytes).toString("utf8");
  for (const placeholder of pin.placeholders) {
    assert.ok(text.includes(placeholder), `${pin.path} has no template placeholder ${placeholder}`);
  }
  const fill = (replacement: string) =>
    pin.placeholders.reduce(
      (current, placeholder) => current.replaceAll(placeholder, replacement),
      text,
    );
  const commentsNull = parseScriptComments(pin.path, fill(TEMPLATE_REPLACEMENT));
  const commentsProbe = parseScriptComments(pin.path, fill(TEMPLATE_PROBE));
  assert.deepEqual(
    commentsProbe,
    commentsNull,
    `${pin.path} has a template placeholder inside a comment`,
  );
  return {
    path: pin.path,
    sha256: actualSha,
    bytes: bytes.byteLength,
    markers: extractSpdxMarkersFromComments(pin.path, commentsNull),
  };
}

function readUnarchivedScriptBytes(packageRoot: string, relPath: string): Uint8Array {
  const resolvedRoot = resolve(packageRoot);
  const fullPath = resolve(resolvedRoot, relPath);
  assert.ok(fullPath.startsWith(resolvedRoot + sep), `Script template escapes root: ${relPath}`);
  assertNoSymlinkPath(fullPath, resolvedRoot);
  const stat = lstatSync(fullPath);
  assert.ok(stat.isFile(), `Script template must be a regular file: ${relPath}`);
  return readFileSync(fullPath);
}

function inspectArchiveMemberScript(
  fullLogicalPath: string,
  memberBytes: Uint8Array,
  pinByPath: ReadonlyMap<string, ScriptTemplatePin>,
  state: {
    readonly seenArchivePaths: Set<string>;
    readonly verifiedTemplates: VerifiedScriptTemplate[];
    readonly embeddedLicenseMarkers: EmbeddedLicenseMarker[];
  },
): void {
  const pin = pinByPath.get(fullLogicalPath);
  if (pin) {
    state.seenArchivePaths.add(fullLogicalPath);
    const verified = verifySingleScriptTemplate(pin, memberBytes);
    state.verifiedTemplates.push(verified);
    state.embeddedLicenseMarkers.push(...verified.markers);
    return;
  }
  const text = Buffer.from(memberBytes).toString("utf8");
  const comments = parseScriptComments(fullLogicalPath, text);
  state.embeddedLicenseMarkers.push(...extractSpdxMarkersFromComments(fullLogicalPath, comments));
}

function inspectArchiveScripts(
  archiveRel: string,
  members: ReadonlyMap<string, Uint8Array>,
  pinByPath: ReadonlyMap<string, ScriptTemplatePin>,
  state: {
    readonly seenArchivePaths: Set<string>;
    readonly verifiedTemplates: VerifiedScriptTemplate[];
    readonly embeddedLicenseMarkers: EmbeddedLicenseMarker[];
  },
): void {
  for (const [memberPath, memberBytes] of members) {
    if (!SCRIPT_FILE_PATTERN.test(memberPath)) continue;
    const fullLogicalPath = `${archiveRel}${ARCHIVE_QUALIFIER}${memberPath}`;
    inspectArchiveMemberScript(fullLogicalPath, memberBytes, pinByPath, state);
  }
}

/**
 * Verify all declared `scriptTemplates` pins and scan shipped JS/TS archive members for
 * embedded SPDX license markers. Rejects digest drift, missing members, missing placeholders,
 * placeholders inside comments, and unparseable shipped scripts.
 */
export function verifyAdmittedScriptTemplates(options: {
  readonly packageRoot: string;
  readonly recipeRoot?: string;
  readonly declaredFiles: readonly string[];
  readonly family: string;
  readonly archiveMembersByArchive?: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
}): {
  readonly verifiedTemplates: readonly VerifiedScriptTemplate[];
  readonly embeddedLicenseMarkers: readonly EmbeddedLicenseMarker[];
} {
  const pinRoot = options.recipeRoot ?? options.packageRoot;
  const flatPublicArchiveMode =
    options.recipeRoot !== undefined &&
    resolve(options.recipeRoot) !== resolve(options.packageRoot);
  const pins = readScriptTemplatePins(
    pinRoot,
    options.declaredFiles,
    options.family,
    flatPublicArchiveMode,
  );
  const pinByPath = new Map(pins.map((pin) => [pin.path, pin]));
  const state = {
    seenArchivePaths: new Set<string>(),
    verifiedTemplates: [] as VerifiedScriptTemplate[],
    embeddedLicenseMarkers: [] as EmbeddedLicenseMarker[],
  };

  for (const [archiveRel, members] of options.archiveMembersByArchive ?? []) {
    inspectArchiveScripts(archiveRel, members, pinByPath, state);
  }

  for (const pin of pins) {
    if (state.seenArchivePaths.has(pin.path)) continue;
    assert.ok(
      !pin.path.includes(ARCHIVE_QUALIFIER),
      `Pinned script template not found in admitted archive: ${pin.path}`,
    );
    const bytes = readUnarchivedScriptBytes(options.packageRoot, pin.path);
    const verified = verifySingleScriptTemplate(pin, bytes);
    state.verifiedTemplates.push(verified);
    state.embeddedLicenseMarkers.push(...verified.markers);
  }

  return {
    verifiedTemplates: state.verifiedTemplates,
    embeddedLicenseMarkers: state.embeddedLicenseMarkers,
  };
}
