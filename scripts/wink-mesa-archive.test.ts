import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wasiTarget } from "@waffle-os/runtime/tooling";
import {
  computeWinkBuildId,
  ensureMesaSourceCache,
  verifyOfflineWinkPreflight,
  type MesaUpstreamPin,
} from "../packages/wink/scripts/build-wink.ts";
import {
  applyEnvOverrides,
  ensureAtomicPinnedSourceCache,
  restoreEnv,
  sourcesLock,
} from "../packages/wink/scripts/common.ts";
import {
  createMesaFixture,
  MESA_FIXTURE_SOURCE,
  type MesaFixture,
} from "../packages/wink/tests/mesa-fixture.ts";

/** The setup runs many Git commands, which can take seconds on a busy machine. */
setDefaultTimeout(60_000);

const PARENT_SOURCE = "project('parent')\n";
const CHILD_SOURCE = "project('child')\n";

let scratch: string;
let archives: string;
let mesa: MesaFixture;
let parentCommit: string;
let childCommit: string;
let parentSha256: string;
let childSha256: string;

function mesaPin(revision: string, archiveSha256: string): MesaUpstreamPin {
  const archive = `https://invalid.example.test/mesa/archive/${revision}.tar.gz`;
  return { repository: mesa.repository, revision, archive, archiveSha256 };
}

function withEnv<T>(overrides: Readonly<Record<string, string | undefined>>, run: () => T): T {
  const saved = applyEnvOverrides(overrides);
  try {
    return run();
  } finally {
    restoreEnv(saved);
  }
}

function offline<T>(run: () => T): T {
  return withEnv({ WAFFLE_UPSTREAM_ARCHIVE_DIR: archives }, run);
}

function online<T>(run: () => T): T {
  return withEnv({ WAFFLE_UPSTREAM_ARCHIVE_DIR: undefined }, run);
}

function preflight(mesaWink: MesaUpstreamPin): void {
  verifyOfflineWinkPreflight(archives, wasiTarget, { ...sourcesLock.upstreams, mesaWink });
}

function selectedSource(cacheDir: string, pin: MesaUpstreamPin): string {
  return readFileSync(join(ensureMesaSourceCache({ cacheDir, pin }), MESA_FIXTURE_SOURCE), "utf8");
}

function buildIdWith(pin: MesaUpstreamPin): string {
  const { upstreams } = sourcesLock;
  return computeWinkBuildId({ ...upstreams, mesaWink: { ...upstreams.mesaWink, ...pin } });
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "waffle-wink-mesa-archive-"));
  archives = join(scratch, "archives");
  mkdirSync(archives);
  mesa = createMesaFixture(join(scratch, "mesa"));
  parentCommit = mesa.commit(PARENT_SOURCE);
  childCommit = mesa.commit(CHILD_SOURCE);
  parentSha256 = mesa.archive(parentCommit, archives);
  childSha256 = mesa.archive(childCommit, archives);
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("an offline Mesa build takes the archive of the pinned commit", () => {
  const pin = mesaPin(childCommit, childSha256);
  expect(offline(() => selectedSource(join(scratch, "matching"), pin))).toBe(CHILD_SOURCE);
  /* Mesa passes, so the check goes on to the next archive, which is not staged here. */
  expect(() => preflight(pin)).toThrow("missing pinned dawn archive");
});

test("an offline Mesa build refuses an archive of another commit", () => {
  const pin = mesaPin(parentCommit, childSha256);
  const mismatch = `mesa-wink archive is of commit ${childCommit}, but the pinned revision is ${parentCommit}`;
  expect(() => offline(() => selectedSource(join(scratch, "mismatch"), pin))).toThrow(mismatch);
  expect(() => preflight(pin)).toThrow(mismatch);
});

test("an offline Mesa build refuses an archive that names no commit", () => {
  const pin = mesaPin(childCommit, mesa.archive(`${childCommit}^{tree}`, archives));
  const unnamed = `names no commit, expected ${childCommit}`;
  expect(() => offline(() => selectedSource(join(scratch, "unnamed"), pin))).toThrow(unnamed);
  expect(() => preflight(pin)).toThrow(unnamed);
});

test("an offline Mesa build reports git's own error when git cannot read the archive", () => {
  const binDir = join(scratch, "bin");
  const fakeGit = join(binDir, "git");
  mkdirSync(binDir);
  writeFileSync(fakeGit, `#!/bin/sh\necho "git: '$1' is not a git command." >&2\nexit 1\n`);
  chmodSync(fakeGit, 0o755);
  const run = () => preflight(mesaPin(childCommit, childSha256));
  expect(() => withEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` }, run)).toThrow(
    /git get-tar-commit-id failed .*\(exit status 1\): git: 'get-tar-commit-id' is not a git command\./,
  );
});

/** Puts the child's tree in the cache for the parent, as a loader without the check did. */
function cacheChildAsParent(cacheDir: string, archiveSha256: string | undefined): void {
  ensureAtomicPinnedSourceCache({
    cacheDir,
    prefix: "mesa-wink",
    pins: [
      { name: "mesaWink", repository: mesa.repository, revision: parentCommit, archiveSha256 },
    ],
    populate: (stageDir) => writeFileSync(join(stageDir, MESA_FIXTURE_SOURCE), CHILD_SOURCE),
  });
}

test.each([
  ["offline", offline],
  ["online", online],
] as const)("a corrected Mesa pin replaces the wrong cached tree %s", (mode, run) => {
  const cacheDir = join(scratch, `corrected-${mode}`);
  /* Caches made before the digest was part of the pin, and since. */
  cacheChildAsParent(cacheDir, undefined);
  cacheChildAsParent(cacheDir, childSha256);

  const corrected = mesaPin(parentCommit, parentSha256);
  expect(run(() => selectedSource(cacheDir, corrected))).toBe(PARENT_SOURCE);
  expect(buildIdWith(corrected)).not.toBe(buildIdWith(mesaPin(parentCommit, childSha256)));
});
