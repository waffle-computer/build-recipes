import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, setDefaultTimeout, test } from "bun:test";
import { programOptimizerPath, WASI_THREADS_TARGET, wasiTarget } from "@waffle-os/runtime/tooling";
import { rawRoutesForFamily } from "../../scripts/build-family.ts";
import { findLinkedRoute } from "../linked-artifacts.ts";
import { wasiLibcNotices } from "../notices/library-notices.ts";
import { PYTHON_UPSTREAM_ARCHIVE } from "../payloads/python-descriptor.ts";
import { admitProgramArtifacts } from "../program-admission.ts";
import { BASH_PROGRAM_ID, FAMILY, GIT_PROGRAM_ID } from "../release-schema.ts";
import { readCommittedSdkLock, sha256Hex } from "../runtime-bootstrap.ts";
import { STATIC_LIBRARY, STATIC_LIBS_LOCK_PATH } from "../static-libraries.ts";
import { defaultSdkCacheDir, verifyAndLoadInstalledSdk } from "../wafflify-cli.ts";
import {
  assertFamilySourcesCommitted,
  type FamilyOfflineProofOptions,
} from "./family-offline-proof.ts";
import {
  buildPublicAndSpdxForAdmitted,
  createSourceRepository,
  resolveAvailableWasiLibcArchiveDir,
  stageFixtureWithNode,
} from "./offline-proof-fixture.ts";
import { cachedUpstreamArchiveFilename } from "./upstream-archives.ts";

setDefaultTimeout(120_000);

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const OTHER_LIST = ["_start"];
const BUILT_LIST = ["_start", "rare"];
const OPTIMIZATION_LEVELS = "tools/linked-artifacts.ts";
const PYTHON_PIN = "tools/payloads/python-descriptor.ts";
const OTHER_SHA256 = "0".repeat(64);
const UNTRACKED = "tools/untracked.ts";
const EXECUTABLE = "scripts/with-build-cache.sh";

type ForkingFamily = typeof FAMILY.BASH | typeof FAMILY.GIT_WASI;

type Proof = typeof import("./family-offline-proof.ts");

interface SourceLock {
  readonly upstream: Record<string, { archiveSha256: string; archiveBytes: number }>;
}

/** Pins a few bytes in place of an upstream's archive, which would be a download of megabytes. */
function pinSmallArchive(lockPath: string, upstream: string, archiveDir: string): void {
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as SourceLock;
  const pin = lock.upstream[upstream];
  assert.ok(pin, `${lockPath} has no ${upstream}`);
  const bytes = Buffer.from(`The archive of ${upstream}`);
  pin.archiveSha256 = sha256Hex(bytes);
  pin.archiveBytes = bytes.byteLength;
  writeFileSync(lockPath, JSON.stringify(lock));
  writeFileSync(join(archiveDir, cachedUpstreamArchiveFilename(pin.archiveSha256)), bytes);
}

/** Functions that fork through `$rare`. Copies of less than 128 KiB stay inside the program, where no list splits them. */
const MANY_FORKING_FUNCTIONS = Array.from(
  { length: 1_500 },
  (_, index) => `(func (export "f${index}") (param i32) (result i32)
    (call $rare)
    (i32.store (i32.const ${1024 + index * 4}) (local.get 0))
    (call $rare)
    (i32.mul (local.get 0) (i32.const ${index + 3})))`,
).join("\n");

/** One of the fork fixtures with more functions that can be on the stack in a fork. */
function compileForkingGuest(rawWasm: string, fixture: string): void {
  mkdirSync(dirname(rawWasm), { recursive: true });
  const module = readFileSync(
    resolve(import.meta.dirname, "../threads", fixture),
    "utf8",
  ).trimEnd();
  // The store keeps the optimizer from merging $rare with a $_start that has the same body.
  const input = `${module.slice(0, -1)}
    (func $rare (export "rare")
      (i32.store (i32.const 512) (i32.const 1))
      (drop (call $suspend (call $reserve) (call $resume))))
    ${MANY_FORKING_FUNCTIONS})`;
  const flags = ["-", "-g", "--enable-threads", "--enable-bulk-memory", "--emit-target-features"];
  const optimizer = programOptimizerPath(REPO_ROOT, process.env);
  execFileSync(optimizer, flags.concat("-o", rawWasm), { input });
}

/** A repository, and a build of `id` that was staged with `BUILT_LIST` and the levels of the tables here. */
async function buildFixture(
  scratch: string,
  family: ForkingFamily,
  id: typeof BASH_PROGRAM_ID | typeof GIT_PROGRAM_ID,
) {
  const repository = createSourceRepository(scratch);
  const inRepository = (path: string) => join(repository.root, path);
  symlinkSync(resolve(REPO_ROOT, "node_modules"), inRepository("node_modules"));
  const upstreamArchiveDir = join(scratch, "upstream-archives");
  const distDir = join(scratch, "dist");
  mkdirSync(upstreamArchiveDir);
  mkdirSync(distDir);
  pinSmallArchive(inRepository(`packages/${family}/sources.lock.json`), id, upstreamArchiveDir);
  if (family === FAMILY.GIT_WASI) {
    pinSmallArchive(inRepository(STATIC_LIBS_LOCK_PATH), STATIC_LIBRARY.ZLIB, upstreamArchiveDir);
  }

  const rawWasm = join(scratch, "raw", `${id}.wasm`);
  const isThreaded = family === FAMILY.GIT_WASI;
  const linkedRoute = findLinkedRoute(family, id, isThreaded ? WASI_THREADS_TARGET : wasiTarget);
  assert.ok(linkedRoute);
  compileForkingGuest(
    rawWasm,
    isThreaded ? "threaded-fork-fixture.wat" : "ordinary-continuation-fixture.wat",
  );
  const verification = {
    forkProfile: "continuation",
    ...(isThreaded ? { target: WASI_THREADS_TARGET } : {}),
  } as const;
  stageFixtureWithNode(rawWasm, join(distDir, `${id}.wasm`), {
    verification,
    usualForks: BUILT_LIST,
    // The descriptor records it, so parity needs the level of the replay.
    optimizationLevel: linkedRoute.optimizationLevel,
  });
  writeFileSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), wasiLibcNotices());
  const admitted = admitProgramArtifacts(scratch, {
    family,
    requireCompanions: true,
    files: readdirSync(distDir)
      .filter((file) => /\.(wasm|json|txt)$/.test(file))
      .map((file) => `dist/${file}`),
  });
  expect(admitted.programs[0]?.copies).toHaveLength(2);

  const lock = readCommittedSdkLock(REPO_ROOT);
  const sdkCacheDir = defaultSdkCacheDir(REPO_ROOT);
  const [route] = rawRoutesForFamily(family);
  assert.ok(route);
  const options = {
    repoRoot: repository.root,
    family,
    packageRoot: scratch,
    lock,
    sdk: await verifyAndLoadInstalledSdk(REPO_ROOT, lock, { cacheDir: sdkCacheDir }),
    ...buildPublicAndSpdxForAdmitted(family, scratch, admitted.files, {
      repoRoot: repository.root,
      sourceCommit: repository.firstCommit,
    }),
    admitted,
    rawRoutes: [{ routeId: route.routeId, wasmPath: rawWasm }],
    sdkCacheDir,
    wasiLibcArchiveDir: resolveAvailableWasiLibcArchiveDir(),
    upstreamArchiveDir,
    verificationOverride: verification,
  };
  return {
    commitEdits: repository.commitEdits,
    write: (path: string, contents: string) => writeFileSync(inRepository(path), contents),
    replace(path: string, from: string, to: string): void {
      const source = readFileSync(inRepository(path), "utf8");
      assert.equal(source.split(from).length, 2, `${path} must have ${from} once`);
      writeFileSync(inRepository(path), source.replace(from, to));
    },
    /**
     * Runs the repository's own proof, as a build does, so edits of its tables and pins count. It is
     * loaded once, by the first call.
     */
    async prove(sourceCommit: string, changed: Partial<FamilyOfflineProofOptions> = {}) {
      const path = inRepository("tools/offline/family-offline-proof.ts");
      const { verifyFamilyOfflineProof } = (await import(path)) as Proof;
      return verifyFamilyOfflineProof({ ...options, sourceCommit, ...changed });
    },
  };
}

async function withScratch(body: (scratch: string) => Promise<void>): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-committed-source-"));
  try {
    await body(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The whole list of files that a refusal names. */
function refusalOf(files: readonly string[]) {
  return (error: Error) => {
    expect(error.message).toEndWith(`Commit or remove:\n${files.join("\n")}`);
    return true;
  };
}

function mismatchOf(id: string): RegExp {
  return new RegExp(`Reconstructed (size|sha256) mismatch for dist/${id}`);
}

for (const [family, id] of [
  [FAMILY.BASH, BASH_PROGRAM_ID],
  [FAMILY.GIT_WASI, GIT_PROGRAM_ID],
] as const) {
  test(`${id}: a proof uses the committed list of usual forks and refuses an edited one`, () =>
    withScratch(async (scratch) => {
      const list = `packages/${family}/usual-forks.json`;
      const fixture = await buildFixture(scratch, family, id);
      fixture.write(list, JSON.stringify(OTHER_LIST));
      const other = fixture.commitEdits();
      await assert.rejects(fixture.prove(other), mismatchOf(id));

      fixture.write(list, JSON.stringify(BUILT_LIST));
      await assert.rejects(fixture.prove(other), refusalOf([list]));

      const built = fixture.commitEdits();
      const proof = await fixture.prove(built);
      expect(proof.replayedPrograms).toEqual([id]);
      await assert.rejects(fixture.prove(other), {
        message: new RegExp(`is for commit ${other}, but the checkout is at ${built}`),
      });
    }));
}

test("a proof refuses an edited optimization level, an edited pin and an untracked file", () =>
  withScratch(async (scratch) => {
    const fixture = await buildFixture(scratch, FAMILY.BASH, BASH_PROGRAM_ID);
    fixture.write("packages/bash/usual-forks.json", JSON.stringify(BUILT_LIST));
    const built = fixture.commitEdits();
    fixture.replace(OPTIMIZATION_LEVELS, "OptimizationLevel.Speed", "OptimizationLevel.Size");
    fixture.replace(PYTHON_PIN, PYTHON_UPSTREAM_ARCHIVE.sha256, OTHER_SHA256);
    const edits = refusalOf([OPTIMIZATION_LEVELS, PYTHON_PIN]);
    await assert.rejects(fixture.prove(built), edits);
    await assert.rejects(fixture.prove(built, { family: FAMILY.PYTHON }), edits);

    // Once committed they are the source, and the build does not match it.
    const committed = fixture.commitEdits();
    await assert.rejects(fixture.prove(committed), mismatchOf(BASH_PROGRAM_ID));
    await assert.rejects(
      fixture.prove(committed, { family: FAMILY.PYTHON }),
      new RegExp(`Missing pre-downloaded cpython archive .*${OTHER_SHA256}`),
    );

    fixture.write(UNTRACKED, "");
    await assert.rejects(fixture.prove(committed), refusalOf([UNTRACKED]));
  }));

test("a proof refuses an edit that git status leaves out, and a lost execute bit", () =>
  withScratch(async (scratch) => {
    const { root, git, firstCommit } = createSourceRepository(scratch);
    const check = () => assertFamilySourcesCommitted(root, FAMILY.BASH, firstCommit);
    check();
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      git(["update-index", `--${flag}`, OPTIMIZATION_LEVELS]);
      appendFileSync(join(root, OPTIMIZATION_LEVELS), "\n");
      expect(git(["status", "--porcelain"])).toBe("");
      assert.throws(check, refusalOf([OPTIMIZATION_LEVELS]));
      git(["update-index", `--no-${flag}`, OPTIMIZATION_LEVELS]);
      git(["checkout", "--quiet", "--", OPTIMIZATION_LEVELS]);
    }
    check();

    chmodSync(join(root, EXECUTABLE), 0o655);
    assert.throws(check, refusalOf([EXECUTABLE]));
    chmodSync(join(root, EXECUTABLE), 0o744);
    check();
  }));
