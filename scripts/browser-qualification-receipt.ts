import assert from "node:assert/strict"
import { assertNonEmptyString, assertPlainObject } from "../tools/json-strict.ts"
import {
  BASH_PROGRAM_ID,
  CANONICAL_FAMILIES,
  DASH_PROGRAM_ID,
  FAMILY,
  HOSTCTL_PROGRAM_ID,
  INIT_PROGRAM_ID,
  type BrowserEngine,
  type CanonicalFamily,
} from "../tools/release-schema.ts"
import { CONSUMER_TRANSPORT, type ConsumerTransport } from "./program-registry-consumer-client.ts"
import type { ConsumerCommandSpec } from "./program-registry-consumer.ts"

export const BROWSER_RECEIPT_SCHEMA = "waffle-browser-qualification/2" as const

const CONSUMER_TRANSPORTS = [CONSUMER_TRANSPORT.RAW, CONSUMER_TRANSPORT.GZIP] as const
const TRANSPORT_ARTIFACT_EXTENSION: Readonly<Record<ConsumerTransport, string>> = {
  [CONSUMER_TRANSPORT.RAW]: ".wasm",
  [CONSUMER_TRANSPORT.GZIP]: ".wasm.gz",
}
const ALLOWED_FETCH_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"])
const FAMILY_CONSUMER_KEYS = ["family", "programId", "raw", "gzip"] as const
const TRANSPORT_RECEIPT_KEYS = [
  "transport",
  "fetchedUrls",
  "failureRejected",
  "failureMessage",
  "httpErrorRejectedAsIntegrity",
  "httpErrorMessage",
  "disposed",
] as const

export interface ConsumerTransportReceipt {
  readonly transport: ConsumerTransport
  readonly fetchedUrls: readonly string[]
  readonly failureRejected: boolean
  readonly failureMessage: string
  readonly httpErrorRejectedAsIntegrity: boolean
  readonly httpErrorMessage: string
  readonly disposed: boolean
}

export interface FamilyConsumerQualificationReceipt {
  readonly family: CanonicalFamily
  readonly programId: string
  readonly raw: ConsumerTransportReceipt
  readonly gzip: ConsumerTransportReceipt
}

export const CONSUMER_PROBE_BY_FAMILY: Readonly<Record<CanonicalFamily, ConsumerCommandSpec>> = {
  [FAMILY.AWK]: {
    family: FAMILY.AWK,
    programId: "awk",
    path: "/usr/bin/awk",
    argv: ['BEGIN { print "consumer-ok" }'],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  },
  [FAMILY.BASH]: {
    family: FAMILY.BASH,
    programId: BASH_PROGRAM_ID,
    path: "/usr/bin/bash",
    argv: ["-c", "echo consumer-ok"],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  },
  [FAMILY.COREUTILS]: {
    family: FAMILY.COREUTILS,
    programId: "echo",
    path: "/usr/bin/echo",
    argv: ["consumer-ok"],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  },
  [FAMILY.DASH]: {
    family: FAMILY.DASH,
    programId: DASH_PROGRAM_ID,
    path: "/usr/bin/dash",
    argv: ["-c", "echo consumer-ok"],
    expectedStatus: 0,
    expectedStdout: "consumer-ok\n",
  },
  [FAMILY.DIFFUTILS]: {
    family: FAMILY.DIFFUTILS,
    programId: "diff",
    path: "/usr/bin/diff",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "diff",
  },
  [FAMILY.FINDUTILS]: {
    family: FAMILY.FINDUTILS,
    programId: "find",
    path: "/usr/bin/find",
    argv: ["/", "-maxdepth", "0"],
    expectedStatus: 0,
    expectedStdout: "/\n",
  },
  [FAMILY.GIT_WASI]: {
    family: FAMILY.GIT_WASI,
    programId: "git",
    path: "/usr/bin/git",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "git version",
  },
  [FAMILY.GREP]: {
    family: FAMILY.GREP,
    programId: "grep",
    path: "/usr/bin/grep",
    argv: ["-V"],
    expectedStatus: 0,
    expectedStdoutContains: "grep",
  },
  [FAMILY.HOSTCTL]: {
    family: FAMILY.HOSTCTL,
    programId: HOSTCTL_PROGRAM_ID,
    path: "/usr/bin/hostctl",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "waffle-hostctl",
  },
  [FAMILY.INIT]: {
    family: FAMILY.INIT,
    programId: INIT_PROGRAM_ID,
    path: "/sbin/init",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "waffle-init",
  },
  [FAMILY.JQ]: {
    family: FAMILY.JQ,
    programId: "jq",
    path: "/usr/bin/jq",
    argv: ["-n", '"consumer-ok"'],
    expectedStatus: 0,
    expectedStdout: '"consumer-ok"\n',
  },
  [FAMILY.PYTHON]: {
    family: FAMILY.PYTHON,
    programId: "python",
    path: "/usr/bin/python",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdout: "Python 3.15.2\n",
  },
  [FAMILY.RIPGREP]: {
    family: FAMILY.RIPGREP,
    programId: "rg",
    path: "/usr/bin/rg",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "ripgrep",
  },
  [FAMILY.SED]: {
    family: FAMILY.SED,
    programId: "sed",
    path: "/usr/bin/sed",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "sed",
  },
  [FAMILY.TAR]: {
    family: FAMILY.TAR,
    programId: "tar",
    path: "/usr/bin/tar",
    argv: ["--version"],
    expectedStatus: 0,
    expectedStdoutContains: "bsdtar",
  },
}

const CANONICAL_FAMILY_SET: ReadonlySet<string> = new Set(CANONICAL_FAMILIES)

export function requiredConsumerProbeFamilies(
  families: readonly CanonicalFamily[],
): CanonicalFamily[] {
  const seen = new Set<CanonicalFamily>()
  const required: CanonicalFamily[] = []
  for (const family of families) {
    if (seen.has(family)) continue
    if (!(family in CONSUMER_PROBE_BY_FAMILY)) continue
    seen.add(family)
    required.push(family)
  }
  return required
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

function verifyConsumerTransportEntry(
  raw: unknown,
  label: string,
  expectedTransport: ConsumerTransport,
  expectedProgramId: string,
): ConsumerTransportReceipt {
  const entry = assertPlainObject(raw, label, TRANSPORT_RECEIPT_KEYS)
  assert.equal(entry.transport, expectedTransport, `${label}: consumer transport mismatch`)
  assert.ok(
    Array.isArray(entry.fetchedUrls) && entry.fetchedUrls.length > 0,
    `${label}: fetchedUrls must be a non-empty array`,
  )
  const expectedFilename = `${expectedProgramId}${TRANSPORT_ARTIFACT_EXTENSION[expectedTransport]}`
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
    fetchedUrls,
    failureRejected: true,
    failureMessage,
    httpErrorRejectedAsIntegrity: false,
    httpErrorMessage,
    disposed: true,
  }
}

function verifyFamilyConsumerEntry(
  raw: unknown,
  engine: BrowserEngine,
  index: number,
): FamilyConsumerQualificationReceipt {
  const label = `browser(${engine}).consumerQualification[${index}]`
  const record = assertPlainObject(raw, label, FAMILY_CONSUMER_KEYS)
  const familyName = assertNonEmptyString(record.family, `${label}.family`)
  assert.ok(CANONICAL_FAMILY_SET.has(familyName), `${label}: unknown family "${familyName}"`)
  const family = familyName as CanonicalFamily
  const expectedSpec = CONSUMER_PROBE_BY_FAMILY[family]
  const programId = assertNonEmptyString(record.programId, `${label}.programId`)
  assert.equal(
    programId,
    expectedSpec.programId,
    `${label}: programId "${programId}" !== expected "${expectedSpec.programId}" for ${family}`,
  )
  const rawEntry = verifyConsumerTransportEntry(
    record[CONSUMER_TRANSPORTS[0]],
    `${label}.${CONSUMER_TRANSPORTS[0]}`,
    CONSUMER_TRANSPORTS[0],
    programId,
  )
  const gzipEntry = verifyConsumerTransportEntry(
    record[CONSUMER_TRANSPORTS[1]],
    `${label}.${CONSUMER_TRANSPORTS[1]}`,
    CONSUMER_TRANSPORTS[1],
    programId,
  )
  return { family, programId, raw: rawEntry, gzip: gzipEntry }
}

export function verifyConsumerQualificationEntries(
  raw: unknown,
  engine: BrowserEngine,
  expectedFamilies: readonly CanonicalFamily[],
): readonly FamilyConsumerQualificationReceipt[] {
  assert.ok(
    Array.isArray(raw),
    `browser(${engine}).consumerQualification must be an array of per-family probe entries`,
  )
  const seen = new Set<CanonicalFamily>()
  const entries: FamilyConsumerQualificationReceipt[] = []
  for (const [index, item] of raw.entries()) {
    const entry = verifyFamilyConsumerEntry(item, engine, index)
    assert.ok(
      !seen.has(entry.family),
      `browser(${engine}).consumerQualification contains duplicate family "${entry.family}"`,
    )
    seen.add(entry.family)
    entries.push(entry)
  }

  const required = requiredConsumerProbeFamilies(expectedFamilies)
  const missing = required.filter((family) => !seen.has(family))
  assert.equal(
    missing.length,
    0,
    `browser(${engine}) consumerQualification missing required families: ${missing.join(", ")}`,
  )
  const requiredSet = new Set<CanonicalFamily>(required)
  const unexpected = entries
    .map((entry) => entry.family)
    .filter((family) => !requiredSet.has(family))
  assert.equal(
    unexpected.length,
    0,
    `browser(${engine}) consumerQualification contains unexpected families: ${unexpected.join(", ")}`,
  )
  assert.deepEqual(
    entries.map((entry) => entry.family),
    required,
    `browser(${engine}) consumerQualification families order disagrees with selected families`,
  )
  return entries
}
