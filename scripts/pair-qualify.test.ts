import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  loadWafflifyPreparation,
  runtimeBuildInputs,
  stageProgram,
} from "@waffle-os/runtime/tooling";
import {
  ECHO_EVIDENCE_SCHEMA,
  type EchoPairEvidenceReceipt,
} from "../packages/coreutils/scripts/echo-artifact.ts";
import {
  XARGS_ARTIFACT_SCHEMA,
  pinnedRustToolchainChannel,
  proofIdentity,
  sha256,
  sourceInputs,
  verifyRecordedEnvironment,
  verifyXargsArtifact,
  type ArtifactIdentity,
  type RecordedToolchainEnvironment,
  type XargsArtifactReceipt,
} from "../packages/findutils/scripts/xargs-artifact.ts";
import type { VerifiedFamilyBundle } from "../tools/family-bundle.ts";
import { sourceIdentity } from "../tools/program-locales/patch.ts";
import { programLocaleImplementation } from "../tools/program-locales/prepare.ts";
import { selectCatalogs } from "../tools/program-locales/selection.ts";
import {
  cappedWasiFixture,
  exitingWasiFixture,
  namedWasiFixture,
} from "../tools/program-symbols-fixture.ts";
import { PAIR_PEERS } from "./ci-plan.ts";
import { DOWNLOAD_RECEIPT_SCHEMA } from "./download-family-bundles.ts";
import {
  parsePairQualifyArgs,
  runPairQualification,
  verifyDownloadReceiptBindings,
} from "./pair-qualify.ts";

/** The tests run Git and the Wasm optimizer, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const REPO_ROOT = resolve(import.meta.dirname, "..");
const prepare = await loadWafflifyPreparation();

const ECHO_INPUT_PATHS = [
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "waffle-sdk.lock.json",
  "packages/coreutils/crates/echo",
  "packages/coreutils/scripts/build-echo.ts",
  "packages/coreutils/scripts/build-family.ts",
  "packages/coreutils/scripts/build-config.ts",
  "packages/coreutils/scripts/programs.ts",
  "packages/coreutils/scripts/echo-artifact.ts",
  "packages/coreutils/provenance/echo.source.json",
  "tools/offline/build-paths.ts",
  "tools/program-locales",
] as const;

const XARGS_INPUT_PATHS = [
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "waffle-sdk.lock.json",
  "packages/findutils/Cargo.toml",
  "packages/findutils/src/bin/xargs.rs",
  "packages/findutils/vendor/uutils-xargs",
  "packages/findutils/scripts/build-findutils.ts",
  "packages/findutils/scripts/build-xargs.ts",
  "packages/findutils/scripts/xargs-source.ts",
  "packages/findutils/scripts/xargs-artifact.ts",
  "tools/offline/build-paths.ts",
  "tools/program-locales",
] as const;

function validRecordedEnvironment(): RecordedToolchainEnvironment {
  const sdk = runtimeBuildInputs();
  const libc = JSON.parse(readFileSync(resolve(sdk.root, "scripts/wasi-libc.json"), "utf8")) as {
    readonly tag: string;
    readonly wasiSdkVersion: string;
    readonly wasiSdkLibcRevision: string;
    readonly sysroots: Record<string, { readonly sha256: string }>;
  };
  const rustChannel = pinnedRustToolchainChannel(REPO_ROOT);
  return {
    sdkLockSha256: sha256(readFileSync(resolve(REPO_ROOT, "waffle-sdk.lock.json"))),
    runtimeVersion: sdk.version,
    wasiLibcTag: libc.tag,
    wasiLibcSysrootSha256: libc.sysroots["wasm32-wasip1"]!.sha256,
    sdkVersion: `${libc.wasiSdkVersion}\nwasi-libc: ${libc.wasiSdkLibcRevision}\n`,
    rustToolchain: rustChannel,
    rustcVersion: `rustc ${rustChannel} (deadbeef 2026-01-01)`,
    sysrootRecipe: "a".repeat(64),
    libcSha256: "b".repeat(64),
    processObjectSha256: "c".repeat(64),
  };
}

function buildLocaleProofFixture(program: string, rawBytes: Uint8Array, version: string) {
  const identity = sourceIdentity(version);
  const keys = selectCatalogs(program, version);
  const source = keys.map((key) => `        "${key}" => Some("catalog"),\n`).join("");
  return {
    program,
    selection: JSON.stringify({
      program,
      policy: "utility-and-common-English-only",
      implementation: programLocaleImplementation(),
      ownedSource: null,
      sources: [
        {
          version,
          source: identity.source,
          buildScript: "/fixture/uucore/build.rs",
          buildScriptSha256: identity.buildScriptSha256,
          patchedBuildScriptSha256: "a".repeat(64),
          catalogs: keys.map((key) => {
            const entry = Object.entries(identity.catalogs).find(([name]) => name === key);
            if (!entry) throw new Error(`Missing pinned catalog ${key}`);
            const catalog = entry[1];
            return { key, path: `/fixture/${catalog.path}`, sha256: catalog.sha256 };
          }),
        },
      ],
    }),
    originalGuest: { sha256: sha256(rawBytes) },
    generated: [{ version, keys, sha256: sha256(source), source }],
  };
}

function writeSyntheticXargsEvidence(
  evidenceDir: string,
  stagedDir: string,
  rawBytes: Uint8Array,
  identity: ArtifactIdentity,
  environment: RecordedToolchainEnvironment,
  stageWithBytes: Uint8Array = rawBytes,
): XargsArtifactReceipt {
  mkdirSync(evidenceDir, { recursive: true });
  mkdirSync(stagedDir, { recursive: true });
  const rawPath = join(evidenceDir, "xargs.wasm");
  writeFileSync(rawPath, rawBytes);
  const locales = buildLocaleProofFixture("xargs", rawBytes, "0.12.0");
  writeFileSync(`${rawPath}.locales.json`, JSON.stringify(locales));
  const stageInputPath = join(stagedDir, ".raw-stage-input.wasm");
  writeFileSync(stageInputPath, stageWithBytes);
  stageProgram(stageInputPath, join(stagedDir, "xargs.wasm"), {}, undefined, {
    emitReferences: false,
    prepare,
  });
  rmSync(stageInputPath, { force: true });
  const receipt: XargsArtifactReceipt = {
    schema: XARGS_ARTIFACT_SCHEMA,
    identity,
    inputs: sourceInputs(XARGS_INPUT_PATHS, REPO_ROOT),
    environment,
    locales,
    guest: { bytes: rawBytes.length, sha256: sha256(rawBytes) },
  };
  writeFileSync(join(evidenceDir, "receipt.json"), JSON.stringify(receipt));
  return receipt;
}

function writeSyntheticEchoEvidence(
  evidenceDir: string,
  stagedDir: string,
  rawBytes: Uint8Array,
  identity: ArtifactIdentity,
  environment: RecordedToolchainEnvironment,
): EchoPairEvidenceReceipt {
  mkdirSync(evidenceDir, { recursive: true });
  mkdirSync(stagedDir, { recursive: true });
  const rawPath = join(evidenceDir, "echo.wasm");
  writeFileSync(rawPath, rawBytes);
  const locales = buildLocaleProofFixture("echo", rawBytes, "0.13.0");
  writeFileSync(`${rawPath}.locales.json`, JSON.stringify(locales));
  stageProgram(rawPath, join(stagedDir, "echo.wasm"), {}, undefined, {
    emitSymbols: true,
    emitReferences: false,
    prepare,
  });
  const stagedBytes = readFileSync(join(stagedDir, "echo.wasm"));
  const symbolsBytes = readFileSync(join(stagedDir, "echo-symbols.json"));
  writeFileSync(join(evidenceDir, "echo-symbols.json"), symbolsBytes);
  const receipt: EchoPairEvidenceReceipt = {
    schema: ECHO_EVIDENCE_SCHEMA,
    identity,
    echoInputs: sourceInputs(ECHO_INPUT_PATHS, REPO_ROOT),
    environment,
    locales,
    echoGuest: { bytes: rawBytes.length, sha256: sha256(rawBytes) },
    echoStaged: { bytes: stagedBytes.length, sha256: sha256(stagedBytes) },
    echoSymbols: { bytes: symbolsBytes.length, sha256: sha256(symbolsBytes) },
  };
  writeFileSync(join(evidenceDir, "receipt.json"), JSON.stringify(receipt));
  return receipt;
}

function stubVerifiedBundle(
  bundleDir: string,
  family: "coreutils" | "findutils",
): VerifiedFamilyBundle {
  return {
    bundleDir,
    publicDir: join(bundleDir, "public"),
    manifestSha256: family === "coreutils" ? "1".repeat(64) : "2".repeat(64),
    manifest: {} as VerifiedFamilyBundle["manifest"],
  };
}

function createCommandRecorder(): {
  readonly commands: string[];
  readonly run: (_cmd: string, args: readonly string[]) => void;
} {
  const commands: string[] = [];
  return {
    commands,
    run: (_cmd, args) => {
      commands.push(args.join(" "));
    },
  };
}

/** Runs each command for real, on a machine that has no WASI SDK. */
function createRunnerWithoutSdk(scratch: string) {
  const outputs: string[] = [];
  return {
    outputs,
    run: (
      command: string,
      args: readonly string[],
      options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
    ) => {
      const env = { ...options.env, WASI_SDK_PATH: join(scratch, "no-wasi-sdk") };
      const child = spawnSync(command, args, { cwd: options.cwd, env, encoding: "utf8" });
      outputs.push(child.stdout + child.stderr);
      if (child.status !== 0) throw new Error(`${args.join(" ")} ended with ${child.status}`);
    },
  };
}

function stubPairVerifier(dir: string, family: string): VerifiedFamilyBundle {
  return stubVerifiedBundle(dir, family as "coreutils" | "findutils");
}

describe("pair-qualify CLI and receipt verification", () => {
  test("parses valid CLI options and rejects missing or unknown flags", () => {
    const parsed = parsePairQualifyArgs([
      "--bundles-dir",
      "/tmp/bundles",
      "--download-receipt",
      "/tmp/bundles/download-receipt.json",
      "--missing-peer",
      PAIR_PEERS.findutils,
      "--output",
      "/tmp/pair.json",
    ]);
    expect(parsed.bundlesDir).toBe("/tmp/bundles");
    expect(parsed.downloadReceiptPath).toBe("/tmp/bundles/download-receipt.json");
    expect(parsed.missingPeer).toBe(PAIR_PEERS.findutils);
    expect(parsed.outputPath).toBe("/tmp/pair.json");

    expect(() => parsePairQualifyArgs([])).toThrow(/Missing --bundles-dir/);
    expect(() =>
      parsePairQualifyArgs(["--bundles-dir", "/tmp/bundles", "--missing-peer", "sed"]),
    ).toThrow(/Invalid --missing-peer/);
    expect(() => parsePairQualifyArgs(["--bundles-dir", "/tmp/bundles", "--unknown"])).toThrow(
      /Unknown argument/,
    );
  });

  test("verifyRecordedEnvironment validates lock, rust toolchain, and peer equality without invoking rustc or wasi-sdk", () => {
    const valid = validRecordedEnvironment();
    expect(verifyRecordedEnvironment(valid, REPO_ROOT)).toEqual(valid);
    expect(verifyRecordedEnvironment(valid, REPO_ROOT, valid)).toEqual(valid);

    expect(() =>
      verifyRecordedEnvironment({ ...valid, sdkLockSha256: "0".repeat(64) }, REPO_ROOT),
    ).toThrow(/sdkLockSha256/);
    expect(() =>
      verifyRecordedEnvironment({ ...valid, rustcVersion: "rustc 1.90.0 (stale)" }, REPO_ROOT),
    ).toThrow(/rustcVersion/);
    expect(() => verifyRecordedEnvironment({ ...valid, libcSha256: "not-hex" }, REPO_ROOT)).toThrow(
      /libcSha256/,
    );
    expect(() =>
      verifyRecordedEnvironment(valid, REPO_ROOT, { ...valid, libcSha256: "f".repeat(64) }),
    ).toThrow(/disagrees with peer bundle/);
  });

  test("rejects stale sha, wrong run/attempt, and inconsistent download receipt membership", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pair-qualify-receipt-"));
    try {
      const receiptPath = join(scratch, "download-receipt.json");
      const ciIdentity: ArtifactIdentity = {
        sourceCommit: "a".repeat(40),
        runId: "12345",
        runAttempt: "2",
      };
      const writeReceipt = (body: unknown) => writeFileSync(receiptPath, JSON.stringify(body));

      writeReceipt({
        schema: DOWNLOAD_RECEIPT_SCHEMA,
        sha: ciIdentity.sourceCommit,
        runId: "12345",
        runAttempt: "2",
        artifacts: [{ family: PAIR_PEERS.coreutils }],
      });
      verifyDownloadReceiptBindings(receiptPath, [PAIR_PEERS.coreutils], ciIdentity);

      // Extra peer in receipt when findutils is declared missing must fail.
      writeReceipt({
        schema: DOWNLOAD_RECEIPT_SCHEMA,
        sha: ciIdentity.sourceCommit,
        runId: "12345",
        runAttempt: "2",
        artifacts: [{ family: PAIR_PEERS.coreutils }, { family: PAIR_PEERS.findutils }],
      });
      expect(() =>
        verifyDownloadReceiptBindings(receiptPath, [PAIR_PEERS.coreutils], ciIdentity),
      ).toThrow(/do not match planned pair subset/);

      // Mismatched runId or runAttempt must fail.
      writeReceipt({
        schema: DOWNLOAD_RECEIPT_SCHEMA,
        sha: ciIdentity.sourceCommit,
        runId: "99999",
        runAttempt: "2",
        artifacts: [{ family: PAIR_PEERS.coreutils }],
      });
      expect(() =>
        verifyDownloadReceiptBindings(receiptPath, [PAIR_PEERS.coreutils], ciIdentity),
      ).toThrow(/runId does not match/);

      writeReceipt({
        schema: DOWNLOAD_RECEIPT_SCHEMA,
        sha: ciIdentity.sourceCommit,
        runId: "12345",
        runAttempt: "1",
        artifacts: [{ family: PAIR_PEERS.coreutils }],
      });
      expect(() =>
        verifyDownloadReceiptBindings(receiptPath, [PAIR_PEERS.coreutils], ciIdentity),
      ).toThrow(/runAttempt does not match/);

      // Stale sha fails before running tests.
      writeReceipt({
        schema: DOWNLOAD_RECEIPT_SCHEMA,
        sha: "0".repeat(40),
        artifacts: [{ family: PAIR_PEERS.coreutils }, { family: PAIR_PEERS.findutils }],
      });
      expect(() =>
        runPairQualification({
          repoRoot: REPO_ROOT,
          bundlesDir: scratch,
          downloadReceiptPath: receiptPath,
          missingPeer: PAIR_PEERS.none,
        }),
      ).toThrow(/Download receipt sha does not match/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("binds raw xargs pair evidence to the admitted staged xargs-program.json input", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pair-xargs-bind-"));
    try {
      const identity = proofIdentity({ root: REPO_ROOT, allowLocalIdentity: true });
      const env = validRecordedEnvironment();
      const evidenceDir = join(scratch, "evidence");
      const stagedDir = join(scratch, "public");
      const admittedRaw = namedWasiFixture(["_start", "admitted_xargs"]);
      const otherBuildRaw = namedWasiFixture(["_start", "different_build"]);

      writeSyntheticXargsEvidence(evidenceDir, stagedDir, admittedRaw, identity, env, admittedRaw);
      verifyXargsArtifact(evidenceDir, {
        root: REPO_ROOT,
        stagedDir,
        expectedIdentity: identity,
        verifyRecordedEnvironmentOnly: true,
      });

      // Internally consistent evidence from a different build of the same inputs must be rejected.
      writeSyntheticXargsEvidence(
        evidenceDir,
        stagedDir,
        otherBuildRaw,
        identity,
        env,
        admittedRaw,
      );
      expect(() =>
        verifyXargsArtifact(evidenceDir, {
          root: REPO_ROOT,
          stagedDir,
          expectedIdentity: identity,
          verifyRecordedEnvironmentOnly: true,
        }),
      ).toThrow(/differs from admitted staged xargs-program\.json input/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("two bundles get as far as running the bundled xargs on a machine without a WASI SDK", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pair-no-sdk-"));
    try {
      const identity = proofIdentity({ root: REPO_ROOT });
      const environment = validRecordedEnvironment();
      const bundle = (family: string) => join(scratch, family);
      writeSyntheticEchoEvidence(
        join(bundle(PAIR_PEERS.coreutils), "evidence", "pair-evidence"),
        join(bundle(PAIR_PEERS.coreutils), "public"),
        namedWasiFixture(["_start", "echo_entry"]),
        identity,
        environment,
      );
      // The real xargs ends with 127 here, because echo isn't installed yet. This status can only come from the fixture.
      const status = 42;
      writeSyntheticXargsEvidence(
        join(bundle(PAIR_PEERS.findutils), "evidence", "pair-evidence"),
        join(bundle(PAIR_PEERS.findutils), "public"),
        exitingWasiFixture(status),
        identity,
        environment,
      );
      const runner = createRunnerWithoutSdk(scratch);
      const qualify = () =>
        runPairQualification({
          bundlesDir: scratch,
          missingPeer: PAIR_PEERS.none,
          verifyBundle: stubPairVerifier,
          runCommand: runner.run,
        });
      expect(qualify).toThrow("test tests/echo-wasi.test.ts ended with 1");
      expect(runner.outputs.join("")).toContain(`"status":${status}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("full two-bundle and single-half qualification enforce peer agreement, exact receipts, and zero builds when both bundles exist", () => {
    const scratch = mkdtempSync(join(tmpdir(), "waffle-pair-single-half-"));
    try {
      const identity = proofIdentity({ root: REPO_ROOT, allowLocalIdentity: true });
      const matchingEnv = validRecordedEnvironment();
      const driftedEnv: RecordedToolchainEnvironment = {
        ...matchingEnv,
        libcSha256: "f".repeat(64),
      };
      const echoRaw = namedWasiFixture(["_start", "echo_entry"]);
      const xargsRaw = cappedWasiFixture;

      const bundlesDir = join(scratch, "bundles");
      const coreutilsBundleDir = join(bundlesDir, PAIR_PEERS.coreutils);
      const findutilsBundleDir = join(bundlesDir, PAIR_PEERS.findutils);
      writeSyntheticEchoEvidence(
        join(coreutilsBundleDir, "evidence", "pair-evidence"),
        join(coreutilsBundleDir, "public"),
        echoRaw,
        identity,
        matchingEnv,
      );
      writeSyntheticXargsEvidence(
        join(findutilsBundleDir, "evidence", "pair-evidence"),
        join(findutilsBundleDir, "public"),
        xargsRaw,
        identity,
        matchingEnv,
      );

      // 0) Full two-bundle path runs ZERO build commands and succeeds toolchain-free.
      const receiptBoth = join(scratch, "receipt-both.json");
      writeFileSync(
        receiptBoth,
        JSON.stringify({
          schema: DOWNLOAD_RECEIPT_SCHEMA,
          sha: identity.sourceCommit,
          runId: identity.runId ?? "local",
          runAttempt: identity.runAttempt ?? "1",
          artifacts: [{ family: PAIR_PEERS.coreutils }, { family: PAIR_PEERS.findutils }],
        }),
      );
      const bothRecorder = createCommandRecorder();
      const bothRes = runPairQualification({
        repoRoot: REPO_ROOT,
        bundlesDir,
        downloadReceiptPath: receiptBoth,
        missingPeer: PAIR_PEERS.none,
        verifyBundle: stubPairVerifier,
        runCommand: bothRecorder.run,
      });
      expect(bothRes.passed).toBe(true);
      expect(bothRes.coreutilsBundleManifestSha256).toBe("1".repeat(64));
      expect(bothRes.findutilsBundleManifestSha256).toBe("2".repeat(64));
      expect(bothRecorder.commands).toEqual(["test tests/echo-wasi.test.ts"]);

      const fakeFindutilsDist = join(scratch, "local-findutils-dist");
      const fakeCoreutilsDist = join(scratch, "local-coreutils-dist");
      const localDistDirs = { coreutils: fakeCoreutilsDist, findutils: fakeFindutilsDist };

      // 1) coreutils bundle + local xargs (missingPeer = findutils)
      const receiptCoreutilsOnly = join(scratch, "receipt-coreutils.json");
      writeFileSync(
        receiptCoreutilsOnly,
        JSON.stringify({
          schema: DOWNLOAD_RECEIPT_SCHEMA,
          sha: identity.sourceCommit,
          runId: identity.runId ?? "local",
          runAttempt: identity.runAttempt ?? "1",
          artifacts: [{ family: PAIR_PEERS.coreutils }],
        }),
      );
      const makeLocalXargsWriter = (envToRecord: RecordedToolchainEnvironment) => (dir: string) =>
        writeSyntheticXargsEvidence(dir, fakeFindutilsDist, xargsRaw, identity, envToRecord);
      const makeLocalEchoWriter = (envToRecord: RecordedToolchainEnvironment) => (dir: string) =>
        writeSyntheticEchoEvidence(dir, fakeCoreutilsDist, echoRaw, identity, envToRecord);

      const rec1 = createCommandRecorder();
      const res1 = runPairQualification({
        repoRoot: REPO_ROOT,
        bundlesDir,
        downloadReceiptPath: receiptCoreutilsOnly,
        missingPeer: PAIR_PEERS.findutils,
        localDistDirs,
        verifyBundle: stubPairVerifier,
        writeLocalXargs: makeLocalXargsWriter(matchingEnv),
        runCommand: rec1.run,
      });
      expect(res1.passed).toBe(true);
      expect(res1.findutilsBundleManifestSha256).toBeNull();
      expect(rec1.commands).toEqual(["run build:xargs", "test tests/echo-wasi.test.ts"]);

      // Mismatched local xargs environment must fail before echo-wasi tests run.
      const rec1Drift = createCommandRecorder();
      expect(() =>
        runPairQualification({
          repoRoot: REPO_ROOT,
          bundlesDir,
          downloadReceiptPath: receiptCoreutilsOnly,
          missingPeer: PAIR_PEERS.findutils,
          localDistDirs,
          verifyBundle: stubPairVerifier,
          writeLocalXargs: makeLocalXargsWriter(driftedEnv),
          runCommand: rec1Drift.run,
        }),
      ).toThrow(/disagrees with peer bundle/);
      expect(rec1Drift.commands).toEqual(["run build:xargs"]);

      // 2) findutils bundle + local echo (missingPeer = coreutils)
      const receiptFindutilsOnly = join(scratch, "receipt-findutils.json");
      writeFileSync(
        receiptFindutilsOnly,
        JSON.stringify({
          schema: DOWNLOAD_RECEIPT_SCHEMA,
          sha: identity.sourceCommit,
          runId: identity.runId ?? "local",
          runAttempt: identity.runAttempt ?? "1",
          artifacts: [{ family: PAIR_PEERS.findutils }],
        }),
      );
      const rec2 = createCommandRecorder();
      const res2 = runPairQualification({
        repoRoot: REPO_ROOT,
        bundlesDir,
        downloadReceiptPath: receiptFindutilsOnly,
        missingPeer: PAIR_PEERS.coreutils,
        localDistDirs,
        verifyBundle: stubPairVerifier,
        writeLocalEcho: makeLocalEchoWriter(matchingEnv),
        runCommand: rec2.run,
      });
      expect(res2.passed).toBe(true);
      expect(res2.coreutilsBundleManifestSha256).toBeNull();
      expect(rec2.commands).toEqual(["run build:echo", "test tests/echo-wasi.test.ts"]);

      // Mismatched local echo environment must fail before echo-wasi tests run.
      const rec2Drift = createCommandRecorder();
      expect(() =>
        runPairQualification({
          repoRoot: REPO_ROOT,
          bundlesDir,
          downloadReceiptPath: receiptFindutilsOnly,
          missingPeer: PAIR_PEERS.coreutils,
          localDistDirs,
          verifyBundle: stubPairVerifier,
          writeLocalEcho: makeLocalEchoWriter(driftedEnv),
          runCommand: rec2Drift.run,
        }),
      ).toThrow(/disagrees with peer bundle/);
      expect(rec2Drift.commands).toEqual(["run build:echo"]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
