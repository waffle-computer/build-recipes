import {
  assertLowerHex40,
  assertLowerHex64,
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveSafeInt,
  parseStrictJson,
} from "./json-strict.ts";

export const SDK_LOCK_CONSTANTS = {
  runtimePackageName: "@waffle-os/runtime",
  relayPackageName: "@waffle-os/relay",
  runtimeRegistryBase: "https://registry.npmjs.org/@waffle-os/runtime/-/",
  kernelReleaseDownloadBase: "https://github.com/waffle-computer/kernel/releases/download/",
  wafflifyTarget: "x86_64-unknown-linux-musl",
  wafflifyFilename: "wafflify-x86_64-unknown-linux-musl.tar.gz",
  wafflifyArchiveMediaType: "application/gzip",
} as const;

const EXACT_SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ROOT_KEYS = ["runtime", "wafflify"] as const;
const RUNTIME_KEYS = [
  "version",
  "url",
  "bytes",
  "sha256",
  "kernelCommit",
  "waffleHostInterface",
] as const;
const WAFFLIFY_KEYS = [
  "target",
  "tag",
  "filename",
  "bytes",
  "sha256",
  "revision",
  "interruptRevision",
] as const;

export type RuntimeSdkLock = {
  readonly version: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly kernelCommit: string;
  readonly waffleHostInterface: number;
};

export type WafflifyCliLock = {
  readonly target: typeof SDK_LOCK_CONSTANTS.wafflifyTarget;
  readonly tag: string;
  readonly filename: typeof SDK_LOCK_CONSTANTS.wafflifyFilename;
  readonly bytes: number;
  readonly sha256: string;
  readonly revision: number;
  readonly interruptRevision: number;
};

export type WaffleSdkLock = {
  readonly runtime: RuntimeSdkLock;
  readonly wafflify: WafflifyCliLock;
};

export function expectedRuntimeTarballUrl(version: string): string {
  assertExactSemver(version, "runtime.version");
  return `${SDK_LOCK_CONSTANTS.runtimeRegistryBase}runtime-${version}.tgz`;
}

export function expectedRelayReleaseTag(version: string): string {
  assertExactSemver(version, "runtime.version");
  return `${SDK_LOCK_CONSTANTS.relayPackageName}@${version}`;
}

export function deriveWafflifyReleaseUrl(tag: string, filename: string): string {
  const checkedTag = assertNonEmptyString(tag, "wafflify.tag");
  const checkedFile = assertNonEmptyString(filename, "wafflify.filename");
  if (checkedFile !== SDK_LOCK_CONSTANTS.wafflifyFilename) {
    throw new Error(
      `wafflify.filename must be "${SDK_LOCK_CONSTANTS.wafflifyFilename}", got "${checkedFile}"`,
    );
  }
  const encodedTag = encodeURIComponent(checkedTag);
  return `${SDK_LOCK_CONSTANTS.kernelReleaseDownloadBase}${encodedTag}/${checkedFile}`;
}

function assertExactSemver(value: unknown, label: string): string {
  const text = assertNonEmptyString(value, label);
  if (!EXACT_SEMVER_PATTERN.test(text)) {
    throw new Error(`${label} must be an exact X.Y.Z release version, got "${text}"`);
  }
  return text;
}

function parseRuntimeLock(value: unknown): RuntimeSdkLock {
  const record = assertPlainObject(value, "runtime", RUNTIME_KEYS);
  const version = assertExactSemver(record.version, "runtime.version");
  const url = assertNonEmptyString(record.url, "runtime.url");
  const expectedUrl = expectedRuntimeTarballUrl(version);
  if (url !== expectedUrl) {
    throw new Error(`runtime.url must equal "${expectedUrl}", got "${url}"`);
  }
  return {
    version,
    url,
    bytes: assertPositiveSafeInt(record.bytes, "runtime.bytes"),
    sha256: assertLowerHex64(record.sha256, "runtime.sha256"),
    kernelCommit: assertLowerHex40(record.kernelCommit, "runtime.kernelCommit"),
    waffleHostInterface: assertPositiveSafeInt(
      record.waffleHostInterface,
      "runtime.waffleHostInterface",
    ),
  };
}

function parseWafflifyLock(value: unknown, runtimeVersion: string): WafflifyCliLock {
  const record = assertPlainObject(value, "wafflify", WAFFLIFY_KEYS);
  const target = assertNonEmptyString(record.target, "wafflify.target");
  if (target !== SDK_LOCK_CONSTANTS.wafflifyTarget) {
    throw new Error(
      `wafflify.target must be "${SDK_LOCK_CONSTANTS.wafflifyTarget}", got "${target}"`,
    );
  }
  const tag = assertNonEmptyString(record.tag, "wafflify.tag");
  const expectedTag = expectedRelayReleaseTag(runtimeVersion);
  if (tag !== expectedTag) {
    throw new Error(`wafflify.tag must equal "${expectedTag}", got "${tag}"`);
  }
  const filename = assertNonEmptyString(record.filename, "wafflify.filename");
  if (filename !== SDK_LOCK_CONSTANTS.wafflifyFilename) {
    throw new Error(
      `wafflify.filename must be "${SDK_LOCK_CONSTANTS.wafflifyFilename}", got "${filename}"`,
    );
  }
  return {
    target: SDK_LOCK_CONSTANTS.wafflifyTarget,
    tag,
    filename: SDK_LOCK_CONSTANTS.wafflifyFilename,
    bytes: assertPositiveSafeInt(record.bytes, "wafflify.bytes"),
    sha256: assertLowerHex64(record.sha256, "wafflify.sha256"),
    revision: assertPositiveSafeInt(record.revision, "wafflify.revision"),
    interruptRevision: assertPositiveSafeInt(
      record.interruptRevision,
      "wafflify.interruptRevision",
    ),
  };
}

export function validateWaffleSdkLock(value: unknown): WaffleSdkLock {
  const root = assertPlainObject(value, "waffle-sdk.lock.json", ROOT_KEYS);
  const runtime = parseRuntimeLock(root.runtime);
  const wafflify = parseWafflifyLock(root.wafflify, runtime.version);
  return { runtime, wafflify };
}

export function parseWaffleSdkLockJson(source: string): WaffleSdkLock {
  return validateWaffleSdkLock(parseStrictJson(source));
}
