import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { readPinnedArchive } from "../pinned-source.ts";
import { sha256Hex } from "../runtime-bootstrap.ts";
import {
  ARCHIVE_ORIGIN,
  archiveDownloadUrls,
  downloadPinnedArchive,
  ensureCachedArchive,
} from "./archive-download.ts";
import { cachedUpstreamArchiveFilename, type PinnedUpstreamArchive } from "./upstream-archives.ts";

const GNU_URL = "https://ftp.gnu.org/gnu/bash/bash-5.3.tar.gz";
const GITHUB_URL = "https://codeload.github.com/example/project/tar.gz/v1";
/** Retries without waiting. */
const NO_PAUSE = { firstRetryPauseMs: 0 };
const PAYLOAD = new TextEncoder().encode("pinned archive bytes");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function pin(url: string): PinnedUpstreamArchive {
  return { label: "fixture", url, sha256: sha256Hex(PAYLOAD), bytes: PAYLOAD.byteLength };
}

/** Answers each request from the handler and returns the URLs requested so far. */
function stubFetch(
  handler: (url: string, signal: AbortSignal) => Response | Promise<Response>,
): readonly string[] {
  const requested: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requested.push(url);
    assert.ok(init?.signal, "every download carries a deadline");
    return handler(url, init.signal);
  }) as unknown as typeof globalThis.fetch;
  return requested;
}

function neverAnswers(signal: AbortSignal): Promise<Response> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

test("GNU pins keep ftp.gnu.org first and map the same path onto every mirror", () => {
  const urls = archiveDownloadUrls(GNU_URL);
  expect(urls[0]).toBe(GNU_URL);
  expect(urls.length).toBeGreaterThan(2);
  for (const url of urls) expect(url).toMatch(/^https:\/\/.+\/bash\/bash-5\.3\.tar\.gz$/);
  expect(archiveDownloadUrls(GITHUB_URL)).toEqual([GITHUB_URL]);
});

test("a Blender origin refusal retries the same pinned source or desktop release on a mirror", async () => {
  for (const path of [
    "source/blender-5.2.6.tar.xz",
    "release/Blender5.2/blender-5.2.6-linux-x64.tar.xz",
  ]) {
    const origin = "https://download.blender.org/" + path;
    const requested = stubFetch((url) =>
      url === origin ? new Response(null, { status: 403 }) : new Response(PAYLOAD),
    );
    expect(await readPinnedArchive(pin(origin), {})).toEqual(PAYLOAD);
    expect(requested).toEqual([origin, "https://ftp.halifax.rwth-aachen.de/blender/" + path]);
  }
});

test("a reachable origin is the only host asked", async () => {
  const requested = stubFetch(() => new Response(PAYLOAD));
  expect(await downloadPinnedArchive(pin(GNU_URL))).toEqual(PAYLOAD);
  expect(requested).toEqual([GNU_URL]);
});

test("connect errors, server errors and silence each move on to the next mirror", async () => {
  const [origin, first, second, third] = archiveDownloadUrls(GNU_URL);
  const requested = stubFetch((url, signal) => {
    if (url === origin) return neverAnswers(signal);
    if (url === first) throw new TypeError("Unable to connect");
    if (url === second) return new Response(null, { status: 503 });
    return new Response(PAYLOAD);
  });
  const bytes = await downloadPinnedArchive(pin(GNU_URL), { responseTimeoutMs: 10 });
  expect(bytes).toEqual(PAYLOAD);
  expect(requested).toEqual([origin, first, second, third] as string[]);
});

test("a connection that drops after the headers moves on to the next mirror", async () => {
  const [origin, first] = archiveDownloadUrls(GNU_URL);
  const requested = stubFetch((url) => {
    if (url !== origin) return new Response(PAYLOAD);
    const dropped = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(PAYLOAD.subarray(0, 4)),
      pull: (controller) => controller.error(new Error("socket closed")),
    });
    return new Response(dropped);
  });
  expect(await downloadPinnedArchive(pin(GNU_URL))).toEqual(PAYLOAD);
  expect(requested).toEqual([origin, first] as string[]);
});

test("a body that stalls after the headers moves on to the next mirror", async () => {
  const [origin, first] = archiveDownloadUrls(GNU_URL);
  const requested = stubFetch((url, signal) => {
    if (url !== origin) return new Response(PAYLOAD);
    const stalled = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(PAYLOAD.subarray(0, 4));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    });
    return new Response(stalled);
  });
  const bytes = await downloadPinnedArchive(pin(GNU_URL), { downloadTimeoutMs: 10 });
  expect(bytes).toEqual(PAYLOAD);
  expect(requested).toEqual([origin, first] as string[]);
});

for (const status of [403, 404, 429]) {
  test(`a mirror that answers ${status} does not stop the fallback`, async () => {
    const [origin, first, second] = archiveDownloadUrls(GNU_URL);
    const requested = stubFetch((url) => {
      if (url === origin) return new Response(null, { status: 503 });
      return url === first ? new Response(null, { status }) : new Response(PAYLOAD);
    });
    expect(await downloadPinnedArchive(pin(GNU_URL))).toEqual(PAYLOAD);
    expect(requested).toEqual([origin, first, second] as string[]);
  });
}

test("a rate-limited origin and a maintenance page both move on", async () => {
  const [origin, first, second] = archiveDownloadUrls(GNU_URL);
  const requested = stubFetch((url) => {
    if (url === origin) return new Response(null, { status: 429 });
    return new Response(url === first ? "<html>Back soon</html>" : PAYLOAD);
  });
  expect(await downloadPinnedArchive(pin(GNU_URL))).toEqual(PAYLOAD);
  expect(requested).toEqual([origin, first, second] as string[]);
});

test("an archive the origin does not have fails without asking a mirror", async () => {
  const requested = stubFetch(() => new Response(null, { status: 404 }));
  await expect(downloadPinnedArchive(pin(GNU_URL))).rejects.toThrow(/HTTP 404/);
  expect(requested).toEqual([GNU_URL]);
});

test("altered bytes stop the download, and the error names every host tried", async () => {
  const [origin, first] = archiveDownloadUrls(GNU_URL);
  const altered = PAYLOAD.map((byte) => byte ^ 0xff);
  const requested = stubFetch((url) =>
    url === origin ? new Response(null, { status: 502 }) : new Response(altered),
  );
  const failure = await downloadPinnedArchive(pin(GNU_URL)).catch((error: Error) => error.message);
  expect(failure).toContain(`${origin}: HTTP 502`);
  expect(failure).toContain(`${first}: SHA-256 mismatch`);
  expect(requested).toEqual([origin, first] as string[]);
});

test("an outage of every host names each one, and other hosts have no mirrors", async () => {
  const requested = stubFetch(() => new Response(null, { status: 500 }));
  const urls = archiveDownloadUrls(GNU_URL);
  const failure = await downloadPinnedArchive(pin(GNU_URL), NO_PAUSE).catch(
    (error: Error) => error.message,
  );
  for (const url of urls) expect(failure).toContain(`${url}: HTTP 500`);
  const last = urls.at(-1) as string;
  expect(requested).toEqual(urls.concat(last, last, last));

  const single = stubFetch(() => new Response(null, { status: 500 }));
  await expect(downloadPinnedArchive(pin(GITHUB_URL), NO_PAUSE)).rejects.toThrow(
    `${GITHUB_URL}: HTTP 500`,
  );
  expect(single).toEqual([GITHUB_URL, GITHUB_URL, GITHUB_URL, GITHUB_URL]);
});

test("a transient failure of the only host is retried", async () => {
  const failures: readonly (() => Response)[] = [
    () => new Response(null, { status: 500 }),
    () => new Response(null, { status: 429 }),
    () => {
      throw new TypeError("Unable to connect");
    },
  ];
  for (const fail of failures) {
    const requested = stubFetch(() => (requested.length === 1 ? fail() : new Response(PAYLOAD)));
    expect(await downloadPinnedArchive(pin(GITHUB_URL), NO_PAUSE)).toEqual(PAYLOAD);
    expect(requested).toEqual([GITHUB_URL, GITHUB_URL]);
  }
});

test("wrong bytes, other client errors and a passed deadline are not retried", async () => {
  const answers: readonly (readonly [
    RegExp,
    (url: string, signal: AbortSignal) => Response | Promise<Response>,
  ])[] = [
    [/SHA-256 mismatch/, () => new Response(PAYLOAD.map((byte) => byte ^ 0xff))],
    [/size mismatch/, () => new Response("<html>Back soon</html>")],
    [/HTTP 403/, () => new Response(null, { status: 403 })],
    [/HTTP 404/, () => new Response(null, { status: 404 })],
    [/timed out/, (_url, signal) => neverAnswers(signal)],
  ];
  const options = { ...NO_PAUSE, downloadTimeoutMs: 10 };
  for (const [message, answer] of answers) {
    const requested = stubFetch(answer);
    await expect(downloadPinnedArchive(pin(GITHUB_URL), options)).rejects.toThrow(message);
    expect(requested).toEqual([GITHUB_URL]);
  }
});

test("a pin's own limit covers the wait for headers and the body", async () => {
  const slow = { ...pin(GITHUB_URL), downloadTimeoutMs: 10 };
  stubFetch((_url, signal) => neverAnswers(signal));
  await expect(downloadPinnedArchive(slow)).rejects.toThrow(/10 ms|timed out/);
  stubFetch((_url, signal) => {
    const stalled = new ReadableStream<Uint8Array>({
      start: (controller) =>
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true }),
    });
    return new Response(stalled);
  });
  await expect(downloadPinnedArchive(slow)).rejects.toThrow(/timed out/);
});

test("a cached archive is used while it matches its pin and downloaded again when damaged", async () => {
  const cache = mkdtempSync(join(tmpdir(), "waffle-cached-archive-"));
  try {
    const requested = stubFetch(() => new Response(PAYLOAD));
    const first = await ensureCachedArchive(pin(GITHUB_URL), cache);
    expect(first.origin).toBe(ARCHIVE_ORIGIN.DOWNLOAD);
    expect(await ensureCachedArchive(pin(GITHUB_URL), cache)).toEqual({
      ...first,
      origin: ARCHIVE_ORIGIN.CACHE,
    });
    expect(requested).toEqual([GITHUB_URL]);

    writeFileSync(
      first.path,
      PAYLOAD.map((byte) => byte ^ 0xff),
    );
    expect(await ensureCachedArchive(pin(GITHUB_URL), cache)).toEqual(first);
    expect(requested).toEqual([GITHUB_URL, GITHUB_URL]);
    expect(new Uint8Array(readFileSync(first.path))).toEqual(PAYLOAD);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

test("a missing archive is copied from another folder, and downloaded if that copy is damaged", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-reused-archive-"));
  const archive = pin(GITHUB_URL);
  const other = join(scratch, "other");
  const otherFile = join(other, cachedUpstreamArchiveFilename(archive.sha256));
  try {
    const requested = stubFetch(() => new Response(PAYLOAD));
    mkdirSync(other);
    writeFileSync(otherFile, PAYLOAD);
    const reused = await ensureCachedArchive(archive, join(scratch, "a"), other);
    expect(reused.origin).toBe(ARCHIVE_ORIGIN.REUSED);
    expect(new Uint8Array(readFileSync(reused.path))).toEqual(PAYLOAD);
    expect(requested).toEqual([]);

    writeFileSync(otherFile, "damaged");
    const damaged = await ensureCachedArchive(archive, join(scratch, "b"), other);
    expect(damaged.origin).toBe(ARCHIVE_ORIGIN.DOWNLOAD);
    const absent = await ensureCachedArchive(archive, join(scratch, "c"), join(scratch, "none"));
    expect(absent.origin).toBe(ARCHIVE_ORIGIN.DOWNLOAD);
    expect(requested).toEqual([GITHUB_URL, GITHUB_URL]);

    rmSync(otherFile);
    symlinkSync(reused.path, otherFile);
    const linked = ensureCachedArchive(archive, join(scratch, "d"), other);
    await expect(linked).rejects.toThrow(/symlink/i);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
