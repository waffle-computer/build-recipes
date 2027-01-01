import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  downloadAndExtractSingleArtifact,
  familyArtifactName,
  parseCliArgs,
  selectAttemptFamilyArtifacts,
  verifyZipArchiveBytes,
  type GitHubArtifact,
} from "./download-family-bundles.ts";

const SAMPLE_SHA = "1".repeat(40);
const SAMPLE_DIGEST = `sha256:${"a".repeat(64)}`;

function makeArtifact(
  id: number,
  name: string,
  options: { readonly expired?: boolean; readonly digest?: string | null } = {},
): GitHubArtifact {
  return {
    id,
    name,
    expired: options.expired ?? false,
    digest: "digest" in options ? options.digest : SAMPLE_DIGEST,
    archive_download_url: `https://api.github.com/repos/waffle-computer/build-recipes/actions/artifacts/${id}/zip`,
  };
}

interface SyntheticZipEntry {
  readonly name: string;
  readonly content?: Uint8Array;
  readonly unixMode?: number;
}

function buildSyntheticZip(entries: readonly SyntheticZipEntry[]): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const dataBytes = Buffer.from(entry.content ?? []);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(dataBytes.byteLength, 18);
    localHeader.writeUInt32LE(dataBytes.byteLength, 22);
    localHeader.writeUInt16LE(nameBytes.byteLength, 26);
    localParts.push(localHeader, nameBytes, dataBytes);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // UNIX host OS
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt32LE(dataBytes.byteLength, 20);
    centralHeader.writeUInt32LE(dataBytes.byteLength, 24);
    centralHeader.writeUInt16LE(nameBytes.byteLength, 28);
    const mode = entry.unixMode ?? (entry.name.endsWith("/") ? 0o040755 : 0o100644);
    centralHeader.writeUInt32LE((mode << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.byteLength + nameBytes.byteLength + dataBytes.byteLength;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat(localParts.concat([centralDir, eocd])));
}

function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

describe("download-family-bundles CLI, attempt selection, and ZIP verification", () => {
  test("parses valid CLI arguments and rejects duplicates or invalid fields", () => {
    const parsed = parseCliArgs(
      [
        "--repo",
        "waffle-computer/build-recipes",
        "--run-id",
        "12345",
        "--run-attempt",
        "2",
        "--sha",
        SAMPLE_SHA,
        "--families",
        "awk,grep,tar",
        "--dest",
        "/tmp/bundles",
      ],
      {},
    );
    expect(parsed.families).toEqual(["awk", "grep", "tar"]);
    expect(parsed.runId).toBe("12345");
    expect(parsed.runAttempt).toBe("2");

    expect(() =>
      parseCliArgs(
        [
          "--repo",
          "waffle-computer/build-recipes",
          "--run-id",
          "12345",
          "--run-attempt",
          "1",
          "--sha",
          SAMPLE_SHA,
          "--families",
          "awk,awk",
          "--dest",
          "/tmp/bundles",
        ],
        {},
      ),
    ).toThrow(/Duplicate family/);

    expect(() =>
      parseCliArgs(
        [
          "--repo",
          "waffle-computer/build-recipes",
          "--run-id",
          "12345",
          "--run-attempt",
          "1",
          "--sha",
          "not-a-sha",
          "--families",
          "awk",
          "--dest",
          "/tmp/bundles",
        ],
        {},
      ),
    ).toThrow(/Invalid --sha/);
  });

  test("selects exact current-attempt artifacts even when earlier attempt artifacts exist from Re-run all jobs", () => {
    const artifacts: GitHubArtifact[] = [
      makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "1")),
      makeArtifact(2, familyArtifactName("grep", SAMPLE_SHA, "500", "1")),
      makeArtifact(3, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
      makeArtifact(4, familyArtifactName("grep", SAMPLE_SHA, "500", "2")),
      makeArtifact(5, "browser-qualification-chromium"),
    ];
    const selected = selectAttemptFamilyArtifacts(artifacts, {
      families: ["awk", "grep"],
      sha: SAMPLE_SHA,
      runId: "500",
      runAttempt: "2",
    });
    expect(selected.map((entry) => [entry.family, entry.artifact.id])).toEqual([
      ["awk", 3],
      ["grep", 4],
    ]);
  });

  test("rejects partial Re-run failed jobs, unexpected same-attempt artifacts, duplicates, expired artifacts, and missing digests", () => {
    const partial: GitHubArtifact[] = [
      makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "1")),
      makeArtifact(2, familyArtifactName("grep", SAMPLE_SHA, "500", "1")),
      makeArtifact(3, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
    ];
    expect(() =>
      selectAttemptFamilyArtifacts(partial, {
        families: ["awk", "grep"],
        sha: SAMPLE_SHA,
        runId: "500",
        runAttempt: "2",
      }),
    ).toThrow(/Partial 'Re-run failed jobs'/);

    expect(() =>
      selectAttemptFamilyArtifacts(
        [
          makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
          makeArtifact(2, familyArtifactName("tar", SAMPLE_SHA, "500", "2")),
        ],
        { families: ["awk"], sha: SAMPLE_SHA, runId: "500", runAttempt: "2" },
      ),
    ).toThrow(/unexpected family artifacts/);

    expect(() =>
      selectAttemptFamilyArtifacts(
        [
          makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
          makeArtifact(2, familyArtifactName("awk", SAMPLE_SHA, "500", "2")),
        ],
        { families: ["awk"], sha: SAMPLE_SHA, runId: "500", runAttempt: "2" },
      ),
    ).toThrow(/Expected exactly 1/);

    expect(() =>
      selectAttemptFamilyArtifacts(
        [makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "2"), { expired: true })],
        { families: ["awk"], sha: SAMPLE_SHA, runId: "500", runAttempt: "2" },
      ),
    ).toThrow(/expired/);

    expect(() =>
      selectAttemptFamilyArtifacts(
        [makeArtifact(1, familyArtifactName("awk", SAMPLE_SHA, "500", "2"), { digest: null })],
        { families: ["awk"], sha: SAMPLE_SHA, runId: "500", runAttempt: "2" },
      ),
    ).toThrow(/missing a valid sha256 digest/);
  });

  test("verifies ZIP transport digest and rejects duplicate paths, normalized collisions, traversal, and symlinks before extraction", () => {
    const validZip = buildSyntheticZip([
      { name: "public/grep.wasm", content: Buffer.from("wasm") },
      { name: "evidence/manifest.json", content: Buffer.from("{}") },
    ]);
    expect(verifyZipArchiveBytes(validZip, sha256Digest(validZip))).toEqual([
      "public/grep.wasm",
      "evidence/manifest.json",
    ]);

    expect(() => verifyZipArchiveBytes(validZip, `sha256:${"0".repeat(64)}`)).toThrow(
      /ZIP digest mismatch/,
    );

    const duplicateZip = buildSyntheticZip([
      { name: "public/grep.wasm", content: Buffer.from("one") },
      { name: "public/grep.wasm", content: Buffer.from("two") },
    ]);
    expect(() => verifyZipArchiveBytes(duplicateZip)).toThrow(/duplicate entry/);

    const dotCollisionZip = buildSyntheticZip([
      { name: "public/grep.wasm", content: Buffer.from("one") },
      { name: "public/./grep.wasm", content: Buffer.from("two") },
    ]);
    expect(() => verifyZipArchiveBytes(dotCollisionZip)).toThrow(/unsafe path segment/);

    const dirFileCollisionZip = buildSyntheticZip([
      { name: "public/grep.wasm", content: Buffer.from("one") },
      { name: "public/grep.wasm/", unixMode: 0o040755 },
    ]);
    expect(() => verifyZipArchiveBytes(dirFileCollisionZip)).toThrow(/colliding normalized path/);

    const traversalZip = buildSyntheticZip([
      { name: "../escape.txt", content: Buffer.from("escape") },
    ]);
    expect(() => verifyZipArchiveBytes(traversalZip)).toThrow(/unsafe path segment/);

    const symlinkZip = buildSyntheticZip([
      { name: "public/link", content: Buffer.from("/etc/passwd"), unixMode: 0o120777 },
    ]);
    expect(() => verifyZipArchiveBytes(symlinkZip)).toThrow(/symlink entry/);
  });
});

test.each(["success", "failure"])("keeps the sibling ZIP on extraction %s", async (outcome) => {
  const root = mkdtempSync(join(tmpdir(), "waffle-download-"));
  try {
    const dest = join(root, "release");
    const sibling = join(root, "release.zip");
    writeFileSync(sibling, "unrelated archive");
    const zip = buildSyntheticZip([{ name: "assets/catalog.json" }]);
    // Break the local header while keeping the verified central directory intact.
    if (outcome === "failure") zip[0] = 0;
    const artifact = {
      ...makeArtifact(1, "assembled", { digest: sha256Digest(zip) }),
      archive_download_url: `data:application/zip;base64,${Buffer.from(zip).toString("base64")}`,
    };
    const download = downloadAndExtractSingleArtifact(artifact, "fixture", dest);
    if (outcome === "failure") {
      await expect(download).rejects.toThrow(/unzip/);
    } else {
      await download;
      expect(readFileSync(join(dest, "assets/catalog.json"))).toHaveLength(0);
    }
    expect(readFileSync(sibling, "utf8")).toBe("unrelated archive");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
