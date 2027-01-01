import { describe, expect, test } from "bun:test";
import {
  SDK_LOCK_CONSTANTS,
  deriveWafflifyReleaseUrl,
  expectedRelayReleaseTag,
  expectedRuntimeTarballUrl,
  parseWaffleSdkLockJson,
  validateWaffleSdkLock,
} from "./sdk-lock.ts";

const SAMPLE_SHA256 = "a".repeat(64);
const SAMPLE_SHA256_B = "b".repeat(64);
const SAMPLE_COMMIT = "316cb4c15c99e46067de4e53582be2427bc2857a";

function makeValidLock() {
  return {
    runtime: {
      version: "0.0.181",
      url: expectedRuntimeTarballUrl("0.0.181"),
      bytes: 1_234_567,
      sha256: SAMPLE_SHA256,
      kernelCommit: SAMPLE_COMMIT,
      waffleHostInterface: 8,
    },
    wafflify: {
      target: SDK_LOCK_CONSTANTS.wafflifyTarget,
      tag: expectedRelayReleaseTag("0.0.181"),
      filename: SDK_LOCK_CONSTANTS.wafflifyFilename,
      bytes: 2_345_678,
      sha256: SAMPLE_SHA256_B,
      revision: 5,
      interruptRevision: 43,
    },
  };
}

describe("waffle-sdk.lock.json schema", () => {
  test("accepts a valid lock and derives the encoded GitHub release URL", () => {
    const raw = JSON.stringify(makeValidLock(), null, 2);
    const lock = parseWaffleSdkLockJson(raw);
    expect(lock.runtime.version).toBe("0.0.181");
    expect(lock.wafflify.tag).toBe("@waffle-os/relay@0.0.181");
    expect(deriveWafflifyReleaseUrl(lock.wafflify.tag, lock.wafflify.filename)).toBe(
      "https://github.com/waffle-computer/kernel/releases/download/%40waffle-os%2Frelay%400.0.181/wafflify-x86_64-unknown-linux-musl.tar.gz",
    );
  });

  test("rejects duplicate JSON keys at root and nested levels", () => {
    const duplicateRoot = `{
      "runtime": ${JSON.stringify(makeValidLock().runtime)},
      "runtime": ${JSON.stringify(makeValidLock().runtime)},
      "wafflify": ${JSON.stringify(makeValidLock().wafflify)}
    }`;
    expect(() => parseWaffleSdkLockJson(duplicateRoot)).toThrow(/Duplicate JSON key "runtime"/);

    const duplicateNested = `{
      "runtime": {
        "version": "0.0.181",
        "version": "0.0.181",
        "url": "${expectedRuntimeTarballUrl("0.0.181")}",
        "bytes": 100,
        "sha256": "${SAMPLE_SHA256}",
        "kernelCommit": "${SAMPLE_COMMIT}",
        "waffleHostInterface": 8
      },
      "wafflify": ${JSON.stringify(makeValidLock().wafflify)}
    }`;
    expect(() => parseWaffleSdkLockJson(duplicateNested)).toThrow(/Duplicate JSON key "version"/);
  });

  test("rejects unknown fields at root, runtime, and wafflify", () => {
    expect(() => validateWaffleSdkLock({ ...makeValidLock(), extra: true })).toThrow(
      /unknown field "extra"/,
    );
    const withRuntimeExtra = makeValidLock();
    expect(() =>
      validateWaffleSdkLock({
        ...withRuntimeExtra,
        runtime: { ...withRuntimeExtra.runtime, channel: "latest" },
      }),
    ).toThrow(/unknown field "channel"/);
    expect(() =>
      validateWaffleSdkLock({
        ...withRuntimeExtra,
        wafflify: { ...withRuntimeExtra.wafflify, sourceArchive: "bad.tar.gz" },
      }),
    ).toThrow(/unknown field "sourceArchive"/);
  });

  test("rejects non-exact versions, bad digests, bad commits, and mismatched URLs or tags", () => {
    const base = makeValidLock();
    expect(() =>
      validateWaffleSdkLock({
        ...base,
        runtime: { ...base.runtime, version: "^0.0.181" },
      }),
    ).toThrow(/exact X\.Y\.Z/);

    expect(() =>
      validateWaffleSdkLock({
        ...base,
        runtime: { ...base.runtime, url: "https://example.com/runtime-0.0.181.tgz" },
      }),
    ).toThrow(/runtime\.url must equal/);

    expect(() =>
      validateWaffleSdkLock({
        ...base,
        runtime: { ...base.runtime, sha256: "A".repeat(64) },
      }),
    ).toThrow(/64-character lowercase/);

    expect(() =>
      validateWaffleSdkLock({
        ...base,
        runtime: { ...base.runtime, kernelCommit: "316cb4c" },
      }),
    ).toThrow(/40-character lowercase/);

    expect(() =>
      validateWaffleSdkLock({
        ...base,
        wafflify: { ...base.wafflify, tag: "@waffle-os/relay@0.0.180" },
      }),
    ).toThrow(/wafflify\.tag must equal/);

    expect(() =>
      validateWaffleSdkLock({
        ...base,
        wafflify: { ...base.wafflify, target: "aarch64-unknown-linux-musl" },
      }),
    ).toThrow(/wafflify\.target must be/);

    expect(() =>
      validateWaffleSdkLock({
        ...base,
        wafflify: { ...base.wafflify, filename: "wafflify.tar.gz" },
      }),
    ).toThrow(/wafflify\.filename must be/);
  });

  test("rejects zero, negative, and non-integer byte counts and revisions", () => {
    const base = makeValidLock();
    expect(() =>
      validateWaffleSdkLock({
        ...base,
        runtime: { ...base.runtime, bytes: 0 },
      }),
    ).toThrow(/positive safe integer/);
    expect(() =>
      validateWaffleSdkLock({
        ...base,
        runtime: { ...base.runtime, waffleHostInterface: -1 },
      }),
    ).toThrow(/positive safe integer/);
    expect(() =>
      validateWaffleSdkLock({
        ...base,
        wafflify: { ...base.wafflify, revision: 5.5 },
      }),
    ).toThrow(/positive safe integer/);
  });
});
