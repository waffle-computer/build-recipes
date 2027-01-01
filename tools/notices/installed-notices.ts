import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { evaluateSpdxExpression, LICENSE_POLICY } from "../program-spdx.ts";
import { noticeSections, type FileNotice } from "./compiled-notices.ts";
import { sourceFileNotices, type UnshippedNotices } from "./input-notices.ts";
import { librarySources, type LibraryBuild } from "./library-sources.ts";
import { licenseFilesCovering } from "./license-files.ts";
import { formatNoticeSections, type NoticeSection } from "./source-notices.ts";

/** Code that decides what an installed notices file says, relative to this directory. */
export const NOTICE_TOOL_FILES: readonly string[] = [
  "../json-strict.ts",
  "../program-spdx.ts",
  "compiled-notices.ts",
  "input-notices.ts",
  "installed-notices.ts",
  "library-sources.ts",
  "license-files.ts",
  "ninja-sources.ts",
  "printed-notices.ts",
  "source-notices.ts",
];

/** Where a library installs its notices: `<prefix>/share/licenses/<library>/NOTICES.txt`. */
export function libraryNoticesPath(prefixDir: string, library: string): string {
  return join(prefixDir, "share/licenses", library, "NOTICES.txt");
}

export function installLibraryNotices(
  prefixDir: string,
  library: string,
  sections: readonly NoticeSection[],
): void {
  assert.ok(sections.length > 0, `${library} has no notices to install`);
  const path = libraryNoticesPath(prefixDir, library);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, formatNoticeSections(sections));
}

/** A whole license file that applies to a library: the recipe package's own, or the runtime's. */
export function licenseFileSection(name: string, path: string): NoticeSection {
  return { heading: `${name} / ${basename(path)}`, body: readFileSync(path, "utf8") };
}

export interface PinnedLicense {
  readonly path: string;
  readonly sha256: string;
}

/** The license of code an upstream ported from another project without its notice. */
export interface PortedLicense extends PinnedLicense {
  /** The file with the ported code, inside the upstream's tree. `path` is inside the package. */
  readonly covers: string;
  readonly url: string;
  /** A sentence the license asks to see beside the program. */
  readonly statement?: string;
}

/** One upstream of a library, as its package's lock describes it. */
export interface LibraryUpstream {
  readonly name: string;
  /** Where its tree is inside the library's source directory, when it is not all of it. */
  readonly directory?: string;
  /** SPDX expression of everything the library takes from this upstream. */
  readonly license: string;
  /** License files to install whole. Paths are inside the upstream's tree. */
  readonly licenseTexts: readonly PinnedLicense[];
  readonly portedLicenses?: readonly PortedLicense[];
  /** License files beside or above compiled files that do not apply, with the reason. */
  readonly excludedLicenses?: Readonly<Record<string, string>>;
  /** Notices in the files its build generates others from that do not ship. */
  readonly unshippedNotices?: UnshippedNotices;
}

/** An upstream's license files, which must be the ones its lock pins. */
function pinnedLicenseSections(
  sourceDir: string,
  { name, directory = "", licenseTexts }: LibraryUpstream,
): NoticeSection[] {
  return licenseTexts.map((license) => ({
    heading: `${name} / ${license.path}`,
    body: pinnedLicenseText(name, join(sourceDir, directory), license),
  }));
}

function pinnedLicenseText(name: string, root: string, { path, sha256 }: PinnedLicense): string {
  const bytes = readFileSync(join(root, path));
  const actual = createHash("sha256").update(bytes).digest("hex");
  assert.equal(actual, sha256, `License text of ${name} changed: ${path}`);
  return bytes.toString("utf8");
}

/** The licenses of ported code, each of which must cover a file the library was built from. */
function portedLicenseSections(
  packageRoot: string,
  files: readonly string[],
  { name, directory = "", portedLicenses = [] }: LibraryUpstream,
): NoticeSection[] {
  return portedLicenses.map((license) => {
    const { covers, statement, url } = license;
    assert.ok(files.includes(join(directory, covers)), `${name} is not built from ${covers}`);
    const text = pinnedLicenseText(name, packageRoot, license);
    const opening = [`Covers code from another project. Source: ${url}`].concat(statement ?? []);
    return { heading: `${name} / ${covers}`, body: opening.concat(text).join("\n\n") };
  });
}

/** Fail unless the locks install or exclude every license file that covers `files`. */
function assertLicenseFilesListed(
  library: string,
  upstreams: readonly LibraryUpstream[],
  covering: readonly string[],
): void {
  const inSource = (paths: (upstream: LibraryUpstream) => readonly string[]) =>
    new Set(
      upstreams.flatMap((upstream) =>
        paths(upstream).map((path) => join(upstream.directory ?? "", path)),
      ),
    );
  const installed = inSource(({ licenseTexts }) => licenseTexts.map(({ path }) => path));
  const excluded = inSource(({ excludedLicenses }) => Object.keys(excludedLicenses ?? {}));
  assert.deepEqual(
    covering.filter((path) => !installed.has(path) && !excluded.has(path)),
    [],
    `The lock of ${library} neither installs nor excludes these license files`,
  );
  assert.deepEqual(
    Array.from(excluded).filter((path) => !covering.includes(path)),
    [],
    `The lock of ${library} excludes license files that cover nothing in it`,
  );
}

function unshippedNotices(upstreams: readonly LibraryUpstream[]): UnshippedNotices {
  return Object.fromEntries(
    upstreams.flatMap(({ directory = "", unshippedNotices: reasons = {} }) =>
      Object.entries(reasons).map(([path, reason]) => [join(directory, path), reason]),
    ),
  );
}

const SPDX_TAG = /SPDX-License-Identifier:[ \t]*([A-Za-z0-9.+() -]*[A-Za-z0-9.+)])/g;

function permittedLicenses(expression: string, context: string): readonly string[] {
  return evaluateSpdxExpression(expression, LICENSE_POLICY.PERMISSIVE, context).selectedBranches;
}

function assertDeclaredLicenses(
  library: string,
  declared: ReadonlySet<string>,
  { path, text }: FileNotice,
): void {
  const context = `${library} / ${path}`;
  const ids = Array.from(text.matchAll(SPDX_TAG)).flatMap(([, expression = ""]) =>
    permittedLicenses(expression, context),
  );
  for (const id of ids) {
    assert.ok(declared.has(id), `${context} is ${id}, which its lock does not declare`);
  }
}

export interface BuiltLibrary extends LibraryBuild {
  readonly name: string;
  readonly upstreams: readonly LibraryUpstream[];
  /** The recipe package, which keeps the texts in `portedLicenses`. */
  readonly packageRoot: string;
}

/**
 * The license files of a library's upstreams, then every distinct notice in the files it was
 * built from and the headers it installs.
 */
export function builtLibraryNotices(library: BuiltLibrary): NoticeSection[] {
  const { name, upstreams, sourceDir, packageRoot } = library;
  const { files, inputs, generated } = librarySources(library);
  assertLicenseFilesListed(name, upstreams, licenseFilesCovering(sourceDir, files.concat(inputs)));
  const declared = new Set(upstreams.flatMap((from) => permittedLicenses(from.license, from.name)));
  const read = { files, inputs };
  const notices = sourceFileNotices(sourceDir, read, unshippedNotices(upstreams)).concat(generated);
  for (const notice of notices) assertDeclaredLicenses(name, declared, notice);
  assert.ok(notices.length > 0, `No notices found in the sources of ${name}`);
  return upstreams
    .flatMap((upstream) =>
      pinnedLicenseSections(sourceDir, upstream).concat(
        portedLicenseSections(packageRoot, files, upstream),
      ),
    )
    .concat(noticeSections(name, notices));
}

/** Digest of the notice code, for the build keys of libraries that install a notices file. */
export function noticeToolDigest(): string {
  const hash = createHash("sha256");
  for (const file of NOTICE_TOOL_FILES) hash.update(readFileSync(join(import.meta.dirname, file)));
  return hash.digest("hex");
}
