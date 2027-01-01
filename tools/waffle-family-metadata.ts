import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readCommittedSdkLock } from "./runtime-bootstrap.ts";

export type FamilyPackageManifest = {
  readonly name: string;
  readonly private: true;
  readonly waffleHostInterface: number;
  readonly license?: string;
};

function readManifestRecord(path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${path}: expected object`,
  );
  return value as Record<string, unknown>;
}

export function assertFamilyRecipeManifest(
  manifest: Record<string, unknown>,
  label: string,
  expectedHostInterface: number,
): FamilyPackageManifest {
  assert.equal(manifest.private, true, `${label}: recipe package must be private`);
  assert.ok(
    typeof manifest.name === "string" && manifest.name.length > 0,
    `${label}: missing package name`,
  );
  assert.equal(
    manifest.waffleHostInterface,
    expectedHostInterface,
    `${label}: waffleHostInterface (${String(manifest.waffleHostInterface)}) !== locked ${expectedHostInterface}`,
  );
  assert.equal(
    manifest.exports,
    undefined,
    `${label}: recipe packages must not declare npm exports`,
  );
  return manifest as unknown as FamilyPackageManifest;
}

export function assertAllFamilyRecipeMetadata(repoRoot: string): number {
  const lock = readCommittedSdkLock(repoRoot);
  const expectedHost = lock.runtime.waffleHostInterface;
  const packagesDir = resolve(repoRoot, "packages");
  if (!existsSync(packagesDir)) return expectedHost;
  for (const directory of readdirSync(packagesDir).toSorted()) {
    const manifestPath = resolve(packagesDir, directory, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = readManifestRecord(manifestPath);
    if (!("waffleHostInterface" in manifest)) continue;
    assertFamilyRecipeManifest(manifest, `packages/${directory}/package.json`, expectedHost);
  }
  return expectedHost;
}
