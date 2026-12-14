import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { waffle } from "@waffle-os/runtime/vite"
import { build as viteBuild } from "vite"
import {
  CATALOG_MAX_BYTES,
  RELEASE_SCHEMA_VERSION,
  type BrowserEngine,
  type ProgramReleaseCatalog,
  type ReleaseArtifact,
  type ReleaseFamily,
  type ReleaseProgram,
} from "../tools/release-schema.ts"

export const CONSUMER_TRANSPORT = {
  RAW: "raw",
  GZIP: "gzip",
} as const

export type ConsumerTransport = (typeof CONSUMER_TRANSPORT)[keyof typeof CONSUMER_TRANSPORT]

export const INTEGRITY_ERROR_PREFIX = "INTEGRITY_MISMATCH:"
export const HTTP_ERROR_PREFIX = "HTTP_ERROR:"

/**
 * Evaluate whether a corrupt-payload probe genuinely failed integrity verification
 * (requiring an HTTP 200 altered-byte mismatch, never an HTTP error or missing fixture).
 */
export function evaluateCorruptProbeResult(
  sourceError: string,
  exitKind: string | undefined,
): { readonly rejected: boolean; readonly message: string } {
  if (exitKind === "start-failed" && sourceError.startsWith(INTEGRITY_ERROR_PREFIX)) {
    return { rejected: true, message: `${sourceError} (exit: ${exitKind})` }
  }
  return {
    rejected: false,
    message: `Corrupt probe did not fail integrity check: sourceError=${sourceError} exit=${String(exitKind)}`,
  }
}

export interface ConsumerCommandSpec {
  readonly family: string
  readonly programId: string
  readonly path: string
  readonly argv: readonly string[]
  readonly expectedStatus: number
  readonly expectedStdout?: string
  readonly expectedStdoutContains?: string
  readonly expectedStderr?: string
}

export interface ConsumerQualificationOptions {
  readonly catalogUrl: string
  readonly catalogSha256: string
  readonly engine: BrowserEngine
  readonly transport?: ConsumerTransport
  readonly command: ConsumerCommandSpec
  readonly failureUrl: string
  readonly scratchRoot?: string
}

export interface ConsumerPageOutcome {
  readonly isolated: boolean
  readonly support: {
    readonly worker: boolean
    readonly sharedArrayBuffer: boolean
  }
  readonly catalogStatus: number
  readonly catalogSha256: string
  readonly transport: ConsumerTransport
  readonly upfrontFetches: readonly string[]
  readonly fetchedUrls: readonly string[]
  readonly command: {
    readonly status: number
    readonly stdout: string
    readonly stderr: string
  }
  readonly failureRejected: boolean
  readonly failureMessage: string
  readonly disposed: boolean
}

export interface ConsumerQualificationResult extends ConsumerPageOutcome {
  readonly engine: BrowserEngine
  readonly version: string
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/**
 * Stream a Response body up to `maxBytes`, cancelling the underlying reader immediately on
 * overflow rather than buffering an unbounded payload to EOF.
 */
export async function readResponseBytesBounded(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  assert.ok(Number.isSafeInteger(maxBytes) && maxBytes > 0, `Invalid maxBytes for ${label}`)
  const body = response.body
  assert.ok(body, `${label}: response has no readable body stream`)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      const chunk = part.value
      if (total + chunk.byteLength > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`${INTEGRITY_ERROR_PREFIX} ${label} exceeds byte limit ${maxBytes}`)
      }
      chunks.push(chunk)
      total += chunk.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

/**
 * Pure verification of a fetched catalog buffer against an independently pinned SHA-256 digest
 * before parsing. Enforces the 16 MiB catalog read bound and schema version.
 */
export function verifyAndParseCatalogBytes(
  rawBytes: Uint8Array,
  expectedSha256: string,
): ProgramReleaseCatalog {
  assert.ok(
    rawBytes.byteLength > 0 && rawBytes.byteLength <= CATALOG_MAX_BYTES,
    `Catalog byte length ${rawBytes.byteLength} outside (0, ${CATALOG_MAX_BYTES}]`,
  )
  const actualSha = sha256Hex(rawBytes)
  assert.equal(actualSha, expectedSha256, "Catalog SHA-256 mismatch before parse")
  const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as ProgramReleaseCatalog
  assert.equal(parsed.schema, RELEASE_SCHEMA_VERSION, "Unexpected catalog schema")
  return parsed
}

/**
 * Verify fetched payload bytes against catalog artifact metadata before WebAssembly instantiation.
 * Supports both raw `.wasm` (no Brotli required) and `.wasm.gz` companion decoding.
 */
export function verifyProgramPayloadBytes(
  fetchedBytes: Uint8Array,
  rawArtifact: Pick<ReleaseArtifact, "bytes" | "sha256">,
  companionArtifact: Pick<ReleaseArtifact, "bytes" | "sha256"> | undefined,
  transport: ConsumerTransport,
): Uint8Array {
  if (transport === CONSUMER_TRANSPORT.RAW) {
    assert.equal(fetchedBytes.byteLength, rawArtifact.bytes, "Raw wasm byte length mismatch")
    assert.equal(sha256Hex(fetchedBytes), rawArtifact.sha256, "Raw wasm SHA-256 mismatch")
    return fetchedBytes
  }
  assert.ok(companionArtifact, "Gzip companion artifact metadata is required for gzip transport")
  assert.equal(
    fetchedBytes.byteLength,
    companionArtifact.bytes,
    "Gzip companion byte length mismatch",
  )
  assert.equal(sha256Hex(fetchedBytes), companionArtifact.sha256, "Gzip companion SHA-256 mismatch")
  const decoded = new Uint8Array(gunzipSync(fetchedBytes, { maxOutputLength: rawArtifact.bytes }))
  assert.equal(decoded.byteLength, rawArtifact.bytes, "Decoded wasm byte length mismatch")
  assert.equal(sha256Hex(decoded), rawArtifact.sha256, "Decoded wasm SHA-256 mismatch")
  return decoded
}

function consumerEntrySource(): string {
  return `import { createRuntime, probeRuntimeSupport } from "@waffle-os/runtime";
import { defineProgramPackage, installPrograms } from "@waffle-os/runtime/programs";
import fsWorkerUrl from "@waffle-os/runtime/workers/fs?worker&url";
import preview1WorkerUrl from "@waffle-os/runtime/workers/preview1?worker&url";
import notificationWorkerUrl from "@waffle-os/runtime/workers/notification?worker&url";
import processOwnerWorkerUrl from "@waffle-os/runtime/workers/process-owner?worker&url";

const CATALOG_MAX_BYTES = ${CATALOG_MAX_BYTES};
const EXPECTED_SCHEMA = ${JSON.stringify(RELEASE_SCHEMA_VERSION)};
const TRANSPORT = ${JSON.stringify(CONSUMER_TRANSPORT)};
const INTEGRITY_PREFIX = ${JSON.stringify(INTEGRITY_ERROR_PREFIX)};
const HTTP_PREFIX = ${JSON.stringify(HTTP_ERROR_PREFIX)};
const decoder = new TextDecoder();

async function sha256Hex(bytes) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readResponseBytesBounded(response, maxBytes, label) {
  if (!response.body) throw new Error(INTEGRITY_PREFIX + " " + label + " missing readable body");
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = part.value;
      if (total + chunk.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(INTEGRITY_PREFIX + " " + label + " exceeds byte limit " + maxBytes);
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function gunzipBounded(encoded, maxBytes) {
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const writePromise = writer.write(encoded).then(() => writer.close());
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(INTEGRITY_PREFIX + " Decompressed wasm exceeds declared raw byte length");
      }
      chunks.push(part.value);
    }
    await writePromise;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(INTEGRITY_PREFIX)) throw error;
    throw new Error(INTEGRITY_PREFIX + " Gzip decompression failed: " + String(error));
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function fetchVerifiedProgramBytes(
  assetBase,
  rawArtifact,
  gzipArtifact,
  transport,
  fetchedUrls,
  urlOverride,
) {
  const targetArtifact = transport === TRANSPORT.GZIP ? gzipArtifact : rawArtifact;
  if (!targetArtifact) throw new Error("Missing catalog artifact record for selected transport");
  const url = urlOverride ?? new URL(targetArtifact.filename, assetBase).href;
  if (!urlOverride) fetchedUrls.push(url);
  const response = await fetch(url, { mode: "cors", credentials: "omit" });
  if (response.status !== 200) {
    throw new Error(HTTP_PREFIX + " Payload fetch failed: HTTP " + response.status);
  }
  const fetched = await readResponseBytesBounded(response, targetArtifact.bytes, targetArtifact.filename);
  if (fetched.byteLength !== targetArtifact.bytes) {
    throw new Error(
      INTEGRITY_PREFIX + " Encoded byte length mismatch: " + fetched.byteLength + " !== " + targetArtifact.bytes,
    );
  }
  const fetchedSha = await sha256Hex(fetched);
  if (fetchedSha !== targetArtifact.sha256) {
    throw new Error(
      INTEGRITY_PREFIX + " Encoded SHA-256 mismatch: " + fetchedSha + " !== " + targetArtifact.sha256,
    );
  }
  if (transport === TRANSPORT.RAW) return fetched;
  const decoded = await gunzipBounded(fetched, rawArtifact.bytes);
  if (decoded.byteLength !== rawArtifact.bytes) {
    throw new Error(
      INTEGRITY_PREFIX + " Decoded byte length mismatch: " + decoded.byteLength + " !== " + rawArtifact.bytes,
    );
  }
  const decodedSha = await sha256Hex(decoded);
  if (decodedSha !== rawArtifact.sha256) {
    throw new Error(
      INTEGRITY_PREFIX + " Decoded SHA-256 mismatch: " + decodedSha + " !== " + rawArtifact.sha256,
    );
  }
  return decoded;
}

async function runCorruptPayloadProbe(runtime, getCorruptError) {
  try {
    const badRun = await runtime.run("/usr/bin/waffle-corrupt-check", [], { deadlineMs: 30_000 });
    const sourceError = getCorruptError();
    if (badRun.exit && badRun.exit.kind === "start-failed" && sourceError.startsWith(INTEGRITY_PREFIX)) {
      return { rejected: true, message: sourceError + " (exit: " + badRun.exit.kind + ")" };
    }
    return {
      rejected: false,
      message: "Corrupt probe did not fail integrity check: sourceError=" + sourceError + " exit=" + JSON.stringify(badRun.exit),
    };
  } catch (error) {
    const sourceError = getCorruptError();
    const message = error instanceof Error ? error.message : String(error);
    return {
      rejected: sourceError.startsWith(INTEGRITY_PREFIX),
      message: sourceError || message,
    };
  }
}

async function qualify() {
  const params = new URL(location.href).searchParams;
  const catalogUrl = params.get("catalog");
  const expectedCatalogSha = params.get("sha256");
  const transport = params.get("transport") || TRANSPORT.RAW;
  const familyName = params.get("family");
  const programId = params.get("programId");
  const commandPath = params.get("path");
  const argv = JSON.parse(params.get("argv") || "[]");
  const failureUrl = params.get("failureUrl");
  if (!failureUrl) throw new Error("failureUrl is required for corrupt-payload integrity qualification");

  const support = await probeRuntimeSupport();
  const response = await fetch(catalogUrl, { mode: "cors", credentials: "omit" });
  if (response.status !== 200) throw new Error(HTTP_PREFIX + " Catalog fetch failed: HTTP " + response.status);
  const catalogBytes = await readResponseBytesBounded(response, CATALOG_MAX_BYTES, "catalog.json");
  if (catalogBytes.byteLength === 0) {
    throw new Error(INTEGRITY_PREFIX + " Empty catalog response");
  }
  const actualCatalogSha = await sha256Hex(catalogBytes);
  if (actualCatalogSha !== expectedCatalogSha) {
    throw new Error(INTEGRITY_PREFIX + " Catalog SHA-256 mismatch: " + actualCatalogSha + " !== " + expectedCatalogSha);
  }

  const catalog = JSON.parse(decoder.decode(catalogBytes));
  if (catalog.schema !== EXPECTED_SCHEMA) {
    throw new Error("Unexpected catalog schema: " + catalog.schema);
  }
  const family = catalog.families.find((entry) => entry.name === familyName);
  if (!family) throw new Error("Selected family missing from catalog: " + familyName);
  const program = family.programs.find((entry) => entry.id === programId);
  if (!program) throw new Error("Selected program missing from catalog: " + programId);
  const artifactByName = new Map(family.artifacts.map((entry) => [entry.filename, entry]));
  const rawArtifact = artifactByName.get(program.wasm);
  const gzipArtifact = artifactByName.get(program.gzip);
  const assetBase = catalog.assetBase.endsWith("/") ? catalog.assetBase : catalog.assetBase + "/";

  const fetchedUrls = [];
  let corruptSourceError = "";
  const runtime = createRuntime({
    workers: {
      fs: new URL(fsWorkerUrl, location.href),
      preview1: new URL(preview1WorkerUrl, location.href),
      notification: new URL(notificationWorkerUrl, location.href),
      processOwner: new URL(processOwnerWorkerUrl, location.href),
    },
    filesystem: { storage: "memory" },
  });

  const loadCorruptThroughSameLoader = async () => {
    try {
      return await fetchVerifiedProgramBytes(
        assetBase,
        rawArtifact,
        gzipArtifact,
        transport,
        fetchedUrls,
        failureUrl,
      );
    } catch (error) {
      corruptSourceError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  };

  const packages = [
    defineProgramPackage({
      name: family.name,
      programs: [
        {
          path: program.path,
          aliases: Array.from(program.aliases || []),
          ...(program.argv0 ? { argv0: program.argv0 } : {}),
          prepared: program.prepared,
          source: () =>
            fetchVerifiedProgramBytes(assetBase, rawArtifact, gzipArtifact, transport, fetchedUrls),
        },
      ],
    }),
    defineProgramPackage({
      name: "consumer-failure-check",
      programs: [
        {
          path: "/usr/bin/waffle-corrupt-check",
          aliases: [],
          prepared: program.prepared,
          source: loadCorruptThroughSameLoader,
        },
      ],
    }),
  ];

  let installation;
  try {
    installation = await installPrograms(runtime, packages);
    const upfrontFetches = fetchedUrls.slice();
    if (upfrontFetches.length !== 0) {
      throw new Error("Lazy install unexpectedly fetched payloads: " + upfrontFetches.join(", "));
    }
    const run = await runtime.run(commandPath, argv, {
      env: { PATH: "/usr/bin:/bin" },
      deadlineMs: 60_000,
    });
    const command = {
      status: run.exit && run.exit.kind === "exited" ? run.exit.code : -1,
      stdout: decoder.decode(run.stdout.bytes),
      stderr: decoder.decode(run.stderr.bytes),
    };

    const probe = await runCorruptPayloadProbe(runtime, () => corruptSourceError);

    await installation.dispose();
    await runtime.dispose();
    return {
      isolated: crossOriginIsolated,
      support,
      catalogStatus: response.status,
      catalogSha256: actualCatalogSha,
      transport,
      upfrontFetches,
      fetchedUrls,
      command,
      failureRejected: probe.rejected,
      failureMessage: probe.message,
      disposed: runtime.disposed,
    };
  } finally {
    await installation?.dispose().catch(() => {});
    if (!runtime.disposed) await runtime.dispose().catch(() => {});
  }
}

globalThis.registryQualification = qualify();
`
}

function installedRuntimeRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.resolve("@waffle-os/runtime")))
  while (!existsSync(resolve(directory, "package.json"))) {
    directory = dirname(directory)
  }
  return realpathSync(directory)
}

function ensureConsumerRuntimeLink(projectDir: string): void {
  const target = join(projectDir, "node_modules", "@waffle-os", "runtime")
  if (existsSync(target)) return
  mkdirSync(dirname(target), { recursive: true })
  symlinkSync(installedRuntimeRoot(), target, "dir")
}

/**
 * Build the isolated browser consumer page with `waffle()` from `@waffle-os/runtime/vite`
 * and public `@waffle-os/runtime/workers/*` exports.
 */
export async function buildConsumerViteSite(projectDir: string): Promise<string> {
  const root = resolve(projectDir)
  mkdirSync(root, { recursive: true })
  ensureConsumerRuntimeLink(root)
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "waffle-registry-consumer", private: true, type: "module" }, null, 2)}\n`,
  )
  writeFileSync(
    join(root, "index.html"),
    '<!doctype html><html><body><script type="module" src="/main.ts"></script></body></html>\n',
  )
  writeFileSync(join(root, "main.ts"), consumerEntrySource())
  const outDir = join(root, "dist")
  await viteBuild({
    root,
    logLevel: "silent",
    plugins: [waffle()],
    build: {
      outDir,
      emptyOutDir: true,
      target: "esnext",
    },
  })
  assert.ok(existsSync(join(outDir, "index.html")), "Vite build did not emit dist/index.html")
  return outDir
}

function serveIsolatedDist(siteDir: string) {
  const resolvedSite = resolve(siteDir)
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url)
      const rel = pathname === "/" ? "index.html" : pathname.slice(1)
      const filePath = resolve(resolvedSite, rel)
      if (!filePath.startsWith(`${resolvedSite}/`)) {
        return new Response("Forbidden", { status: 403 })
      }
      if (!existsSync(filePath)) {
        return new Response("Not Found", { status: 404 })
      }
      return new Response(Bun.file(filePath), {
        headers: {
          "Content-Type": MIME_TYPES[extname(filePath)] ?? "application/octet-stream",
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cache-Control": "no-store",
        },
      })
    },
  })
}

export function selectConsumerProgram(
  catalog: ProgramReleaseCatalog,
  familyName: string,
  programId: string,
): { readonly family: ReleaseFamily; readonly program: ReleaseProgram } {
  const family = catalog.families.find((entry) => entry.name === familyName)
  assert.ok(family, `Catalog missing family ${familyName}`)
  const program = family.programs.find((entry) => entry.id === programId)
  assert.ok(program, `Catalog family ${familyName} missing program ${programId}`)
  return { family, program }
}

/**
 * Qualify a `waffle-program-release/4` catalog from an isolated browser page built with Vite
 * and `waffle()`. Verifies catalog digest before parse, bounded streaming reads, lazy install
 * with zero upfront fetches, raw or gzip companion payload verification, real command execution,
 * unified corrupt-payload integrity rejection, and clean disposal.
 */
export async function qualifyConsumer(
  options: ConsumerQualificationOptions,
): Promise<ConsumerQualificationResult> {
  assert.ok(
    typeof options.failureUrl === "string" && options.failureUrl.trim().length > 0,
    "qualifyConsumer requires a non-empty failureUrl pointing at an altered-byte fixture",
  )
  const transport = options.transport ?? CONSUMER_TRANSPORT.RAW
  const scratchParent = options.scratchRoot ?? process.env.RUNNER_TEMP ?? tmpdir()
  mkdirSync(scratchParent, { recursive: true })
  const projectDir = mkdtempSync(join(scratchParent, "waffle-registry-consumer-"))
  let server: ReturnType<typeof Bun.serve> | undefined
  try {
    const siteDir = await buildConsumerViteSite(projectDir)
    server = serveIsolatedDist(siteDir)
    const playwright = await import("playwright")
    const browser = await playwright[options.engine].launch({
      headless: true,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    })
    try {
      const page = await browser.newPage()
      const query = new URLSearchParams({
        catalog: options.catalogUrl,
        sha256: options.catalogSha256,
        transport,
        family: options.command.family,
        programId: options.command.programId,
        path: options.command.path,
        argv: JSON.stringify(options.command.argv),
        failureUrl: options.failureUrl,
      })
      await page.goto(`http://127.0.0.1:${server.port}/?${query.toString()}`, { timeout: 30_000 })
      await page.waitForFunction(() => "registryQualification" in globalThis, undefined, {
        timeout: 60_000,
      })
      const outcome = (await page.evaluate(
        () => (globalThis as { registryQualification?: Promise<unknown> }).registryQualification,
      )) as ConsumerPageOutcome

      assert.equal(outcome.isolated, true, "Consumer page is not cross-origin isolated")
      assert.equal(outcome.support.worker, true, "probeRuntimeSupport: module worker failed")
      assert.equal(outcome.support.sharedArrayBuffer, true, "probeRuntimeSupport: no SAB")
      assert.equal(outcome.catalogStatus, 200, "Consumer catalog status")
      assert.equal(outcome.catalogSha256, options.catalogSha256, "Consumer catalog digest")
      assert.deepEqual(outcome.upfrontFetches, [], "Lazy install fetched payloads upfront")
      assert.ok(outcome.fetchedUrls.length > 0, "Expected lazy fetch on command execution")
      assert.equal(
        outcome.command.status,
        options.command.expectedStatus,
        `Unexpected command status: stderr=${outcome.command.stderr}`,
      )
      if (options.command.expectedStdout !== undefined) {
        assert.equal(outcome.command.stdout, options.command.expectedStdout)
      }
      if (options.command.expectedStdoutContains !== undefined) {
        assert.ok(
          outcome.command.stdout.includes(options.command.expectedStdoutContains),
          `Expected stdout to include ${JSON.stringify(options.command.expectedStdoutContains)}, got ${JSON.stringify(outcome.command.stdout)}`,
        )
      }
      assert.equal(outcome.command.stderr, options.command.expectedStderr ?? "")
      assert.equal(
        outcome.failureRejected,
        true,
        `Corrupt payload probe did not fail integrity check: ${outcome.failureMessage}`,
      )
      assert.ok(
        outcome.failureMessage.startsWith(INTEGRITY_ERROR_PREFIX),
        `Expected integrity failure message, got: ${outcome.failureMessage}`,
      )
      assert.equal(outcome.disposed, true, "Consumer runtime did not dispose cleanly")
      return { engine: options.engine, version: browser.version(), ...outcome }
    } finally {
      await browser.close()
    }
  } finally {
    await server?.stop(true)
    rmSync(projectDir, { recursive: true, force: true })
  }
}
