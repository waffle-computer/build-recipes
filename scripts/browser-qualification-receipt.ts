import assert from "node:assert/strict"
import { assertNonEmptyString, assertPlainObject } from "../tools/json-strict.ts"
import {
  CANONICAL_FAMILIES,
  type BrowserEngine,
  type CanonicalFamily,
} from "../tools/release-schema.ts"
import { CONSUMER_TRANSPORT, type ConsumerTransport } from "./program-registry-consumer-client.ts"
import {
  assertProbeExpectation,
  ORDINARY_EXIT_KIND,
  PROBE_OUTCOME,
  QUALIFICATION_POLICY_BY_FAMILY,
  type ConsumerProbe,
  type FamilyQualificationPolicy,
  type ProbeExpectation,
} from "./qualification-policy.ts"

export const BROWSER_RECEIPT_SCHEMA = "waffle-browser-qualification/3" as const

const CONSUMER_TRANSPORTS = [CONSUMER_TRANSPORT.RAW, CONSUMER_TRANSPORT.GZIP] as const
const TRANSPORT_ARTIFACT_EXTENSION: Readonly<Record<ConsumerTransport, string>> = {
  [CONSUMER_TRANSPORT.RAW]: ".wasm",
  [CONSUMER_TRANSPORT.GZIP]: ".wasm.gz",
}
const ALLOWED_FETCH_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"])
const FAMILY_CONSUMER_KEYS = ["family", "probe", "programId", "raw", "gzip"] as const
const TRANSPORT_RECEIPT_KEYS = [
  "transport",
  "expectation",
  "exitKind",
  "status",
  "fetchedUrls",
  "failureRejected",
  "failureMessage",
  "httpErrorRejectedAsIntegrity",
  "httpErrorMessage",
  "disposed",
] as const

export interface ConsumerTransportReceipt {
  readonly transport: ConsumerTransport
  readonly expectation: ProbeExpectation
  readonly exitKind: string
  readonly status: number
  readonly fetchedUrls: readonly string[]
  readonly failureRejected: boolean
  readonly failureMessage: string
  readonly httpErrorRejectedAsIntegrity: boolean
  readonly httpErrorMessage: string
  readonly disposed: boolean
}

export interface FamilyConsumerQualificationReceipt {
  readonly family: CanonicalFamily
  readonly probe: string
  readonly programId: string
  readonly raw: ConsumerTransportReceipt
  readonly gzip: ConsumerTransportReceipt
}

export interface RequiredConsumerProbe {
  readonly family: CanonicalFamily
  readonly probe: ConsumerProbe
}

const CANONICAL_FAMILY_SET: ReadonlySet<string> = new Set(CANONICAL_FAMILIES)

export type QualificationPolicyTable = Readonly<Record<CanonicalFamily, FamilyQualificationPolicy>>

/** Every policy probe of the selected families, in family selection then policy order. */
export function requiredConsumerProbes(
  families: readonly CanonicalFamily[],
  policy: QualificationPolicyTable = QUALIFICATION_POLICY_BY_FAMILY,
): RequiredConsumerProbe[] {
  const seen = new Set<CanonicalFamily>()
  const required: RequiredConsumerProbe[] = []
  for (const family of families) {
    if (seen.has(family)) continue
    seen.add(family)
    for (const probe of policy[family].probes) {
      required.push({ family, probe })
    }
  }
  return required
}

function probeKey(family: string, probe: string): string {
  return `${family}/${probe}`
}

function parseAndVerifyFetchedUrl(
  rawUrl: unknown,
  label: string,
  expectedFilename: string,
): string {
  const url = assertNonEmptyString(rawUrl, label)
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`${label}: invalid fetched URL "${url}"`)
  }
  assert.ok(
    ALLOWED_FETCH_PROTOCOLS.has(parsed.protocol),
    `${label}: fetched URL must use http(s), got "${url}"`,
  )
  assert.ok(
    parsed.pathname.endsWith(`/${expectedFilename}`),
    `${label}: fetched URL path "${parsed.pathname}" does not match expected artifact "${expectedFilename}"`,
  )
  return url
}

function verifyProbeStatus(
  status: unknown,
  probe: ConsumerProbe,
  expectation: ProbeExpectation,
  label: string,
): number {
  assert.ok(Number.isSafeInteger(status), `${label}.status must be an integer`)
  if (expectation.outcome === PROBE_OUTCOME.RUN) {
    assert.equal(status, probe.expectedStatus, `${label}: run probe exited with ${status}`)
    return status as number
  }
  assert.equal(
    status,
    expectation.status,
    `${label}: refuse probe (${expectation.reason}) exited ${status}, expected ${expectation.status}`,
  )
  return status as number
}

function verifyConsumerTransportEntry(
  raw: unknown,
  label: string,
  expectedTransport: ConsumerTransport,
  probe: ConsumerProbe,
  engine: BrowserEngine,
): ConsumerTransportReceipt {
  const entry = assertPlainObject(raw, label, TRANSPORT_RECEIPT_KEYS)
  assert.equal(entry.transport, expectedTransport, `${label}: consumer transport mismatch`)
  const expectation = probe.expect[engine]
  assertProbeExpectation(expectation, `${label}: ${engine} qualification policy`)
  assert.deepEqual(
    entry.expectation,
    expectation,
    `${label}: recorded expectation disagrees with the ${engine} qualification policy`,
  )
  assert.equal(
    entry.exitKind,
    ORDINARY_EXIT_KIND,
    `${label}: probe did not exit normally (${String(entry.exitKind)})`,
  )
  const status = verifyProbeStatus(entry.status, probe, expectation, label)
  assert.ok(
    Array.isArray(entry.fetchedUrls) && entry.fetchedUrls.length > 0,
    `${label}: fetchedUrls must be a non-empty array`,
  )
  const expectedFilename = `${probe.programId}${TRANSPORT_ARTIFACT_EXTENSION[expectedTransport]}`
  const fetchedUrls = entry.fetchedUrls.map((url, idx) =>
    parseAndVerifyFetchedUrl(url, `${label}.fetchedUrls[${idx}]`, expectedFilename),
  )
  assert.equal(entry.failureRejected, true, `${label}: corrupt probe failed`)
  const failureMessage = assertNonEmptyString(entry.failureMessage, `${label}.failureMessage`)
  assert.equal(
    entry.httpErrorRejectedAsIntegrity,
    false,
    `${label}: accepted HTTP error as integrity failure`,
  )
  const httpErrorMessage = assertNonEmptyString(entry.httpErrorMessage, `${label}.httpErrorMessage`)
  assert.equal(entry.disposed, true, `${label}: did not dispose cleanly`)
  return {
    transport: expectedTransport,
    expectation,
    exitKind: ORDINARY_EXIT_KIND,
    status,
    fetchedUrls,
    failureRejected: true,
    failureMessage,
    httpErrorRejectedAsIntegrity: false,
    httpErrorMessage,
    disposed: true,
  }
}

function findPolicyProbe(
  policy: QualificationPolicyTable,
  family: CanonicalFamily,
  name: string,
  label: string,
): ConsumerProbe {
  const probe = policy[family].probes.find((entry) => entry.name === name)
  assert.ok(probe, `${label}: family ${family} has no "${name}" probe in its qualification policy`)
  return probe
}

function verifyFamilyConsumerEntry(
  raw: unknown,
  engine: BrowserEngine,
  index: number,
  policy: QualificationPolicyTable,
): FamilyConsumerQualificationReceipt {
  const label = `browser(${engine}).consumerQualification[${index}]`
  const record = assertPlainObject(raw, label, FAMILY_CONSUMER_KEYS)
  const familyName = assertNonEmptyString(record.family, `${label}.family`)
  assert.ok(CANONICAL_FAMILY_SET.has(familyName), `${label}: unknown family "${familyName}"`)
  const family = familyName as CanonicalFamily
  const probeName = assertNonEmptyString(record.probe, `${label}.probe`)
  const probe = findPolicyProbe(policy, family, probeName, label)
  const programId = assertNonEmptyString(record.programId, `${label}.programId`)
  assert.equal(
    programId,
    probe.programId,
    `${label}: programId "${programId}" !== expected "${probe.programId}" for ${family}`,
  )
  const [rawTransport, gzipTransport] = CONSUMER_TRANSPORTS
  return {
    family,
    probe: probeName,
    programId,
    raw: verifyConsumerTransportEntry(
      record[rawTransport],
      `${label}.${rawTransport}`,
      rawTransport,
      probe,
      engine,
    ),
    gzip: verifyConsumerTransportEntry(
      record[gzipTransport],
      `${label}.${gzipTransport}`,
      gzipTransport,
      probe,
      engine,
    ),
  }
}

export function verifyConsumerQualificationEntries(
  raw: unknown,
  engine: BrowserEngine,
  expectedFamilies: readonly CanonicalFamily[],
  policy: QualificationPolicyTable = QUALIFICATION_POLICY_BY_FAMILY,
): readonly FamilyConsumerQualificationReceipt[] {
  assert.ok(
    Array.isArray(raw),
    `browser(${engine}).consumerQualification must be an array of per-probe entries`,
  )
  const seen = new Set<string>()
  const entries: FamilyConsumerQualificationReceipt[] = []
  for (const [index, item] of raw.entries()) {
    const entry = verifyFamilyConsumerEntry(item, engine, index, policy)
    const key = probeKey(entry.family, entry.probe)
    assert.ok(
      !seen.has(key),
      `browser(${engine}).consumerQualification contains duplicate probe "${key}"`,
    )
    seen.add(key)
    entries.push(entry)
  }

  const required = requiredConsumerProbes(expectedFamilies, policy).map(({ family, probe }) =>
    probeKey(family, probe.name),
  )
  const missing = required.filter((key) => !seen.has(key))
  assert.equal(
    missing.length,
    0,
    `browser(${engine}) consumerQualification missing required probes: ${missing.join(", ")}`,
  )
  const requiredSet = new Set(required)
  const unexpected = Array.from(seen).filter((key) => !requiredSet.has(key))
  assert.equal(
    unexpected.length,
    0,
    `browser(${engine}) consumerQualification contains unexpected probes: ${unexpected.join(", ")}`,
  )
  assert.deepEqual(
    entries.map((entry) => probeKey(entry.family, entry.probe)),
    required,
    `browser(${engine}) consumerQualification probe order disagrees with selected families`,
  )
  return entries
}
