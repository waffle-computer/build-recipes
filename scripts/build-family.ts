import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling"
import { writeEchoPairEvidence } from "../packages/coreutils/scripts/echo-artifact.ts"
import { prepareChecksumSource } from "../packages/coreutils/scripts/prepare-checksum-source.ts"
import { prepareUtilitiesSource } from "../packages/coreutils/scripts/prepare-utilities-source.ts"
import {
  populateCoreutilsSnapshot,
  restoreCoreutilsSnapshot,
} from "../packages/coreutils/scripts/staged-cache.ts"
import { writeXargsArtifact } from "../packages/findutils/scripts/xargs-artifact.ts"
import {
  collectBundleSubtreeFiles,
  FAMILY_BUNDLE_SCHEMA,
  verifyFamilyBundleDirectory,
  type FamilyBundleEvidenceFile,
  type FamilyBundleGateResult,
  type FamilyBundleManifest,
  type FamilyBundleProgramRecord,
  type FamilyBundlePublicFile,
} from "../tools/family-bundle.ts"
import {
  verifyFamilyOfflineProof,
  type OfflineRawRebuildCallback,
} from "../tools/offline/family-offline-proof.ts"
import {
  browserHelpers,
  deriveUpstreamsFromSourceLock,
  FAMILY_EXTRA_EVIDENCE_FILES,
  FAMILY_LICENSE_METADATA,
  ONBOARDED_FAMILIES_LIST,
  QUALIFICATION_MODE,
  readFamilyInventory,
  type OnboardedFamily,
} from "../tools/family-spec.ts"
import { computeFamilyInputDigest } from "../tools/program-staged-cache-key.ts"
import { LINKED_ARTIFACTS, verifyLinkedInventoryArtifacts } from "../tools/linked-artifacts.ts"
import { admitProgramArtifacts } from "../tools/program-admission.ts"
import {
  collectFamilySpdxClosure,
  SPDX_COMPONENT_ROLE,
  type AdmittedLogicalArtifact,
  type CargoGraphInput,
} from "../tools/program-license-closure.ts"
import { populateProgramSnapshot, restoreProgramSnapshot } from "../tools/program-staged-cache.ts"
import type { StagedProgramFamily } from "../tools/staged-cache-snapshot.ts"
import {
  expectedMediaTypeForFilename,
  FAMILY,
  PYTHON_CONTRACT,
  type CanonicalFamily,
} from "../tools/release-schema.ts"
import { assertNoSymlinkPath, readCommittedSdkLock } from "../tools/runtime-bootstrap.ts"
import {
  defaultSdkCacheDir,
  resolvePinnedWafflifyCli,
  verifyAndLoadInstalledSdk,
} from "../tools/wafflify-cli.ts"

const REPO_ROOT = resolve(import.meta.dirname, "..")

export { ONBOARDED_FAMILIES_LIST, type OnboardedFamily }

interface GateCommand {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
}

interface RawRouteCheck {
  readonly routeId: string
  readonly wasmPath: string
}

interface FamilyProducerSpec {
  readonly family: OnboardedFamily
  readonly prepareSteps: readonly GateCommand[]
  readonly buildSteps: readonly GateCommand[]
  readonly postRestoreBuildSteps: readonly GateCommand[]
  readonly verifySteps: readonly GateCommand[]
  readonly rawRoutes: readonly RawRouteCheck[]
  readonly rebuildRaw?: OfflineRawRebuildCallback
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function pkgDir(family: OnboardedFamily): string {
  return resolve(REPO_ROOT, "packages", family)
}

function coreutilsRawRoutes(): RawRouteCheck[] {
  const routes: RawRouteCheck[] = []
  for (const route of LINKED_ARTIFACTS) {
    if (route.packageName !== FAMILY.COREUTILS) continue
    for (const command of route.commands) {
      routes.push({
        routeId: route.id,
        wasmPath: resolve(
          REPO_ROOT,
          ".build/coreutils",
          route.target,
          "release",
          `${command}.wasm`,
        ),
      })
    }
  }
  return routes
}

function buildFamilySpecs(): Readonly<Record<OnboardedFamily, FamilyProducerSpec>> {
  return {
    awk: {
      family: "awk",
      prepareSteps: [],
      buildSteps: [
        { name: "awk:build", command: "bun", args: ["run", "prepare:package"], cwd: pkgDir("awk") },
        { name: "awk:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("awk") },
      ],
      postRestoreBuildSteps: [
        { name: "awk:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("awk") },
      ],
      verifySteps: [
        {
          name: "awk:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("awk"),
        },
        {
          name: "awk:test:oracle",
          command: "bun",
          args: ["run", "test:oracle"],
          cwd: pkgDir("awk"),
        },
        { name: "awk:test:wasm", command: "bun", args: ["run", "test:wasm"], cwd: pkgDir("awk") },
        { name: "awk:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("awk") },
        {
          name: "awk:test:artifacts",
          command: "bun",
          args: ["run", "test:artifacts"],
          cwd: pkgDir("awk"),
        },
        { name: "awk:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("awk") },
      ],
      rawRoutes: [
        {
          routeId: "awk-onetrueawk-c",
          wasmPath: resolve(REPO_ROOT, ".build/awk/wasm32-wasip1/release/awk.wasm"),
        },
      ],
    },
    coreutils: {
      family: "coreutils",
      prepareSteps: [
        {
          name: "coreutils:prepare:clear",
          command: "bun",
          args: ["scripts/build-clear.ts", "--prepare-only"],
          cwd: pkgDir("coreutils"),
        },
      ],
      buildSteps: [
        {
          name: "coreutils:native-checksum-oracle",
          command: "bun",
          args: ["scripts/build-native-checksum-oracle.ts"],
          cwd: pkgDir("coreutils"),
          env: {
            GNU_CHECKSUM_ORACLE_ROOT: resolve(REPO_ROOT, ".build/gnu-checksum-native-oracle"),
            GNU_CHECKSUM_ORACLE_SCRATCH_ROOT:
              process.env.GNU_CHECKSUM_ORACLE_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? tmpdir(),
          },
        },
        {
          name: "coreutils:build:clear",
          command: "bun",
          args: ["run", "build:clear"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:build:echo",
          command: "bun",
          args: ["run", "build:echo"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:build:utilities",
          command: "bun",
          args: ["run", "build:utilities"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:build:checksums",
          command: "bun",
          args: ["run", "build:checksums"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:build:remaining",
          command: "bun",
          args: ["run", "build:remaining"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("coreutils"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "coreutils:native-checksum-oracle",
          command: "bun",
          args: ["scripts/build-native-checksum-oracle.ts"],
          cwd: pkgDir("coreutils"),
          env: {
            GNU_CHECKSUM_ORACLE_ROOT: resolve(REPO_ROOT, ".build/gnu-checksum-native-oracle"),
            GNU_CHECKSUM_ORACLE_SCRATCH_ROOT:
              process.env.GNU_CHECKSUM_ORACLE_SCRATCH_ROOT ?? process.env.RUNNER_TEMP ?? tmpdir(),
          },
        },
        {
          name: "coreutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("coreutils"),
        },
      ],
      verifySteps: [
        {
          name: "coreutils:test:build-routes",
          command: "bun",
          args: ["run", "test:build-routes"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:native",
          command: "bun",
          args: ["run", "test:native"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:clear:wasi",
          command: "bun",
          args: ["run", "test:clear:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:date:wasi",
          command: "bun",
          args: ["run", "test:date:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:nl:wasi",
          command: "bun",
          args: ["run", "test:nl:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:ls:wasi",
          command: "bun",
          args: ["run", "test:ls:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:checksums:wasi",
          command: "bun",
          args: ["run", "test:checksums:wasi"],
          cwd: pkgDir("coreutils"),
          env: {
            GNU_CHECKSUM_ORACLE_ROOT: resolve(REPO_ROOT, ".build/gnu-checksum-native-oracle"),
          },
        },
        {
          name: "coreutils:test:utilities:wasi",
          command: "bun",
          args: ["run", "test:utilities:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:test:cwd:wasi",
          command: "bun",
          args: ["run", "test:cwd:wasi"],
          cwd: pkgDir("coreutils"),
        },
        {
          name: "coreutils:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("coreutils"),
        },
      ],
      rawRoutes: coreutilsRawRoutes(),
    },
    diffutils: {
      family: "diffutils",
      prepareSteps: [],
      buildSteps: [
        {
          name: "diffutils:native-oracle",
          command: "bun",
          args: ["run", "native-oracle"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:build",
          command: "bun",
          args: ["run", "prepare:package"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("diffutils"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "diffutils:native-oracle",
          command: "bun",
          args: ["run", "native-oracle"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("diffutils"),
        },
      ],
      verifySteps: [
        {
          name: "diffutils:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("diffutils"),
        },
        { name: "diffutils:test", command: "bun", args: ["run", "test"], cwd: pkgDir("diffutils") },
        {
          name: "diffutils:test:wasi",
          command: "bun",
          args: ["run", "test:wasi"],
          cwd: pkgDir("diffutils"),
        },
        {
          name: "diffutils:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("diffutils"),
        },
      ],
      rawRoutes: [
        {
          routeId: "diffutils-gnu-c",
          wasmPath: resolve(pkgDir("diffutils"), ".build/build/src/diff"),
        },
        {
          routeId: "diffutils-gnu-c",
          wasmPath: resolve(pkgDir("diffutils"), ".build/build/src/cmp"),
        },
      ],
    },
    findutils: {
      family: "findutils",
      prepareSteps: [],
      buildSteps: [
        {
          name: "findutils:build",
          command: "bun",
          args: ["run", "build"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("findutils"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "findutils:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("findutils"),
        },
      ],
      verifySteps: [
        {
          name: "findutils:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:build-route",
          command: "bun",
          args: ["run", "test:build-route"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:native",
          command: "bun",
          args: ["run", "test:native"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:find:wasi",
          command: "bun",
          args: ["run", "test:find:wasi"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:xargs:wasi",
          command: "bun",
          args: ["run", "test:xargs:wasi"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:test:packed:wasi",
          command: "bun",
          args: ["run", "test:packed:wasi"],
          cwd: pkgDir("findutils"),
        },
        {
          name: "findutils:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("findutils"),
        },
      ],
      rawRoutes: [
        {
          routeId: "findutils-find-rust",
          wasmPath: resolve(REPO_ROOT, ".build/findutils/wasm32-wasip1/release/find.wasm"),
        },
        {
          routeId: "findutils-xargs-rust",
          wasmPath: resolve(REPO_ROOT, ".build/findutils/wasm32-wasip1/release/xargs.wasm"),
        },
      ],
    },
    "git-wasi": {
      family: "git-wasi",
      prepareSteps: [
        {
          name: "git-wasi:prepare",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--prepare"],
          cwd: pkgDir("git-wasi"),
        },
      ],
      buildSteps: [
        {
          name: "git-wasi:prepare",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--prepare"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:native",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--native"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:build",
          command: "node",
          args: ["scripts/build-git-wasi.ts"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir("git-wasi"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "git-wasi:prepare",
          command: "node",
          args: ["scripts/build-git-wasi.ts", "--prepare"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:notices",
          command: "node",
          args: ["scripts/notices.ts"],
          cwd: pkgDir("git-wasi"),
        },
      ],
      verifySteps: [
        {
          name: "git-wasi:test:source",
          command: "node",
          args: ["--test", "tests/source.test.ts"],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
        {
          name: "git-wasi:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("git-wasi"),
        },
        {
          name: "git-wasi:test:wasi",
          command: "bun",
          // Run each WASI test file in its own sequential Bun process so Worker churn
          // stays bounded below Bun 1.4.4's mimalloc teardown corruption threshold.
          args: ["run", "test:wasi"],
          cwd: pkgDir("git-wasi"),
          env: { GIT_WASI_CHECK_ARTIFACTS: "1" },
        },
      ],
      rawRoutes: [
        {
          routeId: "git-wasi-upstream-c",
          wasmPath: resolve(REPO_ROOT, ".build/git-wasi/wasm32-wasip1-threads/release/git.wasm"),
        },
      ],
    },
    grep: {
      family: "grep",
      prepareSteps: [],
      buildSteps: [
        {
          name: "grep:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("grep"),
        },
        {
          name: "grep:build",
          command: "bun",
          args: ["run", "prepare:package"],
          cwd: pkgDir("grep"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "grep:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("grep"),
        },
        {
          name: "grep:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("grep"),
        },
      ],
      verifySteps: [
        {
          name: "grep:test:build-route",
          command: "bun",
          args: ["run", "test:build-route"],
          cwd: pkgDir("grep"),
        },
        {
          name: "grep:test:native",
          command: "bun",
          args: ["run", "test:native"],
          cwd: pkgDir("grep"),
        },
        { name: "grep:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("grep") },
        { name: "grep:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("grep") },
      ],
      rawRoutes: [
        {
          routeId: "grep-freebsd-c",
          wasmPath: resolve(REPO_ROOT, ".build/grep/wasm32-wasip1/release/grep.wasm"),
        },
      ],
    },
    jq: {
      family: "jq",
      prepareSteps: [
        {
          name: "jq:prepare",
          command: "node",
          args: ["scripts/build-jq.ts", "--prepare"],
          cwd: pkgDir("jq"),
        },
      ],
      buildSteps: [
        {
          name: "jq:prepare",
          command: "node",
          args: ["scripts/build-jq.ts", "--prepare"],
          cwd: pkgDir("jq"),
        },
        {
          name: "jq:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("jq"),
        },
        { name: "jq:build", command: "bun", args: ["run", "prepare:package"], cwd: pkgDir("jq") },
        { name: "jq:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("jq") },
      ],
      postRestoreBuildSteps: [
        {
          name: "jq:prepare",
          command: "node",
          args: ["scripts/build-jq.ts", "--prepare"],
          cwd: pkgDir("jq"),
        },
        {
          name: "jq:build:native",
          command: "bun",
          args: ["run", "build:native"],
          cwd: pkgDir("jq"),
        },
        { name: "jq:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("jq") },
      ],
      verifySteps: [
        { name: "jq:test:source", command: "bun", args: ["run", "test:source"], cwd: pkgDir("jq") },
        { name: "jq:test:oracle", command: "bun", args: ["run", "test:oracle"], cwd: pkgDir("jq") },
        { name: "jq:test", command: "bun", args: ["run", "test"], cwd: pkgDir("jq") },
        {
          name: "jq:test:upstream",
          command: "bun",
          args: ["run", "test:upstream"],
          cwd: pkgDir("jq"),
        },
        { name: "jq:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("jq") },
        { name: "jq:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("jq") },
      ],
      rawRoutes: [
        {
          routeId: "jq-upstream-c",
          wasmPath: resolve(pkgDir("jq"), ".build/jq-build/jq"),
        },
      ],
    },
    python: {
      family: "python",
      prepareSteps: [
        {
          name: "python:prepare",
          command: "node",
          args: ["scripts/build-python.ts", "--prepare-only"],
          cwd: pkgDir("python"),
        },
      ],
      buildSteps: [
        {
          name: "python:prepare",
          command: "node",
          args: ["scripts/build-python.ts", "--prepare-only"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:build",
          command: "bun",
          args: ["run", "build"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("python"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "python:prepare",
          command: "node",
          args: ["scripts/build-python.ts", "--prepare-only"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("python"),
        },
      ],
      verifySteps: [
        {
          name: "python:test:unit",
          command: "bun",
          args: ["run", "test:unit"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:test:composition",
          command: "bun",
          args: ["run", "test:composition"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:test:build",
          command: "bun",
          args: ["run", "test:build"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:test:node",
          command: "bun",
          args: ["run", "test:node"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:test:network",
          command: "bun",
          args: ["run", "test:network"],
          cwd: pkgDir("python"),
        },
        {
          name: "python:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("python"),
        },
      ],
      rawRoutes: [
        {
          routeId: "python-cpython-c",
          wasmPath: resolve(REPO_ROOT, ".build/python/wasm32-wasip1/release/python.wasm"),
        },
      ],
    },
    ripgrep: {
      family: "ripgrep",
      prepareSteps: [
        {
          name: "ripgrep:prepare",
          command: "bun",
          args: ["scripts/build-rg.ts", "--prepare-only"],
          cwd: pkgDir("ripgrep"),
        },
      ],
      buildSteps: [
        {
          name: "ripgrep:prepare",
          command: "bun",
          args: ["scripts/build-rg.ts", "--prepare-only"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:fetch",
          command: "cargo",
          args: [
            "fetch",
            "--locked",
            "--manifest-path",
            resolve(pkgDir("ripgrep"), ".sources/ripgrep/Cargo.toml"),
          ],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:build",
          command: "bun",
          args: ["run", "build"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:build:threads",
          command: "bun",
          args: ["run", "build:threads"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("ripgrep"),
        },
      ],
      postRestoreBuildSteps: [
        {
          name: "ripgrep:prepare",
          command: "bun",
          args: ["scripts/build-rg.ts", "--prepare-only"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:fetch",
          command: "cargo",
          args: [
            "fetch",
            "--locked",
            "--manifest-path",
            resolve(pkgDir("ripgrep"), ".sources/ripgrep/Cargo.toml"),
          ],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:notices",
          command: "bun",
          args: ["run", "notices"],
          cwd: pkgDir("ripgrep"),
        },
      ],
      verifySteps: [
        {
          name: "ripgrep:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:test:wasi",
          command: "bun",
          args: ["run", "test:wasi"],
          cwd: pkgDir("ripgrep"),
        },
        {
          name: "ripgrep:typecheck",
          command: "bun",
          args: ["run", "typecheck"],
          cwd: pkgDir("ripgrep"),
        },
      ],
      rawRoutes: [
        {
          routeId: "ripgrep-rust",
          wasmPath: resolve(REPO_ROOT, ".build/ripgrep/wasm32-wasip1/release/rg.wasm"),
        },
        {
          routeId: "ripgrep-threads-rust",
          wasmPath: resolve(REPO_ROOT, ".build/ripgrep/wasm32-wasip1-threads/release/rg.wasm"),
        },
      ],
    },
    sed: {
      family: "sed",
      prepareSteps: [],
      buildSteps: [
        { name: "sed:build", command: "bun", args: ["run", "build"], cwd: pkgDir("sed") },
        { name: "sed:notices", command: "bun", args: ["run", "notices"], cwd: pkgDir("sed") },
      ],
      postRestoreBuildSteps: [
        { name: "sed:notices", command: "bun", args: ["run", "notices"], cwd: pkgDir("sed") },
      ],
      verifySteps: [
        {
          name: "sed:test:source",
          command: "bun",
          args: ["run", "test:source"],
          cwd: pkgDir("sed"),
        },
        { name: "sed:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("sed") },
        { name: "sed:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("sed") },
      ],
      rawRoutes: [
        {
          routeId: "sed-uutils-rust",
          wasmPath: resolve(REPO_ROOT, ".build/sed/wasm32-wasip1/release/sed.wasm"),
        },
      ],
    },
    tar: {
      family: "tar",
      prepareSteps: [
        {
          name: "tar:prepare",
          command: "node",
          args: ["scripts/build-tar.ts", "--prepare"],
          cwd: pkgDir("tar"),
        },
      ],
      buildSteps: [
        {
          name: "tar:prepare",
          command: "node",
          args: ["scripts/build-tar.ts", "--prepare"],
          cwd: pkgDir("tar"),
        },
        {
          name: "tar:native",
          command: "node",
          args: ["scripts/build-tar.ts", "--native"],
          cwd: pkgDir("tar"),
        },
        { name: "tar:build", command: "node", args: ["scripts/build-tar.ts"], cwd: pkgDir("tar") },
        { name: "tar:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("tar") },
      ],
      postRestoreBuildSteps: [
        {
          name: "tar:prepare",
          command: "node",
          args: ["scripts/build-tar.ts", "--prepare"],
          cwd: pkgDir("tar"),
        },
        { name: "tar:notices", command: "node", args: ["scripts/notices.ts"], cwd: pkgDir("tar") },
      ],
      verifySteps: [
        {
          name: "tar:test:native",
          command: "node",
          args: ["scripts/test-native.ts"],
          cwd: pkgDir("tar"),
        },
        {
          name: "tar:test:source",
          command: "node",
          args: ["--test", "tests/source.test.ts"],
          cwd: pkgDir("tar"),
          env: { TAR_CHECK_ARTIFACTS: "1" },
        },
        { name: "tar:typecheck", command: "bun", args: ["run", "typecheck"], cwd: pkgDir("tar") },
        { name: "tar:test:wasi", command: "bun", args: ["run", "test:wasi"], cwd: pkgDir("tar") },
      ],
      rawRoutes: [
        {
          routeId: "tar-libarchive-c",
          wasmPath: resolve(REPO_ROOT, ".build/tar/wasm32-wasip1/release/tar.wasm"),
        },
      ],
    },
  }
}

export function rawRoutesForFamily(family: OnboardedFamily): readonly RawRouteCheck[] {
  return buildFamilySpecs()[family].rawRoutes
}

function stripTokens(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env }
  delete cleaned.GITHUB_TOKEN
  delete cleaned.GH_TOKEN
  return cleaned
}

function runGate(step: GateCommand, gates: FamilyBundleGateResult[]): void {
  execFileSync(step.command, Array.from(step.args), {
    cwd: step.cwd,
    env: stripTokens({ ...process.env, ...step.env }),
    stdio: "inherit",
    maxBuffer: 32 * 1024 * 1024,
  })
  gates.push({ name: step.name, passed: true })
}

function gitRevParse(spec: string): string {
  return execFileSync("git", ["rev-parse", spec], { cwd: REPO_ROOT, encoding: "utf8" }).trim()
}

export function parseCliArgs(argv: readonly string[]): {
  readonly family: OnboardedFamily
  readonly bundleDir?: string
  readonly stagedCacheDir?: string
  readonly skipBuild: boolean
  readonly prepareOnly: boolean
} {
  const familyArg = argv[0]
  assert.ok(
    familyArg && (ONBOARDED_FAMILIES_LIST as readonly string[]).includes(familyArg),
    `Usage: bun scripts/build-family.ts <${ONBOARDED_FAMILIES_LIST.join("|")}> [--bundle-dir <dir>] [--staged-cache-dir <dir>] [--skip-build] [--prepare-only]`,
  )
  let bundleDir: string | undefined
  let stagedCacheDir: string | undefined
  let skipBuild = false
  let prepareOnly = false
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--bundle-dir") {
      bundleDir = argv[++i]
      assert.ok(bundleDir, "Missing value for --bundle-dir")
    } else if (arg === "--staged-cache-dir") {
      stagedCacheDir = argv[++i]
      assert.ok(stagedCacheDir, "Missing value for --staged-cache-dir")
    } else if (arg === "--skip-build") {
      skipBuild = true
    } else if (arg === "--prepare-only") {
      prepareOnly = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  assert.ok(!(skipBuild && prepareOnly), "--skip-build and --prepare-only cannot be combined")
  assert.ok(
    !(stagedCacheDir && prepareOnly),
    "--staged-cache-dir and --prepare-only cannot be combined",
  )
  assert.ok(
    !(stagedCacheDir && skipBuild),
    "--staged-cache-dir and --skip-build cannot be combined",
  )
  return {
    family: familyArg as OnboardedFamily,
    bundleDir: bundleDir ? resolve(bundleDir) : undefined,
    stagedCacheDir: stagedCacheDir ? resolve(stagedCacheDir) : undefined,
    skipBuild,
    prepareOnly,
  }
}

export function assertSafeBundleTargetDirectory(targetDir: string): void {
  const resolved = resolve(targetDir)
  assert.ok(resolved !== "/", "Refusing to write bundle into filesystem root")
  const parent = dirname(resolved)
  assertNoSymlinkPath(parent)
  if (!existsSync(resolved)) return
  const stat = lstatSync(resolved)
  assert.ok(!stat.isSymbolicLink(), `Refusing to write bundle through symlink: ${resolved}`)
  assert.ok(stat.isDirectory(), `Bundle target exists and is not a directory: ${resolved}`)
  const existing = readdirSync(resolved)
  assert.equal(
    existing.length,
    0,
    `Refusing to overwrite non-empty target directory (${existing.length} entries): ${resolved}`,
  )
}

export function publishStagedBundleDirectory(stagingDir: string, targetDir: string): void {
  const resolvedTarget = resolve(targetDir)
  assertSafeBundleTargetDirectory(resolvedTarget)
  mkdirSync(dirname(resolvedTarget), { recursive: true })
  if (!existsSync(resolvedTarget)) {
    renameSync(stagingDir, resolvedTarget)
    return
  }
  renameSync(join(stagingDir, "public"), join(resolvedTarget, "public"))
  renameSync(join(stagingDir, "evidence"), join(resolvedTarget, "evidence"))
  const stagedSources = join(stagingDir, "sources")
  if (existsSync(stagedSources)) {
    renameSync(stagedSources, join(resolvedTarget, "sources"))
  }
  rmSync(stagingDir, { recursive: true, force: true })
}

function publicFilenameForAdmittedFile(family: OnboardedFamily, base: string): string {
  if (base === "THIRD_PARTY_NOTICES.txt" || base.endsWith(".NOTICES.txt")) {
    return `${family}-NOTICES.txt`
  }
  return base
}

export function cargoGraphsForFamily(family: OnboardedFamily): readonly CargoGraphInput[] {
  if (family === FAMILY.SED) {
    return [{ manifestRoot: pkgDir("sed"), roots: ["shell-sed"], targets: [wasiTarget] }]
  }
  if (family === FAMILY.FINDUTILS) {
    return [{ manifestRoot: REPO_ROOT, roots: ["waffle-findutils-source"], targets: [wasiTarget] }]
  }
  if (family === FAMILY.RIPGREP) {
    const ripgrepRoot = resolve(pkgDir("ripgrep"), ".sources/ripgrep")
    return [
      {
        manifestRoot: ripgrepRoot,
        roots: ["ripgrep"],
        targets: [wasiTarget],
        noDefaultFeatures: true,
      },
      {
        manifestRoot: ripgrepRoot,
        roots: ["ripgrep"],
        targets: [WASI_THREADS_TARGET],
        noDefaultFeatures: true,
        features: "wasi-threads",
      },
    ]
  }
  if (family === FAMILY.COREUTILS) {
    const coreutilsDir = pkgDir("coreutils")
    return [
      {
        manifestRoot: REPO_ROOT,
        roots: [
          "waffle-coreutils",
          "waffle-cut",
          "waffle-tr",
          "waffle-wc",
          "waffle-echo",
          "waffle-date",
        ],
        targets: [wasiTarget],
      },
      {
        manifestRoot: coreutilsDir,
        manifestPath: resolve(coreutilsDir, "crates/checksums/Cargo.toml"),
        roots: ["waffle-coreutils-checksums"],
        targets: [wasiTarget],
      },
      {
        manifestRoot: coreutilsDir,
        manifestPath: resolve(coreutilsDir, "crates/utilities/Cargo.toml"),
        roots: ["waffle-coreutils-utilities"],
        targets: [wasiTarget, WASI_THREADS_TARGET],
      },
    ]
  }
  return []
}

function copyPublicAndBuildSpdx(
  family: OnboardedFamily,
  packageRoot: string,
  admitted: ReturnType<typeof admitProgramArtifacts>,
  publicDir: string,
): {
  readonly publicFiles: FamilyBundlePublicFile[]
  readonly spdx: ReturnType<typeof collectFamilySpdxClosure>
} {
  const licenseMeta = FAMILY_LICENSE_METADATA[family]
  const upstreams = deriveUpstreamsFromSourceLock(REPO_ROOT, family)
  const cargoGraphs = cargoGraphsForFamily(family)
  const publicFiles: FamilyBundlePublicFile[] = []
  const spdxArtifacts: AdmittedLogicalArtifact[] = []
  const recordPublic = (srcPath: string, logicalPath: string, filename: string) => {
    const destPath = join(publicDir, filename)
    copyFileSync(srcPath, destPath)
    const bytes = readFileSync(destPath)
    const digest = sha256Hex(bytes)
    const mediaType = expectedMediaTypeForFilename(filename)
    assert.ok(mediaType, `Disallowed public release filename: ${filename}`)
    publicFiles.push({ logicalPath, filename, bytes: bytes.byteLength, sha256: digest, mediaType })
    spdxArtifacts.push({ path: filename, bytes: bytes.byteLength, sha256: digest })
  }

  for (const relPath of admitted.files) {
    const base = basename(relPath)
    if (base.endsWith(".sizes.json") || base.endsWith(".source.json")) continue
    const publicName = publicFilenameForAdmittedFile(family, base)
    recordPublic(resolve(packageRoot, relPath), relPath, publicName)
  }

  for (const lic of licenseMeta.packageLicenseFiles.concat(licenseMeta.extraLicenseFiles)) {
    recordPublic(resolve(packageRoot, lic.sourceRelative), lic.sourceRelative, lic.publicFilename)
  }

  const spdx = collectFamilySpdxClosure({
    family,
    packageName: family,
    packageVersion: "0.0.0",
    declaredSpdx: licenseMeta.declaredSpdx,
    packageLicensePaths: licenseMeta.packageLicenseFiles.map((entry) => entry.publicFilename),
    admittedRoot: publicDir,
    artifacts: spdxArtifacts,
    upstreams,
    cargoGraphs,
    embeddedLicenseMarkers: admitted.embeddedLicenseMarkers,
  })
  if (cargoGraphs.length > 0) {
    assert.ok(
      spdx.components.some((component) => component.role === SPDX_COMPONENT_ROLE.CARGO_DEPENDENCY),
      `${family}: SPDX closure must contain verified Cargo dependency components`,
    )
  }
  return { publicFiles, spdx }
}

function hasNonEmptyDirectory(directory: string): boolean {
  if (!existsSync(directory)) return false
  const stat = lstatSync(directory)
  if (!stat.isDirectory()) return false
  return readdirSync(directory).length > 0
}

function ensureCargoOfflineMetadataReady(family: OnboardedFamily): void {
  const cleanEnv = stripTokens(process.env)
  if (family === FAMILY.SED) {
    const sedRoot = pkgDir("sed")
    execFileSync(
      "cargo",
      ["fetch", "--locked", "--manifest-path", resolve(sedRoot, "Cargo.toml")],
      {
        cwd: sedRoot,
        env: cleanEnv,
        stdio: "inherit",
      },
    )
    return
  }
  if (family === FAMILY.COREUTILS || family === FAMILY.FINDUTILS) {
    execFileSync(
      "cargo",
      ["fetch", "--locked", "--manifest-path", resolve(REPO_ROOT, "Cargo.toml")],
      {
        cwd: REPO_ROOT,
        env: cleanEnv,
        stdio: "inherit",
      },
    )
  }
  if (family === FAMILY.COREUTILS) {
    prepareChecksumSource()
    prepareUtilitiesSource()
    const coreutilsRoot = pkgDir("coreutils")
    for (const rel of ["crates/checksums/Cargo.toml", "crates/utilities/Cargo.toml"]) {
      execFileSync("cargo", ["fetch", "--locked", "--manifest-path", resolve(coreutilsRoot, rel)], {
        cwd: coreutilsRoot,
        env: cleanEnv,
        stdio: "inherit",
      })
    }
  }
}

function restoreFamilyFromStagedCache(family: OnboardedFamily, cacheDir: string): void {
  if (family === FAMILY.COREUTILS) {
    restoreCoreutilsSnapshot(cacheDir)
    return
  }
  restoreProgramSnapshot(family as StagedProgramFamily, cacheDir)
}

function populateFamilyStagedCache(family: OnboardedFamily, cacheDir: string): void {
  if (family === FAMILY.COREUTILS) {
    populateCoreutilsSnapshot(cacheDir)
    return
  }
  populateProgramSnapshot(family as StagedProgramFamily, cacheDir)
}

function collectEvidenceInventory(stagingDir: string): FamilyBundleEvidenceFile[] {
  const paths = collectBundleSubtreeFiles(stagingDir, "evidence")
    .filter((rel) => rel !== "evidence/manifest.json")
    .concat(collectBundleSubtreeFiles(stagingDir, "sources"))
    .toSorted()
  return paths.map((rel) => {
    const bytes = readFileSync(join(stagingDir, rel))
    return { path: rel, bytes: bytes.byteLength, sha256: sha256Hex(bytes) }
  })
}

function resolveReleaseMetadata(): {
  readonly sourceCommit: string
  readonly releaseTag?: string
} {
  const sourceCommit = gitRevParse("HEAD")
  const proofCommit = process.env.WAFFLE_PROOF_COMMIT?.trim()
  if (proofCommit) {
    assert.equal(
      sourceCommit,
      proofCommit,
      `Checked-out HEAD ${sourceCommit} !== WAFFLE_PROOF_COMMIT ${proofCommit}`,
    )
  }
  const rawTag = process.env.WAFFLE_RELEASE_TAG?.trim()
  const releaseTag = rawTag && rawTag.length > 0 ? rawTag : undefined
  return { sourceCommit, releaseTag }
}

function emitPairEvidenceIfApplicable(family: OnboardedFamily, evidenceDir: string): void {
  const pairDir = join(evidenceDir, "pair-evidence")
  if (family === FAMILY.FINDUTILS) {
    writeXargsArtifact(pairDir, { root: REPO_ROOT })
    return
  }
  if (family === FAMILY.COREUTILS) {
    writeEchoPairEvidence(pairDir, { root: REPO_ROOT })
  }
}

async function verifyFamily(spec: FamilyProducerSpec, gates: FamilyBundleGateResult[]) {
  const evidence = new Map<string, Buffer>()
  const fixtures =
    spec.family === FAMILY.GIT_WASI
      ? (await import("../packages/git-wasi/tests/fixtures.ts")).buildTestFixtures()
      : undefined
  try {
    for (const step of spec.verifySteps) {
      const env = fixtures ? { ...step.env, GIT_WASI_FIXTURES: fixtures.root } : step.env
      runGate({ ...step, env }, gates)
    }
    if (!fixtures) return evidence
    for (const helper of browserHelpers(spec.family)) {
      evidence.set(helper.evidence, readFileSync(fixtures.wasmUrls[helper.id]))
    }
    return evidence
  } finally {
    fixtures?.cleanup()
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const spec = buildFamilySpecs()[args.family]
  const packageRoot = pkgDir(args.family)

  if (args.prepareOnly) {
    const prepareGates: FamilyBundleGateResult[] = []
    for (const step of spec.prepareSteps) runGate(step, prepareGates)
    console.log(
      JSON.stringify({
        family: args.family,
        preparedSteps: prepareGates.map((gate) => gate.name),
      }),
    )
    return
  }

  if (args.skipBuild && process.env.GITHUB_ACTIONS === "true") {
    throw new Error("--skip-build is forbidden under GITHUB_ACTIONS=true")
  }

  const targetBundleDir = args.bundleDir ?? resolve(REPO_ROOT, ".build", "bundles", args.family)
  assertSafeBundleTargetDirectory(targetBundleDir)

  const lockBytes = readFileSync(join(REPO_ROOT, "waffle-sdk.lock.json"))
  const sdkLockSha256 = sha256Hex(lockBytes)
  const lock = readCommittedSdkLock(REPO_ROOT)

  const pkgJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    readonly waffleHostInterface?: number
  }
  assert.equal(
    pkgJson.waffleHostInterface,
    lock.runtime.waffleHostInterface,
    `${args.family} waffleHostInterface (${String(pkgJson.waffleHostInterface)}) !== locked ${lock.runtime.waffleHostInterface}`,
  )

  const cacheDir = defaultSdkCacheDir(REPO_ROOT)
  const sdk = await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir })
  const resolvedCli = await resolvePinnedWafflifyCli(lock, sdk.tooling, { cacheDir })
  resolvedCli.dispose()

  const gates: FamilyBundleGateResult[] = [{ name: "sdk-lock-and-cli", passed: true }]
  const restoredFromStagedCache =
    args.stagedCacheDir !== undefined && hasNonEmptyDirectory(args.stagedCacheDir)
  if (restoredFromStagedCache && args.stagedCacheDir) {
    ensureCargoOfflineMetadataReady(args.family)
    restoreFamilyFromStagedCache(args.family, args.stagedCacheDir)
    gates.push({ name: `${args.family}:staged-cache:restore`, passed: true })
    for (const step of spec.postRestoreBuildSteps) runGate(step, gates)
  } else if (!args.skipBuild) {
    ensureCargoOfflineMetadataReady(args.family)
    for (const step of spec.buildSteps) runGate(step, gates)
  }
  const helperEvidence = await verifyFamily(spec, gates)

  verifyLinkedInventoryArtifacts(
    spec.rawRoutes.map((route) => ({ routeId: route.routeId, wasmPath: route.wasmPath })),
  )
  gates.push({ name: `${args.family}:linked-imports`, passed: true })

  const admitted = admitProgramArtifacts(packageRoot, {
    family: args.family,
    requireCompanions: true,
    requireWasiLibcNotice: true,
  })
  gates.push({ name: `${args.family}:admission`, passed: true })

  const parentDir = dirname(targetBundleDir)
  mkdirSync(parentDir, { recursive: true })
  const stagingDir = mkdtempSync(join(parentDir, `.family-bundle-stage-${args.family}-`))
  try {
    const publicDir = join(stagingDir, "public")
    const evidenceDir = join(stagingDir, "evidence")
    mkdirSync(publicDir, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })
    for (const [path, bytes] of helperEvidence) writeFileSync(join(stagingDir, path), bytes)

    const { publicFiles, spdx } = copyPublicAndBuildSpdx(
      args.family,
      packageRoot,
      admitted,
      publicDir,
    )
    gates.push({ name: `${args.family}:spdx-closure`, passed: true })

    for (const evidenceRel of FAMILY_EXTRA_EVIDENCE_FILES[args.family]) {
      const admittedEvidence = admitted.fileDigests.get(evidenceRel)
      assert.ok(
        admittedEvidence,
        `Extra evidence file "${evidenceRel}" missing from admitted files`,
      )
      const src = resolve(packageRoot, evidenceRel)
      const dest = join(evidenceDir, basename(evidenceRel))
      copyFileSync(src, dest)
      const copiedBytes = readFileSync(dest)
      assert.equal(
        copiedBytes.byteLength,
        admittedEvidence.bytes,
        `Evidence copy length mismatch for ${evidenceRel}`,
      )
      assert.equal(
        sha256Hex(copiedBytes),
        admittedEvidence.sha256,
        `Evidence copy SHA-256 mismatch for ${evidenceRel}`,
      )
    }

    if (!args.skipBuild) {
      const offlineProof = await verifyFamilyOfflineProof({
        repoRoot: REPO_ROOT,
        family: args.family,
        packageRoot,
        sourceCommit: gitRevParse("HEAD"),
        lock,
        sdk,
        spdx,
        publicArtifacts: publicFiles.map((file) => ({
          path: file.filename,
          filename: file.filename,
          bytes: file.bytes,
          sha256: file.sha256,
          mediaType: file.mediaType,
        })),
        admitted,
        rawRoutes: spec.rawRoutes,
        ...(spec.rebuildRaw ? { rebuildRaw: spec.rebuildRaw } : {}),
        evidenceDir,
        sdkCacheDir: cacheDir,
        upstreamArchiveDir: process.env.WAFFLE_UPSTREAM_ARCHIVE_DIR,
      })
      const sourcesDir = join(stagingDir, "sources")
      mkdirSync(sourcesDir, { recursive: true })
      writeFileSync(join(sourcesDir, offlineProof.archiveFilename), offlineProof.archiveData)
      writeFileSync(
        join(evidenceDir, "source-receipt.json"),
        `${JSON.stringify(offlineProof.receipt, null, 2)}\n`,
      )
      gates.push({ name: `${args.family}:offline-source-and-parity`, passed: true })
    }

    if (!args.skipBuild || restoredFromStagedCache) {
      emitPairEvidenceIfApplicable(args.family, evidenceDir)
    }

    const spdxJson = `${JSON.stringify(spdx, null, 2)}\n`
    writeFileSync(join(evidenceDir, "spdx.json"), spdxJson)
    const spdxSha256 = sha256Hex(spdxJson)

    const pkgInventory = readFamilyInventory(REPO_ROOT, args.family)
    const admittedById = new Map(admitted.programs.map((entry) => [entry.id, entry]))
    const programs: FamilyBundleProgramRecord[] = pkgInventory.programs.map((program) => {
      const admittedEntry = admittedById.get(program.id)
      assert.ok(admittedEntry, `Missing admitted program entry for ${program.id}`)
      return {
        id: program.id,
        target: program.target,
        path: program.path,
        aliases: program.aliases,
        ...(program.argv0 ? { argv0: program.argv0 } : {}),
        wasm: `${program.id}.wasm`,
        gzip: `${program.id}.wasm.gz`,
        brotli: `${program.id}.wasm.br`,
        derivation: `${program.id}-program.json`,
        prepared: admittedEntry.prepared,
        ...(admittedEntry.symbolsPath ? { symbols: basename(admittedEntry.symbolsPath) } : {}),
      }
    })

    let qualificationMode: (typeof QUALIFICATION_MODE)[keyof typeof QUALIFICATION_MODE] =
      QUALIFICATION_MODE.FULL
    if (args.skipBuild) {
      qualificationMode = QUALIFICATION_MODE.PARTIAL_SKIP_BUILD
    } else if (restoredFromStagedCache) {
      qualificationMode = QUALIFICATION_MODE.STAGED_CACHE_RESTORE
    }
    const { sourceCommit, releaseTag } = resolveReleaseMetadata()
    const inputDigest = computeFamilyInputDigest(REPO_ROOT, args.family, sourceCommit)
    const evidenceFiles = collectEvidenceInventory(stagingDir)
    const manifest: FamilyBundleManifest = {
      schema: FAMILY_BUNDLE_SCHEMA,
      qualificationMode,
      family: args.family as CanonicalFamily,
      sourceDirectory: `packages/${args.family}`,
      sourceCommit,
      sourceTree: gitRevParse(`HEAD:packages/${args.family}`),
      inputDigest,
      ...(releaseTag ? { releaseTag } : {}),
      runId: process.env.GITHUB_RUN_ID ?? "local",
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "1",
      waffleHostInterface: lock.runtime.waffleHostInterface,
      sdkLockSha256,
      programs,
      publicFiles: publicFiles.toSorted((left, right) =>
        left.filename.localeCompare(right.filename),
      ),
      evidenceFiles,
      spdxSha256,
      gates,
      ...(args.family === FAMILY.PYTHON && admitted.pythonDescriptor
        ? {
            python: {
              producer: PYTHON_CONTRACT.producerFilename,
              stdlib: PYTHON_CONTRACT.stdlibFilename,
              descriptor: admitted.pythonDescriptor,
            },
          }
        : {}),
    }
    writeFileSync(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)

    const verified = verifyFamilyBundleDirectory(stagingDir, args.family, {
      repoRoot: REPO_ROOT,
      expectedSdkLockSha256: sdkLockSha256,
      expectedWaffleHostInterface: lock.runtime.waffleHostInterface,
      ...(releaseTag ? { expectedReleaseTag: releaseTag } : {}),
      allowPartialSkipBuild: args.skipBuild,
    })
    publishStagedBundleDirectory(stagingDir, targetBundleDir)
    if (args.stagedCacheDir && !restoredFromStagedCache) {
      populateFamilyStagedCache(args.family, args.stagedCacheDir)
    }
    console.log(
      JSON.stringify(
        {
          family: verified.manifest.family,
          qualificationMode: verified.manifest.qualificationMode,
          bundleDir: targetBundleDir,
          manifestSha256: verified.manifestSha256,
          publicFileCount: verified.manifest.publicFiles.length,
          gateCount: verified.manifest.gates.length,
        },
        null,
        2,
      ),
    )
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1] as string)).href === import.meta.url

if (isEntrypoint) {
  await main()
}
