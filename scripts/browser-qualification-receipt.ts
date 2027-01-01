import assert from "node:assert/strict";
import { assertNonEmptyString, assertPlainObject } from "../tools/json-strict.ts";
import {
  FAMILY_PAYLOAD_REQUIRES,
  FAMILY_PAYLOADS,
  payloadFilename,
  RELEASE_FAMILIES,
  type BrowserEngine,
  type KnownFamily,
  type ReleasePayloadRequirement,
  type ReleasePayloadSpec,
} from "../tools/release-schema.ts";
import { CONSUMER_TRANSPORT, type ConsumerTransport } from "./program-registry-consumer-client.ts";
import {
  assertProbeExpectation,
  ORDINARY_EXIT_KIND,
  PROBE_OUTCOME,
  QUALIFICATION_POLICY_BY_FAMILY,
  type ConsumerProbe,
  type FamilyQualificationPolicy,
  type ProbeExpectation,
} from "./qualification-policy.ts";

export const BROWSER_RECEIPT_SCHEMA = "waffle-browser-qualification/3" as const;

const CONSUMER_TRANSPORTS = [CONSUMER_TRANSPORT.RAW, CONSUMER_TRANSPORT.GZIP] as const;
const TRANSPORT_ARTIFACT_EXTENSION: Readonly<Record<ConsumerTransport, string>> = {
  [CONSUMER_TRANSPORT.RAW]: ".wasm",
  [CONSUMER_TRANSPORT.GZIP]: ".wasm.gz",
};
const ALLOWED_FETCH_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);
const FAMILY_CONSUMER_KEYS = ["family", "probe", "programId", "raw", "gzip"] as const;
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
] as const;

export interface ConsumerTransportReceipt {
  readonly transport: ConsumerTransport;
  readonly expectation: ProbeExpectation;
  readonly exitKind: string;
  readonly status: number;
  readonly fetchedUrls: readonly string[];
  readonly failureRejected: boolean;
  readonly failureMessage: string;
  readonly httpErrorRejectedAsIntegrity: boolean;
  readonly httpErrorMessage: string;
  readonly disposed: boolean;
}

export interface FamilyConsumerQualificationReceipt {
  readonly family: KnownFamily;
  readonly probe: string;
  readonly programId: string;
  readonly raw: ConsumerTransportReceipt;
  readonly gzip: ConsumerTransportReceipt;
}

export interface RequiredConsumerProbe {
  readonly family: KnownFamily;
  readonly probe: ConsumerProbe;
}

const RELEASE_FAMILY_SET: ReadonlySet<string> = new Set(RELEASE_FAMILIES);

export type QualificationPolicyTable = Readonly<Record<KnownFamily, FamilyQualificationPolicy>>;

export interface ConsumerPayloadExpectations {
  readonly payloadsByFamily?: Readonly<Record<KnownFamily, readonly ReleasePayloadSpec[]>>;
  readonly requiresByFamily?: Readonly<Record<KnownFamily, readonly ReleasePayloadRequirement[]>>;
}

/** Exact payload archive filenames a family must fetch lazily (own payloads + cross-family requires). */
export function expectedConsumerPayloadFilenames(
  family: KnownFamily,
  expectations: ConsumerPayloadExpectations = {},
): readonly string[] {
  const payloads = (expectations.payloadsByFamily ?? FAMILY_PAYLOADS)[family];
  const requires = (expectations.requiresByFamily ?? FAMILY_PAYLOAD_REQUIRES)[family];
  const filenames: string[] = [];
  const seen = new Set<string>();
  for (const payload of payloads) {
    const filename = payloadFilename(family, payload.name);
    if (seen.has(filename)) continue;
    seen.add(filename);
    filenames.push(filename);
  }
  for (const requirement of requires) {
    const filename = payloadFilename(requirement.family, requirement.payload);
    if (seen.has(filename)) continue;
    seen.add(filename);
    filenames.push(filename);
  }
  return filenames;
}

/** Every policy probe of the selected families, in family selection then policy order. */
export function requiredConsumerProbes(
  families: readonly KnownFamily[],
  policy: QualificationPolicyTable = QUALIFICATION_POLICY_BY_FAMILY,
): RequiredConsumerProbe[] {
  const seen = new Set<KnownFamily>();
  const required: RequiredConsumerProbe[] = [];
  for (const family of families) {
    if (seen.has(family)) continue;
    seen.add(family);
    for (const probe of policy[family].probes) {
      required.push({ family, probe });
    }
  }
  return required;
}

function probeKey(family: string, probe: string): string {
  return `${family}/${probe}`;
}

function parseAndVerifyFetchedUrl(
  rawUrl: unknown,
  label: string,
  expectedProgramFilename: string,
  allowedFilenames: ReadonlySet<string>,
): { readonly url: string; readonly matchedFilename: string } {
  const url = assertNonEmptyString(rawUrl, label);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label}: invalid fetched URL "${url}"`);
  }
  assert.ok(
    ALLOWED_FETCH_PROTOCOLS.has(parsed.protocol),
    `${label}: fetched URL must use http(s), got "${url}"`,
  );
  for (const filename of allowedFilenames) {
    if (parsed.pathname.endsWith(`/${filename}`)) {
      return { url, matchedFilename: filename };
    }
  }
  const allowedList = Array.from(allowedFilenames).join(", ");
  throw new Error(
    `${label}: fetched URL path "${parsed.pathname}" does not match expected artifact "${expectedProgramFilename}" (allowed: ${allowedList})`,
  );
}

function verifyProbeStatus(
  status: unknown,
  probe: ConsumerProbe,
  expectation: ProbeExpectation,
  label: string,
): number {
  assert.ok(Number.isSafeInteger(status), `${label}.status must be an integer`);
  if (expectation.outcome === PROBE_OUTCOME.RUN) {
    assert.equal(status, probe.expectedStatus, `${label}: run probe exited with ${status}`);
    return status as number;
  }
  assert.equal(
    status,
    expectation.status,
    `${label}: refuse probe (${expectation.reason}) exited ${status}, expected ${expectation.status}`,
  );
  return status as number;
}

function verifyConsumerTransportEntry(
  raw: unknown,
  label: string,
  expectedTransport: ConsumerTransport,
  family: KnownFamily,
  probe: ConsumerProbe,
  engine: BrowserEngine,
  payloadExpectations: ConsumerPayloadExpectations,
): ConsumerTransportReceipt {
  const entry = assertPlainObject(raw, label, TRANSPORT_RECEIPT_KEYS);
  assert.equal(entry.transport, expectedTransport, `${label}: consumer transport mismatch`);
  const expectation = probe.expect[engine];
  assertProbeExpectation(expectation, `${label}: ${engine} qualification policy`);
  assert.deepEqual(
    entry.expectation,
    expectation,
    `${label}: recorded expectation disagrees with the ${engine} qualification policy`,
  );
  assert.equal(
    entry.exitKind,
    ORDINARY_EXIT_KIND,
    `${label}: probe did not exit normally (${String(entry.exitKind)})`,
  );
  const status = verifyProbeStatus(entry.status, probe, expectation, label);
  assert.ok(
    Array.isArray(entry.fetchedUrls) && entry.fetchedUrls.length > 0,
    `${label}: fetchedUrls must be a non-empty array`,
  );
  const expectedProgramFilename = `${probe.programId}${TRANSPORT_ARTIFACT_EXTENSION[expectedTransport]}`;
  const expectedPayloads = expectedConsumerPayloadFilenames(family, payloadExpectations);
  const expectedFilenames = [expectedProgramFilename].concat(expectedPayloads);
  const allowedFilenames = new Set(expectedFilenames);
  const observedFilenames = new Set<string>();
  const fetchedUrls = entry.fetchedUrls.map((url, idx) => {
    const verified = parseAndVerifyFetchedUrl(
      url,
      `${label}.fetchedUrls[${idx}]`,
      expectedProgramFilename,
      allowedFilenames,
    );
    observedFilenames.add(verified.matchedFilename);
    return verified.url;
  });
  const missingArtifacts = expectedFilenames.filter((filename) => !observedFilenames.has(filename));
  assert.equal(
    missingArtifacts.length,
    0,
    `${label}: fetchedUrls missing expected artifacts: ${missingArtifacts.join(", ")}`,
  );
  assert.equal(entry.failureRejected, true, `${label}: corrupt probe failed`);
  const failureMessage = assertNonEmptyString(entry.failureMessage, `${label}.failureMessage`);
  assert.equal(
    entry.httpErrorRejectedAsIntegrity,
    false,
    `${label}: accepted HTTP error as integrity failure`,
  );
  const httpErrorMessage = assertNonEmptyString(
    entry.httpErrorMessage,
    `${label}.httpErrorMessage`,
  );
  assert.equal(entry.disposed, true, `${label}: did not dispose cleanly`);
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
  };
}

function findPolicyProbe(
  policy: QualificationPolicyTable,
  family: KnownFamily,
  name: string,
  label: string,
): ConsumerProbe {
  const probe = policy[family].probes.find((entry) => entry.name === name);
  assert.ok(probe, `${label}: family ${family} has no "${name}" probe in its qualification policy`);
  return probe;
}

function verifyFamilyConsumerEntry(
  raw: unknown,
  engine: BrowserEngine,
  index: number,
  policy: QualificationPolicyTable,
  payloadExpectations: ConsumerPayloadExpectations,
): FamilyConsumerQualificationReceipt {
  const label = `browser(${engine}).consumerQualification[${index}]`;
  const record = assertPlainObject(raw, label, FAMILY_CONSUMER_KEYS);
  const familyName = assertNonEmptyString(record.family, `${label}.family`);
  assert.ok(RELEASE_FAMILY_SET.has(familyName), `${label}: unknown family "${familyName}"`);
  const family = familyName as KnownFamily;
  const probeName = assertNonEmptyString(record.probe, `${label}.probe`);
  const probe = findPolicyProbe(policy, family, probeName, label);
  const programId = assertNonEmptyString(record.programId, `${label}.programId`);
  assert.equal(
    programId,
    probe.programId,
    `${label}: programId "${programId}" !== expected "${probe.programId}" for ${family}`,
  );
  const [rawTransport, gzipTransport] = CONSUMER_TRANSPORTS;
  return {
    family,
    probe: probeName,
    programId,
    raw: verifyConsumerTransportEntry(
      record[rawTransport],
      `${label}.${rawTransport}`,
      rawTransport,
      family,
      probe,
      engine,
      payloadExpectations,
    ),
    gzip: verifyConsumerTransportEntry(
      record[gzipTransport],
      `${label}.${gzipTransport}`,
      gzipTransport,
      family,
      probe,
      engine,
      payloadExpectations,
    ),
  };
}

export function verifyConsumerQualificationEntries(
  raw: unknown,
  engine: BrowserEngine,
  expectedFamilies: readonly KnownFamily[],
  policy: QualificationPolicyTable = QUALIFICATION_POLICY_BY_FAMILY,
  payloadExpectations: ConsumerPayloadExpectations = {},
): readonly FamilyConsumerQualificationReceipt[] {
  assert.ok(
    Array.isArray(raw),
    `browser(${engine}).consumerQualification must be an array of per-probe entries`,
  );
  const seen = new Set<string>();
  const entries: FamilyConsumerQualificationReceipt[] = [];
  for (const [index, item] of raw.entries()) {
    const entry = verifyFamilyConsumerEntry(item, engine, index, policy, payloadExpectations);
    const key = probeKey(entry.family, entry.probe);
    assert.ok(
      !seen.has(key),
      `browser(${engine}).consumerQualification contains duplicate probe "${key}"`,
    );
    seen.add(key);
    entries.push(entry);
  }

  const required = requiredConsumerProbes(expectedFamilies, policy).map(({ family, probe }) =>
    probeKey(family, probe.name),
  );
  const missing = required.filter((key) => !seen.has(key));
  assert.equal(
    missing.length,
    0,
    `browser(${engine}) consumerQualification missing required probes: ${missing.join(", ")}`,
  );
  const requiredSet = new Set(required);
  const unexpected = Array.from(seen).filter((key) => !requiredSet.has(key));
  assert.equal(
    unexpected.length,
    0,
    `browser(${engine}) consumerQualification contains unexpected probes: ${unexpected.join(", ")}`,
  );
  assert.deepEqual(
    entries.map((entry) => probeKey(entry.family, entry.probe)),
    required,
    `browser(${engine}) consumerQualification probe order disagrees with selected families`,
  );
  return entries;
}
