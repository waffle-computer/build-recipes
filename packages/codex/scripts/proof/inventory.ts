import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  evaluateSpdxExpression,
  assertGpl2OnlyCompatible,
  combineComponentLicenses,
  type SpdxEvaluation,
  LICENSE_POLICY,
  parseSpdxExpression,
} from "../../../../tools/program-spdx.ts"
import { checkDigest } from "./digest.ts"
import { root, prepareSources } from "../source.ts"
import { LOCK, PROGRAM, REPO } from "./graph.ts"
import { checkLockedPackages, lockedPackages } from "./locked.ts"

export const LICENSES = join(root, "licenses")
const SHARED = join(REPO, "tools/licenses")
const STANDARD = "standard"
const CDLA = "CDLA-Permissive-2.0"
const ROOT_DATA = new Set(["webpki-root-certs@1.0.10", "webpki-roots@1.0.10"])

export interface Text {
  file?: string
  shared?: string
  standard?: string
  sourcePath?: string
  archivePath?: string
  sourceSha256?: string
  sha256: string
  url?: string
}

interface Component {
  declaredSpdx: string
  selected?: string
  licenseTexts: Text[]
  declaration?: Text
  publicationRevision?: string
  matchesRevision?: { commit: string; files: Record<string, string> }
  gitRevision?: string
  archiveSha256?: string
  via?: string
  version?: string
}

interface Program {
  target: string[]
  buildOnly: string[]
  featuresSha256: string
  allFeaturesSha256: string
}

interface Inventory {
  cargoLockSha256: string
  sourceLockSha256: string
  sdkLockSha256: string
  outsideGraphs: string[]
  programs: Record<string, Program>
  crates: Record<string, Component>
  native: Record<string, Component>
  buildOnly: Record<string, string>
  notices: Text[]
  bundled: Text[]
  gitChecksums: Record<string, string>
}

export const inventory: Inventory = JSON.parse(
  readFileSync(join(LICENSES, "inventory.json"), "utf8"),
)

function checkText(text: Text) {
  if (text.file) return checkDigest(join(LICENSES, text.file), text.sha256)
  if (text.shared) return checkDigest(join(SHARED, text.shared), text.sha256)
  if (text.standard) return checkDigest(join(SHARED, STANDARD, text.standard + ".txt"), text.sha256)
  assert.ok(text.sourcePath, "Missing source-relative license path")
  assert.match(text.sha256, /^[a-f0-9]{64}$/)
}

function checkComponent(id: string, item: Component, blocked: string[]) {
  assert.ok(item.licenseTexts.length, `No license text for ${id}`)
  for (const text of item.licenseTexts) checkText(text)
  if (item.declaration) checkText(item.declaration)
  if (item.matchesRevision) {
    assert.equal(item.publicationRevision, undefined, id)
    assert.ok(item.matchesRevision.files["Cargo.toml.orig"], id)
  }
  // Preserve the source's actual declaration even when release policy cannot admit it.
  parseSpdxExpression(item.declaredSpdx)
  // Two archives ship a full text only for a less preferred alternative.
  if (item.selected) assert.ok(item.declaredSpdx.split(" OR ").includes(item.selected), id)
  try {
    const evaluation = evaluateSpdxExpression(
      item.selected ?? item.declaredSpdx,
      LICENSE_POLICY.COPYLEFT_OPT_IN,
      id,
    )
    for (const { standard } of item.licenseTexts) {
      if (standard) assert.deepEqual(evaluation.selectedBranches, [standard], id)
    }
    return evaluation
  } catch (error) {
    if (!ROOT_DATA.has(id) || item.declaredSpdx !== CDLA || item.selected) throw error
    blocked.push(id + " " + CDLA)
  }
}

export function requireEntries(ids: Iterable<string>, table: Record<string, unknown>) {
  for (const id of ids) assert.ok(Object.hasOwn(table, id), `Missing license entry for ${id}`)
}

function checkProgram(name: string, choices: Map<string, SpdxEvaluation>) {
  const target = new Set(inventory.programs[name].target)
  for (const [library, { via }] of Object.entries(inventory.native)) {
    if (!via || target.has(via)) target.add(library)
  }
  const admitted = Array.from(target).filter((id) => choices.has(id))
  const components = admitted.map((id) => ({ name: id, ...choices.get(id)! }))
  assertGpl2OnlyCompatible(components, name)
  if (components.length === target.size)
    console.log(name + " " + combineComponentLicenses(components).effectiveSpdx)
}

export function checkInventory(workspace: string) {
  checkDigest(join(workspace, LOCK), inventory.cargoLockSha256)
  checkDigest(join(root, "sources.lock.json"), inventory.sourceLockSha256)
  checkDigest(join(REPO, "waffle-sdk.lock.json"), inventory.sdkLockSha256)
  const programs = Object.values(PROGRAM).map((name) => inventory.programs[name])
  const target = new Set(programs.flatMap((p) => p.target))
  const build = new Set(programs.flatMap((p) => p.buildOnly)).difference(target)
  const locked = lockedPackages(workspace)
  checkLockedPackages(locked, inventory.outsideGraphs, target.union(build))
  requireEntries(target, inventory.crates)
  assert.deepEqual(new Set(Object.keys(inventory.crates)), target)
  assert.deepEqual(new Set(Object.keys(inventory.buildOnly)), build)
  const blocked: string[] = []
  const choices = new Map<string, SpdxEvaluation>()
  for (const [id, item] of Object.entries(inventory.crates).concat(
    Object.entries(inventory.native),
  )) {
    if (item.via) assert.ok(target.has(item.via), id)
    const choice = checkComponent(id, item, blocked)
    if (choice) choices.set(id, choice)
  }
  for (const [id, license] of Object.entries(inventory.buildOnly))
    evaluateSpdxExpression(license, LICENSE_POLICY.COPYLEFT_OPT_IN, id)
  for (const name of Object.values(PROGRAM)) checkProgram(name, choices)
  for (const text of inventory.bundled.concat(inventory.notices)) checkText(text)
  return blocked
}

if (import.meta.main) {
  const { workspace } = await prepareSources()
  const blocked = checkInventory(workspace)
  assert.equal(blocked.length, 0, "Release policy does not admit " + blocked.join(", "))
}
