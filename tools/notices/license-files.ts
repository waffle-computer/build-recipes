import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isLicenseFile } from "./compiled-notices.ts";
import { assertNonEmptyString, assertPlainObject } from "../json-strict.ts";
import type { NoticeSection } from "./source-notices.ts";

/**
 * What a package does with each license file that covers its compiled files. No compiler opens
 * these, so the file list of a build says nothing about them.
 */
export interface LicenseFiles {
  /** Copied whole into the compiled notices. */
  readonly included: readonly string[];
  /** Files the package ships anyway, by upstream path. The two must be identical. */
  readonly shipped: Readonly<Record<string, string>>;
  /** Files that do not apply, by upstream path, with the reason. */
  readonly excluded: Readonly<Record<string, string>>;
}

export const NO_LICENSE_FILES: LicenseFiles = { included: [], shipped: {}, excluded: {} };

export function parseTextByPath(value: unknown, label: string): Record<string, string> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), label);
  return Object.fromEntries(
    Object.entries(value).map(([path, text]) => [path, assertNonEmptyString(text, label)]),
  );
}

export function parseLicenseFiles(value: unknown, label: string): LicenseFiles {
  const record = assertPlainObject(value, label, ["included", "shipped", "excluded"]);
  const { included } = record;
  assert.ok(Array.isArray(included), `${label}.included must be an array`);
  return {
    included: included.map((path) => assertNonEmptyString(path, `${label}.included`)),
    shipped: parseTextByPath(record.shipped, `${label}.shipped`),
    excluded: parseTextByPath(record.excluded, `${label}.excluded`),
  };
}

function listedPaths({ included, shipped, excluded }: LicenseFiles): string[] {
  return included.concat(Object.keys(shipped), Object.keys(excluded));
}

function licenseFilesIn(root: string, directory: string): string[] {
  return readdirSync(join(root, directory))
    .filter(isLicenseFile)
    .map((name) => join(directory, name))
    .filter((path) => statSync(join(root, path)).isFile());
}

/** License files next to any of `files` or in a directory above them, as paths inside `root`. */
export function licenseFilesCovering(root: string, files: readonly string[]): string[] {
  const directories = new Set<string>(["."]);
  for (const file of files) {
    let directory = dirname(file);
    while (!directories.has(directory)) {
      directories.add(directory);
      directory = dirname(directory);
    }
  }
  const licenses = Array.from(directories).flatMap((directory) => licenseFilesIn(root, directory));
  licenses.sort();
  return licenses;
}

/** Keep what `previous` says about files that still apply, and include every new one. */
export function updateLicenseFiles(
  previous: LicenseFiles,
  covering: readonly string[],
): LicenseFiles {
  const applies = new Set(covering);
  const keep = (texts: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(texts).filter(([path]) => applies.has(path)));
  const shipped = keep(previous.shipped);
  const excluded = keep(previous.excluded);
  const elsewhere = new Set(Object.keys(shipped).concat(Object.keys(excluded)));
  return { included: covering.filter((path) => !elsewhere.has(path)), shipped, excluded };
}

/**
 * Fail unless every license file covering `files` is listed once, and each shipped copy in
 * `packageDirectory` is still the upstream text.
 */
export function verifyLicenseFiles(
  name: string,
  source: { readonly root: string; readonly files: readonly string[] },
  licenses: LicenseFiles,
  packageDirectory: string,
): void {
  assert.deepEqual(
    listedPaths(licenses).toSorted(),
    licenseFilesCovering(source.root, source.files),
    `The license files covering the compiled files of ${name} are not the listed ones`,
  );
  for (const [path, copy] of Object.entries(licenses.shipped)) {
    const upstream = readFileSync(join(source.root, path));
    const shipped = readFileSync(join(packageDirectory, copy));
    assert.ok(upstream.equals(shipped), `${copy} is not the ${path} of ${name}`);
  }
}

export function licenseFileSections(
  name: string,
  root: string,
  { included }: LicenseFiles,
): NoticeSection[] {
  return included.map((path) => ({
    heading: `${name} / ${path}`,
    body: readFileSync(join(root, path), "utf8"),
  }));
}
